//go:build itest

package main

import (
	"regexp"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:audit-check-command (T11-017): what the command says, and its exit code: 0 unbroken, 1 broken, 2 when it couldn't look.
func TestAuditCheckCommand(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			kek, _ := kekFile(t, t.TempDir(), "kek")
			cfg, env := dbConfig(t, db, seedYAML+"server:\n  trusted_proxies: []\nkek:\n  provider: file\n  key_ref: file:"+kek+"\n")
			is := func(what string, code int, stdout, stderr string, args ...string) {
				t.Helper()
				r := cli(t, cfg, env, nil, "", append([]string{"audit"}, args...)...)
				if r.code != code || !regexp.MustCompile(`^(?:`+stdout+`)$`).MatchString(r.stdout) || !regexp.MustCompile(stderr).MatchString(r.stderr) {
					t.Errorf("%s: exit %d\n%s%s", what, r.code, r.stdout, r.stderr)
				}
			}
			const at, last = `\d+ \w+ \d{4}, [\d:]{8} UTC`, `Last hash: [0-9a-f]{64}\n`
			is("nothing yet", 0, "Unbroken: nothing was ever written.\n", "", "check")
			for _, name := range []string{"a", "b", "c"} {
				if r := cli(t, cfg, env, nil, "", "service-accounts", "add", "--name", name, "--role", "admin"); r.code != 0 {
					t.Fatal(r.stderr)
				}
			}
			is("three", 0, "Unbroken from "+at+" to "+at+`, 3 entries\. It begins with the very first entry\.\n`+last, "", "check")
			storetest.Exec(t, db.SuperURL, "UPDATE audit_events SET action = 'test' WHERE at = (SELECT at FROM audit_events ORDER BY at OFFSET 1 LIMIT 1)")
			is("one changed", 1, `Broken: the entry \d{16} of `+at+` isn't as it was written\. Somebody has changed it in the database\.\nBefore that it is unbroken from `+at+" to "+at+`, 1 entry\. What comes after wasn't looked at\.\n`+last, "", "check")
			storetest.Exec(t, db.SuperURL, "DELETE FROM audit_events WHERE action = 'test'")
			is("one gone", 1, `Broken: between the entry \d{16} of `+at+` and the entry \d{16} of `+at+` something is missing, or one of the two was put in\.\n(?s:.*)`, "", "check")
			storetest.Exec(t, db.SuperURL, "DELETE FROM audit_events WHERE at = (SELECT max(at) FROM audit_events)")
			is("the last ones gone", 1, `Broken: the log doesn't end with what was written last\. After the entry \d{16} of `+at+` some are missing, or the last ones were put in\.\n(?s:.*)`, "", "check")
			storetest.Exec(t, db.SuperURL, "DELETE FROM audit_events")
			is("all gone", 1, "Broken: entries were written, and none of them is there\\.\n", "", "check")
			storetest.Exec(t, db.SuperURL, "ALTER TABLE audit_events RENAME TO away")
			is("no table", 2, "", "the audit log couldn't be checked: ", "check")
			is("another word", 2, "", "usage: pulsus-dash audit check", "verify")
		})
	}
}
