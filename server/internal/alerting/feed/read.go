package feed

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The feed's reads (§4.3): a subscription's snapshot (with its resume replay), and the loop's
// batch (the ack log from the subscriptions' cursors, then the changed rows). Every read runs in
// an organisation-bound transaction with the organisation's policy and instance key (history.View).

// The alerts.error codes of a subscription (§3.2); the part A 503 reasons are codes too.
const (
	codeSubscribeInvalid = "alerts.subscribe.invalid"
	codeNotFound         = "not_found"
	codeTooManySubs      = "feed.tooManySubscriptions"
	codeDuplicate        = "duplicate_subscription"
)

// errRestart is a snapshot abandoned because its subscription was resynced meanwhile.
var errRestart = errors.New("feed: snapshot restarted")

// errSlow is a snapshot whose socket stayed over the backpressure mark past its wait.
var errSlow = errors.New("feed: slow consumer")

// backpressurePoll is how often a waiting snapshot looks at its socket's queue.
const backpressurePoll = 5 * time.Millisecond

// reasonOf is an error's alerts.error code: the part A reason, or store_unavailable.
func reasonOf(err error) string {
	var hu *core.HistoryUnavailable
	if errors.As(err, &hu) {
		return hu.Reason
	}
	return core.ReasonStoreUnavailable
}

func appendJSONString(b *bytes.Buffer, s string) {
	q, _ := json.Marshal(s) // a string always encodes
	b.Write(q)
}

// snapshotFrame is one alerts.snapshot message.
func snapshotFrame(id string, reset bool, seq int64, resumed bool, rows []json.RawMessage, last bool) []byte {
	var b bytes.Buffer
	b.WriteString(`{"type":"alerts.snapshot","id":`)
	appendJSONString(&b, id)
	b.WriteString(`,"reset":` + strconv.FormatBool(reset) + `,"seq":` + strconv.FormatInt(seq, 10) + `,"resumed":` + strconv.FormatBool(resumed) + `,"rows":[`)
	for i, r := range rows {
		if i > 0 {
			b.WriteByte(',')
		}
		b.Write(r)
	}
	b.WriteString(`],"last":` + strconv.FormatBool(last) + `}`)
	return b.Bytes()
}

// deltaFrame is one alerts.delta message.
func deltaFrame(id string, up, rm []json.RawMessage) []byte {
	var b bytes.Buffer
	b.WriteString(`{"type":"alerts.delta","id":`)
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
		b.Write(r)
	}
	b.WriteString(`]}`)
	return b.Bytes()
}

// ackFrame is one alerts.ack message.
func ackFrame(id string, r store.AckLogRow, instance string) []byte {
	var b bytes.Buffer
	b.WriteString(`{"type":"alerts.ack","id":`)
	appendJSONString(&b, id)
	b.WriteString(`,"seq":` + strconv.FormatInt(r.Seq, 10) + `,"rule":`)
	appendJSONString(&b, r.RuleUID)
	b.WriteString(`,"instance":`)
	appendJSONString(&b, instance)
	b.WriteString(`,"acked":` + strconv.FormatBool(r.Acked) + `,"actor":{"kind":`)
	appendJSONString(&b, string(r.Actor.Kind))
	b.WriteString(`,"id":`)
	appendJSONString(&b, r.Actor.ID.String())
	b.WriteString(`},"at":` + strconv.FormatInt(r.At.UnixMilli(), 10) + `}`)
	return b.Bytes()
}

// ruleRemovedFrame is one alerts.ruleRemoved message.
func ruleRemovedFrame(id, uid string) []byte {
	var b bytes.Buffer
	b.WriteString(`{"type":"alerts.ruleRemoved","id":`)
	appendJSONString(&b, id)
	b.WriteString(`,"rule":`)
	appendJSONString(&b, uid)
	b.WriteString(`}`)
	return b.Bytes()
}

