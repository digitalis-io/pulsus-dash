package main

import (
	"encoding/json"
	"log/slog"
	"slices"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// TestRegisterTeams (#755): serve registers the Microsoft Teams kind, and egress.allow_http does not
// let it take an http URL.
func TestRegisterTeams(t *testing.T) {
	cfg := &config.Config{}
	cfg.Egress.AllowHTTP = true
	if err := registerIntegrations(cfg, prometheus.NewRegistry(), slog.New(slog.DiscardHandler)); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(notify.Kinds(), "teams") {
		t.Fatalf("kinds %v lack teams", notify.Kinds())
	}
	n, _ := notify.Lookup("teams")
	if err := n.Validate(json.RawMessage(`{"url":{"value":"http://flows.example.test/x"}}`)); err == nil {
		t.Error("an http URL is accepted")
	}
}
