package main

import (
	"context"
	"log/slog"
	"os"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/selfprofile"
)

// startSelfProfiles begins to send the server's own profiles if selftelemetry.profiles.enabled is true (T19-019). It
// returns what ends that.
func startSelfProfiles(ctx context.Context, cfg *config.Config, credentials string, reg prometheus.Registerer, logger *slog.Logger) (func(), error) {
	s := cfg.SelfTelemetry
	if !s.Profiles.Enabled {
		selfprofile.Off()
		return func() {}, nil
	}
	node := s.Node
	if node == "" {
		var err error
		if node, err = os.Hostname(); err != nil {
			logger.Warn("self_profiles_without_node", "error", err.Error(), "help", "set selftelemetry.node to tell this server from others")
		}
	}
	p, err := selfprofile.New(selfprofile.Options{URL: s.URL, Tenant: s.Tenant, Database: s.Database, Credentials: credentials,
		Version: core.Version, Node: node, Interval: time.Duration(s.Profiles.Interval), Logger: logger, Registerer: reg})
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		p.Run(ctx)
	}()
	logger.Info("sending the server's own profiles", "interval", time.Duration(s.Profiles.Interval).String())
	return func() {
		cancel()
		<-done
	}, nil
}