// errorFrame is one alerts.error message; an id ends that subscription.
func errorFrame(id, code, msg string) []byte {
	var b bytes.Buffer
	b.WriteString(`{"type":"alerts.error",`)
	if id != "" {
		b.WriteString(`"id":`)
		appendJSONString(&b, id)
		b.WriteByte(',')
	}
	b.WriteString(`"code":`)
	appendJSONString(&b, code)
	b.WriteString(`,"message":`)
	appendJSONString(&b, msg)
	b.WriteString(`}`)
	return b.Bytes()
}

// ruleIDs is sb's filter (nil: every live rule).
func (h *Hub) ruleIDs(sb *sub) []uuid.UUID {
	if sb.all {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]uuid.UUID, 0, len(sb.rules))
	for id := range sb.rules {
		out = append(out, id)
	}
	return out
}

// waitRoom blocks a snapshot while its socket holds more than the backpressure mark; past the
// wait the session ends with 4001 (§4.3).
func (h *Hub) waitRoom(ctx context.Context, s *Session) error {
	if s.queuedBytes() <= h.lim.snapshotHigh {
		return nil
	}
	deadline := time.Now().Add(h.lim.snapshotWait)
	t := time.NewTicker(backpressurePoll)
	defer t.Stop()
	for s.queuedBytes() > h.lim.snapshotHigh {
		if time.Now().After(deadline) {
			s.End(CloseReason{Code: CloseSlowConsumer, Text: "snapshot unread"})
			return errSlow
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
		}
	}
	return nil
}

// snapshot streams sb's snapshot (§4.3): its first short transaction reads H and the prune
// watermark; a resume replays the frames after the cursor when the log still holds them; sb.seq
// becomes H; then the live rows, a page of 5 000 per transaction, in frames of 500 under
// backpressure, the last frame marked. A resync meanwhile abandons it (errRestart).
func (h *Hub) snapshot(ctx context.Context, sb *sub, resume *int64, reset bool, gen uint64) error {
	select {
	case <-h.listening:
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(listenWait):
		return errors.New("feed: the LISTEN connection is not up")
	}
	org := sb.sess.rc.Org
	var high, pt int64
	err := h.hist.View(ctx, org, false, func(ctx context.Context, v *history.View) error {
		var err error
		high, pt, err = v.Tx.AckSeqNow(ctx)
		return err
	})
	if err != nil {
		return err
	}
	resumed := false
	if resume != nil {
		switch r := *resume; {
		case r > high || r < pt:
		case r == high:
			resumed = true
		default:
			if resumed, err = h.replay(ctx, sb, r, high, gen); err != nil {
				return err
			}
		}
	}
	h.mu.Lock()
	sb.seq = high
	h.mu.Unlock()
	rules := h.ruleIDs(sb)
	if !sb.all && len(rules) == 0 {
		return h.sendFrame(ctx, sb, gen, snapshotFrame(sb.id, reset, high, resumed, nil, true))
	}
	var afterRule uuid.UUID
	var afterHash []byte
	var held []json.RawMessage
	for page := 1; ; page++ {
		start := time.Now()
		var rows []json.RawMessage
		var n int
		err := h.hist.View(ctx, org, false, func(ctx context.Context, v *history.View) error {
			recs, err := v.Tx.FeedLiveInstances(ctx, rules, afterRule, afterHash, h.lim.snapshotPage)
			if err != nil {
				return err
			}
			n = len(recs)
			if n == 0 {
				return nil
			}
			last := recs[n-1]
			afterRule, afterHash = last.Rule, append([]byte(nil), last.LabelsHash[:]...)
			ids := distinctRules(recs)
			ok, err := h.readable(ctx, sb, ids)
			if err != nil {
				return err
			}
			heads, err := v.Tx.RuleDisplays(ctx, ids)
			if err != nil {
				return err
			}
			rows = make([]json.RawMessage, 0, n)
			for _, r := range recs {
				if !ok[r.Rule] {
					continue
				}
				b, err := v.Row(r, heads[r.Rule].Severity)
				if err != nil {
					return err
				}
				rows = append(rows, b)
			}
			return nil
		})
		sb.sess.addSnapTime(time.Since(start))
		if err != nil {
			return err
		}
		for _, r := range rows {
			held = append(held, r)
			if len(held) > h.lim.frame {
				enc := time.Now()
				f := snapshotFrame(sb.id, reset, high, resumed, held[:h.lim.frame], false)
				sb.sess.addSnapTime(time.Since(enc))
				if err := h.sendFrame(ctx, sb, gen, f); err != nil {
					return err
				}
				held = append([]json.RawMessage(nil), held[h.lim.frame:]...)
			}
		}
		if h.hooks.snapshotPage != nil {
			h.hooks.snapshotPage(sb.id, page)
		}
		if h.genOf(sb) != gen {
			return errRestart
		}
		if n < h.lim.snapshotPage {
			break
		}
	}
	return h.sendFrame(ctx, sb, gen, snapshotFrame(sb.id, reset, high, resumed, held, true))
}

