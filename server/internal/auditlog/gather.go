package auditlog

import (
	"context"
	"log/slog"
	"net/netip"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

type Gatherer struct {
	every time.Duration
	tx    func(ctx context.Context, fn func(context.Context, *store.OrgTx) error) error
}

func NewGatherer(db *store.Db, org core.OrgID, log *slog.Logger) *Gatherer {
	return &Gatherer{tx: func(ctx context.Context, fn func(context.Context, *store.OrgTx) error) error { return db.Tx(ctx, org, fn) }}
}
func (g *Gatherer) Note(r core.Refusal)             {}
func (g *Gatherer) Write(ctx context.Context) error { return nil }
func (g *Gatherer) Run(ctx context.Context)         {}

type heaviest struct{ cells []cell }
type cell struct {
	net         netip.Prefix
	count, over int64
}

func (h *heaviest) add(a netip.Addr) {}
func (h *heaviest) merge(o heaviest) {}
func (h *heaviest) top() []topAddress { return nil }

type topAddress struct {
	Address string `json:"address"`
	AtLeast int64  `json:"atLeast"`
}

const keptAddresses, shownAddresses = 32, 10

func (h *heaviest) only(count int64) netip.Addr { return netip.Addr{} }
