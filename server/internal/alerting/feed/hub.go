// Package feed is the live alert feed (#640 §4.3, T16 §4.15): one hub per replica LISTENs on
// dash_alert_feed and dash_alerting_rules, re-reads every changed instance and fans the rows, and
// every ack and unack as its own frame in commit order, out to the subscriptions of its sockets.
//
// A subscription is BUFFERING while its snapshot streams (the loop adds every changed key of its
// organisation to its buffer), CATCHUP once the snapshot is sent (the loop's next batch re-reads
// its buffered keys and the ack log from its cursor, then it is LIVE), and LIVE (each batch sends
// it the changed keys of its rules). Notices are dequeued only between batches, so a batch serves
// exactly the subscriptions that were CATCHUP or LIVE when it started and no read it sends is
// older than a subscription's own.
package feed

import (
	"context"
	"encoding/hex"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// ErrTooManySockets is an Open past the hub's socket cap (503 feed.full).
var ErrTooManySockets = errors.New("feed: too many sockets")

// noticeBuffer is the LISTEN connection's queue of notices: a notice it cannot take resyncs every
// subscription.
const noticeBuffer = 8192

// listenWait bounds a subscription's wait for the hub's first LISTEN.
const listenWait = 10 * time.Second

// Options are the hub's dependencies. Policies, Secrets and DB build the hub's own history reads
// (redaction and instance ids as part A); RuleRead keeps the rules a principal may read (nil is
// core.AllRuleIDsReadable); Registerer gets the metrics (nil: none); Now is the clock (nil:
// time.Now).
type Options struct {
	DB         *store.Db
	Policies   redact.Loader
	Secrets    *secrets.Store
	RuleRead   core.RuleIDFilter
	Logger     *slog.Logger
	Registerer prometheus.Registerer
	Now        func() time.Time
	// MyTeams is the caller's teams for the incident counter (#695 §4.2): all, or the team ids
	// whose incidents are the caller's; nil counts every incident (D12, until #391–#393).
	MyTeams func(rc *core.RequestCtx) (all bool, teams []uuid.UUID)
}

// limits are the hub's bounds (§3.2, §4.3); tests shorten some.
type limits struct {
	sockets, subs, uids int
	gather              time.Duration
	gatherKeys          int
	snapshotHigh        int
	snapshotWait        time.Duration
	queueMax            int
	bufferMax           int
	retry               time.Duration
	snapshots           int
	snapshotPage, frame int
	ackPage             int
	// snapshotReaders is the spans in flight per snapshot, spanQueue the spans queued for its
	// consumer and readSlots the page reads in flight per hub (#670).
	snapshotReaders, spanQueue, readSlots int
}

func defaultLimits() limits {
	return limits{sockets: 1000, subs: 16, uids: 50, gather: 20 * time.Millisecond, gatherKeys: 2000, snapshotHigh: 8 << 20,
		snapshotWait: 30 * time.Second, queueMax: 32 << 20, bufferMax: 100_000, retry: time.Second, snapshots: 4,
		snapshotPage: 5000, frame: 500, ackPage: 1000, snapshotReaders: 4, spanQueue: 4, readSlots: 8}
}

// hooks are itest seams; nil in production.
type hooks struct {
	// beforeBatch runs in the loop once a batch's keys are gathered, before its first read.
	beforeBatch func(org core.OrgID)
	// ackPage runs after each ack log page a read delivered (kind "resume" or "live"; page from 1).
	ackPage func(kind string, page int)
	// snapshotPage runs after each snapshot page of rows a subscription sent (page from 1).
	snapshotPage func(id string, page int)
	// dequeued runs for each notice the loop takes.
	dequeued func(n core.Notice)
	// gate drops a notice when it returns false (a paused LISTEN).
	gate func(n core.Notice) bool
	// endingError runs when a subscription has ended with an error, before that error is queued.
	endingError func(id string)
	// beforeEnding runs when a call that ends a subscription with an error starts, before it
	// takes the session's registration lock.
	beforeEnding func(id string)
	// pageRead runs when a snapshot page read took its hub slot (inFlight: the slots taken).
	pageRead func(inFlight int)
	// spanStart and spanEnd run when a span reader starts and exits.
	spanStart, spanEnd func()
	// boundsEnd runs when a snapshot's bounds goroutine exits.
	boundsEnd func()
	// finalQueued runs once a snapshot's last frame is queued (the client may already have it).
	finalQueued func(id string)
	// incPage runs after each page an incident snapshot read (page from 1, #695).
	incPage func(id string, page int)
	// blocked runs before a snapshot goroutine waits: "token" and "queue" (the bounds goroutine),
	// "page" (a span reader handing its page over).
	blocked func(on string)
}

// subState is a subscription's phase (§4.3).
type subState int

const (
	stBuffering subState = iota
	stCatchup
	stLive
)

// sub is one subscription. Every field but the constants is guarded by Hub.mu.
type sub struct {
	id    string
	sess  *Session
	all   bool                 // every readable live rule
	rules map[uuid.UUID]string // the filter's rules (id → uid) when not all
	// ctx ends with the subscription (its snapshot stops); sendMu orders every message of the
	// subscription against its end and its invalidation (send).
	ctx    context.Context
	cancel context.CancelFunc
	sendMu sync.Mutex

	state   subState
	seq     int64                          // the last ack seq the subscription is past
	buf     map[core.InstanceKey]time.Time // keys changed while BUFFERING, with their first notice
	gen     uint64                         // bumped by every resync
	running bool                           // a snapshot goroutine is on it
	ended   bool
	// inc is an incident subscription's state (#695); nil for an alert subscription.
	inc *incState
}

// Hub is one replica's feed.
type Hub struct {
	o      Options
	lim    limits
	hooks  hooks
	listen func(ctx context.Context, chs []core.NotifyChannel, out chan<- core.Notice, ready chan<- struct{}) error
	log    *slog.Logger
	hist   *history.Service
	m      *metrics

	mu        sync.Mutex
	base      context.Context
	sessions  map[*Session]struct{}
	subs      map[*sub]struct{}
	listening chan struct{} // closed at the first LISTEN
	wake      chan struct{}
	snaps     chan struct{}
	reads     chan struct{} // snapshot page reads in flight (lim.readSlots); nil: no cap (unit tests)
}

// New returns a hub; Run starts it.
func New(o Options) *Hub {
	if o.Logger == nil {
		o.Logger = slog.New(slog.DiscardHandler)
	}
	if o.RuleRead == nil {
		o.RuleRead = core.AllRuleIDsReadable
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	h := &Hub{o: o, lim: defaultLimits(), log: o.Logger, base: store.WithSystem(context.Background()), sessions: map[*Session]struct{}{},
		subs: map[*sub]struct{}{}, listening: make(chan struct{}), wake: make(chan struct{}, 1)}
	if o.DB != nil {
		h.listen = o.DB.ListenNotices
		h.hist = history.New(o.DB, o.Policies, o.Secrets)
	}
	m, err := newMetrics(o.Registerer)
	if err != nil {
		h.log.Warn("alert feed metrics not registered", "error", err.Error())
	}
	h.m = m
	return h
}

// Run LISTENs and runs the loop until ctx ends; every socket is then closed with 1001. It returns
// a LISTEN failure that cannot be retried (core.ErrNeedsSession) after closing the sockets.
func (h *Hub) Run(ctx context.Context) error {
	h.mu.Lock()
	h.base = ctx
	h.snaps = make(chan struct{}, h.lim.snapshots)
	h.reads = make(chan struct{}, max(1, h.lim.readSlots))
	h.mu.Unlock()
	defer h.closeAll()
	if h.listen == nil {
		<-ctx.Done()
		return nil
	}
	out := make(chan core.Notice, noticeBuffer)
	ready := make(chan struct{}, 1)
	lerr := make(chan error, 1)
	lctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		lerr <- h.listen(lctx, []core.NotifyChannel{core.NotifyAlertFeed, core.NotifyAlertingRules, core.NotifyIncidentFeed}, out, ready)
	}()
	return h.loop(ctx, out, ready, lerr)
}

// closeAll ends every session with 1001.
func (h *Hub) closeAll() {
	h.mu.Lock()
	ss := make([]*Session, 0, len(h.sessions))
	for s := range h.sessions {
		ss = append(ss, s)
	}
	h.mu.Unlock()
	for _, s := range ss {
		s.End(CloseReason{Code: CloseGoingAway, Text: "server shutting down"})
	}
}

// fullScope refuses a restricted data scope (T16-023, until T10).
func fullScope(rc *core.RequestCtx) error {
	full, _, err := rc.Scope.AnnotationScope()
	if err != nil {
		return err
	}
	if !full {
		return core.ErrScopeDenied
	}
	return nil
}

// Open registers one socket of rc's principal: core.ErrScopeDenied for a restricted scope,
// ErrTooManySockets past the cap.
func (h *Hub) Open(rc *core.RequestCtx) (*Session, error) {
	if err := fullScope(rc); err != nil {
		return nil, err
	}
	c := *rc
	h.mu.Lock()
	if len(h.sessions) >= h.lim.sockets {
		h.mu.Unlock()
		return nil, ErrTooManySockets
	}
	s := newSession(h, &c, h.base)
	h.sessions[s] = struct{}{}
	h.mu.Unlock()
	h.m.sockets.Inc()
	return s, nil
}

// forget drops an ended session and its subscriptions.
func (h *Hub) forget(s *Session, code int) {
	h.mu.Lock()
	_, ok := h.sessions[s]
	delete(h.sessions, s)
	for sb := range h.subs {
		if sb.sess == s {
			sb.ended = true
			delete(h.subs, sb)
		}
	}
	h.mu.Unlock()
	if ok {
		h.m.sockets.Dec()
		h.m.closedWith(code)
	}
}

// register adds a new subscription, BUFFERING, and starts its snapshot (resume: the client's
// resumeSeq).
func (h *Hub) register(sb *sub, resume *int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if sb.sess.isClosed() {
		return
	}
	sb.state = stBuffering
	h.subs[sb] = struct{}{}
	h.startSnapshot(sb, resume, false)
}

// unsubscribe ends the session's subscription id.
func (h *Hub) unsubscribe(s *Session, id string) {
	s.mu.Lock()
	sb := s.subs[id]
	s.mu.Unlock()
	if sb != nil {
		h.finish(sb, nil)
	}
}

// finish ends sb and reports whether it was running. The whole ending runs under the session's
// registration lock: the call that marks sb ended there is the only one that cancels its snapshot,
// waits for a message in flight (the send lock, taken inside the registration lock), queues final
// (its ending alerts.error, when given) and then frees its id; a later call finds it ended and
// returns without touching the id. A subscription is registered under the same lock, so one that
// reuses the id is registered after the previous one's error, or the error is never sent. (Only a
// closed session marks its subscriptions ended outside the lock: its ids are never reused.) The
// caller holds no lock.
func (h *Hub) finish(sb *sub, final []byte) bool {
	if final != nil && h.hooks.beforeEnding != nil {
		h.hooks.beforeEnding(sb.id)
	}
	s := sb.sess
	s.regMu.Lock()
	defer s.regMu.Unlock()
	h.mu.Lock()
	was := sb.ended
	sb.ended = true
	delete(h.subs, sb)
	h.mu.Unlock()
	if was {
		return false
	}
	if sb.cancel != nil {
		sb.cancel()
	}
	sb.sendMu.Lock()
	sb.sendMu.Unlock() //nolint:staticcheck // a barrier: a send in flight has finished
	if final != nil {
		if h.hooks.endingError != nil {
			h.hooks.endingError(sb.id)
		}
		s.deliver(final)
	}
	s.mu.Lock()
	if s.subs[sb.id] == sb {
		delete(s.subs, sb.id)
	}
	s.mu.Unlock()
	return true
}

// endSub ends a subscription with an alerts.error with its id (the caller holds no lock).
func (h *Hub) endSub(sb *sub, code, msg string) {
	h.finish(sb, errorFrame(sb.id, code, msg))
}

// resync puts sb back to BUFFERING with a fresh snapshot that resumes from its cursor (§4.3). The
// caller holds h.mu.
func (h *Hub) resync(sb *sub, reason string) {
	if sb.ended {
		return
	}
	sb.state, sb.buf = stBuffering, map[core.InstanceKey]time.Time{}
	if sb.inc != nil {
		sb.inc.buf = map[uuid.UUID]struct{}{}
	}
	sb.gen++
	h.m.resyncs.WithLabelValues(reason).Inc()
	if !sb.running {
		seq := sb.seq
		h.startSnapshot(sb, &seq, true)
	}
}

// startSnapshot runs sb's snapshot on its own goroutine, at most lim.snapshots at once; a resync
// during it restarts it (reset, from the cursor). The caller holds h.mu.
func (h *Hub) startSnapshot(sb *sub, resume *int64, reset bool) {
	sb.running = true
	snaps := h.snaps
	go func() {
		ctx := sb.ctx
		if snaps != nil {
			select {
			case snaps <- struct{}{}:
				defer func() { <-snaps }()
			case <-ctx.Done():
				h.mu.Lock()
				sb.running = false
				h.mu.Unlock()
				return
			}
		}
		for {
			h.mu.Lock()
			gen := sb.gen
			h.mu.Unlock()
			var err error
			if sb.inc != nil {
				err = h.incSnapshot(ctx, sb, reset, gen)
			} else {
				err = h.snapshot(ctx, sb, resume, reset, gen)
			}
			h.mu.Lock()
			switch {
			case sb.ended || ctx.Err() != nil:
				sb.running = false
				h.mu.Unlock()
				return
			case errors.Is(err, errRestart) || (err == nil && sb.gen != gen):
				seq := sb.seq
				resume, reset = &seq, true
				h.mu.Unlock()
				continue
			case err != nil:
				sb.running = false
				h.mu.Unlock()
				h.log.WarnContext(ctx, "alert feed snapshot failed", "subscription", sb.id, "error", err.Error())
				h.endSub(sb, reasonOf(err), "the snapshot could not be read")
				return
			}
			sb.state, sb.running = stCatchup, false
			h.mu.Unlock()
			h.kick()
			return
		}
	}()
}

// kick wakes the loop (a subscription is CATCHUP): non-blocking, at most one pending.
func (h *Hub) kick() {
	select {
	case h.wake <- struct{}{}:
	default:
	}
}

// genOf is sb's resync generation.
func (h *Hub) genOf(sb *sub) uint64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	return sb.gen
}