// sendFrame queues one snapshot frame of generation gen after the backpressure wait; a
// subscription ended or resynced meanwhile gets nothing (errRestart).
func (h *Hub) sendFrame(ctx context.Context, sb *sub, gen uint64, f []byte) error {
	if err := h.waitRoom(ctx, sb.sess); err != nil {
		return err
	}
	if !h.send(sb, &gen, f) {
		return errRestart
	}
	return nil
}

// send queues one message of sb, under its send lock, unless sb has ended or (gen set) was
// resynced or invalidated since gen. It reports whether the message was queued. Whoever ends or
// invalidates a subscription takes the same lock, so no message of the old state follows it.
func (h *Hub) send(sb *sub, gen *uint64, f []byte) bool {
	sb.sendMu.Lock()
	defer sb.sendMu.Unlock()
	h.mu.Lock()
	ok := !sb.ended && (gen == nil || sb.gen == *gen)
	h.mu.Unlock()
	if ok {
		sb.sess.deliver(f)
	}
	return ok
}

func distinctRules(recs []store.InstanceRecord) []uuid.UUID {
	seen := map[uuid.UUID]bool{}
	var out []uuid.UUID
	for _, r := range recs {
		if !seen[r.Rule] {
			seen[r.Rule] = true
			out = append(out, r.Rule)
		}
	}
	return out
}

// ackAllowed reports whether a log row is shown to sb: its rule live and readable by sb.
func ackAllowed(r store.AckLogRow, readable map[uuid.UUID]bool) bool {
	return !r.RuleDeleted && r.RuleUID != "" && readable[r.Rule]
}

// replay sends the ack frames (r, high] for sb's filter, a page per transaction; it reports false
// (not resumed) as soon as a page's watermark is past the cursor it starts from: a frame it needs
// was pruned, and the frames already sent are an in-order prefix (§4.3, #640 r5 #1).
func (h *Hub) replay(ctx context.Context, sb *sub, r, high int64, gen uint64) (bool, error) {
	org := sb.sess.rc.Org
	cursor := r
	for page := 1; cursor < high; page++ {
		var frames [][]byte
		var next int64
		incomplete := false
		err := h.hist.View(ctx, org, false, func(ctx context.Context, v *history.View) error {
			pt, rows, err := v.Tx.AckLogPage(ctx, cursor, high, h.lim.ackPage)
			if err != nil {
				return err
			}
			if pt > cursor || len(rows) == 0 {
				incomplete = true
				return nil
			}
			readable, err := h.readable(ctx, sb, distinctLog(rows))
			if err != nil {
				return err
			}
			for _, row := range rows {
				if ackAllowed(row, readable) {
					frames = append(frames, ackFrame(sb.id, row, v.InstanceID(row.Rule, row.LabelsHash)))
				}
			}
			next = rows[len(rows)-1].Seq
			return nil
		})
		if err != nil {
			return false, err
		}
		if incomplete {
			return false, nil
		}
		for _, f := range frames {
			if err := h.sendFrame(ctx, sb, gen, f); err != nil {
				return false, err
			}
		}
		cursor = next
		if h.hooks.ackPage != nil {
			h.hooks.ackPage("resume", page)
		}
	}
	return true, nil
}

