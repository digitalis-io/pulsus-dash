package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/auditlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/otlplogs"
)

// auditCopyService is the one label of the copy's lines at the source.
const auditCopyService = "pulsus-dash-audit"

// startAuditCopy begins to send a copy of the audit log if audit_copy.enabled is true (ENT-019). It returns what waits for its end, which comes with ctx.
func startAuditCopy(ctx context.Context, cfg *config.Config, credentials string, audit *auditlog.Service, org core.OrgID, reg prometheus.Registerer, logger *slog.Logger) (func(), error) {
	a := cfg.AuditCopy
	if !a.Enabled {
		return func() {}, nil
	}
	to, err := otlplogs.New(otlplogs.Options{URL: a.URL, Tenant: *a.Tenant, Database: a.Database, Credentials: credentials, Service: auditCopyService})
	if err != nil {
		return nil, err
	}
	c, err := audit.Copier(org, to, time.Duration(a.MaxAge), logger, reg)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		c.Run(ctx)
	}()
	logger.Info("sending a copy of the audit log", "tenant", *a.Tenant, "max_age", time.Duration(a.MaxAge).String())
	return func() {
		cancel()
		<-done
	}, nil
}