// pending is what the loop gathered for its next batches.
type pending struct {
	keys      map[core.OrgID]map[core.InstanceKey]time.Time
	rules     map[core.OrgID]map[uuid.UUID]struct{}
	incs      map[core.OrgID]map[uuid.UUID]struct{} // changed incidents (#695)
	n         int
	resyncAll bool
}

func newPending() *pending {
	return &pending{keys: map[core.OrgID]map[core.InstanceKey]time.Time{}, rules: map[core.OrgID]map[uuid.UUID]struct{}{},
		incs: map[core.OrgID]map[uuid.UUID]struct{}{}}
}

// addIncs adds ids to org's changed incidents.
func (p *pending) addIncs(org core.OrgID, ids map[uuid.UUID]struct{}) {
	if len(ids) == 0 {
		return
	}
	m := p.incs[org]
	if m == nil {
		m = map[uuid.UUID]struct{}{}
		p.incs[org] = m
	}
	for id := range ids {
		m[id] = struct{}{}
	}
}

// parseKey reads "org:rule:labels_hash hex".
func parseKey(payload string) (core.OrgID, core.InstanceKey, bool) {
	parts := strings.Split(payload, ":")
	if len(parts) != 3 {
		return core.OrgID{}, core.InstanceKey{}, false
	}
	org, err1 := uuid.Parse(parts[0])
	rule, err2 := uuid.Parse(parts[1])
	lh, err3 := hex.DecodeString(parts[2])
	if err1 != nil || err2 != nil || err3 != nil || len(lh) != 8 {
		return core.OrgID{}, core.InstanceKey{}, false
	}
	k := core.InstanceKey{Rule: rule}
	copy(k.LabelsHash[:], lh)
	return core.OrgID(org), k, true
}