func distinctLog(rows []store.AckLogRow) []uuid.UUID {
	seen := map[uuid.UUID]bool{}
	var out []uuid.UUID
	for _, r := range rows {
		if !seen[r.Rule] {
			seen[r.Rule] = true
			out = append(out, r.Rule)
		}
	}
	return out
}

// batchSub is one subscription a batch serves, with its cursor and the keys it gets.
type batchSub struct {
	sb      *sub
	catchup bool
	seq     int64
	keys    map[core.InstanceKey]time.Time
	broken  bool
}

// batch is one round of an organisation's subscriptions that are LIVE or CATCHUP (§4.3): in one
// snapshot, the ack log from their lowest cursor up to H, page by page, each page's frames
// delivered before the next is read (a page whose watermark is past a cursor resyncs that
// subscription instead); then the changed rows: the batch's keys for every subscription, and a
// CATCHUP subscription's buffered keys too, after which it is LIVE. It reports false when the
// read failed and the keys are to be retried.
func (h *Hub) batch(ctx context.Context, org core.OrgID, keys map[core.InstanceKey]time.Time) bool {
	h.mu.Lock()
	var bs []*batchSub
	for sb := range h.subs {
		if sb.ended || sb.sess.rc.Org != org || (sb.state != stLive && sb.state != stCatchup) {
			continue
		}
		b := &batchSub{sb: sb, catchup: sb.state == stCatchup, seq: sb.seq, keys: keys}
		if b.catchup {
			b.keys = make(map[core.InstanceKey]time.Time, len(keys)+len(sb.buf))
			for k, at := range keys {
				b.keys[k] = at
			}
			for k, at := range sb.buf {
				if _, ok := b.keys[k]; !ok {
					b.keys[k] = at
				}
			}
		}
		bs = append(bs, b)
	}
	h.mu.Unlock()
	if len(bs) == 0 {
		return true
	}
	if h.hooks.beforeBatch != nil {
		h.hooks.beforeBatch(org)
	}
	all := map[core.InstanceKey]time.Time{}
	for _, b := range bs {
		for k, at := range b.keys {
			if _, ok := all[k]; !ok {
				all[k] = at
			}
		}
	}
	upserts := map[core.InstanceKey]json.RawMessage{}
	removes := map[core.InstanceKey]json.RawMessage{}
	readable := map[*sub]map[uuid.UUID]bool{}
	err := h.hist.View(ctx, org, true, func(ctx context.Context, v *history.View) error {
		high, _, err := v.Tx.AckSeqNow(ctx)
		if err != nil {
			return err
		}
		if err := h.ackPages(ctx, v, bs, high); err != nil {
			return err
		}
		keys := make([]core.InstanceKey, 0, len(all))
		ruleSet := map[uuid.UUID]bool{}
		for k := range all {
			keys = append(keys, k)
			ruleSet[k.Rule] = true
		}
		if len(keys) == 0 {
			return nil
		}
		ids := make([]uuid.UUID, 0, len(ruleSet))
		for id := range ruleSet {
			ids = append(ids, id)
		}
		recs, err := v.Tx.FeedInstancesByKeys(ctx, keys)
		if err != nil {
			return err
		}
		rules, err := v.Tx.FeedRules(ctx, ids)
		if err != nil {
			return err
		}
		heads, err := v.Tx.RuleDisplays(ctx, ids)
		if err != nil {
			return err
		}
		for _, k := range keys {
			r, ok := rules[k.Rule]
			if !ok {
				continue
			}
			if rec, live := recs[k]; live && rec.State != core.StateNormal {
				b, err := v.Row(rec, heads[k.Rule].Severity)
				if err != nil {
					return err
				}
				upserts[k] = b
				continue
			}
			b, err := v.Removed(r.UID, k.Rule, k.LabelsHash)
			if err != nil {
				return err
			}
			removes[k] = b
		}
		for _, b := range bs {
			rd, err := h.readable(ctx, b.sb, ids)
			if err != nil {
				return err
			}
			readable[b.sb] = rd
		}
		return nil
	})
	if err != nil {
		if ctx.Err() != nil {
			return true
		}
		var hu *core.HistoryUnavailable
		if errors.As(err, &hu) && hu.Reason != core.ReasonStoreUnavailable && hu.Reason != core.ReasonQueryTimeout {
			// A policy or key failure: fail closed, the subscriptions end (T16-019).
			for _, b := range bs {
				h.endSub(b.sb, hu.Reason, "the feed could not be read")
			}
			return true
		}
		h.log.WarnContext(ctx, "alert feed batch failed", "keys", len(all), "error", err.Error())
		return false
	}
	now := time.Now()
	for _, b := range bs {
		if b.broken {
			h.mu.Lock()
			h.resync(b.sb, resyncPruned)
			h.mu.Unlock()
			continue
		}
		var up, rm []json.RawMessage
		for k, at := range b.keys {
			if !readable[b.sb][k.Rule] {
				continue
			}
			if u, ok := upserts[k]; ok {
				up = append(up, u)
			} else if r, ok := removes[k]; ok {
				rm = append(rm, r)
			} else {
				continue
			}
			h.m.delta.Observe(now.Sub(at).Seconds())
		}
		if len(up) > 0 || len(rm) > 0 {
			h.send(b.sb, nil, deltaFrame(b.sb.id, up, rm))
		}
		if b.catchup {
			h.mu.Lock()
			if !b.sb.ended && b.sb.state == stCatchup {
				b.sb.state, b.sb.buf = stLive, map[core.InstanceKey]time.Time{}
			}
			h.mu.Unlock()
		}
	}
	return true
}

