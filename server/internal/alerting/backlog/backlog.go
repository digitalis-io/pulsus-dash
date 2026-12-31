// Package backlog measures the alerting backlog on every process (ADR-0073 §11, T16-039, #580):
// the outbox events the dispatcher has not ingested and the unfinished delivery jobs, over every
// organisation, and the incident grouper's lag (#678). It runs whether delivery and dispatch are
// enabled or not, leader or not, so a backlog that nothing consumes is still visible.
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

// Options are the refresher's dependencies. Every 0 is DefaultEvery; a nil Registerer keeps the
// gauges unregistered. The ages are computed by Postgres: no local clock is read.
type Options struct {
	DB         *store.Db
	Every      time.Duration
	Registerer prometheus.Registerer
	Logger     *slog.Logger
}

// Refresher owns the backlog gauges.
type Refresher struct {
	o             Options
	log           *slog.Logger
	outbox        prometheus.Gauge
	outboxOldest  prometheus.Gauge
	jobs          prometheus.Gauge
	jobsOldestDue prometheus.Gauge
	// The jobs that only tell alerts after a silence (ADR-0098): they wait behind the others, for hours where a receiver has a low limit.
	muted, mutedOldestDue prometheus.Gauge
	grouperLag            prometheus.Gauge
}

// New returns a refresher with its gauges registered on o.Registerer.
func New(o Options) (*Refresher, error) {
	if o.Every <= 0 {
		o.Every = DefaultEvery
	}
	r := &Refresher{o: o, log: o.Logger,
		outbox: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_outbox_pending",
			Help: "Outbox events not yet ingested by the dispatcher, over every organisation."}),
		outboxOldest: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_outbox_oldest_pending_seconds",
			Help: "Age of the oldest pending outbox event since it became visible."}),
		jobs: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_delivery_jobs_pending",
			Help: "Delivery jobs not yet finished, over every organisation, but those after a silence."}),
		jobsOldestDue: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_delivery_oldest_due_seconds",
			Help: "Age of the oldest due pending delivery job, but those after a silence (0 while none is due)."}),
		muted: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_delivery_after_mute_jobs_pending",
			Help: "Delivery jobs not yet finished that only tell alerts after a silence, over every organisation."}),
		mutedOldestDue: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_delivery_after_mute_oldest_due_seconds",
			Help: "Age of the oldest due pending delivery job that only tells alerts after a silence (0 while none is due)."}),
		grouperLag: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_incident_grouper_lag_seconds",
			Help: "Age of the oldest transition event the incident grouper has not read, over every organisation (0 for none)."}),
	}
	if r.log == nil {
		r.log = slog.New(slog.DiscardHandler)
	}
	if o.Registerer != nil {
		for _, c := range []prometheus.Collector{r.outbox, r.outboxOldest, r.jobs, r.jobsOldestDue, r.muted, r.mutedOldestDue, r.grouperLag} {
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
	var sum store.Backlog
	var lag float64
	for _, org := range orgs {
		err := r.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			b, err := tx.BacklogProbe(ctx)
			if err != nil {
				return err
			}
			sum.Events, sum.Jobs = sum.Events+b.Events, sum.Jobs+b.Jobs
			sum.EventsAgeSec, sum.JobsDueAgeSec = max(sum.EventsAgeSec, b.EventsAgeSec), max(sum.JobsDueAgeSec, b.JobsDueAgeSec)
			sum.MutedJobs, sum.MutedDueAgeSec = sum.MutedJobs+b.MutedJobs, max(sum.MutedDueAgeSec, b.MutedDueAgeSec)
			l, err := tx.GrouperLag(ctx)
			if err != nil {
				return err
			}
			lag = max(lag, l)
			return nil
		})
		if err != nil {
			return fmt.Errorf("backlog of %s: %w", org, err)
		}
	}
	r.outbox.Set(float64(sum.Events))
	r.outboxOldest.Set(sum.EventsAgeSec)
	r.jobs.Set(float64(sum.Jobs))
	r.jobsOldestDue.Set(sum.JobsDueAgeSec)
	r.muted.Set(float64(sum.MutedJobs))
	r.mutedOldestDue.Set(sum.MutedDueAgeSec)
	r.grouperLag.Set(lag)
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
