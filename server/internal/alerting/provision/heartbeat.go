// Package provision is the alerting leader's provisioning step (#645 §3.8, T19 §4.6): after the
// evaluator and the dispatcher, the leader, and only it, keeps the deployment heartbeat's contact
// point as its own alerting.heartbeat references say and reports the outcome in
// deployment_heartbeat, where every replica's status route reads it. API replicas, standbys and
// workers never provision, and a term that has ended writes nothing (fenced).
package provision

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

const (
	// defaultEvery is the re-check interval after a term's first pass.
	defaultEvery = 5 * time.Minute
	// retryFirst and retryMax are the backoff after a failed pass (5 s doubling to 60 s).
	retryFirst = 5 * time.Second
	retryMax   = time.Minute
)

// Options configure a Heartbeat.
type Options struct {
	Contacts *contacts.Service
	// Spec is the receiver this process's alerting.heartbeat references resolve to; nil when they
	// are unset (the leader then provisions nothing and reports unconfigured).
	Spec *contacts.HeartbeatSpec
	// Every is the re-check interval (default 5 min; itests shorten it).
	Every      time.Duration
	Logger     *slog.Logger
	Registerer prometheus.Registerer
}

// Heartbeat is the leader's deployment-heartbeat step. Work is called by one pass at a time.
type Heartbeat struct {
	o     Options
	log   *slog.Logger
	gauge *prometheus.GaugeVec

	mu      sync.Mutex
	fence   core.Fence
	next    time.Time
	backoff time.Duration
	warned  bool
}

// states are the gauge's label values.
var states = []core.DeploymentHeartbeat{core.DeploymentUnconfigured, core.DeploymentPending, core.DeploymentConflict, core.DeploymentProvisioned}

// New returns the step, registering dash_alerting_heartbeat_deployment on o.Registerer.
func New(o Options) (*Heartbeat, error) {
	if o.Contacts == nil {
		return nil, errors.New("provision: no contact-point service")
	}
	if o.Every <= 0 {
		o.Every = defaultEvery
	}
	logger := o.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	h := &Heartbeat{o: o, log: logger, gauge: prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: "dash_alerting_heartbeat_deployment",
		Help: "On the alerting leader, 1 on the deployment heartbeat state it last reported (unconfigured, pending, conflict, provisioned); 0 elsewhere."},
		[]string{"state"})}
	for _, s := range states {
		h.gauge.WithLabelValues(string(s))
	}
	if o.Registerer != nil {
		if err := o.Registerer.Register(h.gauge); err != nil {
			return nil, fmt.Errorf("provision: metrics: %w", err)
		}
	}
	return h, nil
}

// writer is the term's fenced writer (*leader.Writer).
type writer interface {
	Fence() core.Fence
	Org() core.OrgID
	Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error
}

// Work is the step (leader.WorkFunc): on a term's first pass, then every Every (after a failure
// 5 s, doubling to 60 s). It returns only core.ErrFenced or leader.ErrNotLeader; every other
// failure goes to the deployment_heartbeat row as pending.
func (h *Heartbeat) Work(ctx context.Context, w *leader.Writer) error { return h.work(ctx, w) }

// EndTerm zeroes the gauge (the term ended, or serve shuts down).
func (h *Heartbeat) EndTerm() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.fence = core.Fence{}
	h.set("")
}

// set puts the gauge at 1 on state and 0 elsewhere ("" zeroes it).
func (h *Heartbeat) set(state core.DeploymentHeartbeat) {
	for _, s := range states {
		v := 0.0
		if s == state {
			v = 1
		}
		h.gauge.WithLabelValues(string(s)).Set(v)
	}
}

func fenced(err error) bool {
	return errors.Is(err, core.ErrFenced) || errors.Is(err, leader.ErrNotLeader)
}

func (h *Heartbeat) work(ctx context.Context, w writer) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	f := w.Fence()
	if f != h.fence {
		h.fence, h.next, h.backoff, h.warned = f, time.Time{}, 0, false
	}
	if time.Now().Before(h.next) {
		return nil
	}
	var state core.DeploymentHeartbeat
	var reason string
	var failed error
	pointLive := false
	err := w.Write(ctx, w.Org(), func(ctx context.Context, tx *store.OrgTx) error {
		st, rs, err := h.o.Contacts.ProvisionHeartbeat(ctx, tx, h.o.Spec)
		state, reason = st, rs
		if err != nil {
			failed = err
			return err
		}
		if err := tx.UpsertDeploymentHeartbeat(ctx, st, rs, f.Token); err != nil {
			return err
		}
		d, err := tx.DeploymentHeartbeat(ctx)
		pointLive = d != nil && d.ContactPoint != nil
		return err
	})
	switch {
	case fenced(err):
		return err
	case err != nil && ctx.Err() != nil:
		return nil // the pass ended; the next term starts over
	case err != nil:
		if failed == nil {
			state, reason = core.DeploymentPending, contacts.ReasonDB
		}
		// The failed transaction rolled back; a second one reports it (when Postgres is up).
		if werr := w.Write(ctx, w.Org(), func(ctx context.Context, tx *store.OrgTx) error {
			return tx.UpsertDeploymentHeartbeat(ctx, core.DeploymentPending, reason, f.Token)
		}); fenced(werr) {
			return werr
		}
		h.backoff = min(max(2*h.backoff, retryFirst), retryMax)
		h.next = time.Now().Add(h.backoff)
		h.set(core.DeploymentPending)
		h.log.Warn("alerting_deployment_heartbeat_failed", "reason", reason, "retry_in", h.backoff.String(), "error", err.Error())
		return nil
	}
	h.backoff = 0
	h.next = time.Now().Add(h.o.Every)
	h.set(state)
	switch state {
	case core.DeploymentUnconfigured:
		if !h.warned {
			h.warned = true
			h.log.Warn("alerting_deployment_heartbeat_unconfigured", "point_live", pointLive)
		}
	case core.DeploymentConflict:
		h.log.Warn("alerting_deployment_heartbeat_conflict", "reason", reason)
	}
	return nil
}
