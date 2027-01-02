package main

import (
	"context"
	"io"
	"log/slog"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/auditlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// startAuditLines begins to write the audit log as lines if log.audit says where (ENT-019); stream is where logger writes. It returns what ends it and waits a little for that.
func startAuditLines(ctx context.Context, cfg config.Log, stream io.Writer, audit *auditlog.Service, org core.OrgID, reg prometheus.Registerer, logger *slog.Logger) (func(), error) {
	if cfg.Audit == "" {
		return func() {}, nil
	}
	to := auditlog.LineTo{Stream: stream, Text: cfg.Format == "text"}
	if cfg.Audit != config.LogStream {
		to.File = cfg.Audit
	}
	w, err := audit.Lines(org, to, logger, reg)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		w.Run(ctx)
	}()
	logger.Info("writing the audit log as lines", "to", cfg.Audit)
	return func() {
		cancel()
		select {
		case <-done:
		case <-time.After(2 * time.Second): // the write hangs: it holds nothing, and its lines are written again. No word of it, as the log itself may be what hangs
		}
	}, nil
}
