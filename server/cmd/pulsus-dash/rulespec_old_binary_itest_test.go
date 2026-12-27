//go:build itest

package main

import (
	"encoding/json"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// oldRuleSpecVersion is DASH_OLD_RULE_SPEC_VERSION, the alert rule spec version of the previous
// release that make itest-old-binary builds (its rulespec.SchemaVersion).
func oldRuleSpecVersion(t *testing.T) int64 {
	t.Helper()
	v, err := strconv.ParseInt(os.Getenv("DASH_OLD_RULE_SPEC_VERSION"), 10, 64)
	if err != nil || v < 1 {
		t.Fatalf("DASH_OLD_RULE_SPEC_VERSION %q is not a positive integer", os.Getenv("DASH_OLD_RULE_SPEC_VERSION"))
	}
	return v
}

// TestRuleSpecOldBinary (#888 A3d, T11-015, T11-016): the previous release, at rule spec version 1,
// leads beside two servers of this one on one database. A rule without a data interval is stored as
// before by either release, and both read, save and evaluate it. A rule with one is version 2: the
// previous release refuses the member on its own writes, and cannot read, export, pause or overwrite
// the stored rule, nor evaluate it while it leads; its list, which reads no spec, still shows it. It can again once the field is removed, and this
// release evaluates the rule once it leads.
func TestRuleSpecOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if v := oldRuleSpecVersion(t); v != 1 {
		t.Skipf("the data interval needs a previous release at rule spec version 1, not %d", v)
	}
	const (
		rulesURL = "/api/dash/v1/alerting/rules"
		tooNew   = "alert rule saved by a newer server version"
		refusal  = "/queries/0/scrapeMs rule.json.unknownKey"
	)
	spec := func(title, extra string) []byte {
		return []byte(`{"spec":{"title":"` + title + `","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"` + extra + `}],` +
			`"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2"}}`)
	}
	const interval = `,"planStepMs":60000,"scrapeMs":60000`
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			// The previous release alone first: it takes the lease and keeps it.
			old, stopOld := startOldStoppable(t, bin, db, "alerting:\n  delivery:\n    enabled: false\n")
			waitUntil(t, 60*time.Second, "the previous release leading", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM job_leases WHERE job_key = 'alerting/leader' AND expires_at > now()") == 1
			})
			holder := storetest.QueryString(t, db.SuperURL, "SELECT holder::text FROM job_leases WHERE job_key = 'alerting/leader'")
			var servers []*served
			for range 2 {
				cfg, env := dbConfig(t, db, seedYAML)
				n := startServe(t, cfg, env)
				n.waitReady(t)
				servers = append(servers, n)
			}
			n := servers[0]
			create := func(addr string, body []byte) (uid string, schema any) {
				t.Helper()
				code, _, b := doAt(t, addr, "POST", rulesURL, body)
				if code != 201 {
					t.Fatalf("create at %s: %d %s", addr, code, b)
				}
				m := obj(t, b)
				uid, _ = m["uid"].(string)
				return uid, m["schemaVersion"]
			}
			etag := func(uid string) string {
				return `"` + storetest.QueryString(t, db.SuperURL, "SELECT etag::text FROM alert_rules WHERE uid = $1", uid) + `"`
			}
			evals := func(uid string) int64 {
				return storetest.QueryInt(t, db.SuperURL, `SELECT coalesce(sum(s.evals), 0) FROM rule_eval_stats s
					JOIN alert_rules r ON r.org_id = s.org_id AND r.id = s.rule_id WHERE r.uid = $1`, uid)
			}
			stored := func(uid string) string {
				return storetest.QueryString(t, db.SuperURL, `SELECT string_agg(v.version || ':' || v.schema_version, ',' ORDER BY v.version)
					FROM alert_rule_versions v JOIN alert_rules r ON r.org_id = v.org_id AND r.id = v.rule_id WHERE r.uid = $1`, uid)
			}
			hashOf := func(uid string) string {
				return storetest.QueryString(t, db.SuperURL, `SELECT encode(v.content_hash, 'hex') FROM alert_rules r
					JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version WHERE r.uid = $1`, uid)
			}

			// 1 without the field: the same stored rule by either release, read and saved by the other.
			byOld, v1 := create(old, spec("Plain", ""))
			byNew, v2 := create(n.addr, spec("Plain", ""))
			if v1 != float64(1) || v2 != float64(1) || hashOf(byOld) != hashOf(byNew) {
				t.Errorf("a plain rule is at %v with %s by the previous release and %v with %s by this one", v1, hashOf(byOld), v2, hashOf(byNew))
			}
			for addr, uid := range map[string]string{old: byNew, n.addr: byOld} {
				if code, _, b := doAt(t, addr, "PUT", rulesURL+"/"+uid, spec("Plain 2", `,"planStepMs":60000`), "If-Match", etag(uid)); code != 200 {
					t.Errorf("save of the other release's rule: %d %s", code, b)
				}
				if got := stored(uid); got != "1:1,2:1" {
					t.Errorf("stored at %s, want 1:1,2:1", got)
				}
			}
			if code, _, b := doAt(t, old, "GET", rulesURL, nil); code != 200 {
				t.Errorf("the previous release's list: %d %s", code, b)
			}

			// 2 the previous release refuses the member.
			if code, _, b := doAt(t, old, "POST", rulesURL, spec("Interval", interval)); code != 400 || firstField(t, b) != refusal {
				t.Errorf("the previous release's create with the field: %d %s, want 400 %s", code, b, refusal)
			}

			// 3 a rule with it is version 2, closed to the previous release.
			w, v := create(n.addr, spec("Interval", interval))
			if v != float64(2) || stored(w) != "1:2" {
				t.Errorf("the rule with the field is at %v, stored %s, want 2 and 1:2", v, stored(w))
			}
			for what, r := range map[string][2]string{"get": {"GET", rulesURL + "/" + w}, "export": {"GET", rulesURL + "/export"},
				"pause": {"POST", rulesURL + "/" + w + "/pause"}, "save": {"PUT", rulesURL + "/" + w}} {
				var body []byte
				var hdr []string
				if r[0] != "GET" {
					hdr = []string{"If-Match", etag(w)}
				}
				if r[0] == "PUT" {
					body = spec("Overwritten", "")
				}
				if code, _, b := doAt(t, old, r[0], r[1], body, hdr...); code != 503 || errMsg(t, b) != tooNew {
					t.Errorf("the previous release's %s: %d %s, want 503 %s", what, code, b, tooNew)
				}
			}
			if code, _, b := doAt(t, old, "GET", rulesURL, nil); code != 200 || !strings.Contains(string(b), `"uid":"`+w+`"`) {
				t.Errorf("the previous release's list with W: %d %s, want 200 and W listed", code, b)
			}
			if stored(w) != "1:2" {
				t.Errorf("stored %s after the refused save, want 1:2", stored(w))
			}
			for i, s := range servers {
				code, _, b := do(t, s, "GET", rulesURL+"/"+w, nil)
				var got struct {
					Spec rulespec.Rule `json:"spec"`
				}
				if err := json.Unmarshal(b, &got); code != 200 || err != nil || got.Spec.Queries[0].ScrapeMs == nil || *got.Spec.Queries[0].ScrapeMs != 60_000 {
					t.Errorf("server %d reads %d %s", i, code, b)
				}
			}

			// 4 while the previous release leads it evaluates the plain rules and leaves W out.
			waitUntil(t, 2*time.Minute, "the previous release's ticks of the plain rules", func() bool { return evals(byOld) >= 2 && evals(byNew) >= 2 })
			if h := storetest.QueryString(t, db.SuperURL, "SELECT holder::text FROM job_leases WHERE job_key = 'alerting/leader'"); h != holder {
				t.Fatalf("the lease moved from %s to %s: the previous release does not lead", holder, h)
			}
			if got := evals(w); got != 0 {
				t.Errorf("%d evaluations of W while the previous release leads, want 0", got)
			}

			// 5 without the field W is version 1 again, and the previous release reads and exports it again.
			if code, _, b := do(t, n, "PUT", rulesURL+"/"+w, spec("Interval", ""), "If-Match", etag(w)); code != 200 || stored(w) != "1:2,2:1" {
				t.Errorf("save without the field: %d %s, stored %s", code, b, stored(w))
			}
			for _, path := range []string{rulesURL + "/" + w, rulesURL + "/export"} {
				if code, _, b := doAt(t, old, "GET", path, nil); code != 200 {
					t.Errorf("the previous release's GET %s: %d %s, want 200", path, code, b)
				}
			}

			// 6 with the field again, W is evaluated once this release leads.
			if code, _, b := do(t, n, "PUT", rulesURL+"/"+w, spec("Interval", interval), "If-Match", etag(w)); code != 200 {
				t.Fatalf("save with the field: %d %s", code, b)
			}
			stopOld()
			before := evals(w)
			waitUntil(t, 3*time.Minute, "this release's tick of W", func() bool { return evals(w) > before })
			for _, s := range servers {
				s.stop(t)
			}
		})
	}
}