// take adds one notice to p: a key to its organisation's batch and to every BUFFERING
// subscription of the organisation (over bufferMax: a resync), a rule to the rule changes.
func (h *Hub) take(p *pending, n core.Notice) {
	if h.hooks.gate != nil && !h.hooks.gate(n) {
		return
	}
	if h.hooks.dequeued != nil {
		h.hooks.dequeued(n)
	}
	now := time.Now()
	switch n.Channel {
	case core.NotifyAlertFeed:
		org, k, ok := parseKey(n.Payload)
		if !ok {
			return
		}
		m := p.keys[org]
		if m == nil {
			m = map[core.InstanceKey]time.Time{}
			p.keys[org] = m
		}
		if _, seen := m[k]; !seen {
			m[k] = now
			p.n++
		}
		h.mu.Lock()
		for sb := range h.subs {
			if sb.inc != nil || sb.state != stBuffering || sb.sess.rc.Org != org {
				continue
			}
			if _, seen := sb.buf[k]; !seen {
				sb.buf[k] = now
			}
			if len(sb.buf) > h.lim.bufferMax {
				h.resync(sb, resyncOverflow)
			}
		}
		h.mu.Unlock()
	case core.NotifyAlertingRules:
		parts := strings.Split(n.Payload, ":")
		if len(parts) != 2 {
			return
		}
		org, err1 := uuid.Parse(parts[0])
		rule, err2 := uuid.Parse(parts[1])
		if err1 != nil || err2 != nil {
			return
		}
		m := p.rules[core.OrgID(org)]
		if m == nil {
			m = map[uuid.UUID]struct{}{}
			p.rules[core.OrgID(org)] = m
		}
		m[rule] = struct{}{}
	case core.NotifyIncidentFeed:
		org, id, ok := parseIncident(n.Payload)
		if !ok {
			return
		}
		m := p.incs[org]
		if m == nil {
			m = map[uuid.UUID]struct{}{}
			p.incs[org] = m
		}
		if _, seen := m[id]; !seen {
			m[id] = struct{}{}
			p.n++
		}
		h.mu.Lock()
		for sb := range h.subs {
			if sb.inc == nil || sb.state != stBuffering || sb.sess.rc.Org != org {
				continue
			}
			sb.inc.buf[id] = struct{}{}
			if len(sb.inc.buf) > h.lim.bufferMax {
				h.resync(sb, resyncOverflow)
			}
		}
		h.mu.Unlock()
	}
}

