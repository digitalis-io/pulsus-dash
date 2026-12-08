package watchdog

import (
	"cmp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// isSelf reports whether the row is about the lane's own fallback contact point: never a member
// (a dead fallback is the heartbeat's business, T19-013).
func isSelf(l Lane, k Key) bool {
	return k.Kind == core.PipelineIntegrationFailing && strings.HasPrefix(k.Subject, l.FallbackUID+"/")
}

// holds reports whether a receiver state is owed a resolution: a delivered firing, or one whose
// send may have reached the receiver.
func holds(state string) bool { return state == StateFiring || state == StateMaybeFiring }

// limit is the most members one of the lane's notifications carries: MaxAlerts, or the
// integration's own cap when it is lower.
func (l Lane) limit() int {
	if l.MaxMembers > 0 && l.MaxMembers < MaxAlerts {
		return l.MaxMembers
	}
	return MaxAlerts
}

// DecideLane decides whether lane l sends a notification at now (plan #577 §4.2), from the
// organisation's alert rows and what the lane's receiver holds. It is pure.
//
// A lane with an outstanding job, or retired, sends nothing. A pending change (a firing episode
// the receiver does not hold firing, or a resolved episode it holds or may hold) sends at once
// while the lineage has no successful delivery, else from last_sent_at + Window; with no change and
// something held firing it repeats from last_sent_at + Repeat. A notification carries the full
// state: the firing episodes and the resolved episodes held, the undelivered first then the oldest
// delivered, at most the lane's limit. An episode that fired again after a resolution waits until
// the earlier episode's owed resolution is delivered, so the receiver gets them in order.
func DecideLane(l Lane, rows []Row, sent []Sent, now time.Time) LanePlan {
	if l.Retired || l.Outstanding() {
		return LanePlan{}
	}
	held := make(map[EKey]Sent, len(sent))
	heldFiring := false
	for _, s := range sent {
		held[s.EKey()] = s
		heldFiring = heldFiring || (s.State == StateFiring && !isSelf(l, s.Key))
	}
	// The oldest episode of each alert whose resolution the receiver is owed.
	owed := map[Key]int64{}
	for _, r := range rows {
		if r.State == StateResolved && holds(held[r.EKey()].State) {
			if e, ok := owed[r.Key]; !ok || r.Episode < e {
				owed[r.Key] = r.Episode
			}
		}
	}
	var members []Member
	pending, active := false, false
	for _, r := range rows {
		if isSelf(l, r.Key) {
			continue
		}
		s, ok := held[r.EKey()]
		switch {
		case r.State == StateFiring:
			active = true
			if e, wait := owed[r.Key]; wait && e < r.Episode {
				continue // the earlier episode's resolution goes first
			}
			members = append(members, Member{Key: r.Key, Episode: r.Episode, Status: StateFiring, Since: r.Since, Detail: r.Detail})
			pending = pending || !ok || s.State != StateFiring
		case ok && holds(s.State):
			members = append(members, Member{Key: r.Key, Episode: r.Episode, Status: StateResolved, Since: r.Since, ResolvedAt: r.ResolvedAt,
				Detail: r.Detail})
			pending = true
		}
	}
	var eligible bool
	switch {
	case pending:
		eligible = l.LastSentAt == nil || !now.Before(l.LastSentAt.Add(Window))
	default:
		eligible = heldFiring && l.LastSentAt != nil && !now.Before(l.LastSentAt.Add(Repeat))
	}
	if !eligible {
		return LanePlan{}
	}
	// The undelivered first (no confirmed delivery), then the oldest delivered; then subject, kind
	// and episode.
	delivered := func(m Member) (time.Time, bool) {
		s, ok := held[m.EKey()]
		if !ok || s.State == StateMaybeFiring {
			return time.Time{}, false
		}
		return s.DeliveredAt, true
	}
	slices.SortStableFunc(members, func(a, b Member) int {
		da, oka := delivered(a)
		db, okb := delivered(b)
		switch {
		case !oka && okb:
			return -1
		case oka && !okb:
			return 1
		case oka && okb && !da.Equal(db):
			return da.Compare(db)
		}
		return cmp.Or(strings.Compare(a.Subject, b.Subject), strings.Compare(string(a.Kind), string(b.Kind)), cmp.Compare(a.Episode, b.Episode))
	})
	p := LanePlan{Send: true}
	if n := l.limit(); len(members) > n {
		p.Left = len(members) - n
		members = members[:n]
	}
	p.Members = members
	// Active after delivery: a firing episode (sent or not), or a hold this job does not resolve.
	resolvedHere := map[EKey]bool{}
	newFiring, someResolved := false, false
	for _, m := range members {
		if m.Status == StateResolved {
			resolvedHere[m.EKey()] = true
			someResolved = true
		} else if s, ok := held[m.EKey()]; !ok || s.State != StateFiring {
			newFiring = true
		}
	}
	for _, s := range sent {
		if holds(s.State) && !resolvedHere[s.EKey()] && !isSelf(l, s.Key) {
			active = true
		}
	}
	p.Status = StateResolved
	if active {
		p.Status = StateFiring
	}
	switch {
	case l.LastSentAt == nil:
		p.Reason = ReasonFirst
	case newFiring:
		p.Reason = ReasonNewAlerts
	case !active:
		p.Reason = ReasonAllResolved
	case someResolved:
		p.Reason = ReasonSomeResolved
	default:
		p.Reason = ReasonRepeat
	}
	return p
}

// Settle applies the lane's settled job outcome (plan #577 §3.4 SettleLane): a delivered job
// advances the receiver's state to the job's members and the lane's cadence, and closes the
// lineage (lineage, first key and last delivery cleared, seq 0) when nothing is held afterwards.
// A failed or expired job leaves the members pending; when its outcome is unknown (a send may
// have reached the receiver, or a delivered body carried fewer alerts than the job: an older
// worker applied a maxAlerts lowered after the enqueue) its firing members not already held firing
// become maybe_firing, so their resolutions stay owed, and every member stays pending. It returns the lane with the job cleared and the sent rows to
// write. A lane with no settled outcome is returned unchanged.
func Settle(l Lane, sent []Sent) (Lane, []Sent) {
	if !l.Outstanding() || l.JobOutcome == "" {
		return l, nil
	}
	merged := make(map[EKey]string, len(sent)+len(l.JobMembers))
	for _, s := range sent {
		merged[s.EKey()] = s.State
	}
	var ups []Sent
	at := l.JobDoneAt
	switch {
	case l.JobOutcome == "delivered" && !l.JobUnknown:
		for _, m := range l.JobMembers {
			k := EKey{Key{m.Kind, m.Subject}, m.Episode}
			ups = append(ups, Sent{Key: k.Key, Episode: k.Episode, State: m.State, DeliveredAt: at})
			merged[k] = m.State
		}
		l.LastSentAt = &at
		open := false
		for _, st := range merged {
			open = open || holds(st)
		}
		if !open {
			l.Lineage, l.FirstKey, l.LastSentAt, l.Seq = nil, nil, nil, 0
		}
	case l.JobUnknown:
		for _, m := range l.JobMembers {
			k := EKey{Key{m.Kind, m.Subject}, m.Episode}
			if m.State == StateFiring && merged[k] != StateFiring {
				ups = append(ups, Sent{Key: k.Key, Episode: k.Episode, State: StateMaybeFiring, DeliveredAt: at})
				merged[k] = StateMaybeFiring
			}
		}
	}
	l.JobID, l.JobMembers, l.JobOutcome, l.JobDoneAt, l.JobUnknown = nil, nil, "", time.Time{}, false
	return l, ups
}

// Prepare is the lane as EnqueueLane leaves it for plan p's job (plan #577 §3.4): a lane with
// no open lineage opens newLineage with its first key (seq 1's); the sequence moves on by one;
// the job and its members are recorded. It returns the lane and the job's key.
func Prepare(l Lane, p LanePlan, org core.OrgID, job, newLineage uuid.UUID) (Lane, [32]byte) {
	if l.Lineage == nil {
		id := newLineage
		first := MetaKey(org, id, l.IntegrationUID, 1)
		l.Lineage, l.Seq, l.FirstKey = &id, 0, first[:]
	}
	l.Seq++
	key := MetaKey(org, *l.Lineage, l.IntegrationUID, l.Seq)
	members := make([]JobMember, 0, len(p.Members))
	for _, m := range p.Members {
		members = append(members, JobMember{Kind: m.Kind, Subject: m.Subject, Episode: m.Episode, State: m.Status})
	}
	l.JobID, l.JobMembers, l.JobOutcome, l.JobDoneAt, l.JobUnknown = &job, members, "", time.Time{}, false
	return l, key
}
