package history

import (
	"bytes"
	"context"
	"encoding/hex"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The alert event list (#792, T16-043). An event is one run of one instance in firing, nodata or
// error, read from the transitions as stored: the state row that began it, up to the instance's next
// state row or a deletion of its rule, whichever is first. The list has two parts: the runs that
// began in the range, newest first, read from the starts in batches; then the runs that contain the
// range's start. The severity, label, text and most state filters are checked here, after
// redaction, under a budget: a page that used it up says how far it looked and goes on from there.

const (
	// eventRows and eventTime are what one page may look at: past either it ends with SearchedTo. The
	// time leaves room for the read under way, so that the answer is out within a second.
	eventRows = 5000
	eventTime = 800 * time.Millisecond
	// eventBatch is the starts one statement reads at most.
	eventBatch = 500
	// eventsBefore is the most runs begun before the range that are listed.
	eventsBefore = 2000
	// eventGaps is the most gaps a page names.
	eventGaps = 20
	// staleAfter is the least time without an evaluation after which a rule is overdue (T16-043: the
	// larger of it and three of the rule's intervals).
	staleAfter = 3 * time.Minute
	// mergeRows are the starts read per rule at first when the rules are merged; a rule whose rows are
	// used up is read again, four times as many.
	mergeRows = 2
)

// The parts of the list, as the cursor names them.
const (
	partStarts byte = 1 // the runs begun in the range
	partBefore byte = 2 // the runs that contain its start
	partLive   byte = 3 // the alerts that fire now (the state firing alone)
)

// eventRun is a run on its way to the page: its start (zero: past retention), its place in its part,
// and, once read, its end.
type eventRun struct {
	store.EventRow
	start time.Time
	place []byte
	// end is nil while it runs; the flags are the instance's at the end, or now.
	end     *time.Time
	endedBy string
	flags   int16
	inst    *store.InstanceRecord // its own row, when that is still in this run
	labels  map[string]string     // redacted
}

// eventLister is one page being made.
type eventLister struct {
	rd    *reader
	q     core.EventQuery
	rules map[uuid.UUID]*store.EventRule
	// sub is the rules read: those the caller may read, and of q.Rules when given.
	sub       store.RuleSubset
	deletions map[uuid.UUID][]store.RuleDeletion
	titles    map[uuid.UUID]string
	names     map[store.RuleVersionRef][]string
	// from is the later of the range's start and the oldest visible time, as the first page saw them;
	// floor is the oldest visible time now.
	from, to time.Time
	floor    *time.Time
	text     string
	started  time.Time
	seen     int
	limit    int
	page     budget
	last     []byte // the place of the last run that is in the page or was dropped
	full     bool
}

// Events implements core.AlertHistory (#792 §3.2, §3.3).
func (s *Service) Events(ctx context.Context, rc *core.RequestCtx, q core.EventQuery) (core.EventPage, error) {
	filter := eventFilter(q)
	var out core.EventPage
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		out = core.EventPage{}
		l := &eventLister{rd: rd, q: q, text: strings.ToLower(q.Text), started: time.Now(), limit: max(q.Limit, 1), titles: map[uuid.UUID]string{},
			names: map[store.RuleVersionRef][]string{}}
		readable, sub, err := l.readRules(ctx, rc)
		if err != nil {
			return err
		}
		floor, err := rd.tx.HistoryFloor(ctx)
		if err != nil {
			return err
		}
		l.floor = floor
		now := s.now().UTC()
		part, place := partStarts, []byte(nil)
		if len(q.States) == 1 && q.States[0] == core.EventFiring {
			part = partLive
		}
		if q.Cursor == "" {
			l.from, l.to = q.From, now
			if q.To != nil {
				l.to = *q.To
			}
			if floor != nil && floor.After(l.from) {
				l.from = *floor
			}
			if out.Head, err = l.head(ctx, sub, readable, floor, now); err != nil {
				return err
			}
		} else {
			c, err := openCursor(rd.k, q.Cursor, routeEvents, filter, &q.From, q.To)
			if err != nil || len(c.pos) < 9 {
				return core.ErrCursorInvalid
			}
			l.to, part, l.from, place = c.to, c.pos[0], fromMicro(c.pos[1:9]), c.pos[9:]
			if want := map[byte]int{partStarts: 24, partBefore: 32, partLive: 32}[part]; len(place) != want && (part != partBefore || len(place) != 0) {
				return core.ErrCursorInvalid
			}
		}
		more, err := l.list(ctx, &part, place, &out)
		if err != nil {
			return err
		}
		out.Items = l.page.items
		if !more {
			out.Page = core.Page{CursorTag: "end"}
			return nil
		}
		pos := append(append([]byte{part}, micro(l.from)...), l.last...)
		text, err := sealCursor(rd.k, cursor{route: routeEvents, filter: filter, from: q.From, to: l.to, pos: pos})
		// The tag leaves out the end of an open range, which moves with every request, and the floor.
		out.Page = core.Page{NextCursor: text, CursorTag: hex.EncodeToString(append([]byte{part}, l.last...))}
		return err
	})
	return out, err
}

