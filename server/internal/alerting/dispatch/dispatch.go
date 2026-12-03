// Package dispatch is the notification producer (#601, T16 §4.8, ADR-0076).
package dispatch

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Timing are a route's group timings.
type Timing struct{ GroupWait, GroupInterval, RepeatInterval time.Duration }

// DefaultTiming are the default route's timings (T16 §4.8).
var DefaultTiming = Timing{10 * time.Second, 5 * time.Minute, 4 * time.Hour}

// Options configure a Dispatcher.
type Options struct {
	DB          *store.Db
	Clock       func() time.Time
	PublicURL   string
	JobLifetime time.Duration
	Timing      Timing
	Budget      time.Duration
	Logger      *slog.Logger
	Registerer  prometheus.Registerer
}

// Dispatcher is the leader's dispatcher.
type Dispatcher struct {
	o     Options
	hooks hooks
}

type hookPoint int

const (
	hookIngestBeforeCommit hookPoint = iota
	hookIngestCommitted
	hookFlushAfterNflog
	hookFlushCommitted
)

type hooks struct {
	at func(p hookPoint, reason string) error
}

// New returns a dispatcher.
func New(o Options) (*Dispatcher, error) { return &Dispatcher{o: o}, nil }

// writer is the term's fenced writer (*leader.Writer).
type writer interface {
	Fence() core.Fence
	Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error
}

// Work is the leader's dispatch pass.
func (d *Dispatcher) Work(ctx context.Context, w *leader.Writer) error { return d.work(ctx, w) }

func (d *Dispatcher) work(context.Context, writer) error { return nil }

// EndTerm forgets the term's state.
func (d *Dispatcher) EndTerm() {}

// PruneCounts are the rows one retention run deleted.
type PruneCounts = store.PruneDispatchCounts

// Prune runs the retention.
func (d *Dispatcher) Prune(context.Context, time.Time) (PruneCounts, error) {
	return PruneCounts{}, nil
}

// Member is a sent identity.
type Member struct {
	Key   [24]byte
	State string
	Start time.Time
}

// Bytes is the member's key bytes.
func (m Member) Bytes() [33]byte { return [33]byte{} }

// Episode is one run of a fingerprint in one state.
type Episode struct {
	Member
	Labels  map[string]string
	End     *time.Time
	EventID int64
	Origin  time.Time
}

// Event is one parsed outbox event.
type Event struct {
	ID      int64
	Key     [24]byte
	State   string
	At      time.Time
	Labels  map[string]string
	Visible time.Time
}

// Last is a lineage's latest row.
type Last struct {
	Found  bool
	Seq    int64
	Firing []Member
	SentAt time.Time
}

// Window is a group at its deadline.
type Window struct{ Active, Resolved []Episode }

// Decision is a flush's decision.
type Decision struct {
	Send           bool
	Reason, Status string
}

// Fold folds one event into a fingerprint's episodes.
func Fold(eps []Episode, _ Event) []Episode { return eps }

// WindowAt is the window at w.
func WindowAt([]Episode, Last, time.Time) Window { return Window{} }

// Decide decides a flush.
func Decide(Last, Window, time.Time, Timing, bool) Decision { return Decision{} }

// SetHash hashes a member set.
func SetHash([]Member) [32]byte { return [32]byte{} }

// GroupKey is the default route's group key of a rule.
func GroupKey(uuid.UUID) string { return "" }

// NflogKey is an nflog row's key.
func NflogKey(core.OrgID, uuid.UUID, int64) [32]byte { return [32]byte{} }

func parseEvent(store.DispatchEvent) (Event, bool, error) { return Event{}, false, nil }

func sentJSON([]Episode) []byte { return nil }

func hexKey([24]byte) string { return "" }

type ruleInfo struct {
	ID                   uuid.UUID
	UID, Title, Severity string
	Annotations          map[string]string
}

func buildNotification(ruleInfo, Decision, Window, bool, string) notify.Notification {
	return notify.Notification{}
}
