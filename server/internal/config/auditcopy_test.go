package config

import (
	"strings"
	"testing"
	"time"
)

// unit:audit-copy-config (ENT-019): off unless asked for, and then with an address and the tenant named, even if that is none.
func TestAuditCopyConfig(t *testing.T) {
	c := mustLoad(t, "").AuditCopy
	if c.Enabled || c.URL != "" || c.Tenant != nil || c.Database != "" || time.Duration(c.MaxAge) != 168*time.Hour {
		t.Errorf("defaults %+v", c)
	}
	for _, tenant := range []string{"", "main"} {
		for _, c := range []*Config{
			mustLoad(t, "audit_copy: {enabled: true, url: \"http://db:3100\", tenant: \""+tenant+"\", max_age: 1h}\n"),
			mustLoad(t, "", "PULSUS_DASH_AUDIT_COPY_ENABLED=true", "PULSUS_DASH_AUDIT_COPY_URL=http://db:3100", "PULSUS_DASH_AUDIT_COPY_TENANT="+tenant, "PULSUS_DASH_AUDIT_COPY_MAX_AGE=1h"),
		} {
			if a := c.AuditCopy; !a.Enabled || a.URL != "http://db:3100" || a.Tenant == nil || *a.Tenant != tenant || time.Duration(a.MaxAge) != time.Hour {
				t.Errorf("tenant %q: %+v", tenant, a)
			}
		}
	}
	for _, c := range []struct{ yml, want string }{
		{"enabled: true\n  tenant: main", "config: audit_copy.enabled: needs audit_copy.url"},
		{"enabled: true\n  url: http://db", "config: audit_copy.tenant: is required when audit_copy.enabled is true"},
		{"enabled: true\n  url: http://db\n  tenant:", "config: audit_copy.tenant: is required when audit_copy.enabled is true"},
		{"url: db:3100", "config: audit_copy.url: scheme must be http or https"},
		{"url: http://u:hunter2@db", "config: audit_copy.url: must not contain credentials; use audit_copy.credentials_ref"},
		{"tenant: a b", "config: audit_copy.tenant: must match "},
		{"database: a/b", "config: audit_copy.database: must match "},
		{"credentials_ref: u:hunter2", "config: audit_copy.credentials_ref: inline secrets are refused"},
		{"max_age: 59m", "config: audit_copy.max_age: must be between 1h and 8760h"},
		{"max_age: 8761h", "config: audit_copy.max_age: must be between 1h and 8760h"},
	} {
		_, err := load(t, "audit_copy:\n  "+c.yml+"\n")
		if err == nil || !strings.HasPrefix(err.Error(), c.want) || strings.Contains(err.Error(), "hunter2") {
			t.Errorf("%s: %v, want %s", c.yml, err, c.want)
		}
	}
	const on = "audit_copy:\n  enabled: true\n  url: http://db\n  tenant: main\n  credentials_ref: env:COPY\n"
	for _, c := range []struct{ yml, env, want, bad string }{
		{on, "COPY=u:p:w", "u:p:w", ""},
		{on, "X=1", "", "config: audit_copy.credentials_ref: environment variable COPY is not set"},
		{on, "COPY=hunter2", "", "config: audit_copy.credentials_ref: must be user:password"},
		{strings.ReplaceAll(on, "true", "false"), "X=1", "", ""}, // off: not even read
	} {
		got, err := mustLoad(t, c.yml).AuditCopyCredentials(Sources{Environ: []string{c.env}})
		if got != c.want || (err == nil) != (c.bad == "") || err != nil && err.Error() != c.bad {
			t.Errorf("%s: %q, %v", c.env, got, err)
		}
	}
}