// eventFilter binds a cursor to the question.
func eventFilter(q core.EventQuery) [32]byte {
	sorted := func(xs []string) string {
		xs = slices.Clone(xs)
		slices.Sort(xs)
		return strings.Join(xs, ",")
	}
	parts := []string{"events", sorted(q.States), sorted(q.Severities), sorted(q.Rules), q.Text, q.Fingerprint}
	for _, m := range q.Labels {
		op := "="
		if m.Negate {
			op = "!="
		}
		parts = append(parts, m.Name+op+m.Value)
	}
	return filterHash(parts...)
}

// readRules reads every rule and keeps those the caller may read, before any other read (T16-036); it
// returns them, also as a subset for the statements, and sets the subset the page reads.
func (l *eventLister) readRules(ctx context.Context, rc *core.RequestCtx) (readable []uuid.UUID, sub store.RuleSubset, err error) {
	rows, err := l.rd.tx.EventRules(ctx)
	if err != nil {
		return nil, sub, err
	}
	l.rules = make(map[uuid.UUID]*store.EventRule, len(rows))
	if l.q.ReadCheck != nil && len(rows) > 0 {
		refs := make([]core.RuleAuthzRef, len(rows))
		for i, r := range rows {
			refs[i] = r.Authz
		}
		ok, err := l.q.ReadCheck(ctx, rc, refs)
		if err != nil {
			return nil, sub, err
		}
		allowed := make(map[uuid.UUID]bool, len(ok))
		for _, id := range ok {
			allowed[id] = true
		}
		for i := range rows {
			if allowed[rows[i].ID] {
				l.rules[rows[i].ID] = &rows[i]
				readable = append(readable, rows[i].ID)
			}
		}
	}
	all := len(rows) > 0 && len(readable) == len(rows)
	sub = store.RuleSubset{All: all, IDs: readable}
	if all {
		sub.IDs = nil // named by no statement
	}
	l.sub = sub
	if len(l.q.Rules) > 0 {
		l.sub = store.RuleSubset{IDs: []uuid.UUID{}}
		for _, id := range readable {
			if slices.Contains(l.q.Rules, l.rules[id].UID) {
				l.sub.IDs = append(l.sub.IDs, id)
			}
		}
	}
	l.deletions, err = l.rd.tx.EventDeletions(ctx)
	return readable, sub, err
}

