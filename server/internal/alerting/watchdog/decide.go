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

// DecideLane decides whether lane l sends a notification at now (plan #577 §4.2), from the
// organisation's alert rows and what the lane's receiver holds. It is pure.
//
// A lane with an outstanding job, or retired, sends nothing. A pending change (a firing row the
// receiver does not hold firing, or a resolved row it does) sends at once while the lineage has no
// successful delivery, else from last_sent_at + Window; with no change and something held firing
// it repeats from last_sent_at + Repeat. A notification carries the full state: the firing rows
// and the resolved rows held firing, the undelivered first then the oldest delivered, at most
// MaxAlerts.
func DecideLane(l Lane, rows []Row, sent []Sent, now time.Time) LanePlan {
	if l.Retired || l.Outstanding() {
		return LanePlan{}
	}
	held := make(map[Key]Sent, len(sent))
	heldFiring := false
	for _, s := range sent {
		held[s.Key] = s
		heldFiring = heldFiring || s.State == StateFiring
	}
	var members []Member
	pending, active := false, false
	for _, r := range rows {
		if isSelf(l, r.Key) {
			continue
		}
		s, ok := held[r.Key]
		switch {
		case r.State == StateFiring:
			active = true
			members = append(members, Member{Key: r.Key, Status: StateFiring, Since: r.Since, Detail: r.Detail})
			pending = pending || !ok || s.State != StateFiring
		case ok && s.State == StateFiring:
			members = append(members, Member{Key: r.Key, Status: StateResolved, Since: r.Since, ResolvedAt: r.ResolvedAt, Detail: r.Detail})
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
	// The undelivered first (no sent row), then the oldest delivered; then subject and kind.
	slices.SortStableFunc(members, func(a, b Member) int {
		sa, oka := held[a.Key]
		sb, okb := held[b.Key]
		switch {
		case !oka && okb:
			return -1
		case oka && !okb:
			return 1
		case oka && okb && !sa.DeliveredAt.Equal(sb.DeliveredAt):
			return sa.DeliveredAt.Compare(sb.DeliveredAt)
		}
		return cmp.Or(strings.Compare(a.Subject, b.Subject), strings.Compare(string(a.Kind), string(b.Kind)))
	})
	p := LanePlan{Send: true}
	if len(members) > MaxAlerts {
		p.Left = len(members) - MaxAlerts
		members = members[:MaxAlerts]
	}
	p.Members = members
	// Active after delivery: a firing row (sent or not), or a firing hold this job does not resolve.
	resolvedHere := map[Key]bool{}
	newFiring, someResolved := false, false
	for _, m := range members {
		if m.Status == StateResolved {
			resolvedHere[m.Key] = true
			someResolved = true
		} else if s, ok := held[m.Key]; !ok || s.State != StateFiring {
			newFiring = true
		}
	}
	for _, s := range sent {
		if s.State == StateFiring && !resolvedHere[s.Key] && !isSelf(l, s.Key) {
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
// lineage (lineage, first key and last delivery cleared, seq 0) when nothing is held firing after
// it; a failed or expired one leaves the members pending. It returns the lane with the job cleared
// and the sent rows to write. A lane with no settled outcome is returned unchanged.
func Settle(l Lane, sent []Sent) (Lane, []Sent) {
	if !l.Outstanding() || l.JobOutcome == "" {
		return l, nil
	}
	var ups []Sent
	if l.JobOutcome == "delivered" {
		at := l.JobDoneAt
		merged := make(map[Key]string, len(sent)+len(l.JobMembers))
		for _, s := range sent {
			merged[s.Key] = s.State
		}
		for _, m := range l.JobMembers {
			k := Key{m.Kind, m.Subject}
			ups = append(ups, Sent{Key: k, State: m.State, DeliveredAt: at})
			merged[k] = m.State
		}
		l.LastSentAt = &at
		firing := false
		for _, st := range merged {
			firing = firing || st == StateFiring
		}
		if !firing {
			l.Lineage, l.FirstKey, l.LastSentAt, l.Seq = nil, nil, nil, 0
		}
	}
	l.JobID, l.JobMembers, l.JobOutcome, l.JobDoneAt = nil, nil, "", time.Time{}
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
		members = append(members, JobMember{Kind: m.Kind, Subject: m.Subject, State: m.Status})
	}
	l.JobID, l.JobMembers, l.JobOutcome, l.JobDoneAt = &job, members, "", time.Time{}
	return l, key
}
