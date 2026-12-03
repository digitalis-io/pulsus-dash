// Package backlog measures the alerting backlog on every process (ADR-0073 §11, T16-039, #580):
// the outbox events the dispatcher has not ingested and the unfinished delivery jobs, over every
// organisation. It runs whether delivery and dispatch are enabled or not, leader or not, so a
// backlog that nothing consumes is still visible.
package backlog

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// DefaultEvery is the refresh interval.
const DefaultEvery = 15 * time.Second

// refreshTimeout bounds one refresh over every organisation.
const refreshTimeout = 10 * time.Second

// Options are the refresher's dependencies. Every 0 is DefaultEvery; Now nil is time.Now; a nil
// Registerer keeps the gauges unregistered.
type Options struct {
	DB         *store.Db
	Every      time.Duration
	Now        func() time.Time
	Registerer prometheus.Registerer
	Logger     *slog.Logger
}

// Refresher owns the four backlog gauges.
type Refresher struct {
	o             Options
	log           *slog.Logger
	outbox        prometheus.Gauge
	outboxOldest  prometheus.Gauge
	jobs          prometheus.Gauge
	jobsOldestDue prometheus.Gauge
}

// New returns a refresher with its gauges registered on o.Registerer.
func New(o Options) (*Refresher, error) {
	if o.Every <= 0 {
		o.Every = DefaultEvery
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	r := &Refresher{o: o, log: o.Logger,
		outbox: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_outbox_pending",
			Help: "Outbox events not yet ingested by the dispatcher, over every organisation."}),
		outboxOldest: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_outbox_oldest_pending_seconds",
			Help: "Age of the oldest pending outbox event since it became visible."}),
		jobs: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_delivery_jobs_pending",
			Help: "Delivery jobs not yet finished, over every organisation."}),
		jobsOldestDue: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_delivery_oldest_due_seconds",
			Help: "Age of the oldest due pending delivery job (0 while none is due)."}),
	}
	if r.log == nil {
		r.log = slog.New(slog.DiscardHandler)
	}
	if o.Registerer != nil {
		for _, c := range []prometheus.Collector{r.outbox, r.outboxOldest, r.jobs, r.jobsOldestDue} {
			if err := o.Registerer.Register(c); err != nil {
				return nil, fmt.Errorf("backlog metrics: %w", err)
			}
		}
	}
	return r, nil
}

// Refresh reads every organisation's backlog, each in its own organisation-bound transaction, and
// sets the gauges. On any failure the gauges keep their previous values and the error is returned.
func (r *Refresher) Refresh(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, refreshTimeout)
	defer cancel()
	orgs, err := r.o.DB.AlertingOrgIDs(ctx)
	if err != nil {
		return err
	}
	var events, jobs int64
	var oldestEvent, oldestDue *time.Time
	for _, org := range orgs {
		err := r.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			p, err := tx.DispatchProbe(ctx)
			if err != nil {
				return err
			}
			n, due, err := tx.DeliveryJobsStats(ctx)
			if err != nil {
				return err
			}
			events, jobs = events+p.Pending, jobs+n
			oldestEvent, oldestDue = earliest(oldestEvent, p.Oldest), earliest(oldestDue, due)
			return nil
		})
		if err != nil {
			return fmt.Errorf("backlog of %s: %w", org, err)
		}
	}
	now := r.o.Now()
	r.outbox.Set(float64(events))
	r.outboxOldest.Set(age(now, oldestEvent))
	r.jobs.Set(float64(jobs))
	r.jobsOldestDue.Set(age(now, oldestDue))
	return nil
}

// Run refreshes now and every Every until ctx ends. A failure is logged once per failing streak
// (alerting_backlog_failed).
func (r *Refresher) Run(ctx context.Context) {
	t := time.NewTicker(r.o.Every)
	defer t.Stop()
	failing := false
	for {
		err := r.Refresh(ctx)
		switch {
		case err != nil && ctx.Err() == nil && !failing:
			r.log.Warn("alerting_backlog_failed", "error", err.Error())
			failing = true
		case err == nil:
			failing = false
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func earliest(a, b *time.Time) *time.Time {
	if a == nil || (b != nil && b.Before(*a)) {
		return b
	}
	return a
}

// age is now − t in seconds, 0 for none or a time in the future.
func age(now time.Time, t *time.Time) float64 {
	if t == nil {
		return 0
	}
	return max(0, now.Sub(*t).Seconds())
}