// head is what the first page says beside its events, whatever its filters (§3.3).
func (l *eventLister) head(ctx context.Context, sub store.RuleSubset, readable []uuid.UUID, floor *time.Time, now time.Time) (*core.EventHead, error) {
	h := &core.EventHead{}
	var err error
	if len(readable) > 0 {
		if h.FiringNow, err = l.rd.tx.EventsFiringNow(ctx, sub); err != nil {
			return nil, err
		}
	}
	if floor != nil && floor.After(l.q.From) {
		// Whole hours: the floor moves with every read, and the history is whole from the next one on.
		at := ceilHour(*floor)
		h.HistoryFrom = &at
	}
	running, overdue := 0, 0
	asked := func(id uuid.UUID) bool { return l.sub.All || slices.Contains(l.sub.IDs, id) }
	var newest time.Time
	for _, id := range readable {
		r := l.rules[id]
		if r.Paused || r.DeletedAt != nil {
			continue
		}
		running++
		last := lastEval(r)
		if last.After(newest) {
			newest = last
		}
		if isOverdue(r, now) {
			overdue++
			if last.Before(l.to) && asked(id) {
				h.Overdue++
			}
		}
	}
	if running == 0 {
		h.NoRules = true
		return h, nil
	}
	if overdue == running && newest.Before(l.to) {
		h.StaleSince = &newest
	}
	// The hour under way has no row until its first tick: staleSince is about it.
	current := now.Truncate(time.Hour)
	since, err := l.rd.tx.EventCoverage(ctx)
	if err != nil {
		return nil, err
	}
	if since == nil {
		since = &current
	}
	if since.After(l.q.From) {
		h.GapsKnownFrom = since
	}
	lo, hi := l.from.Truncate(time.Hour), current
	if since.After(lo) {
		lo = since.Truncate(time.Hour)
	}
	if end := ceilHour(l.to); end.Before(hi) {
		hi = end
	}
	if h.Gaps, err = l.rd.tx.EvalGaps(ctx, lo, hi, eventGaps+1); err != nil {
		return nil, err
	}
	if len(h.Gaps) > eventGaps {
		// Older gaps are not listed: nothing is claimed about the time before the oldest one known.
		at := h.Gaps[eventGaps].To
		h.Gaps, h.GapsKnownFrom = h.Gaps[:eventGaps], &at
	}
	return h, nil
}

// lastEval is a rule's last evaluation, or its creation when it has had none.
func lastEval(r *store.EventRule) time.Time {
	if r.LastEvalAt != nil {
		return *r.LastEvalAt
	}
	return r.CreatedAt
}

// isOverdue reports whether a rule that should run was last evaluated too long ago. A resumed rule is due
// from its resume on.
func isOverdue(r *store.EventRule, now time.Time) bool {
	since := lastEval(r)
	if r.ResumedAt != nil && r.ResumedAt.After(since) {
		since = *r.ResumedAt
	}
	return now.Sub(since) > max(staleAfter, 3*time.Duration(rulespec.DurationSeconds(r.Interval))*time.Second)
}

func ceilHour(t time.Time) time.Time {
	if h := t.Truncate(time.Hour); !h.Equal(t) {
		return h.Add(time.Hour)
	}
	return t
}

// list fills the page from the part and place given; it reports whether there is more, with part and
// l.last where the next page goes on.
func (l *eventLister) list(ctx context.Context, part *byte, place []byte, out *core.EventPage) (bool, error) {
	if !l.sub.All && len(l.sub.IDs) == 0 {
		return false, nil
	}
	l.last = place
	if *part != partBefore {
		var next func(ctx context.Context, want int) ([]eventRun, bool, error)
		switch {
		case *part == partLive:
			next = l.liveBatches(place)
		case l.sub.All:
			next = l.startBatches(place)
		default:
			next = l.mergedStarts(place)
		}
		for {
			want := eventBatch
			if !l.filtered() {
				want = l.limit - len(l.page.items) + 1
			}
			batch, end, err := next(ctx, min(want, eventBatch, eventRows-l.seen))
			if err != nil {
				return false, err
			}
			l.seen += len(batch)
			stopped, err := l.take(ctx, batch)
			if err != nil {
				return false, err
			}
			if stopped || (l.full && !end) {
				return true, nil
			}
			if end {
				break
			}
			if l.seen >= eventRows || time.Since(l.started) > eventTime {
				at := batch[len(batch)-1].start
				out.SearchedTo = &at
				return true, nil
			}
		}
		if *part == partLive {
			return false, nil
		}
		*part, l.last = partBefore, nil
	}
	return l.before(ctx, out)
}

// filtered reports whether rows are dropped after they are read.
func (l *eventLister) filtered() bool {
	live := len(l.q.States) == 1 && l.q.States[0] == core.EventFiring // read as such, not filtered
	return (l.q.States != nil && !live) || l.q.Severities != nil || len(l.q.Labels) > 0 || l.text != "" ||
		l.q.Fingerprint != ""
}

func startPlace(at time.Time, id uuid.UUID) []byte { return append(micro(at), id[:]...) }

