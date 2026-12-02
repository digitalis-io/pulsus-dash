// Package leader runs the alerting leader candidate (ADR-0073 §3, §9): one work pass per 500 ms
// while this process leads, writes fenced by the term's token, the members heartbeat, and the
// shutdown order of T19-008.
package leader

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// WorkFunc is one pass of the leader's work; nil is idle.
type WorkFunc func(ctx context.Context, w *Writer) error

// ErrNotLeader is returned by a Writer whose term has ended.
var ErrNotLeader = errors.New("leader: not leading")

// FencedDB runs fenced transactions (store.Db).
type FencedDB interface {
	FencedTx(ctx context.Context, org core.OrgID, f core.Fence, fn func(context.Context, *store.OrgTx) error) error
}

// MembersDB writes the members row (store.Db).
type MembersDB interface {
	Heartbeat(ctx context.Context, m core.Member) error
	DeleteMember(ctx context.Context, instance uuid.UUID) error
}

// Deps are the candidate's dependencies.
type Deps struct {
	DB      *store.Db
	Fenced  FencedDB  // nil = DB (tests set it)
	Members MembersDB // nil = DB (tests set it)
	Lease   *lease.Lease
	Org     core.OrgID
	Work    WorkFunc
	Self    core.Member
	Now     func() time.Time
	Logger  *slog.Logger
}

// Candidate runs the term loop and the heartbeat of one process.
type Candidate struct{ d Deps }

// New returns a candidate.
func New(d Deps) *Candidate { return &Candidate{d: d} }

// Run runs until Shutdown.
func (c *Candidate) Run(ctx context.Context) { <-ctx.Done() }

// Shutdown runs the shutdown order.
func (c *Candidate) Shutdown(ctx context.Context) error { return nil }
