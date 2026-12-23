package history

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// One alert event by its address (#792 §3.4, T16-043): its rule, its instance's opaque id and a time
// inside the run. The run is found from the rows as they are stored, and what the list says of it is said
// here by the same code. An address before the kept history never opens a later run of the instance.

const (
	// eventLogRows is the most rows of a run that its page lists.
	eventLogRows = 500
	// toldRows is how many state rows back the last message about an earlier run is looked for.
	toldRows = 200
	// dampingGap is the longest time between two runs that damping can hold together: the flapping window
	// (T16-004). After a quieter hour the first run was told as over, and the next is another alert.
	dampingGap = time.Hour
)

// foundEvent is a run found by its address, with a lister of its rule alone.
type foundEvent struct {
	l    *eventLister
	rule *store.EventRule
	key  core.InstanceKey
	run  *eventRun
	// anchor is the run's start, or a time inside it when that is past retention.
	anchor time.Time
}

// openEvent finds the event that q names, after the read check on its rule. One that isn't there is
// ErrNotFound, or EventOutOfRetention for a time before the kept history, whatever the reason.
func (rd *reader) openEvent(ctx context.Context, rc *core.RequestCtx, q core.EventLookup) (*foundEvent, error) {
	floor, err := rd.tx.HistoryFloor(ctx)
	if err != nil {
		return nil, err
	}
	f, err := rd.lookupEvent(ctx, rc, q, floor)
	if errors.Is(err, core.ErrNotFound) && floor != nil && q.At.Before(*floor) {
		return nil, &core.EventOutOfRetention{Oldest: ceilHour(*floor)}
	}
	return f, err
}

func (rd *reader) lookupEvent(ctx context.Context, rc *core.RequestCtx, q core.EventLookup, floor *time.Time) (*foundEvent, error) {
	rule, err := rd.tx.EventRuleByUID(ctx, q.RuleUID)
	if err != nil {
		return nil, err
	}
	if q.ReadCheck == nil {
		return nil, core.ErrNotFound
	}
	ok, err := q.ReadCheck(ctx, rc, []core.RuleAuthzRef{rule.Authz})
	if err != nil {
		return nil, err
	}
	if len(ok) != 1 || ok[0] != rule.ID {
		return nil, core.ErrNotFound
	}
	lh, err := parseInstanceID(rd.k, rule.ID, q.Instance)
	if err != nil {
		return nil, core.ErrNotFound
	}
	deletions, err := rd.tx.EventDeletions(ctx)
	if err != nil {
		return nil, err
	}
	l := &eventLister{rd: rd, rules: map[uuid.UUID]*store.EventRule{rule.ID: &rule}, deletions: deletions, titles: map[uuid.UUID]string{},
		names: map[store.RuleVersionRef][]string{}, floor: floor}
	f := &foundEvent{l: l, rule: &rule, key: core.InstanceKey{Rule: rule.ID, LabelsHash: lh}}
	if f.run, err = l.runAt(ctx, f.key, q.At); err != nil {
		return nil, err
	}
	if f.run == nil {
		return nil, core.ErrNotFound
	}
	f.anchor = f.run.start
	if f.anchor.IsZero() {
		f.anchor = q.At
	}
	return f, nil
}

// runAt is the run of the instance that holds the time at (whole ms), nil when none does: by the last
// state row up to it; without one, and only inside the kept history, by the state before the next row;
// and without that too by the instance's own row, when its run had begun by then.
func (l *eventLister) runAt(ctx context.Context, key core.InstanceKey, at time.Time) (*eventRun, error) {
	// A start is stored more finely than an address tells it.
	a, err := l.rd.tx.EventAt(ctx, key, at.Add(time.Millisecond-time.Microsecond))
	if err != nil {
		return nil, err
	}
	run := eventRun{EventRow: a.Row, start: a.Row.At}
	switch {
	case !a.Row.At.IsZero():
	case a.Next != nil:
		if l.floor != nil && at.Before(*l.floor) {
			return nil, nil
		}
		run.State, l.from = a.From, at
	case a.Since != nil && a.Since.UnixMilli() <= at.UnixMilli():
		run.State, run.start = a.State, *a.Since
	}
	switch run.State {
	case core.StateFiring, core.StateNoData, core.StateError:
	default:
		return nil, nil
	}
	if _, err := l.matches(&run); err != nil { // no filter: it redacts the labels and fills in the head's
		return nil, err
	}
	runs := []eventRun{run}
	if err := l.finish(ctx, runs); err != nil {
		return nil, err
	}
	run = runs[0]
	if run.end != nil && !at.Before(*run.end) && at.UnixMilli() != run.start.UnixMilli() {
		return nil, nil // over by then: its rule had been deleted
	}
	return &run, nil
}