// keyPlace orders by (time, rule, labels hash).
func keyPlace(at time.Time, k core.InstanceKey) []byte {
	return append(append(micro(at), k.Rule[:]...), k.LabelsHash[:]...)
}

// far is a position after every row.
var far = time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)

// startBatches reads the starts of every rule from the place on.
func (l *eventLister) startBatches(place []byte) func(context.Context, int) ([]eventRun, bool, error) {
	pos := store.EventPos{At: far}
	if place != nil {
		pos = store.EventPos{At: fromMicro(place[:8]), ID: uuid.UUID(place[8:24])}
	}
	return func(ctx context.Context, want int) ([]eventRun, bool, error) {
		rows, err := l.rd.tx.EventStarts(ctx, l.from, l.to, pos, want)
		if err != nil || len(rows) == 0 {
			return nil, true, err
		}
		out := make([]eventRun, len(rows))
		for i, r := range rows {
			out[i] = eventRun{EventRow: r, start: r.At, place: startPlace(r.At, r.ID)}
		}
		pos = store.EventPos{At: rows[len(rows)-1].At, ID: rows[len(rows)-1].ID}
		return out, len(rows) < want, nil
	}
}

// ruleQueue is one rule's starts read and not yet given out.
type ruleQueue struct {
	rows []store.EventRow
	pos  store.EventPos
	done bool // no row after pos
	size int
}

// mergedStarts gives out the starts of a subset of the rules in the order startBatches would, reading
// each rule by itself, so that a rule outside the subset costs and tells nothing.
func (l *eventLister) mergedStarts(place []byte) func(context.Context, int) ([]eventRun, bool, error) {
	pos := store.EventPos{At: far}
	if place != nil {
		pos = store.EventPos{At: fromMicro(place[:8]), ID: uuid.UUID(place[8:24])}
	}
	queues := make(map[uuid.UUID]*ruleQueue, len(l.sub.IDs))
	size := mergeRows
	if len(l.sub.IDs) <= 100 {
		size = min(eventBatch, 2*l.limit)
	}
	for _, id := range l.sub.IDs {
		queues[id] = &ruleQueue{pos: pos, size: size}
	}
	fill := func(ctx context.Context) error {
		if !slices.ContainsFunc(l.sub.IDs, func(id uuid.UUID) bool { return len(queues[id].rows) == 0 && !queues[id].done }) {
			return nil
		}
		// The empty queues and those that soon will be, by the size of their next read: one statement
		// for many rules, not one for each.
		bySize := map[int][]uuid.UUID{}
		for _, id := range l.sub.IDs {
			if q := queues[id]; len(q.rows) <= 1 && !q.done {
				bySize[q.size] = append(bySize[q.size], id)
			}
		}
		for size, ids := range bySize {
			before := make([]store.EventPos, len(ids))
			for i, id := range ids {
				before[i] = queues[id].pos
			}
			rows, err := l.rd.tx.RuleEventStarts(ctx, ids, before, l.from, l.to, size)
			if err != nil {
				return err
			}
			got := make(map[uuid.UUID]int, len(ids))
			for _, r := range rows {
				q := queues[r.Key.Rule]
				got[r.Key.Rule]++
				q.rows, q.pos = append(q.rows, r), store.EventPos{At: r.At, ID: r.ID}
			}
			for _, id := range ids {
				q := queues[id]
				q.done, q.size = got[id] < size, min(eventBatch, 4*size)
			}
		}
		return nil
	}
	return func(ctx context.Context, want int) ([]eventRun, bool, error) {
		out := make([]eventRun, 0, want)
		for len(out) < want {
			if err := fill(ctx); err != nil {
				return nil, false, err
			}
			var best *ruleQueue
			for _, q := range queues {
				if len(q.rows) > 0 && (best == nil || q.rows[0].At.After(best.rows[0].At) ||
					q.rows[0].At.Equal(best.rows[0].At) && bytes.Compare(q.rows[0].ID[:], best.rows[0].ID[:]) > 0) {
					best = q
				}
			}
			if best == nil {
				return out, true, nil
			}
			r := best.rows[0]
			best.rows = best.rows[1:]
			out = append(out, eventRun{EventRow: r, start: r.At, place: startPlace(r.At, r.ID)})
			if time.Since(l.started) > eventTime {
				break
			}
		}
		return out, false, nil
	}
}

