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
	const rest = `","token":{"value":"t"}}`
	if err := n.Validate(json.RawMessage(`{"url":"http://api.incident.io/v2/alert_events/http/abc` + rest)); err == nil {
		t.Error("an http URL is accepted")
	}
	if got := n.(notify.HostOf).HostOf(json.RawMessage(`{"url":"https://api.incident.io/v2/alert_events/http/abc`+rest), nil); got != "api.incident.io" {
		t.Errorf("host %q, want api.incident.io", got)
	}
}

// TestRegisterJira (#757, T18-021): serve registers the Jira kind, whose newest message wins and whose
// tickets the worker keeps; it takes an http URL exactly when egress.allow_http is on.
func TestRegisterJira(t *testing.T) {
	for _, allow := range []bool{false, true} {
		cfg := &config.Config{}
		cfg.Egress.AllowHTTP = allow
		if err := registerIntegrations(cfg, prometheus.NewRegistry(), slog.New(slog.DiscardHandler)); err != nil {
			t.Fatal(err)
		}
		if !slices.Contains(notify.Kinds(), "jira") || !notify.IsOrdered("jira") {
			t.Fatalf("kinds %v: jira is missing or not ordered", notify.Kinds())
		}
		n, _ := notify.Lookup("jira")
		if _, ok := n.(notify.Ticketed); !ok {
			t.Error("the kind keeps no tickets")
		}
		err := n.Validate(json.RawMessage(`{"url":"http://jira.example.test","deployment":"datacenter","token":{"value":"t"},"project":"OPS","issueType":"Task","resolvedStatus":"Done"}`))
		if (err == nil) != allow {
			t.Errorf("an http URL with allow_http %v: %v", allow, err)
		}
	}
}