// Event implements core.AlertHistory (#792 §3.4).
func (s *Service) Event(ctx context.Context, rc *core.RequestCtx, q core.EventLookup) (json.RawMessage, error) {
	var out json.RawMessage
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		f, err := rd.openEvent(ctx, rc, q)
		if err != nil {
			return err
		}
		events, err := f.l.events(ctx, []*eventRun{f.run})
		if err != nil {
			return err
		}
		d := eventDetailJSON{eventJSON: eventImage(events[0]), LastEvalAt: msPtr(f.rule.LastEvalAt), SeriesKey: hex.EncodeToString(f.key.LabelsHash[:])}
		if f.rule.DeletedAt == nil {
			d.HeadVersion = &f.rule.HeadVersion
			d.Stale = !f.rule.Paused && isOverdue(f.rule, s.now())
			if q.AckCheck != nil {
				if d.CanAck, err = q.AckCheck(ctx, rc, f.rule.Authz); err != nil {
					return err
				}
			}
		}
		if err := f.ruleSays(ctx, &d); err != nil {
			return err
		}
		if err := f.around(ctx, &d); err != nil {
			return err
		}
		if err := f.panels(ctx, rc, q, &d); err != nil {
			return err
		}
		out, err = encode(d)
		return err
	})
	return out, err
}

// EventRule implements core.AlertHistory (#792 §3.4).
func (s *Service) EventRule(ctx context.Context, rc *core.RequestCtx, q core.EventLookup) (core.RuleVersion, error) {
	var out core.RuleVersion
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		f, err := rd.openEvent(ctx, rc, q)
		if err != nil {
			return err
		}
		out, err = rd.tx.RuleVersion(ctx, f.rule.ID, f.run.RuleVersion)
		return err
	})
	return out, err
}

// eventSpec is what the page needs of a stored rule. It is read loosely: an old version, or one of a newer
// release, still says what it can.
type eventSpec struct {
	Condition   json.RawMessage `json:"condition"`
	For         string          `json:"for"`
	Damping     bool            `json:"damping"`
	Annotations json.RawMessage `json:"annotations"`
}

func (f *foundEvent) spec(ctx context.Context, version int64) (eventSpec, error) {
	v, err := f.l.rd.tx.RuleVersion(ctx, f.rule.ID, version)
	if err != nil {
		return eventSpec{}, err
	}
	var out eventSpec
	if err := json.Unmarshal(v.Spec, &out); err != nil {
		return eventSpec{}, fmt.Errorf("history: rule spec: %w", err)
	}
	return out, nil
}

// ruleSays fills in the condition of the version at the start, and the head's texts: a runbook link that
// was put right since is of more use than the old one.
func (f *foundEvent) ruleSays(ctx context.Context, d *eventDetailJSON) error {
	at, err := f.spec(ctx, f.run.RuleVersion)
	if err != nil {
		return err
	}
	d.Condition, d.For = at.Condition, at.For
	head := at
	if f.run.RuleVersion != f.rule.HeadVersion {
		if head, err = f.spec(ctx, f.rule.HeadVersion); err != nil {
			return err
		}
	}
	raw := map[string]string{}
	if len(head.Annotations) > 0 {
		if raw, err = decodeLabels(head.Annotations); err != nil {
			return err
		}
	}
	shown, err := redactMap(f.l.rd.pol, head.Annotations)
	if err != nil {
		return err
	}
	d.Summary, d.Description, d.RunbookURL = strPtr(shown["summary"]), strPtr(shown["description"]), strPtr(shown["runbook_url"])
	d.RunbookRedacted = shown["runbook_url"] != raw["runbook_url"]
	return nil
}

