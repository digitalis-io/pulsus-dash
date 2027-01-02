//go:build itest

package main

import (
	"regexp"
	"strings"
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
			const at = `\d+ \w+ \d{4}, [\d:]{8} UTC`
			const entry, last = `the entry \d{16} of ` + at, `Last hash: [0-9a-f]{64}, of the entry \d{16} of ` + at + `\n`
			is("nothing yet", 0, "The log is empty: there is no entry, and no sign of an earlier one\\.\n", "", "check")
			for _, name := range []string{"a", "b", "c"} {
				if r := cli(t, cfg, env, nil, "", "service-accounts", "add", "--name", name, "--role", "admin"); r.code != 0 {
					t.Fatal(r.stderr)
				}
			}
			sound := "Unbroken from " + at + " to " + at + `, 3 entries\. It begins with the very first entry\.\n`
			is("three", 0, sound+last, "", "check")
			// The hash that somebody kept.
			hash := storetest.QueryString(t, db.SuperURL, "SELECT encode(hash, 'hex') FROM audit_events ORDER BY at OFFSET 1 LIMIT 1")
			gone := "No entry has the hash that you gave\\. Its entry is too old by now, or the log was cut off or written anew\\.\n"
			is("a hash that was kept", 0, sound+`The hash that you gave is that of `+entry+`: all up to it is as it was then\.\n`+last, "", "check", "--expect", hash)
			is("a hash that nobody has", 1, sound+gone+last, "", "check", "--expect", strings.Repeat("0a", 32))
			is("no hash", 2, "", "--expect is a hash as this command prints it", "check", "--expect", hash[1:])
			is("an empty hash, as of a file that is gone", 2, "", "--expect is a hash as this command prints it", "check", "--expect", "")
			// An entry of the release before, of which nobody can tell.
			storetest.Exec(t, db.SuperURL, "UPDATE audit_events SET hash = sha256('x'), diff = '1' WHERE at = (SELECT max(at) FROM audit_events)")
			storetest.Exec(t, db.SuperURL, "UPDATE audit_chain_heads SET last_hash = sha256('x')")
			is("one that can't be told", 3, "Unbroken from "+at+" to "+at+`, 3 entries, but for what follows\. It begins with the very first entry\.\nOf 1 entry of an earlier release nobody can tell whether it is as it was written: \d{16}\.\n`+last, "", "check")
			storetest.Exec(t, db.SuperURL, "UPDATE audit_chain_heads SET new_since = new_since - interval '8 days'")
			is("and it is late", 3, "(?s:.*)nobody can tell(?s:.*)"+`1 entry has a hash as an earlier release wrote it, long after this one began to write: \d{16}\. That is right only if a server of that release ran then\.\n`+last, "", "check")
			storetest.Exec(t, db.SuperURL, "UPDATE audit_events SET action = 'test' WHERE at = (SELECT at FROM audit_events ORDER BY at OFFSET 1 LIMIT 1)")
			before := `Before that it is unbroken from ` + at + " to " + at + `, 1 entry\. What comes after wasn't looked at\.\n`
			is("one changed", 1, `Broken: `+entry+` isn't as it was written\.\n`+before+`Read on in docs/operations/audit-log\.md\.\n`, "", "check")
			is("one changed, and its hash was kept", 1, `Broken: (?s:.*)Up to there no entry has the hash that you gave\.\n(?s:.*)`, "", "check", "--expect", hash)
			storetest.Exec(t, db.SuperURL, "DELETE FROM audit_events WHERE action = 'test'")
			is("one gone", 1, `Broken: between `+entry+` and `+entry+` something is missing, or one of the two was put in\.\n(?s:.*)`, "", "check")
			storetest.Exec(t, db.SuperURL, "DELETE FROM audit_events WHERE at = (SELECT max(at) FROM audit_events)")
			is("the last ones gone", 1, `Broken: the log doesn't end with what was written last\. After `+entry+` some are missing, or the last ones were put in\.\n(?s:.*)`, "", "check")
			storetest.Exec(t, db.SuperURL, "DELETE FROM audit_events")
			is("all gone", 1, "Broken: entries were written, and none of them is there\\.\n(?s:.*)", "", "check")
			storetest.Exec(t, db.SuperURL, "ALTER TABLE audit_events RENAME TO away")
			is("no table", 2, "", "the audit log couldn't be checked: ", "check")
			is("another word", 2, "", "usage: pulsus-dash audit check", "verify")
		})
	}
}
