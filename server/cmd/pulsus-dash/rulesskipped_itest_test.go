//go:build itest

package main

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestRulesSkippedMetric (#888 A3d): the admin listener's /metrics of a server with its evaluator
// has dash_alerting_rules_skipped for every reason, 1 for a live rule of a newer spec version and 0
// again once that rule is deleted.
func TestRulesSkippedMetric(t *testing.T) {
	const rulesURL = "/api/dash/v1/alerting/rules"
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			cfg, env := dbConfig(t, db, seedYAML)
			s := startServe(t, cfg, append(env, "PULSUS_DASH_SERVER_ADMIN_LISTEN=127.0.0.1:0"))
			s.waitReady(t)
			admin := ""
			for l := range strings.Lines(s.stdout.String() + s.stderr.String()) {
				if m := addrPattern.FindStringSubmatch(l); m != nil && strings.Contains(l, `"msg":"admin listening"`) {
					admin = m[1]
				}
			}
			if admin == "" {
				t.Fatalf("no admin listener in the log %q", s.stdout.String()+s.stderr.String())
			}
			skipped := func(tooNew string) func() bool {
				return func() bool {
					code, b := httpGet(t, "http://"+admin+"/metrics")
					for _, l := range []string{`{reason="decode"} 0`, `{reason="schema_too_new"} ` + tooNew, `{reason="unsupported"} 0`,
						`{reason="invalid"} 0`, `{reason="unknown_binding"} 0`} {
						if code != http.StatusOK || !strings.Contains(string(b), "\ndash_alerting_rules_skipped"+l+"\n") {
							return false
						}
					}
					return true
				}
			}
			waitUntil(t, 10*time.Second, "every reason at 0", skipped("0"))
			code, _, b := do(t, s, "POST", rulesURL, []byte(`{"spec":{"title":"Newer","ownerTeam":"sre","kind":"threshold",`+
				`"queries":[{"ref":"A","lang":"promql","text":"up"}],"condition":{"type":"threshold","ref":"A","op":"above","value":1},`+
				`"interval":"1m","for":"0","severity":"SEV2"}}`))
			if code != http.StatusCreated {
				t.Fatalf("create: %d %s", code, b)
			}
			uid, _ := obj(t, b)["uid"].(string)
			// The head as a newer release would have saved it: version 2 of the rule at spec version 99.
			storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
				SELECT v.org_id, v.rule_id, 2, v.spec, 99, v.content_hash, v.author_kind, v.source
				FROM alert_rule_versions v JOIN alert_rules r ON r.id = v.rule_id WHERE r.uid = $1`, uid)
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rules SET head_version = 2 WHERE uid = $1", uid)
			storetest.Exec(t, db.SuperURL, "SELECT pg_notify('dash_alerting_rules', '')")
			waitUntil(t, 10*time.Second, "schema_too_new at 1", skipped("1"))
			// The newer release deletes it: this one refuses to (503).
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rules SET deleted_at = now() WHERE uid = $1", uid)
			storetest.Exec(t, db.SuperURL, "SELECT pg_notify('dash_alerting_rules', '')")
			waitUntil(t, 10*time.Second, "schema_too_new at 0 again", skipped("0"))
			s.stop(t)
		})
	}
}
