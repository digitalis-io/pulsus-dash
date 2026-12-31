//go:build itest

package dispatch

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silenceapi"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestSilencePreviewEqualsDecision: for 60 random scopes the alerts that the API's preview shows are those that the dispatcher then mutes, once
// the silence is saved through the API; and none once it is ended there.
func TestSilencePreviewEqualsDecision(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			const seed = 20261231
			rnd := rand.New(rand.NewPCG(seed, 1)) // #nosec G404 -- a test's choices
			x := newSilEnv(t, c, silOptions{})
			pick := func(from ...string) string { return from[rnd.IntN(len(from))] }
			rules := map[string]uuid.UUID{"node-down": x.node, "pod-not-ready": x.pod}
			for _, uid := range []string{"disk", "slow", "muted"} {
				rules[uid] = x.rule(t, x.org, uid, map[string]any{"title": uid, "severity": pick("SEV1", "SEV2"), "labels": map[string]string{"team": pick("a", "b")}, "notify": uid != "muted"})
			}
			uids := []string{"disk", "muted", "node-down", "pod-not-ready", "slow"}
			for i := range 30 {
				uid, lh, state := uids[i%len(uids)], byte(i+1), pick("firing", "firing", "nodata", "error")
				labels := map[string]string{"n": fmt.Sprint(i)}
				if uid == "disk" || uid == "slow" || uid == "muted" { // the evaluator adds the rule's own
					labels["team"] = x.q("SELECT spec->'labels'->>'team' FROM alert_rule_versions WHERE rule_id = $1", rules[uid])
				}
				for _, l := range []string{"host", "zone"} {
					if rnd.IntN(4) > 0 { // some alerts lack it
						labels[l] = l + pick("-1", "-2", "-10")
					}
				}
				b, _ := json.Marshal(labels)
				x.emitL(t, x.org, rules[uid], lh, state, x.at(0), labels)
				storetest.Exec(t, x.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since, last_eval_at, flags, fencing, eval_state, history_since)
					VALUES ($1, $2, $3, $4::jsonb, $4::jsonb, $5, now(), now(), 0, 1, '{}'::jsonb, now())`, uuid.UUID(x.org), rules[uid], lhBytes(lh), string(b), state)
			}
			pol, err := redact.NewLoader(redact.LoaderOptions{})
			if err != nil {
				t.Fatal(err)
			}
			hist := history.New(x.db, pol, x.sec)
			h := gateway.New(gateway.Deps{Org: x.org, AlertHistory: hist, Silences: silenceapi.New(silenceapi.Options{DB: x.db, History: hist, Logger: slog.New(slog.DiscardHandler)})})
			post := func(path string, body any, status int) map[string]any {
				t.Helper()
				b, _ := json.Marshal(body)
				w := httptest.NewRecorder()
				h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/dash/v1/alerting/silences"+path, strings.NewReader(string(b))))
				var out map[string]any
				if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || w.Code != status {
					t.Fatalf("%s %s: %d %s", path, b, w.Code, w.Body)
				}
				return out
			}
			muted := func() string {
				return x.q("SELECT coalesce(string_agg(labels->>'n', ' ' ORDER BY labels->>'n'), '') FROM notify_alerts WHERE org_id = $1 AND muted_by LIKE 'silence:%'", uuid.UUID(x.org))
			}
			x.passS(t, 0, 1)
			some := 0
			for i := range 60 {
				scope := map[string]any{}
				if rnd.IntN(3) == 0 {
					scope["rules"] = []string{pick(uids...), pick(uids...)}
				}
				for range rnd.IntN(3) {
					l := pick("host", "zone", "team", "severity", "pulsus_state", "alertname")
					v := map[string][]string{"team": {"a", "b"}, "severity": {"SEV1", "SEV2"}, "pulsus_state": {"firing", "nodata", "error"}, "alertname": uids}[l]
					if v == nil {
						v = []string{l + "-1", l + "-2", l + "-10"}
					}
					cs, _ := scope["conditions"].([]any)
					scope["conditions"] = append(cs, map[string]any{"label": l, "op": pick("is", "isNot", "startsWith"), "values": []string{pick(v...)}})
				}
				if len(scope) == 0 {
					scope["everything"] = true
				}
				uid := fmt.Sprint("s-", i)
				body := map[string]any{"uid": uid, "scope": scope, "schedule": map[string]any{"minutes": 40000}, "reason": "a test", "confirmRules": 1000}
				var want []string
				items, _ := post("/preview", body, 200)["items"].([]any)
				for _, it := range items {
					want = append(want, it.(map[string]any)["labels"].(map[string]any)["n"].(string))
				}
				slices.Sort(want)
				post("", body, 201)
				at := 61 + i*122
				x.passS(t, at)
				if got := muted(); got != strings.Join(want, " ") {
					t.Fatalf("seed %d, scope %v: the preview has %v, the dispatcher mutes %q", seed, scope, want, got)
				}
				if len(want) > 0 {
					some++
				}
				post("/"+uid+"/end", map[string]any{"which": "all"}, 200)
				x.passS(t, at+61)
				if got := muted(); got != "" {
					t.Fatalf("scope %v: after its end %q are muted", scope, got)
				}
			}
			if some < 30 {
				t.Errorf("only %d of the scopes match an alert", some)
			}
		})
	}
}
