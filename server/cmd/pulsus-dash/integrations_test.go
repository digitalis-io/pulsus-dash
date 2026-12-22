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

// TestRegisterIncidentio (#756, T18-021): serve registers the incident.io kind, whose newest message
// wins and whose host is the fixed one, also with egress.allow_http.
func TestRegisterIncidentio(t *testing.T) {
	cfg := &config.Config{}
	cfg.Egress.AllowHTTP = true
	if err := registerIntegrations(cfg, prometheus.NewRegistry(), slog.New(slog.DiscardHandler)); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(notify.Kinds(), "incidentio") || !notify.IsOrdered("incidentio") {
		t.Fatalf("kinds %v: incidentio is missing or not ordered", notify.Kinds())
	}
	n, _ := notify.Lookup("incidentio")
	const token = `","token":{"value":"t"}}`
	if err := n.Validate(json.RawMessage(`{"url":"http://api.incident.io/v2/alert_events/http/abc` + token)); err == nil {
		t.Error("an http URL is accepted")
	}
	if got := n.(notify.HostOf).HostOf(json.RawMessage(`{"url":"https://api.incident.io/v2/alert_events/http/abc`+token), nil); got != "api.incident.io" {
		t.Errorf("host %q, want api.incident.io", got)
	}
}