// liveBatches reads the alerts that fire now from the place on.
func (l *eventLister) liveBatches(place []byte) func(context.Context, int) ([]eventRun, bool, error) {
	pos := store.LivePos{Since: far}
	if place != nil {
		pos = store.LivePos{Since: fromMicro(place[:8]), Key: core.InstanceKey{Rule: uuid.UUID(place[8:24]), LabelsHash: [8]byte(place[24:32])}}
	}
	return func(ctx context.Context, want int) ([]eventRun, bool, error) {
		rows, err := l.rd.tx.EventsLive(ctx, l.sub, l.to, pos, want)
		if err != nil || len(rows) == 0 {
			return nil, true, err
		}
		out := make([]eventRun, len(rows))
		for i, r := range rows {
			out[i] = eventRun{EventRow: r, start: *r.Since, place: keyPlace(*r.Since, r.Key)}
		}
		last := rows[len(rows)-1]
		pos = store.LivePos{Since: *last.Since, Key: last.Key}
		return out, len(rows) < want, nil
	}
}

// before lists the runs that contain the range's start (l.from), newest start first, those whose
// start is past retention last. The part is read whole for every page of it.
func (l *eventLister) before(ctx context.Context, out *core.EventPage) (bool, error) {
	rows, capped, err := l.rd.tx.EventsRunningAt(ctx, l.sub, l.from, eventsBefore)
	if err != nil {
		return false, err
	}
	var runs []eventRun
	for _, r := range rows {
		run := eventRun{EventRow: r}
		switch {
		case !r.At.IsZero():
			run.start = r.At
		case r.Since != nil:
			run.start = *r.Since
		case !l.from.Before(l.to):
			continue // the range ended before the kept history: nothing shows that they meet
		}
		if !run.start.IsZero() && !run.start.Before(l.to) {
			continue
		}
		// No start sorts below every start.
		at := time.UnixMicro(0)
		if !run.start.IsZero() {
			at = run.start
		}
		run.place = keyPlace(at, r.Key)
		if len(l.last) == 0 || bytes.Compare(run.place, l.last) < 0 {
			runs = append(runs, run)
		}
	}
	slices.SortFunc(runs, func(a, b eventRun) int { return bytes.Compare(b.place, a.place) })
	stopped, err := l.take(ctx, runs)
	if err != nil {
		return false, err
	}
	if stopped {
		return true, nil
	}
	out.BeforeCapped = capped
	return false, nil
}

// take filters runs, in their order, and puts those that match in the page until it is full. It
// reports whether it stopped before the last of them.
func (l *eventLister) take(ctx context.Context, runs []eventRun) (bool, error) {
	var kept []eventRun
	for i := range runs {
		ok, err := l.matches(&runs[i])
		if err != nil {
			return false, err
		}
		if ok {
			kept = append(kept, runs[i])
		}
	}
	for len(kept) > 0 {
		if l.full {
			return true, nil
		}
		// A chunk is what still fits, or more when the end decides what matches.
		chunk := kept[:min(len(kept), max(l.limit-len(l.page.items), 50))]
		kept = kept[len(chunk):]
		if err := l.finish(ctx, chunk); err != nil {
			return false, err
		}
		var show []*eventRun
		for i := range chunk {
			// A run over by the range's start is not in the range (a restore's row can come long after
			// the deletion that ended it).
			if r := &chunk[i]; l.inState(r) && (r.end == nil || r.end.After(l.from) || !r.start.Before(l.from)) {
				show = append(show, r)
			}
		}
		cut := len(show) > l.limit-len(l.page.items)
		show = show[:min(len(show), l.limit-len(l.page.items))]
		stopped, err := l.show(ctx, show)
		if err != nil || stopped {
			return stopped, err
		}
		l.full = len(l.page.items) >= l.limit
		if cut {
			return true, nil
		}
	}
	if len(runs) > 0 {
		l.last = runs[len(runs)-1].place
	}
	return false, nil
}