// anyCatchup reports whether a subscription waits for its catch-up batch.
func (h *Hub) anyCatchup() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sb := range h.subs {
		if sb.state == stCatchup {
			return true
		}
	}
	return false
}

// loop is the hub's one goroutine of reads (§4.3): it takes a first notice (or a LISTEN, a wake
// or a retry), gathers for 20 ms or 2 000 keys (not while a subscription is CATCHUP), then runs
// the rule changes and one batch per organisation.
func (h *Hub) loop(ctx context.Context, out <-chan core.Notice, ready <-chan struct{}, lerr <-chan error) error {
	first := true
	retry := map[core.OrgID]map[core.InstanceKey]time.Time{}
	retryInc := map[core.OrgID]map[uuid.UUID]struct{}{}
	var retryAt <-chan time.Time
	for {
		p := newPending()
		select {
		case <-ctx.Done():
			return nil
		case err := <-lerr:
			if err != nil {
				h.log.ErrorContext(ctx, "alert feed listen failed", "error", err.Error())
			}
			return err
		case n := <-out:
			h.take(p, n)
		case <-ready:
			if first {
				// The first LISTEN: every subscription waits for it before its first read.
				first = false
				close(h.listening)
				continue
			}
			p.resyncAll = true
		case <-h.wake:
		case <-retryAt:
			retryAt = nil
		}
		end := time.Now().Add(h.lim.gather)
	gather:
		for p.n < h.lim.gatherKeys && !h.anyCatchup() {
			wait := time.Until(end)
			if wait <= 0 {
				break
			}
			select {
			case <-ctx.Done():
				return nil
			case n := <-out:
				h.take(p, n)
			case <-ready:
				p.resyncAll = true
			case <-h.wake:
				break gather
			case <-time.After(wait):
				break gather
			}
		}
		for org, ks := range retry {
			m := p.keys[org]
			if m == nil {
				m = map[core.InstanceKey]time.Time{}
				p.keys[org] = m
			}
			for k, at := range ks {
				if _, ok := m[k]; !ok {
					m[k] = at
				}
			}
		}
		clear(retry)
		for org, ids := range retryInc {
			p.addIncs(org, ids)
		}
		clear(retryInc)
		failed, failedInc := h.process(ctx, p)
		if len(failed) > 0 || len(failedInc) > 0 {
			retry, retryInc = failed, failedInc
			retryAt = time.After(h.lim.retry)
		}
	}
}