// around fills in the run's log and the instance's events beside it.
func (f *foundEvent) around(ctx context.Context, d *eventDetailJSON) error {
	tx, run := f.l.rd.tx, f.run
	b, err := tx.EventBeside(ctx, f.key, run.State, f.anchor)
	if err != nil {
		return err
	}
	if b.Next != nil {
		d.Next = &eventAtJSON{At: b.Next.UnixMilli()}
	}
	switch {
	case run.start.IsZero():
	case b.Previous != nil:
		d.Previous = &eventAtJSON{At: b.Previous.UnixMilli()}
	case b.Oldest != nil:
		// The oldest row may end a run whose start is past retention.
		before := *f.l
		prev, err := before.runAt(ctx, f.key, b.Oldest.Add(-time.Millisecond))
		if err != nil {
			return err
		}
		if prev != nil && prev.end != nil {
			e, err := before.event(prev)
			if err != nil {
				return err
			}
			d.Previous = &eventAtJSON{At: e.At.UnixMilli()}
		}
	}
	log := store.EventLogFilter{Key: f.key, From: run.start, End: run.end, SinceFrom: run.start, SinceTo: run.start, Limit: eventLogRows + 1}
	if run.start.IsZero() {
		log.From, log.SinceFrom, log.SinceTo = time.UnixMicro(0), time.UnixMicro(0), f.anchor
	} else if b.Before != nil && b.BeforeState == core.StatePending {
		log.From = *b.Before
	}
	rows, err := tx.EventLog(ctx, log)
	if err != nil {
		return err
	}
	d.LogTruncated = len(rows) > eventLogRows
	d.Log = make([]transitionJSON, 0, min(len(rows), eventLogRows))
	for _, r := range rows[:min(len(rows), eventLogRows)] {
		labels, err := redactMap(f.l.rd.pol, r.Labels)
		if err != nil {
			return err
		}
		d.Log = append(d.Log, transitionImage(f.l.rd.transition(f.rule.ID, r, labels)))
	}
	return nil
}

// panels fills in the linked panels, of the boards that the caller may read.
func (f *foundEvent) panels(ctx context.Context, rc *core.RequestCtx, q core.EventLookup, d *eventDetailJSON) error {
	d.Panels = []eventPanelJSON{}
	if q.BoardCheck == nil {
		return nil
	}
	rows, err := f.l.rd.tx.EventPanels(ctx, f.rule.ID)
	if err != nil {
		return err
	}
	readable := map[string]bool{}
	for _, p := range rows {
		ok, asked := readable[p.BoardUID]
		if !asked {
			if ok, err = q.BoardCheck(ctx, rc, p.BoardUID); err != nil {
				return err
			}
			readable[p.BoardUID] = ok
		}
		if ok {
			d.Panels = append(d.Panels, eventPanelJSON{Board: eventBoardJSON{UID: p.BoardUID, Title: p.BoardTitle},
				Panel: eventPanelIDJSON{ID: p.PanelID, Title: p.PanelTitle}})
		}
	}
	return nil
}