// ackPages delivers the ack log (lowest cursor, high] to the batch's subscriptions, page by page
// in the batch's snapshot; a page whose watermark is past a subscription's cursor marks it broken
// (it gets no frame of it and resyncs). A subscription's cursor moves only past rows it was
// given or that its filter skips.
func (h *Hub) ackPages(ctx context.Context, v *history.View, bs []*batchSub, high int64) error {
	cursor := high
	for _, b := range bs {
		cursor = min(cursor, b.seq)
	}
	for page := 1; cursor < high; page++ {
		pt, rows, err := v.Tx.AckLogPage(ctx, cursor, high, h.lim.ackPage)
		if err != nil {
			return err
		}
		ids := distinctLog(rows)
		for _, b := range bs {
			if b.broken || b.seq >= high {
				continue
			}
			if pt > b.seq {
				b.broken = true
				continue
			}
			readable, err := h.readable(ctx, b.sb, ids)
			if err != nil {
				return err
			}
			var frames [][]byte
			for _, row := range rows {
				if row.Seq <= b.seq {
					continue
				}
				if ackAllowed(row, readable) {
					frames = append(frames, ackFrame(b.sb.id, row, v.InstanceID(row.Rule, row.LabelsHash)))
				}
				b.seq = row.Seq
			}
			for _, f := range frames {
				h.send(b.sb, nil, f)
			}
			h.mu.Lock()
			if !b.sb.ended && b.sb.seq < b.seq {
				b.sb.seq = b.seq
			}
			h.mu.Unlock()
		}
		if len(rows) == 0 {
			break
		}
		cursor = rows[len(rows)-1].Seq
		if h.hooks.ackPage != nil {
			h.hooks.ackPage("live", page)
		}
	}
	for _, b := range bs {
		if !b.broken && b.seq < high {
			// Rows past every page read cannot exist (seqs are contiguous up to H); a cursor
			// still below H had its rows pruned and resyncs.
			b.broken = true
		}
	}
	return nil
}
