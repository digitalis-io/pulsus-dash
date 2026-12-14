package feed

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The incident subscriptions (#695 §4.2, T16 §4.15): incidents.subscribe shares the alert
// subscriptions' id space, cap, phases and loop. Its snapshot pages through the organisation's
// open incidents (500 a page, each in its own short snapshot, without a cap) and sends the ones
// visible to the caller (R not empty) and open for it; its held set is then every visible open
// incident. Each LIVE batch re-reads the changed incidents once per organisation and, per
// subscription, builds each one from the rules its principal may read: an open row that differs
// from the one last sent is an upsert; a held incident now resolved for the caller is sent once,
// resolved, and leaves the held set; a resolved incident never held is not sent (a hidden member's
// activity on it never shows); a held incident no longer visible, or merged into another (#693), is
// a remove, and a change of the caller's open unacknowledged count is an incidents.counters frame.
// A hidden member's change builds the same row and sends nothing.

// heldIncident is what a subscription last sent of a visible open incident.
type heldIncident struct {
	number int64
	hash   [32]byte
	acked  bool
	mine   bool
	rules  []uuid.UUID // every member's rule (a rule notice re-reads the incidents that list it)
}

// incState is an incident subscription's state; guarded by Hub.mu.
type incState struct {
	held    map[uuid.UUID]heldIncident
	buf     map[uuid.UUID]struct{} // incidents changed while BUFFERING
	unacked int                    // the last myUnacked sent
	sent    bool                   // a counters frame was sent
}

func newIncState() *incState {
	return &incState{held: map[uuid.UUID]heldIncident{}, buf: map[uuid.UUID]struct{}{}}
}

// unackedOf is the caller's open unacknowledged incidents among held (every one held is open).
func unackedOf(held map[uuid.UUID]heldIncident) int {
	n := 0
	for _, h := range held {
		if !h.acked && h.mine {
			n++
		}
	}
	return n
}

func incSnapshotFrame(id string, reset bool, rows []json.RawMessage, last bool) []byte {
	var b bytes.Buffer
	b.WriteString(`{"type":"incidents.snapshot","id":`)
	appendJSONString(&b, id)
	b.WriteString(`,"reset":` + strconv.FormatBool(reset) + `,"rows":[`)
	for i, r := range rows {
		if i > 0 {
			b.WriteByte(',')
		}
		b.Write(r)
	}
	b.WriteString(`],"last":` + strconv.FormatBool(last) + `}`)
	return b.Bytes()
}

func incDeltaFrame(id string, up []json.RawMessage, rm []string) []byte {
	var b bytes.Buffer
	b.WriteString(`{"type":"incidents.delta","id":`)
	appendJSONString(&b, id)
	b.WriteString(`,"upsert":[`)
	for i, r := range up {
		if i > 0 {
			b.WriteByte(',')
		}
		b.Write(r)
	}
	b.WriteString(`],"remove":[`)
	for i, r := range rm {
		if i > 0 {
			b.WriteByte(',')
		}
		appendJSONString(&b, r)
	}
	b.WriteString(`]}`)
	return b.Bytes()
}

func incCountersFrame(id string, n int) []byte {
	var b bytes.Buffer
	b.WriteString(`{"type":"incidents.counters","id":`)
	appendJSONString(&b, id)
	b.WriteString(`,"myUnacked":` + strconv.Itoa(n) + `}`)
	return b.Bytes()
}

// parseIncident reads "org:incident id".
func parseIncident(payload string) (core.OrgID, uuid.UUID, bool) {
	o, i, ok := strings.Cut(payload, ":")
	if !ok {
		return core.OrgID{}, uuid.UUID{}, false
	}
	org, err1 := uuid.Parse(o)
	id, err2 := uuid.Parse(i)
	if err1 != nil || err2 != nil {
		return core.OrgID{}, uuid.UUID{}, false
	}
	return core.OrgID(org), id, true
}

// myTeams is the caller's teams for the counter (nil option: every incident, D12).
func (h *Hub) myTeams(rc *core.RequestCtx) (bool, []uuid.UUID) {
	if h.o.MyTeams == nil {
		return true, nil
	}
	return h.o.MyTeams(rc)
}

// keepOf is the rules of facts the principal of sb may read (the rule read filter).
func (h *Hub) keepOf(ctx context.Context, sb *sub, facts []*history.IncidentFacts) (map[uuid.UUID]bool, error) {
	var ids []uuid.UUID
	seen := map[uuid.UUID]bool{}
	for _, f := range facts {
		for _, r := range f.Rules() {
			if !seen[r] {
				seen[r] = true
				ids = append(ids, r)
			}
		}
	}
	keep := make(map[uuid.UUID]bool, len(ids))
	if len(ids) == 0 {
		return keep, nil
	}
	kept, err := h.o.RuleRead(ctx, sb.sess.rc, ids)
	if err != nil {
		return nil, err
	}
	for _, id := range kept {
		keep[id] = true
	}
	return keep, nil
}

// incRow builds f for a subscription: its encoded row, its held entry, and whether it is visible.
func incRow(f *history.IncidentFacts, keep map[uuid.UUID]bool, all bool, teams []uuid.UUID) ([]byte, core.AlertIncident, heldIncident, bool, error) {
	row, ok, err := f.Build(keep)
	if err != nil || !ok {
		return nil, core.AlertIncident{}, heldIncident{}, false, err
	}
	b, err := history.EncodeIncident(row)
	if err != nil {
		return nil, core.AlertIncident{}, heldIncident{}, false, err
	}
	return b, row, heldIncident{number: f.Number, hash: sha256.Sum256(b), acked: row.AckedAt != nil, mine: f.Mine(keep, all, teams), rules: f.Rules()}, true, nil
}

// incSnapshot streams sb's incident snapshot: the open incidents page by page (number descending,
// each page in its own snapshot), the visible open ones in frames of at most lim.frame rows, the
// last marked, then the counter. The held set becomes the rows sent, as the last frame is queued.
// A resync meanwhile abandons it (errRestart).
func (h *Hub) incSnapshot(ctx context.Context, sb *sub, reset bool, gen uint64) error {
	select {
	case <-h.listening:
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(listenWait):
		return errors.New("feed: the LISTEN connection is not up")
	}
	org := sb.sess.rc.Org
	all, teams := h.myTeams(sb.sess.rc)
	held := map[uuid.UUID]heldIncident{}
	var rows []json.RawMessage
	before := int64(0)
	for page := 1; ; page++ {
		facts, next, err := h.hist.IncidentFactsOpenPage(ctx, org, before)
		if err != nil {
			return err
		}
		keep, err := h.keepOf(ctx, sb, facts)
		if err != nil {
			return err
		}
		for _, f := range facts {
			b, row, hi, ok, err := incRow(f, keep, all, teams)
			if err != nil {
				return err
			}
			if !ok || row.Status != core.IncidentStatusOpen {
				continue
			}
			rows = append(rows, b)
			held[f.ID] = hi
		}
		for len(rows) > h.lim.frame {
			if _, err := h.sendFrame(ctx, sb, gen, incSnapshotFrame(sb.id, reset, rows[:h.lim.frame], false)); err != nil {
				return err
			}
			rows = append([]json.RawMessage(nil), rows[h.lim.frame:]...)
		}
		if h.hooks.incPage != nil {
			h.hooks.incPage(sb.id, page)
		}
		if h.genOf(sb) != gen {
			return errRestart
		}
		if next == 0 {
			break
		}
		before = next
	}
	n := unackedOf(held)
	if _, err := h.sendFrameThen(ctx, sb, gen, incSnapshotFrame(sb.id, reset, rows, true), func() {
		h.mu.Lock()
		if sb.gen == gen && sb.inc != nil {
			sb.inc.held, sb.inc.unacked, sb.inc.sent = held, n, true
		}
		h.mu.Unlock()
	}); err != nil {
		return err
	}
	if !h.send(sb, &gen, incCountersFrame(sb.id, n)) {
		return errRestart
	}
	return nil
}

// incSubs is the organisation's incident subscriptions in the given states.
func (h *Hub) incSubs(org core.OrgID, states ...subState) []*sub {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []*sub
	for sb := range h.subs {
		if sb.inc != nil && !sb.ended && sb.sess.rc.Org == org && slices.Contains(states, sb.state) {
			out = append(out, sb)
		}
	}
	return out
}

// incRules is a rule notice for the incident subscriptions (#695 §4.2): every open incident with
// a member of a changed rule, and every held incident listing one, re-read as a LIVE batch (a
// BUFFERING subscription buffers them). A read failure resyncs the organisation's incident
// subscriptions.
func (h *Hub) incRules(ctx context.Context, org core.OrgID, changed map[uuid.UUID]struct{}) map[uuid.UUID]struct{} {
	subs := h.incSubs(org, stBuffering, stCatchup, stLive)
	if len(subs) == 0 {
		return nil
	}
	ids := map[uuid.UUID]struct{}{}
	for rule := range changed {
		before := int64(0)
		for {
			page, next, err := h.hist.IncidentsOfRule(ctx, org, rule, before)
			if err != nil {
				h.log.WarnContext(ctx, "incident feed rule read failed", "error", err.Error())
				h.mu.Lock()
				for _, sb := range subs {
					h.resync(sb, resyncRule)
				}
				h.mu.Unlock()
				return nil
			}
			for _, id := range page {
				ids[id] = struct{}{}
			}
			if next == 0 {
				break
			}
			before = next
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, sb := range subs {
		if sb.ended || sb.inc == nil {
			continue
		}
		for id, hi := range sb.inc.held {
			for rule := range changed {
				if slices.Contains(hi.rules, rule) {
					ids[id] = struct{}{}
				}
			}
		}
	}
	for _, sb := range subs {
		if sb.ended || sb.inc == nil || sb.state != stBuffering {
			continue
		}
		for id := range ids {
			sb.inc.buf[id] = struct{}{}
		}
		if len(sb.inc.buf) > h.lim.bufferMax {
			h.resync(sb, resyncOverflow)
		}
	}
	return ids
}

// incBatchSub is one incident subscription a batch serves.
type incBatchSub struct {
	sb      *sub
	gen     uint64
	catchup bool
	ids     map[uuid.UUID]struct{}
}

// incBatch is one round of an organisation's incident subscriptions that are LIVE or CATCHUP: one
// read of the changed incidents (and a CATCHUP subscription's buffered ones), then per
// subscription its deltas and its counter; a CATCHUP subscription is then LIVE. It reports false
// when the read failed and the ids are to be retried.
func (h *Hub) incBatch(ctx context.Context, org core.OrgID, ids map[uuid.UUID]struct{}) bool {
	h.mu.Lock()
	var bs []*incBatchSub
	for sb := range h.subs {
		if sb.inc == nil || sb.ended || sb.sess.rc.Org != org || (sb.state != stLive && sb.state != stCatchup) {
			continue
		}
		b := &incBatchSub{sb: sb, gen: sb.gen, catchup: sb.state == stCatchup, ids: ids}
		if b.catchup {
			b.ids = make(map[uuid.UUID]struct{}, len(ids)+len(sb.inc.buf))
			for id := range ids {
				b.ids[id] = struct{}{}
			}
			for id := range sb.inc.buf {
				b.ids[id] = struct{}{}
			}
		}
		bs = append(bs, b)
	}
	h.mu.Unlock()
	if len(bs) == 0 {
		return true
	}
	var list []uuid.UUID
	seen := map[uuid.UUID]bool{}
	for _, b := range bs {
		for id := range b.ids {
			if !seen[id] {
				seen[id] = true
				list = append(list, id)
			}
		}
	}
	facts, err := h.hist.IncidentFactsByID(ctx, org, list)
	if err != nil {
		if ctx.Err() != nil {
			return true
		}
		var hu *core.HistoryUnavailable
		if errors.As(err, &hu) && hu.Reason != core.ReasonStoreUnavailable && hu.Reason != core.ReasonQueryTimeout {
			for _, b := range bs {
				h.endSub(b.sb, hu.Reason, "the incident feed could not be read")
			}
			return true
		}
		h.log.WarnContext(ctx, "incident feed batch failed", "incidents", len(list), "error", err.Error())
		return false
	}
	for _, b := range bs {
		h.incDeliver(ctx, b, facts)
	}
	return true
}

// incDeliver sends one subscription its part of a batch.
func (h *Hub) incDeliver(ctx context.Context, b *incBatchSub, facts map[uuid.UUID]*history.IncidentFacts) {
	sb := b.sb
	fs := make([]*history.IncidentFacts, 0, len(b.ids))
	for id := range b.ids {
		if f, ok := facts[id]; ok {
			fs = append(fs, f)
		}
	}
	keep, err := h.keepOf(ctx, sb, fs)
	if err != nil {
		h.endSub(sb, core.ReasonStoreUnavailable, "the rule read filter failed")
		return
	}
	all, teams := h.myTeams(sb.sess.rc)
	h.mu.Lock()
	if sb.ended || sb.gen != b.gen || sb.inc == nil {
		h.mu.Unlock()
		return
	}
	held := make(map[uuid.UUID]heldIncident, len(sb.inc.held))
	for id, hi := range sb.inc.held {
		held[id] = hi
	}
	prevUnacked, sent := sb.inc.unacked, sb.inc.sent
	h.mu.Unlock()
	var up []json.RawMessage
	var rm []string
	ids := make([]uuid.UUID, 0, len(b.ids))
	for id := range b.ids {
		ids = append(ids, id)
	}
	slices.SortFunc(ids, func(a, c uuid.UUID) int { return bytes.Compare(a[:], c[:]) })
	for _, id := range ids {
		prev, had := held[id]
		var bts []byte
		var row core.AlertIncident
		var hi heldIncident
		visible := false
		if f, ok := facts[id]; ok && f.MergedInto == nil {
			if bts, row, hi, visible, err = incRow(f, keep, all, teams); err != nil {
				h.endSub(sb, core.ReasonRedactionFailed, "the incident feed could not be read")
				return
			}
		}
		switch {
		case visible && row.Status == core.IncidentStatusOpen:
			if !had || prev.hash != hi.hash {
				up = append(up, bts)
			}
			held[id] = hi
		case visible && had:
			// A held incident leaves the open set: its resolved row is sent once.
			up = append(up, bts)
			delete(held, id)
		case visible:
			// Resolved for the caller and never held: nothing is sent, so a hidden member's
			// activity on it never shows.
		case had:
			rm = append(rm, core.IncidentID(prev.number))
			delete(held, id)
		}
	}
	n := unackedOf(held)
	if len(up) > 0 || len(rm) > 0 {
		if !h.send(sb, &b.gen, incDeltaFrame(sb.id, up, rm)) {
			return
		}
	}
	if !sent || n != prevUnacked {
		if !h.send(sb, &b.gen, incCountersFrame(sb.id, n)) {
			return
		}
	}
	h.mu.Lock()
	if !sb.ended && sb.gen == b.gen && sb.inc != nil {
		sb.inc.held, sb.inc.unacked, sb.inc.sent = held, n, true
		if b.catchup && sb.state == stCatchup {
			sb.state, sb.inc.buf = stLive, map[uuid.UUID]struct{}{}
		}
	}
	h.mu.Unlock()
}