// matches checks what the start alone decides, the cheap filters first, and redacts the labels.
func (l *eventLister) matches(r *eventRun) (bool, error) {
	if r.State != core.StateFiring && l.q.States != nil && !slices.Contains(l.q.States, r.State) {
		return false, nil
	}
	if r.State == core.StateFiring && l.q.States != nil && !slices.ContainsFunc(l.q.States, func(s string) bool {
		return s == core.EventFiring || s == core.EventResolved || s == core.EventInterrupted
	}) {
		return false, nil
	}
	rule, ok := l.rules[r.Key.Rule]
	if !ok {
		return false, nil
	}
	if r.Severity == "" {
		r.Severity = rule.Severity
	}
	if r.RuleVersion == 0 {
		r.RuleVersion = rule.HeadVersion
	}
	if l.q.Severities != nil && !slices.Contains(l.q.Severities, r.Severity) {
		return false, nil
	}
	if fp := l.q.Fingerprint; fp != "" && fp != hex.EncodeToString(r.Key.LabelsHash[:]) && fp != policy.Fingerprint(r.Key.Rule, r.Key.LabelsHash) {
		return false, nil
	}
	var err error
	if r.labels, err = redactMap(l.rd.pol, r.Labels); err != nil {
		return false, err
	}
	r.Labels = nil // the raw labels are dropped as the scan goes
	if !matches(r.labels, l.q.Labels) {
		return false, nil
	}
	if l.text == "" {
		return true, nil
	}
	title, err := l.title(rule)
	if err != nil {
		return false, err
	}
	if strings.Contains(strings.ToLower(title), l.text) {
		return true, nil
	}
	for _, v := range r.labels {
		if strings.Contains(strings.ToLower(v), l.text) {
			return true, nil
		}
	}
	return false, nil
}

func (l *eventLister) title(r *store.EventRule) (string, error) {
	if t, ok := l.titles[r.ID]; ok {
		return t, nil
	}
	t, err := redactText(l.rd.pol, r.Title)
	if err != nil {
		return "", err
	}
	l.titles[r.ID] = t
	return t, nil
}

// finish reads what ended each run: its next state row or a deletion of its rule, the earlier; and,
// without such a row, the instance's own row.
func (l *eventLister) finish(ctx context.Context, runs []eventRun) error {
	keys, after := make([]core.InstanceKey, len(runs)), make([]time.Time, len(runs))
	for i, r := range runs {
		keys[i], after[i] = r.Key, l.from
		if !r.start.IsZero() {
			after[i] = r.start
		}
	}
	ends, err := l.rd.tx.EventEnds(ctx, keys, after)
	if err != nil {
		return err
	}
	var open []core.InstanceKey
	for i := range runs {
		if e, ok := ends[i]; ok {
			runs[i].end, runs[i].endedBy, runs[i].flags = &e.At, e.To, e.FlagsBefore
		} else {
			open = append(open, runs[i].Key)
		}
	}
	if len(open) > 0 {
		insts, err := l.rd.tx.EventInstances(ctx, open)
		if err != nil {
			return err
		}
		for i := range runs {
			r := &runs[i]
			if inst, ok := insts[r.Key]; ok && r.end == nil && inst.State == r.State && inst.StateSince.Equal(after[i]) {
				r.inst, r.flags = &inst, inst.Flags
			}
		}
	}
	for i := range runs {
		l.cut(&runs[i], after[i])
	}
	return nil
}

// cut ends a run at the first deletion of its rule after its start (at the start itself for one that
// a tick under way began on a rule already deleted).
func (l *eventLister) cut(r *eventRun, start time.Time) {
	end := func(at time.Time) {
		if at.Before(start) {
			at = start
		}
		if r.end == nil || at.Before(*r.end) {
			r.end, r.endedBy = &at, core.EndRuleDeleted
		}
	}
	for _, d := range l.deletions[r.Key.Rule] {
		if d.RestoredAt.After(start) {
			end(d.DeletedAt)
		}
	}
	if d := l.rules[r.Key.Rule].DeletedAt; d != nil {
		end(*d)
	}
}

// inState checks the state filter on a run whose end is known.
func (l *eventLister) inState(r *eventRun) bool {
	if l.q.States == nil || r.State != core.StateFiring {
		return true // matches has checked nodata and error
	}
	switch {
	case r.end == nil:
		return slices.Contains(l.q.States, core.EventFiring)
	case r.endedBy == core.StateResolved: // not normal: its data was gone (T16-003)
		return slices.Contains(l.q.States, core.EventResolved)
	}
	return slices.Contains(l.q.States, core.EventInterrupted)
}