// eventNotifications is a page of the messages of one event (#792 §3.4): those that carried it, also when
// the alert as people were told of it began in an earlier run.
func (s *Service) eventNotifications(ctx context.Context, rc *core.RequestCtx, q core.HistoryQuery) (core.NotificationPage, error) {
	filter := filterHash("notifications", q.RuleUID, q.Instance, "event", strconv.FormatInt(q.Event.UnixMilli(), 10))
	limit := max(q.Limit, 1)
	var out core.NotificationPage
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		out = core.NotificationPage{}
		f, err := rd.openEvent(ctx, rc, core.EventLookup{RuleUID: q.RuleUID, Instance: q.Instance, At: *q.Event, ReadCheck: q.ReadCheck})
		if err != nil {
			return err
		}
		b, err := rd.tx.EventBeside(ctx, f.key, f.run.State, f.anchor)
		if err != nil {
			return err
		}
		spec, err := f.spec(ctx, f.run.RuleVersion)
		if err != nil {
			return err
		}
		// A message names its alert's start in whole ms.
		start := time.UnixMicro(0)
		if !f.run.start.IsZero() {
			start = f.run.start.Truncate(time.Millisecond)
		}
		nf := store.EventNotificationFilter{Key: f.key, State: f.run.State, Start: start, End: f.run.end, Next: b.NextSame, Damping: spec.Damping,
			Before: store.NotificationPos{At: far, LabelsHash: []byte{}, StartsAt: far}, Limit: limit + 1}
		if q.Cursor != "" {
			c, err := openCursor(rd.k, q.Cursor, routeNotifications, filter, nil, nil)
			if err != nil || len(c.pos) != 40 {
				return core.ErrCursorInvalid
			}
			nf.Before = notificationPos(c.pos)
		}
		rows, err := rd.tx.EventNotifications(ctx, nf)
		if err != nil {
			return err
		}
		title, err := f.l.title(f.rule)
		if err != nil {
			return err
		}
		out.Rule = core.RuleRef{UID: f.rule.UID, Title: title, Paused: f.rule.Paused, Deleted: f.rule.DeletedAt != nil}
		out.Authz = f.rule.Authz
		more := len(rows) > limit
		rows = rows[:min(len(rows), limit)]
		skipped, err := rd.skipped(ctx, rows)
		if err != nil {
			return err
		}
		told := false
		var page budget
		for i, r := range rows {
			it, err := rd.notification(f.rule.ID, r)
			if err != nil {
				return err
			}
			it.Skipped = skipped[r.Job]
			enc, err := encodeNotification(it)
			if err != nil {
				return err
			}
			if !page.add(enc) {
				more, rows = true, rows[:i]
				break
			}
			told = told || r.SentAs == "firing"
		}
		out.Items = page.items
		if q.Cursor == "" && !more && !told && !f.run.start.IsZero() {
			if out.ToldBefore, err = f.toldBefore(ctx, spec.Damping); err != nil {
				return err
			}
		}
		var c cursor
		if more {
			c = cursor{route: routeNotifications, filter: filter, pos: notificationPlace(rows[len(rows)-1].NotificationPos)}
		}
		out.Page, err = next(rd.k, more, c)
		return err
	})
	return out, err
}

// skipped is why the expired jobs among rows were never sent, by job, from the decision that ended each.
func (rd *reader) skipped(ctx context.Context, rows []store.NotificationRecord) (map[uuid.UUID]string, error) {
	var jobs []uuid.UUID
	var finished []time.Time
	for _, r := range rows {
		if r.Outcome == "expired" && r.FinishedAt != nil {
			jobs, finished = append(jobs, r.Job), append(finished, *r.FinishedAt)
		}
	}
	texts, err := rd.tx.JobDecisions(ctx, jobs, finished)
	if err != nil {
		return nil, err
	}
	out := make(map[uuid.UUID]string, len(texts))
	for job, text := range texts {
		out[job] = notify.Skipped("superseded", text)
	}
	return out, nil
}

// toldBefore is the last delivered message about an earlier run that this one goes on from, although it is
// an event of its own: only pauses of the rule lie between them, or, with damping, no quiet hour.
func (f *foundEvent) toldBefore(ctx context.Context, damping bool) (*core.ToldBefore, error) {
	tx := f.l.rd.tx
	rows, err := tx.StatesBefore(ctx, f.key, f.run.start, toldRows)
	if err != nil {
		return nil, err
	}
	look := func(cause string, starts []time.Time) (*core.ToldBefore, error) {
		if len(starts) == 0 {
			return nil, nil
		}
		m, ok, err := tx.LastTold(ctx, f.key, f.run.State, starts[len(starts)-1].Truncate(time.Millisecond), f.run.start)
		if err != nil || !ok {
			return nil, err
		}
		// The run it was sent in: the newest begun by then.
		at := starts[len(starts)-1]
		for _, s := range starts {
			if !s.After(m.At) {
				at = s
				break
			}
		}
		return &core.ToldBefore{At: m.Delivered, StartsAt: m.StartsAt, Cause: cause, Event: at}, nil
	}
	var paused []time.Time
	for i := 0; i+1 < len(rows) && rows[i].To == core.StatePaused && rows[i+1].To == f.run.State; i += 2 {
		paused = append(paused, rows[i+1].At)
	}
	if out, err := look(core.ToldPause, paused); out != nil || err != nil || !damping {
		return out, err
	}
	var damped []time.Time
	resumed := f.run.start // when the run after the row began, going back
	for i, r := range rows {
		if r.To != f.run.State {
			continue
		}
		over := resumed
		if i > 0 {
			over = rows[i-1].At
		}
		if resumed.Sub(over) > dampingGap {
			break
		}
		damped, resumed = append(damped, r.At), r.At
	}
	return look(core.ToldDamping, damped)
}
