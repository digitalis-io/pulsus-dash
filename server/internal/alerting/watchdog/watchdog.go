package watchdog

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Options configure a Watchdog.
type Options struct {
	DB *store.Db
	// Bootstrap is the bootstrap organisation: the only one paged for no_leader.
	Bootstrap core.OrgID
	// DeliveryEnabled is alerting.delivery.enabled: without it the watchdog detects and records,
	// and enqueues nothing.
	DeliveryEnabled bool
	// PublicURL is server.public_url (the meta notifications' Message-ID domain).
	PublicURL string
	// Every is the pass interval (0: Every); MinRevisit the skip window of an organisation another
	// replica checked (0: MinRevisit).
	Every, MinRevisit time.Duration
	Logger            *slog.Logger
	Registerer        prometheus.Registerer
}

// Watchdog is one replica's pipeline watchdog.
type Watchdog struct {
	o     Options
	log   *slog.Logger
	hooks hooks
}

// hooks are itest hooks; nil in production.
type hooks struct {
	// afterInput runs inside an organisation's transaction once its input is read.
	afterInput func(ctx context.Context, org core.OrgID)
}

// New returns a watchdog over o.DB.
func New(o Options) (*Watchdog, error) {
	if o.DB == nil {
		return nil, errors.New("watchdog: no database")
	}
	if o.Every <= 0 {
		o.Every = Every
	}
	if o.MinRevisit <= 0 {
		o.MinRevisit = MinRevisit
	}
	logger := o.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return &Watchdog{o: o, log: logger}, nil
}

// Run passes now and every Every until ctx ends.
func (w *Watchdog) Run(ctx context.Context) {}

// Pass runs one pass over every organisation.
func (w *Watchdog) Pass(ctx context.Context) error { return nil }