// show puts the runs in the page; it stops before the one that would take it over its byte budget.
func (l *eventLister) show(ctx context.Context, runs []*eventRun) (bool, error) {
	events, err := l.events(ctx, runs)
	if err != nil {
		return false, err
	}
	for i, e := range events {
		b, err := encodeEvent(e)
		if err != nil {
			return false, err
		}
		if !l.page.add(b) {
			return true, nil
		}
		l.last = runs[i].place
	}
	return false, nil
}

// events is the API's image of the runs, with their acks and without their rules' own labels.
func (l *eventLister) events(ctx context.Context, runs []*eventRun) ([]core.AlertEvent, error) {
	if len(runs) == 0 {
		return nil, nil
	}
	keys := make([]core.InstanceKey, len(runs))
	from, to := make([]time.Time, len(runs)), make([]time.Time, len(runs))
	var refs []store.RuleVersionRef
	for i, r := range runs {
		keys[i], from[i], to[i] = r.Key, r.start, r.start
		if r.start.IsZero() {
			from[i], to[i] = time.UnixMicro(0), l.from
		}
		ref := store.RuleVersionRef{Rule: r.Key.Rule, Version: r.RuleVersion}
		if _, ok := l.names[ref]; !ok {
			l.names[ref] = nil
			refs = append(refs, ref)
		}
	}
	if len(refs) > 0 {
		names, err := l.rd.tx.EventRuleLabels(ctx, refs)
		if err != nil {
			return nil, err
		}
		for ref, n := range names {
			l.names[ref] = n
		}
	}
	acks, err := l.rd.tx.EventAcks(ctx, keys, from, to)
	if err != nil {
		return nil, err
	}
	out := make([]core.AlertEvent, 0, len(runs))
	for i, r := range runs {
		e, err := l.event(r)
		if err != nil {
			return nil, err
		}
		if r.inst != nil {
			if alertcore.EffectiveAck(r.inst.State, r.inst.Flags, r.inst.AckedEpisode, r.inst.Episode) {
				e.AckedAt, e.AckedBy, e.AckedByName = r.inst.AckedAt, idText(r.inst.AckedBy), r.inst.AckedByName
			}
		} else if a, ok := acks[i]; ok && a.Acked {
			e.AckedAt, e.AckedBy, e.AckedByName = &a.At, idText(a.By), a.Name
		}
		out = append(out, e)
	}
	return out, nil
}

func idText(id *uuid.UUID) string {
	if id == nil {
		return ""
	}
	return id.String()
}

// event is the API's image of a run, without its ack.
func (l *eventLister) event(r *eventRun) (core.AlertEvent, error) {
	rule := l.rules[r.Key.Rule]
	title, err := l.title(rule)
	if err != nil {
		return core.AlertEvent{}, err
	}
	e := core.AlertEvent{RuleUID: rule.UID, RuleTitle: title, RuleDeleted: rule.DeletedAt != nil, Instance: instanceID(l.rd.k, r.Key.Rule, r.Key.LabelsHash),
		At: r.start, Start: r.start, State: r.State, End: r.end, EndedBy: r.endedBy, Severity: r.Severity, Value: r.Value, Threshold: r.Threshold,
		RuleVersion: r.RuleVersion, Silenced: r.flags&2 != 0, IsPlaceholder: r.Key.LabelsHash == keyhash.Placeholder(r.Key.Rule), Labels: r.labels}
	for _, n := range l.names[store.RuleVersionRef{Rule: r.Key.Rule, Version: r.RuleVersion}] {
		delete(e.Labels, n)
	}
	if r.start.IsZero() && l.floor != nil {
		// The start is past retention (so there is a floor): a bound in whole hours, as the floor moves with every read, and an
		// address inside what is kept of the run.
		last := l.from
		if r.end != nil {
			last = r.end.Add(-time.Millisecond)
		}
		e.At, e.StartsBefore, e.Start = last, true, ceilHour(*l.floor)
		if e.Start.After(e.At) {
			e.Start = e.At
		}
	}
	return e, nil
}