// process runs one round: resyncs after a LISTEN gap, the rule changes, then a batch per
// organisation with keys or a CATCHUP subscription, then an incident batch per organisation with
// changed incidents or a CATCHUP incident subscription (#695). It returns the keys and the
// incidents of the batches that failed (retried later).
func (h *Hub) process(ctx context.Context, p *pending) (map[core.OrgID]map[core.InstanceKey]time.Time, map[core.OrgID]map[uuid.UUID]struct{}) {
	if p.resyncAll {
		h.mu.Lock()
		for sb := range h.subs {
			h.resync(sb, resyncListen)
		}
		h.mu.Unlock()
	}
	for org, rules := range p.rules {
		h.rulesChanged(ctx, org, rules)
		p.addIncs(org, h.incRules(ctx, org, rules))
	}
	orgs := map[core.OrgID]bool{}
	for org := range p.keys {
		orgs[org] = true
	}
	incOrgs := map[core.OrgID]bool{}
	for org := range p.incs {
		incOrgs[org] = true
	}
	h.mu.Lock()
	for sb := range h.subs {
		switch {
		case sb.state != stCatchup:
		case sb.inc != nil:
			incOrgs[sb.sess.rc.Org] = true
		default:
			orgs[sb.sess.rc.Org] = true
		}
	}
	h.mu.Unlock()
	failed := map[core.OrgID]map[core.InstanceKey]time.Time{}
	for org := range orgs {
		if !h.batch(ctx, org, p.keys[org]) {
			if ks := p.keys[org]; len(ks) > 0 {
				failed[org] = ks
			} else {
				failed[org] = map[core.InstanceKey]time.Time{}
			}
		}
	}
	failedInc := map[core.OrgID]map[uuid.UUID]struct{}{}
	for org := range incOrgs {
		ids := p.incs[org]
		if ids == nil {
			ids = map[uuid.UUID]struct{}{}
		}
		if !h.incBatch(ctx, org, ids) {
			failedInc[org] = ids
		}
	}
	return failed, failedInc
}

