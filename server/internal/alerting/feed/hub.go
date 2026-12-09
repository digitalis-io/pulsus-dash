// Package feed is the live alert feed (#640 §4.3, T16 §4.15): one hub per replica LISTENs on
// dash_alert_feed and dash_alerting_rules, re-reads every changed instance and fans the rows, and
// every ack and unack as its own frame in commit order, out to the subscriptions of its sockets.
package feed

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// ErrTooManySockets is an Open past the hub's socket cap (503 feed.full).
var ErrTooManySockets = errors.New("feed: too many sockets")

// Options are the hub's dependencies.
type Options struct {
	DB         *store.Db
	Policies   redact.Loader
	Secrets    *secrets.Store
	RuleRead   core.RuleReadFilter
	Logger     *slog.Logger
	Registerer prometheus.Registerer
	Now        func() time.Time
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
}

func defaultLimits() limits {
	return limits{sockets: 1000, subs: 16, uids: 50, gather: 20 * time.Millisecond, gatherKeys: 2000, snapshotHigh: 8 << 20,
		snapshotWait: 30 * time.Second, queueMax: 32 << 20, bufferMax: 100_000, retry: time.Second, snapshots: 4,
		snapshotPage: 5000, frame: 500, ackPage: 1000}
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
}

// Hub is one replica's feed.
type Hub struct {
	o      Options
	lim    limits
	hooks  hooks
	listen func(ctx context.Context, chs []core.NotifyChannel, out chan<- core.Notice, ready chan<- struct{}) error
}

// New returns a hub; Run starts it.
func New(o Options) *Hub {
	h := &Hub{o: o, lim: defaultLimits()}
	if o.DB != nil {
		h.listen = o.DB.ListenNotices
	}
	return h
}

// Run LISTENs and runs the loop until ctx ends; every socket is then closed with 1001.
func (h *Hub) Run(ctx context.Context) error {
	<-ctx.Done()
	return nil
}

// Open registers one socket of rc's principal.
func (h *Hub) Open(rc *core.RequestCtx) (*Session, error) {
	return nil, errors.New("feed: not implemented")
}

// CloseReason is why the server ended a session: the WebSocket close code and its text.
type CloseReason struct {
	Code int
	Text string
}

// Session is one socket's state: its subscriptions and its queue of server messages.
type Session struct {
	out  chan []byte
	done chan struct{}
}

// Handle applies one client message; an error closes the socket with 1008.
func (s *Session) Handle(ctx context.Context, msg []byte) error {
	return errors.New("feed: not implemented")
}

// Out is the session's server messages, in order.
func (s *Session) Out() <-chan []byte { return s.out }

// Done is closed when the session ends.
func (s *Session) Done() <-chan struct{} { return s.done }

// Reason is why the server ended the session (zero while it runs or when the client did).
func (s *Session) Reason() CloseReason { return CloseReason{} }

// Close ends the session (the socket closed).
func (s *Session) Close() {}

// deliver queues one server message; it never blocks.
func (s *Session) deliver(b []byte) {}

// peakQueued is the most bytes the session ever held queued.
func (s *Session) peakQueued() int { return 0 }

// snapshotTime is the server time (reads and encoding) of the session's snapshots so far.
func (s *Session) snapshotTime() time.Duration { return 0 }

// PruneAckLog deletes, per organisation, the ack log's contiguous prefix older than keep.
func PruneAckLog(ctx context.Context, db *store.Db, keep time.Duration, now time.Time) (int64, error) {
	return 0, errors.New("feed: not implemented")
}
