package config

import "testing"

// unit:audit-lines-config (ENT-019): off unless asked for, and then the server's log or a file that nobody can take for another.
func TestAuditLinesConfig(t *testing.T) {
	if a := mustLoad(t, "").Log.Audit; a != "" {
		t.Errorf("the default is %q", a)
	}
	for _, v := range []string{"", "stream", "/var/log/pulsus-dash/audit.log"} {
		if a := mustLoad(t, "log: {audit: \""+v+"\"}\n").Log.Audit; a != v {
			t.Errorf("%q is %q", v, a)
		}
	}
	if a := mustLoad(t, "", "PULSUS_DASH_LOG_AUDIT=stream").Log.Audit; a != "stream" {
		t.Errorf("from the environment: %q", a)
	}
	for _, v := range []string{"audit.log", "./audit.log", "on", "true", "/var/log/", "/var/../audit.log", "file:/var/log/audit.log"} {
		if _, err := load(t, "log:\n  audit: "+v+"\n"); err == nil || err.Error() != `config: log.audit: must be "", stream or the absolute path of a file` {
			t.Errorf("%q: %v", v, err)
		}
	}
}
