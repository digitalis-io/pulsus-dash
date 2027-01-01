package config

import (
	"strings"
	"testing"
	"time"
)

func TestSelfTelemetry(t *testing.T) {
	s := mustLoad(t, "").SelfTelemetry
	if s.Profiles.Enabled || s.URL != "" || s.Tenant != "pulsus-dash-self" || s.Database != "" || s.Node != "" || time.Duration(s.Profiles.Interval) != time.Minute {
		t.Errorf("defaults %+v", s)
	}
	s = mustLoad(t, "", "PULSUS_DASH_SELFTELEMETRY_URL=http://db:3100", "PULSUS_DASH_SELFTELEMETRY_TENANT=", "PULSUS_DASH_SELFTELEMETRY_PROFILES_ENABLED=true",
		"PULSUS_DASH_SELFTELEMETRY_PROFILES_INTERVAL=15s", "PULSUS_DASH_SELFTELEMETRY_NODE=web-1").SelfTelemetry
	if !s.Profiles.Enabled || s.URL != "http://db:3100" || s.Tenant != "" || s.Node != "web-1" || time.Duration(s.Profiles.Interval) != 15*time.Second {
		t.Errorf("from the environment %+v", s)
	}
	for _, c := range []struct{ yml, want string }{
		{"profiles: {enabled: true}", "config: selftelemetry.profiles.enabled: needs selftelemetry.url"},
		{"url: db:3100", "config: selftelemetry.url: scheme must be http or https"},
		{"url: http://u:hunter2@db", "config: selftelemetry.url: must not contain credentials; use selftelemetry.credentials_ref"},
		{"tenant: a b", "config: selftelemetry.tenant: must match "},
		{"node: \"a{b\"", "config: selftelemetry.node: must match "},
		{"credentials_ref: u:hunter2", "config: selftelemetry.credentials_ref: inline secrets are refused"},
		{"profiles: {interval: 14s}", "config: selftelemetry.profiles.interval: must be between 15s and 10m"},
		{"profiles: {interval: 11m}", "config: selftelemetry.profiles.interval: must be between 15s and 10m"},
	} {
		_, err := load(t, "selftelemetry:\n  "+c.yml+"\n")
		if err == nil || !strings.HasPrefix(err.Error(), c.want) || strings.Contains(err.Error(), "hunter2") {
			t.Errorf("%s: %v, want %s", c.yml, err, c.want)
		}
	}
}

func TestSelfCredentials(t *testing.T) {
	const on = "selftelemetry:\n  url: http://db\n  credentials_ref: env:SELF\n  profiles: {enabled: true}\n"
	for _, c := range []struct{ yml, env, want, bad string }{
		{on, "SELF=u:p:w", "u:p:w", ""},
		{on, "X=1", "", "config: selftelemetry.credentials_ref: environment variable SELF is not set"},
		{on, "SELF=hunter2", "", "config: selftelemetry.credentials_ref: must be user:password"},
		{strings.ReplaceAll(on, "true", "false"), "X=1", "", ""}, // off: not even read
		{"", "X=1", "", ""},
	} {
		got, err := mustLoad(t, c.yml).SelfCredentials(Sources{Environ: []string{c.env}})
		if got != c.want || (err == nil) != (c.bad == "") || err != nil && err.Error() != c.bad {
			t.Errorf("%s: %q, %v", c.env, got, err)
		}
	}
}
