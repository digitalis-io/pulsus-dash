//go:build itest

package gateway_test

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-yaml-roundtrip (#682 §5, ALR-103 acceptance, ALR-102): rules exported, deleted and
// imported come back byte-identical under their uids, linked again; the same file in an
// organisation without the board creates them unlinked (boardMissing); a managed rule refuses
// the import.

// postYAML posts body to the import route with query.
func postYAML(t *testing.T, h http.Handler, query string, body []byte) rbacResp {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, rbacRules+"/import"+query, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/yaml")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := rbacResp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
	if len(out.raw) > 0 {
		_ = json.Unmarshal(out.raw, &out.body)
	}
	return out
}

// importYAML dry-runs body, then commits it with the dry run's digest; it returns both answers.
func importYAML(t *testing.T, h http.Handler, body []byte) (dry, done rbacResp) {
	t.Helper()
	dry = postYAML(t, h, "?dryRun=true", body)
	if dry.status != http.StatusOK {
		t.Fatalf("dry run: %d %s", dry.status, dry.raw)
	}
	digest, _ := dry.body["digest"].(string)
	return dry, postYAML(t, h, "?dryRun=false&digest="+digest, body)
}

// itemsOf is a report's items by uid: "action" (":reason" when refused) and the boardMissing pairs.
func itemsOf(r rbacResp) map[string]string {
	out := map[string]string{}
	items, _ := r.body["items"].([]any)
	for _, it := range items {
		m, _ := it.(map[string]any)
		s, _ := m["action"].(string)
		if reason, ok := m["reason"].(string); ok {
			s += ":" + reason
		}
		if bm, ok := m["boardMissing"].([]any); ok {
			for _, p := range bm {
				pm, _ := p.(map[string]any)
				s += " " + pm["board"].(string) + "/" + pm["panel"].(string)
			}
		}
		uid, _ := m["uid"].(string)
		out[uid] = s
	}
	return out
}

func exportAll(t *testing.T, h http.Handler) []byte {
	t.Helper()
	r := call(t, h, "", http.MethodGet, rbacRules+"/export", nil)
	if r.status != http.StatusOK {
		t.Fatalf("export: %d %s", r.status, r.raw)
	}
	return r.raw
}

// listReason is the list row's links.reason of uid.
func listReason(t *testing.T, h http.Handler, uid string) string {
	t.Helper()
	r := call(t, h, "", http.MethodGet, rbacRules, nil)
	items, _ := r.body["items"].([]any)
	for _, it := range items {
		if m, _ := it.(map[string]any); m["uid"] == uid {
			l, _ := m["links"].(map[string]any)
			s, _ := l["reason"].(string)
			return s
		}
	}
	t.Fatalf("list: %s has no row: %s", uid, r.raw)
	return ""
}

func TestRuleYAMLRoundTrip(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		h := e.gateway(t, nil, nil)
		// L: a standalone rule pinned to B/p; S: standalone.
		mk := func(title string) string {
			r := call(t, h, "", http.MethodPost, rbacRules, wrap(ruleSpec(t, title, "payments")))
			if r.status != http.StatusCreated {
				t.Fatalf("create %s: %d %s", title, r.status, r.raw)
			}
			return r.body["uid"].(string)
		}
		l, s := mk("Linked L"), mk("Standalone S")
		etagOf := func(uid string) string {
			return `"` + storetest.QueryString(t, e.tdb.SuperURL, "SELECT etag::text FROM alert_rules WHERE uid = $1 AND org_id = $2", uid, uuid.UUID(e.org)) + `"`
		}
		pin, _ := json.Marshal(map[string]any{"board": e.b, "panel": "p", "refs": []string{"A"}})
		if r := call(t, h, "", http.MethodPost, rbacRules+"/"+l+"/links", pin, "If-Match", etagOf(l)); r.status != http.StatusOK {
			t.Fatalf("pin L: %d %s", r.status, r.raw)
		}
		e1 := exportAll(t, h)
		for _, uid := range []string{l, s} {
			if r := call(t, h, "", http.MethodDelete, rbacRules+"/"+uid, nil, "If-Match", etagOf(uid)); r.status != http.StatusNoContent {
				t.Fatalf("delete %s: %d %s", uid, r.status, r.raw)
			}
		}
		dry, done := importYAML(t, h, e1)
		if done.status != http.StatusOK {
			t.Fatalf("import: %d %s", done.status, done.raw)
		}
		if got := itemsOf(dry); got[l] != "restore" || got[s] != "restore" || got[e.r] != "unchanged" {
			t.Errorf("org 1 items %v, want L and S restore, R unchanged", got)
		}
		if e2 := exportAll(t, h); !bytes.Equal(e2, e1) {
			t.Errorf("export after the round trip:\n%s\nwant:\n%s", e2, e1)
		}
		ov := call(t, h, "", http.MethodGet, "/api/dash/v1/alerting/boards/"+e.b+"/overlays"+window(), nil)
		if got := uidsOf(ov, "rules"); ov.status != http.StatusOK || !slices.Contains(got, l) {
			t.Errorf("B's overlays %d %v, want L listed", ov.status, got)
		}

		// Organisation 2 has no board B: the same file creates the rules, unlinked.
		org2, err := core.NewOrgID()
		if err != nil {
			t.Fatal(err)
		}
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'second', 'Second')", uuid.UUID(org2))
		h2 := gateway.New(gateway.Deps{Logger: slog.New(slog.DiscardHandler), AlertRules: rules.New(e.db, nil), Org: org2})
		dry2, done2 := importYAML(t, h2, e1)
		if done2.status != http.StatusOK {
			t.Fatalf("org 2 import: %d %s", done2.status, done2.raw)
		}
		if got := itemsOf(dry2); got[l] != "create "+e.b+"/p" || got[s] != "create" {
			t.Errorf("org 2 items %v, want L create with boardMissing %s/p, S create", got, e.b)
		}
		if got := listReason(t, h2, l); got != "boardMissing" {
			t.Errorf("org 2 list reason of L %q, want boardMissing", got)
		}
		if e3 := exportAll(t, h2); !bytes.Equal(e3, e1) {
			t.Errorf("org 2 export:\n%s\nwant:\n%s", e3, e1)
		}

		// S managed from its source refuses the import (422) and a pin (409).
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET managed_by = 'git:ops' WHERE uid = $1 AND org_id = $2", s, uuid.UUID(e.org))
		before := e.state(t)
		dry, done = importYAML(t, h, e1)
		if got := itemsOf(dry); got[s] != "refused:managed" || dry.body["committable"] != false {
			t.Errorf("managed S: %v", got)
		}
		code, hint, _ := errOf(done)
		if done.status != http.StatusUnprocessableEntity || code != "invalid" || hint["reason"] != "import.refused" || done.body["report"] == nil {
			t.Errorf("commit with managed S: %d %s", done.status, done.raw)
		}
		pinS, _ := json.Marshal(map[string]any{"board": e.b, "panel": "p", "refs": []string{"A"}})
		r := call(t, h, "", http.MethodPost, rbacRules+"/"+s+"/links", pinS, "If-Match", etagOf(s))
		if code, hint, _ := errOf(r); r.status != http.StatusConflict || code != "conflict" || hint["reason"] != "managed" {
			t.Errorf("pin managed S: %d %s", r.status, r.raw)
		}
		if after := e.state(t); after != before {
			t.Errorf("refused writes changed the database:\n%s\nwant\n%s", after, before)
		}
	})
}