// readable keeps the ids sb's principal may read: the rule read filter over the ids, and for an
// explicit subscription only its filter's rules.
func (h *Hub) readable(ctx context.Context, sb *sub, ids []uuid.UUID) (map[uuid.UUID]bool, error) {
	out := make(map[uuid.UUID]bool, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	if !sb.all {
		h.mu.Lock()
		for _, id := range ids {
			if _, ok := sb.rules[id]; ok {
				out[id] = true
			}
		}
		h.mu.Unlock()
		return out, nil
	}
	kept, err := h.o.RuleRead(ctx, sb.sess.rc, ids)
	if err != nil {
		return nil, err
	}
	for _, id := range kept {
		out[id] = true
	}
	return out, nil
}

// rulesChanged applies rule changes (§4.3): a rule deleted or no longer readable sends
// alerts.ruleRemoved to the subscriptions that had it (an explicit filter drops it); any other
// change resyncs them (its severity may have changed).
func (h *Hub) rulesChanged(ctx context.Context, org core.OrgID, changed map[uuid.UUID]struct{}) {
	ids := make([]uuid.UUID, 0, len(changed))
	for id := range changed {
		ids = append(ids, id)
	}
	h.mu.Lock()
	var subs []*sub
	for sb := range h.subs {
		if sb.inc != nil || sb.sess.rc.Org != org {
			continue
		}
		if sb.all {
			subs = append(subs, sb)
			continue
		}
		for _, id := range ids {
			if _, ok := sb.rules[id]; ok {
				subs = append(subs, sb)
				break
			}
		}
	}
	h.mu.Unlock()
	if len(subs) == 0 {
		return
	}
	var rules map[uuid.UUID]store.FeedRule
	err := h.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		rules, err = tx.FeedRules(ctx, ids)
		return err
	})
	if err != nil {
		h.log.WarnContext(ctx, "alert feed rule read failed", "error", err.Error())
		h.mu.Lock()
		for _, sb := range subs {
			h.resync(sb, resyncRule)
		}
		h.mu.Unlock()
		return
	}
	for _, sb := range subs {
		kept, err := h.o.RuleRead(ctx, sb.sess.rc, ids)
		if err != nil {
			h.endSub(sb, core.ReasonStoreUnavailable, "the rule read filter failed")
			continue
		}
		readable := make(map[uuid.UUID]bool, len(kept))
		for _, id := range kept {
			readable[id] = true
		}
		// The removals are sent under the subscription's send lock after its in-flight snapshot is
		// invalidated (the generation moves, so it restarts without the rule and none of its held
		// frames is sent): no row of a removed rule follows its alerts.ruleRemoved.
		resync := false
		var removed []string
		sb.sendMu.Lock()
		h.mu.Lock()
		for _, id := range ids {
			_, had := sb.rules[id]
			if !sb.all && !had {
				continue
			}
			r, ok := rules[id]
			switch {
			case !ok:
				// Not a rule of the organisation (any more): nothing to show or remove.
			case r.Deleted || !readable[id]:
				removed = append(removed, r.UID)
				delete(sb.rules, id)
			default:
				resync = true
			}
		}
		if len(removed) > 0 {
			sb.gen++
		}
		ended := sb.ended
		h.mu.Unlock()
		if !ended {
			for _, uid := range removed {
				sb.sess.deliver(ruleRemovedFrame(sb.id, uid))
			}
		}
		sb.sendMu.Unlock()
		if resync {
			h.mu.Lock()
			h.resync(sb, resyncRule)
			h.mu.Unlock()
		}
	}
}

// resolve maps a filter's uids to the live rules rc may read; nil when one is unknown, deleted
// or filtered (not_found).
func (h *Hub) resolve(ctx context.Context, rc *core.RequestCtx, uids []string) (map[uuid.UUID]string, error) {
	var found map[string]uuid.UUID
	err := h.o.DB.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		found, err = tx.FeedRuleIDs(ctx, uids)
		return err
	})
	if err != nil {
		return nil, err
	}
	out := make(map[uuid.UUID]string, len(uids))
	ids := make([]uuid.UUID, 0, len(uids))
	for _, u := range uids {
		id, ok := found[u]
		if !ok {
			return nil, nil
		}
		if _, dup := out[id]; !dup {
			ids = append(ids, id)
		}
		out[id] = u
	}
	kept, err := h.o.RuleRead(ctx, rc, ids)
	if err != nil {
		return nil, err
	}
	if len(kept) != len(ids) {
		return nil, nil
	}
	return out, nil
}
