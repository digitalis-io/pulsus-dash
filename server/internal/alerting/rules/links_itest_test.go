//go:build itest

package rules

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/overlays"
	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz/authztest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-link-lifecycle (plan #579 §5): link states on rule writes and board writes, the
// pin, drift and re-sync routes and their refusals, on PostgreSQL 15 and 16. Fixture: board b at
// version 42 whose panel p-1 queries A rate(x[5m]), and a rule linked {b, p-1, [A], origin,
// {42, QueryHash(panel)}}.

// panelJSON is a line panel id over one PromQL query.
func panelJSON(id, text string) map[string]any {
	return map[string]any{"id": id, "title": "Rate", "grid": map[string]int{"x": 0, "y": 0, "w": 6, "h": 8},
		"query": map[string]string{"lang": "promql", "text": text}, "vis": map[string]any{"kind": "line"}}
}

// boardJSON is a board spec titled title with panels (and the extra top-level members).
func boardJSON(t *testing.T, title string, panels []any, extra map[string]any) []byte {
	t.Helper()
	m := map[string]any{"title": title, "sections": []any{}, "panels": panels}
	for k, v := range extra {
		m[k] = v
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// saveBoard saves spec as the board's next version with its current ETag.
func (e *env) saveBoard(t *testing.T, uid string, spec []byte) {
	t.Helper()
	cur, err := e.boards.GetBoard(itestCtx(t), e.rc(e.org), uid)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.boards.SaveBoard(itestCtx(t), e.rc(e.org), uid, cur.ETag, spec, ""); err != nil {
		t.Fatalf("save board %s: %v", uid, err)
	}
}

// newBoard creates a board from spec and returns its uid.
func (e *env) newBoard(t *testing.T, spec []byte) string {
	t.Helper()
	b, err := e.boards.CreateBoard(itestCtx(t), e.rc(e.org), spec)
	if err != nil {
		t.Fatalf("create board: %v", err)
	}
	return b.UID
}

// rateHash is the panel query hash of ref A over text.
func rateHash(t *testing.T, text string) string {
	t.Helper()
	h, err := alertlinks.QueryHash([]alertlinks.Query{{Ref: "A", Lang: "promql", Text: text}}, []string{"A"})
	if err != nil {
		t.Fatal(err)
	}
	return h
}

// linkedRule creates a rule over A rate(x[5m]) (with rate 1m and planStepMs 60000) linked
// {board, p-1, [A], origin, {42, hash of rate(x[5m])}}, changed by mod; it returns its uid.
func (e *env) linkedRule(t *testing.T, board string, mod func(m map[string]any)) string {
	t.Helper()
	spec := specMap(t, func(m map[string]any) {
		m["queries"] = []any{map[string]any{"ref": "A", "lang": "promql", "text": "rate(x[5m])", "rate": "1m", "planStepMs": 60000}}
		m["condition"] = map[string]any{"type": "threshold", "ref": "A", "op": "above", "value": 1}
		delete(m, "vars")
		delete(m, "varAll")
		m["links"] = []any{map[string]any{"board": board, "panel": "p-1", "refs": []string{"A"}, "origin": true,
			"source": map[string]any{"boardVersion": 42, "queryHash": rateHash(t, "rate(x[5m])")}}}
		if mod != nil {
			mod(m)
		}
	})
	return e.createRule(t, e.org, spec)
}

// linkRow is the rule's row on board: state, drift, reason, checked version and deleted ("NULL"
// when unset).
func (e *env) linkRow(t *testing.T, uid, board string) []string {
	t.Helper()
	rows := storetest.QueryRows(t, e.db.SuperURL, `SELECT l.link_state, coalesce(l.drift, ''), coalesce(l.unlinked_reason, ''),
		coalesce(l.checked_board_version::text, 'NULL'), coalesce(l.checked_board_deleted::text, 'NULL')
		FROM alert_rule_links l JOIN alert_rules r ON r.org_id = l.org_id AND r.id = l.rule_id WHERE r.uid = $1 AND l.board_uid = $2`, uid, board)
	if len(rows) != 1 {
		t.Fatalf("link rows of %s on %s: %v, want one", uid, board, rows)
	}
	return rows[0]
}

// etagOf is the rule's If-Match header value.
func (e *env) etagOf(t *testing.T, uid string) string {
	t.Helper()
	return `"` + storetest.QueryString(t, e.db.SuperURL, "SELECT etag::text FROM alert_rules WHERE uid = $1", uid) + `"`
}

func linkPath(uid, board, panel, tail string) string {
	return rulesPath + "/" + uid + "/links/" + board + "/" + panel + tail
}

// writes is what a refused request must leave unchanged: the rule tables, audit events and every
// board head.
func (e *env) writes(t *testing.T) string {
	t.Helper()
	c := e.counts(t)
	heads := storetest.QueryString(t, e.db.SuperURL, "SELECT coalesce(string_agg(uid || ':' || head_version || ':' || etag, ',' ORDER BY uid), '') FROM boards")
	rules := storetest.QueryString(t, e.db.SuperURL, "SELECT coalesce(string_agg(uid || ':' || head_version || ':' || etag, ',' ORDER BY uid), '') FROM alert_rules")
	return fmt.Sprint(c) + " " + heads + " " + rules
}

// serve runs r through h.
func serve(h http.Handler, r *http.Request) resp {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	out := resp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
	if len(out.raw) > 0 {
		_ = json.Unmarshal(out.raw, &out.body)
	}
	return out
}

func want(t *testing.T, what string, got, wantRow []string) {
	t.Helper()
	if !slices.Equal(got, wantRow) {
		t.Errorf("%s: %v, want %v", what, got, wantRow)
	}
}

func TestLinkStateOnCreate(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			b := e.boardAt(t, e.org, 42)
			uid := e.linkedRule(t, b, nil)
			want(t, "fixture", e.linkRow(t, uid, b), []string{"inSync", "", "", "42", "false"})
			missing := e.linkedRule(t, "no-such", nil)
			want(t, "unknown board", e.linkRow(t, missing, "no-such"), []string{"unlinked", "", "boardMissing", "0", "false"})
			for _, tc := range []struct{ uid, state, reason string }{{uid, "inSync", ""}, {missing, "unlinked", "boardMissing"}} {
				r := do(t, h, http.MethodGet, rulesPath+"/"+tc.uid, nil, "")
				ls, _ := r.body["linkStatus"].([]any)
				if r.status != http.StatusOK || len(ls) != 1 {
					t.Fatalf("GET %s: %d %s", tc.uid, r.status, r.raw)
				}
				l0 := ls[0].(map[string]any)
				if l0["state"] != tc.state || (tc.reason != "" && l0["reason"] != tc.reason) {
					t.Errorf("GET %s linkStatus %v, want %s %s", tc.uid, l0, tc.state, tc.reason)
				}
			}
		})
	}
}

func TestPanelEditDrift(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			b := e.boardAt(t, e.org, 42)
			uid := e.linkedRule(t, b, func(m map[string]any) { m["title"] = "drifting" })
			head := e.headOf(t, uid)
			l := e.listen(t)
			e.saveBoard(t, b, boardJSON(t, "Checkout 43", []any{panelJSON("p-1", "rate(x[1m])")}, nil))
			want(t, "panel edit", e.linkRow(t, uid, b), []string{"drifted", "panel", "", "43", "false"})
			if got := e.headOf(t, uid); got != head {
				t.Errorf("rule head %s after the board save, want %s", got, head)
			}
			if s := storetest.QueryString(t, e.db.SuperURL, "SELECT spec->'queries'->0->>'text' FROM alert_rule_versions v JOIN alert_rules r ON r.id = v.rule_id AND v.version = r.head_version WHERE r.uid = $1", uid); s != "rate(x[5m])" {
				t.Errorf("rule query %q, want rate(x[5m])", s)
			}
			if n := l.Next(t, time.Second); n != "" {
				t.Errorf("NOTIFY %q on a board save, want none", n)
			}
			if got := listTitles(t, h, "link=drifted"); !slices.Equal(got.titles, []string{"drifting"}) {
				t.Errorf("link=drifted lists %v, want [drifting]", got.titles)
			}

			// A save that changes only legendFormat and vis.thresholds leaves the link in sync.
			c2 := e.boardAt(t, e.org, 42)
			uid2 := e.linkedRule(t, c2, nil)
			p := panelJSON("p-1", "rate(x[5m])")
			p["vis"] = map[string]any{"kind": "line", "legendFormat": "{{job}}",
				"thresholds": map[string]any{"direction": "above", "steps": []any{map[string]any{"value": 1, "state": "watch", "label": "warn"}}}}
			e.saveBoard(t, c2, boardJSON(t, "Checkout 43", []any{p}, nil))
			want(t, "legend only", e.linkRow(t, uid2, c2), []string{"inSync", "", "", "43", "false"})
		})
	}
}

func TestRuleEditDrift(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			b := e.boardAt(t, e.org, 42)
			uid := e.linkedRule(t, b, nil)
			r := do(t, h, http.MethodGet, rulesPath+"/"+uid, nil, "")
			spec, _ := r.body["spec"].(map[string]any)
			spec["queries"].([]any)[0].(map[string]any)["text"] = "rate(x[10m])"
			raw, _ := json.Marshal(spec)
			if r := do(t, h, http.MethodPut, rulesPath+"/"+uid, envelope(raw), e.etagOf(t, uid)); r.status != http.StatusOK {
				t.Fatalf("PUT: %d %s", r.status, r.raw)
			}
			want(t, "rule edit", e.linkRow(t, uid, b), []string{"drifted", "rule", "", "42", "false"})
			e.saveBoard(t, b, boardJSON(t, "Checkout 43", []any{panelJSON("p-1", "rate(x[1m])")}, nil))
			want(t, "both", e.linkRow(t, uid, b), []string{"drifted", "both", "", "43", "false"})
		})
	}
}

// drifted is the fixture after the panel's A became rate(x[1m]) at version 43.
func drifted(t *testing.T, e *env) (string, string) {
	t.Helper()
	b := e.boardAt(t, e.org, 42)
	uid := e.linkedRule(t, b, nil)
	e.saveBoard(t, b, boardJSON(t, "Checkout 43", []any{panelJSON("p-1", "rate(x[1m])")}, nil))
	return b, uid
}

func TestDrift(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			b, uid := drifted(t, e)
			r := do(t, h, http.MethodGet, linkPath(uid, b, "p-1", "/drift"), nil, "")
			if r.status != http.StatusOK {
				t.Fatalf("drift: %d %s", r.status, r.raw)
			}
			var got struct {
				Link struct {
					State, Drift string
				} `json:"link"`
				BoardVersion int64 `json:"boardVersion"`
				Source       struct {
					BoardVersion int64  `json:"boardVersion"`
					QueryHash    string `json:"queryHash"`
				} `json:"source"`
				RuleHash  string `json:"ruleHash"`
				PanelHash string `json:"panelHash"`
				Refs      []struct {
					Ref         string
					Rule, Panel *struct{ Lang, Text string }
					Same        bool
				} `json:"refs"`
			}
			if err := json.Unmarshal(r.raw, &got); err != nil {
				t.Fatal(err)
			}
			if got.Link.State != "drifted" || got.Link.Drift != "panel" || got.BoardVersion != 43 || got.Source.BoardVersion != 42 ||
				got.Source.QueryHash != rateHash(t, "rate(x[5m])") || got.RuleHash != got.Source.QueryHash || got.PanelHash != rateHash(t, "rate(x[1m])") {
				t.Errorf("drift %s", r.raw)
			}
			if len(got.Refs) != 1 || got.Refs[0].Ref != "A" || got.Refs[0].Rule == nil || got.Refs[0].Panel == nil ||
				got.Refs[0].Rule.Text != "rate(x[5m])" || got.Refs[0].Panel.Text != "rate(x[1m])" || got.Refs[0].Same {
				t.Errorf("drift refs %s, want [{A rule rate(x[5m]) panel rate(x[1m]) same false}]", r.raw)
			}
			if r.header.Get("ETag") != e.etagOf(t, uid) {
				t.Errorf("drift ETag %q, want the rule's %s", r.header.Get("ETag"), e.etagOf(t, uid))
			}
		})
	}
}

func TestResync(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			b, uid := drifted(t, e)
			l := e.listen(t)
			r := do(t, h, http.MethodPost, linkPath(uid, b, "p-1", "/resync"), nil, e.etagOf(t, uid))
			if r.status != http.StatusOK || r.body["changed"] != true {
				t.Fatalf("resync: %d %s", r.status, r.raw)
			}
			rule, _ := r.body["rule"].(map[string]any)
			spec, _ := rule["spec"].(map[string]any)
			q0 := spec["queries"].([]any)[0].(map[string]any)
			link := spec["links"].([]any)[0].(map[string]any)
			src := link["source"].(map[string]any)
			if rule["version"] != float64(2) || q0["text"] != "rate(x[1m])" || q0["rate"] != "1m" || q0["planStepMs"] != float64(60000) ||
				src["boardVersion"] != float64(43) || src["queryHash"] != rateHash(t, "rate(x[1m])") {
				t.Errorf("resync rule %s", r.raw)
			}
			want(t, "after resync", e.linkRow(t, uid, b), []string{"inSync", "", "", "43", "false"})
			if a := storetest.QueryString(t, e.db.SuperURL, "SELECT action FROM audit_events WHERE resource_id = $1 ORDER BY at DESC LIMIT 1", uid); a != "alert_rule.resync" {
				t.Errorf("audit %q, want alert_rule.resync", a)
			}
			if n := l.Next(t, 5*time.Second); n == "" {
				t.Error("no NOTIFY on re-sync")
			}
			if n := l.Next(t, time.Second); n != "" {
				t.Errorf("a second NOTIFY %q, want one", n)
			}
			r = do(t, h, http.MethodPost, linkPath(uid, b, "p-1", "/resync"), nil, e.etagOf(t, uid))
			if r.status != http.StatusOK || r.body["changed"] != false {
				t.Errorf("repeat resync: %d %s, want 200 changed false", r.status, r.raw)
			}
		})
	}
}

// resyncBody is a re-sync body expecting board version v and panel hash h (#674 §3.1).
func resyncBody(v int64, h string) []byte {
	return []byte(`{"expect":{"boardVersion":` + strconv.FormatInt(v, 10) + `,"panelHash":"` + h + `"}}`)
}

// ruleState is what a refused re-sync must leave unchanged: the rule's head, its queries, its link
// rows and its audit events.
func (e *env) ruleState(t *testing.T, uid string) string {
	t.Helper()
	return storetest.QueryString(t, e.db.SuperURL, `SELECT r.head_version || ':' || r.etag || ':' || (v.spec->'queries')::text || ':' ||
		(SELECT coalesce(string_agg(l.link_state || '/' || coalesce(l.drift, '') || '/' || coalesce(l.checked_board_version::text, ''), ','), '')
			FROM alert_rule_links l WHERE l.org_id = r.org_id AND l.rule_id = r.id) || ':' ||
		(SELECT count(*) FROM audit_events a WHERE a.resource_id = r.uid)
		FROM alert_rules r JOIN alert_rule_versions v ON v.rule_id = r.id AND v.version = r.head_version WHERE r.uid = $1`, uid)
}

// TestResyncExpect is the conditional re-sync (#674 §3.1, r1 #1): a drifted link whose head
// version or panel hash moved since the drift read is 409 panelChanged with nothing written; a
// matching expect, and no body, re-sync; expect on a link in sync is unchanged.
func TestResyncExpect(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			reason := func(r resp) string {
				er, _ := r.body["error"].(map[string]any)
				hint, _ := er["hint"].(map[string]any)
				s, _ := hint["reason"].(string)
				return s
			}
			resync := func(uid, b string, body []byte) resp {
				return do(t, h, http.MethodPost, linkPath(uid, b, "p-1", "/resync"), body, e.etagOf(t, uid))
			}
			readDrift := func(uid, b string) (int64, string) {
				r := do(t, h, http.MethodGet, linkPath(uid, b, "p-1", "/drift"), nil, "")
				v, _ := r.body["boardVersion"].(float64)
				ph, _ := r.body["panelHash"].(string)
				if r.status != http.StatusOK || ph == "" {
					t.Fatalf("drift: %d %s", r.status, r.raw)
				}
				return int64(v), ph
			}

			// (a) The board saved again with another query after the drift read.
			b, uid := drifted(t, e)
			v, ph := readDrift(uid, b)
			if v != 43 || ph != rateHash(t, "rate(x[1m])") {
				t.Fatalf("drift read v%d %s, want v43 and the hash of rate(x[1m])", v, ph)
			}
			e.saveBoard(t, b, boardJSON(t, "Checkout 44", []any{panelJSON("p-1", "rate(x[2m])")}, nil))
			before := e.ruleState(t, uid)
			if r := resync(uid, b, resyncBody(v, ph)); r.status != http.StatusConflict || reason(r) != "panelChanged" ||
				r.body["error"].(map[string]any)["code"] != "conflict" {
				t.Errorf("(a) query moved: %d %s, want 409 conflict panelChanged", r.status, r.raw)
			}
			if got := e.ruleState(t, uid); got != before {
				t.Errorf("(a) wrote: %s, want %s", got, before)
			}

			// (b) The board saved again with the legend only: same panel hash, another version.
			b2, uid2 := drifted(t, e)
			v2, ph2 := readDrift(uid2, b2)
			p := panelJSON("p-1", "rate(x[1m])")
			p["vis"] = map[string]any{"kind": "line", "legendFormat": "{{job}}"}
			e.saveBoard(t, b2, boardJSON(t, "Checkout 44", []any{p}, nil))
			before = e.ruleState(t, uid2)
			if r := resync(uid2, b2, resyncBody(v2, ph2)); r.status != http.StatusConflict || reason(r) != "panelChanged" {
				t.Errorf("(b) board moved: %d %s, want 409 panelChanged", r.status, r.raw)
			}
			if got := e.ruleState(t, uid2); got != before {
				t.Errorf("(b) wrote: %s, want %s", got, before)
			}

			// (c) A matching expect re-syncs.
			b3, uid3 := drifted(t, e)
			v3, ph3 := readDrift(uid3, b3)
			r := resync(uid3, b3, resyncBody(v3, ph3))
			rule, _ := r.body["rule"].(map[string]any)
			spec, _ := rule["spec"].(map[string]any)
			if r.status != http.StatusOK || r.body["changed"] != true || rule["version"] != float64(2) {
				t.Fatalf("(c) matching expect: %d %s, want 200 v2", r.status, r.raw)
			}
			q0 := spec["queries"].([]any)[0].(map[string]any)
			src := spec["links"].([]any)[0].(map[string]any)["source"].(map[string]any)
			if q0["text"] != "rate(x[1m])" || src["boardVersion"] != float64(43) {
				t.Errorf("(c) rule %s, want A rate(x[1m]) from board v43", r.raw)
			}

			// (d) No body: unconditional, as before.
			b4, uid4 := drifted(t, e)
			if r := resync(uid4, b4, nil); r.status != http.StatusOK || r.body["changed"] != true {
				t.Errorf("(d) no body: %d %s, want 200 changed", r.status, r.raw)
			}

			// (e) expect on a link in sync: unchanged, whatever it says.
			if r := resync(uid3, b3, resyncBody(99, ph)); r.status != http.StatusOK || r.body["changed"] != false {
				t.Errorf("(e) in sync: %d %s, want 200 changed false", r.status, r.raw)
			}
		})
	}
}

func TestResyncRefusals(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			resync := func(h http.Handler, uid, b, ifMatch string) resp {
				return do(t, h, http.MethodPost, linkPath(uid, b, "p-1", "/resync"), nil, ifMatch)
			}
			reason := func(r resp) string {
				er, _ := r.body["error"].(map[string]any)
				hint, _ := er["hint"].(map[string]any)
				s, _ := hint["reason"].(string)
				return s
			}

			b, uid := drifted(t, e)
			before := e.writes(t)
			if r := resync(h, uid, b, `"99"`); r.status != http.StatusConflict {
				t.Errorf("stale If-Match: %d %s, want 409", r.status, r.raw)
			}
			if r := resync(h, uid, b, ""); r.status != http.StatusPreconditionRequired {
				t.Errorf("no If-Match: %d %s, want 428", r.status, r.raw)
			}
			storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rules SET managed_by = 'git' WHERE uid = $1", uid)
			if r := resync(h, uid, b, e.etagOf(t, uid)); r.status != http.StatusConflict || reason(r) != "managed" {
				t.Errorf("managed: %d %s, want 409 managed", r.status, r.raw)
			}
			if got := e.writes(t); got != before {
				t.Errorf("refusals wrote: %s, want %s", got, before)
			}

			// The panel is removed: 409 unlinked.
			b2 := e.boardAt(t, e.org, 42)
			uid2 := e.linkedRule(t, b2, nil)
			e.saveBoard(t, b2, boardJSON(t, "Checkout 43", []any{panelJSON("p-2", "rate(x[5m])")}, nil))
			before = e.writes(t)
			if r := resync(h, uid2, b2, e.etagOf(t, uid2)); r.status != http.StatusConflict || reason(r) != "unlinked" {
				t.Errorf("panel removed: %d %s, want 409 unlinked", r.status, r.raw)
			}
			if got := e.writes(t); got != before {
				t.Errorf("an unlinked re-sync wrote")
			}

			// A board variable the rule does not bind.
			b3 := e.boardAt(t, e.org, 42)
			uid3 := e.linkedRule(t, b3, nil)
			e.saveBoard(t, b3, boardJSON(t, "Checkout 43", []any{panelJSON("p-1", `rate(x{svc="$svc"}[1m])`)},
				map[string]any{"variables": []any{map[string]any{"name": "svc", "label": "Service", "kind": "custom", "values": []string{"a", "b"},
					"multi": false, "includeAll": false, "sort": "alphaAsc"}}}))
			before3 := e.writes(t)
			if r := resync(h, uid3, b3, e.etagOf(t, uid3)); r.status != http.StatusBadRequest ||
				!slices.Equal(fieldsOf(r), []string{"/queries/0/text rule.resync.var.unbound"}) {
				t.Errorf("unbound variable: %d %s, want 400 /queries/0/text rule.resync.var.unbound", r.status, r.raw)
			}
			if got := e.writes(t); got != before3 {
				t.Errorf("unbound variable wrote")
			}

			// The rule watches an All of a variable: refused where a query that the re-sync brings uses it otherwise
			// than as the whole value of =~, unless the board's All is that pattern itself: then panel and rule
			// send the same text. All cases without a database: TestResyncFixture.
			const listed, pattern, other, plain, noAll = "listed", ".+", "a.*", "plain", "noAll"
			for _, tc := range []struct {
				name, all, mode, lang, text string
				refused                     bool
			}{
				{"a negative matcher", ".+", listed, "promql", `rate(x{svc!~"$svc"}[1m])`, true},
				{"a part of a value", ".+", listed, "promql", `rate(x{svc=~"$svc:1"}[1m])`, true},
				{"an equal", ".+", listed, "promql", `rate(x{svc="$svc"}[1m])`, true},
				{"a line filter", ".+", listed, "logql", `rate({a="1"} |~ "$svc" [1m])`, true},
				{"still whole", ".+", listed, "promql", `rate(x{svc=~"$svc"}[1m])`, false},
				{"not used", ".+", listed, "promql", `rate(x[1m])`, false},
				{"a pattern of its own", "a.*", listed, "promql", `rate(x{svc!~"$svc"}[1m])`, true},
				{"a pattern of its own, on the board too", "a.*", other, "promql", `rate(x{svc!~"$svc"}[1m])`, false},
				{"the default pattern, now listed", ".*", listed, "promql", `rate(x{svc!~"$svc"}[1m])`, true},
				{"the default pattern, now another", ".*", other, "promql", `rate(x{svc!~"$svc"}[1m])`, true},
				{"the default pattern, now removed", ".*", "", "promql", `rate(x{svc!~"$svc"}[1m])`, true},
				{"the default pattern, on the board too", ".*", plain, "promql", `rate(x{svc!~"$svc"}[1m])`, false},
				{"the default pattern, still whole", ".*", listed, "promql", `rate(x{svc=~"$svc"}[1m])`, false},
				{"the board's pattern, a part", ".+", pattern, "promql", `rate(x{svc=~"$svc:.*"}[1m])`, false},
				{"the board's pattern, a line filter", ".+", pattern, "logql", `rate({a="1"} |~ "$svc" [1m])`, false},
				{"another pattern on the board", ".+", other, "promql", `rate(x{svc!~"$svc"}[1m])`, true},
				{"another pattern on the board, whole", ".+", other, "promql", `rate(x{svc=~"$svc"}[1m])`, false},
				{"the default pattern on the board", ".+", plain, "promql", `rate(x{svc!~"$svc"}[1m])`, true},
				{"no All on the board", ".+", noAll, "promql", `rate(x{svc="$svc"}[1m])`, true},
				{"no such variable on the board", ".+", "", "promql", `rate(x{svc!~"$svc"}[1m])`, true},
				{"no such variable on the board, whole", ".+", "", "promql", `rate(x{svc=~"$svc"}[1m])`, false},
				{"no such variable, a line filter", ".+", "", "logql", `rate({a="1"} |~ "$svc" [1m])`, true},
			} {
				be := e.boardAt(t, e.org, 42)
				ue := e.linkedRule(t, be, func(m map[string]any) {
					m["vars"], m["varAll"] = map[string]any{"svc": []string{}}, map[string]any{"svc": tc.all}
				})
				p := panelJSON("p-1", tc.text)
				p["query"] = map[string]any{"lang": tc.lang, "text": tc.text}
				more := map[string]any{}
				if tc.mode != "" {
					v := map[string]any{"name": "svc", "label": "Service", "kind": "custom", "values": []string{"a", "b"},
						"multi": true, "includeAll": tc.mode != noAll, "sort": "none"}
					switch tc.mode {
					case listed:
						v["allMode"] = listed
					case pattern, other:
						v["allValue"] = tc.mode
					}
					more["variables"] = []any{v}
				}
				e.saveBoard(t, be, boardJSON(t, "Checkout 43", []any{p}, more))
				d := do(t, h, http.MethodGet, linkPath(ue, be, "p-1", "/drift"), nil, "")
				vars := map[string]string{"": "<nil>", pattern: "[map[all:.+ name:svc]]", other: "[map[all:a.* name:svc]]", plain: "[map[all:.* name:svc]]"}
				names, known := vars[tc.mode]
				if !known {
					names = "[map[name:svc]]"
				}
				if got := fmt.Sprint(d.body["boardVars"]); got != names {
					t.Errorf("%s: drift boardVars %s, want %s", tc.name, got, names)
				}
				was := e.writes(t)
				r := resync(h, ue, be, e.etagOf(t, ue))
				if !tc.refused {
					if r.status != http.StatusOK {
						t.Errorf("%s: %d %s, want 200", tc.name, r.status, r.raw)
					}
					continue
				}
				if r.status != http.StatusBadRequest || !slices.Equal(fieldsOf(r), []string{"/queries/0/text rule.resync.var.every"}) {
					t.Errorf("%s: %d %s, want 400 /queries/0/text rule.resync.var.every", tc.name, r.status, r.raw)
				}
				if e.writes(t) != was {
					t.Errorf("%s: the refusal wrote", tc.name)
				}
			}

			// A query of the rule's own that the re-sync leaves: no board of the link need have its variable.
			bo := e.boardAt(t, e.org, 42)
			uo := e.linkedRule(t, bo, func(m map[string]any) {
				m["vars"], m["varAll"] = map[string]any{"svc": []string{}}, map[string]any{"svc": ".+"}
				m["queries"] = append(m["queries"].([]any), map[string]any{"ref": "B", "lang": "promql", "text": `x{svc=~"$svc:.*"}`})
			})
			e.saveBoard(t, bo, boardJSON(t, "Checkout 43", []any{panelJSON("p-1", "rate(x[1m])")}, nil))
			if r := resync(h, uo, bo, e.etagOf(t, uo)); r.status != http.StatusOK {
				t.Errorf("a query that the re-sync leaves: %d %s, want 200", r.status, r.raw)
			}

			// The panel's A becomes LogQL while the rule's B stays PromQL.
			b4 := e.boardAt(t, e.org, 42)
			uid4 := e.linkedRule(t, b4, func(m map[string]any) {
				m["queries"] = append(m["queries"].([]any), map[string]any{"ref": "B", "lang": "promql", "text": "up"})
			})
			lp := panelJSON("p-1", "")
			lp["query"] = map[string]string{"lang": "logql", "text": `count_over_time({job="x"}[1m])`}
			e.saveBoard(t, b4, boardJSON(t, "Checkout 43", []any{lp}, nil))
			before4 := e.writes(t)
			if r := resync(h, uid4, b4, e.etagOf(t, uid4)); r.status != http.StatusBadRequest ||
				!slices.Equal(fieldsOf(r), []string{"/queries/1/lang rule.queries.lang.mixed"}) {
				t.Errorf("mixed languages: %d %s, want 400 /queries/1/lang rule.queries.lang.mixed", r.status, r.raw)
			}
			if got := e.writes(t); got != before4 {
				t.Errorf("mixed languages wrote")
			}

			// A data scope that does not cover the new queries.
			b5, uid5 := drifted(t, e)
			before5 := e.writes(t)
			denied := handler(NewWithScope(e.app, nil, &denyScope{}), e.org)
			if r := resync(denied, uid5, b5, e.etagOf(t, uid5)); r.status != http.StatusForbidden || r.body["error"].(map[string]any)["code"] != "scope_denied" {
				t.Errorf("scope: %d %s, want 403 scope_denied", r.status, r.raw)
			}
			if got := e.writes(t); got != before5 {
				t.Errorf("scope refusal wrote")
			}
		})
	}
}

func TestPanelRemovedAndRestore(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			b := e.boardAt(t, e.org, 42)
			uid := e.linkedRule(t, b, func(m map[string]any) { m["title"] = "removed" })
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
				active_at, fired_at, last_eval_at, flags, fencing, eval_state, history_since)
				SELECT org_id, id, int8send(1::bigint), '{}', '{}', 'firing', now() - interval '10 minutes',
				  now() - interval '15 minutes', now() - interval '10 minutes', now(), 0, 1, '{}'::jsonb, now() - interval '1 hour'
				FROM alert_rules WHERE uid = $1`, uid)
			head := e.headOf(t, uid)
			e.saveBoard(t, b, boardJSON(t, "Checkout 43", []any{panelJSON("p-2", "rate(x[5m])")}, nil))
			want(t, "panel removed", e.linkRow(t, uid, b), []string{"unlinked", "", "panelRemoved", "43", "false"})
			if s := storetest.QueryString(t, e.db.SuperURL, "SELECT i.state FROM alert_instances i JOIN alert_rules r ON r.id = i.rule_id WHERE r.uid = $1", uid); s != "firing" {
				t.Errorf("instance %q, want firing", s)
			}
			if got := e.headOf(t, uid); got != head {
				t.Errorf("rule head %s, want %s", got, head)
			}
			r := do(t, h, http.MethodGet, rulesPath+"?link=unlinked", nil, "")
			items, _ := r.body["items"].([]any)
			if r.status != http.StatusOK || len(items) != 1 {
				t.Fatalf("link=unlinked: %d %s", r.status, r.raw)
			}
			if links := items[0].(map[string]any)["links"].(map[string]any); links["reason"] != "panelRemoved" || links["unlinked"] != float64(1) {
				t.Errorf("list links %v, want unlinked 1 reason panelRemoved", links)
			}
			pol, err := redact.NewLoader(redact.LoaderOptions{})
			if err != nil {
				t.Fatal(err)
			}
			body, err := overlays.New(e.app, pol, core.AllRulesReadable).BoardOverlays(itestCtx(t), e.rc(e.org), b, time.Now().Add(-time.Hour), time.Now())
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(body), uid) {
				t.Errorf("overlays name the unlinked rule: %s", body)
			}
			// v44 = v42: the panel is back.
			e.saveBoard(t, b, boardJSON(t, "Checkout 44", []any{panelJSON("p-1", "rate(x[5m])")}, nil))
			want(t, "restored", e.linkRow(t, uid, b), []string{"inSync", "", "", "44", "false"})
		})
	}
}

func TestBoardDeleteAndDuplicate(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			b := e.boardAt(t, e.org, 42)
			uid := e.linkedRule(t, b, nil)
			rulesBefore := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rules WHERE deleted_at IS NULL")
			cur, err := e.boards.GetBoard(itestCtx(t), e.rc(e.org), b)
			if err != nil {
				t.Fatal(err)
			}
			copyUID := e.newBoard(t, cur.Spec)
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_links WHERE board_uid = $1", copyUID); n != 0 {
				t.Errorf("the copy has %d link rows, want 0", n)
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rules WHERE deleted_at IS NULL"); n != rulesBefore {
				t.Errorf("%d live rules after the copy, want %d", n, rulesBefore)
			}
			cur, err = e.boards.GetBoard(itestCtx(t), e.rc(e.org), b)
			if err != nil {
				t.Fatal(err)
			}
			if err := e.boards.DeleteBoard(itestCtx(t), e.rc(e.org), b, cur.ETag); err != nil {
				t.Fatal(err)
			}
			want(t, "deleted", e.linkRow(t, uid, b), []string{"unlinked", "", "boardDeleted", "42", "true"})
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rules WHERE uid = $1 AND deleted_at IS NULL AND NOT paused", uid); n != 1 {
				t.Error("the rule is not live and unpaused after its board's deletion")
			}
		})
	}
}

// pinBody is a pin request.
func pinBody(t *testing.T, m map[string]any) []byte {
	t.Helper()
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestPin(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			cb := e.newBoard(t, boardJSON(t, "Pin target", []any{panelJSON("p99", "rate(x[5m])")}, nil))
			standalone := func(text string) string {
				return e.createRule(t, e.org, specMap(t, func(m map[string]any) {
					m["queries"] = []any{map[string]any{"ref": "A", "lang": "promql", "text": text}}
					m["condition"] = map[string]any{"type": "threshold", "ref": "A", "op": "above", "value": 1}
					delete(m, "vars")
					delete(m, "varAll")
				}))
			}
			uid := standalone("rate(x[5m])")
			l := e.listen(t)
			r := do(t, h, http.MethodPost, rulesPath+"/"+uid+"/links", pinBody(t, map[string]any{"board": cb, "panel": "p99", "refs": []string{"A"}}), e.etagOf(t, uid))
			if r.status != http.StatusOK || r.body["changed"] != true {
				t.Fatalf("pin: %d %s", r.status, r.raw)
			}
			rule := r.body["rule"].(map[string]any)
			spec := rule["spec"].(map[string]any)
			links, _ := spec["links"].([]any)
			if rule["version"] != float64(2) || len(links) != 1 || spec["ownerTeam"] != "payments" {
				t.Fatalf("pinned rule %s", r.raw)
			}
			l0 := links[0].(map[string]any)
			src := l0["source"].(map[string]any)
			if l0["board"] != cb || l0["panel"] != "p99" || l0["origin"] != false || src["boardVersion"] != float64(1) || src["queryHash"] != rateHash(t, "rate(x[5m])") {
				t.Errorf("link %v", l0)
			}
			want(t, "pinned", e.linkRow(t, uid, cb), []string{"inSync", "", "", "1", "false"})
			audit := storetest.QueryRows(t, e.db.SuperURL, "SELECT action, diff::text FROM audit_events WHERE resource_id = $1 ORDER BY at DESC LIMIT 1", uid)
			var ops []struct{ Path string }
			if len(audit) != 1 || audit[0][0] != "alert_rule.pin" || json.Unmarshal([]byte(audit[0][1]), &ops) != nil || len(ops) == 0 {
				t.Fatalf("audit %v, want alert_rule.pin", audit)
			}
			for _, op := range ops {
				if !strings.HasPrefix(op.Path, "/links") {
					t.Errorf("pin diff touches %s, want /links only", op.Path)
				}
			}
			if n := l.Next(t, 5*time.Second); n == "" {
				t.Error("no NOTIFY on pin")
			}
			other := standalone("rate(y[5m])")
			if r := do(t, h, http.MethodPost, rulesPath+"/"+other+"/links", pinBody(t, map[string]any{"board": cb, "panel": "p99", "refs": []string{"A"}}), e.etagOf(t, other)); r.status != http.StatusOK {
				t.Fatalf("pin other: %d %s", r.status, r.raw)
			}
			want(t, "pinned to another query", e.linkRow(t, other, cb), []string{"drifted", "rule", "", "1", "false"})
		})
	}
}

func TestPinNewPanel(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			uid := e.createRule(t, e.org, specMap(t, nil)) // A, B, C = A / B, condition C
			p1 := panelJSON("p-1", "up")
			p1["grid"] = map[string]int{"x": 0, "y": 4, "w": 6, "h": 8}
			withSections := e.newBoard(t, boardJSON(t, "Sections", []any{panelJSON("top", "up")},
				map[string]any{"sections": []any{map[string]any{"id": "s-1", "title": "S", "collapsed": false, "panels": []any{p1}}}}))
			flat := e.newBoard(t, boardJSON(t, "Flat", []any{p1}, nil))
			for _, tc := range []struct {
				board string
				path  func(m map[string]any) []any
			}{
				{withSections, func(m map[string]any) []any { return m["sections"].([]any)[0].(map[string]any)["panels"].([]any) }},
				{flat, func(m map[string]any) []any { return m["panels"].([]any) }},
			} {
				r := do(t, h, http.MethodPost, rulesPath+"/"+uid+"/links", pinBody(t, map[string]any{"board": tc.board, "newPanel": true}), e.etagOf(t, uid))
				if r.status != http.StatusOK {
					t.Fatalf("pin newPanel on %s: %d %s", tc.board, r.status, r.raw)
				}
				cur, err := e.boards.GetBoard(itestCtx(t), e.rc(e.org), tc.board)
				if err != nil {
					t.Fatal(err)
				}
				var m map[string]any
				if err := json.Unmarshal(cur.Spec, &m); err != nil {
					t.Fatal(err)
				}
				panels := tc.path(m)
				last := panels[len(panels)-1].(map[string]any)
				id, _ := last["id"].(string)
				g := last["grid"].(map[string]any)
				qs, _ := last["queries"].([]any)
				if cur.Version != 2 || !strings.HasPrefix(id, "al-") || len(id) != 11 || last["vis"].(map[string]any)["kind"] != "line" ||
					g["w"] != float64(12) || g["h"] != float64(8) || g["y"] != float64(12) || g["x"] != float64(0) || len(qs) != 3 {
					t.Errorf("board %s v%d new panel %v", tc.board, cur.Version, last)
				}
				if a := storetest.QueryString(t, e.db.SuperURL, `SELECT concat_ws(' ', action, a.subject_id = b.id, a.subject_version) FROM audit_events a JOIN boards b ON b.uid = a.resource_id
					WHERE resource_id = $1 ORDER BY at DESC LIMIT 1`, tc.board); a != "board.update t 2" {
					t.Errorf("board audit %q, want board.update of the board, version 2", a)
				}
				// Its history says what came, as after a save on the board's page.
				if got := storetest.QueryString(t, e.db.SuperURL, `SELECT private || ' ' || (changes->'items') FROM board_versions v JOIN boards b ON b.id = v.board_id
					WHERE b.uid = $1 AND version = 2`, tc.board); got != `false [{"id": "`+id+`", "did": "added", "name": "`+last["title"].(string)+`", "what": "panel"}]` {
					t.Errorf("the facts of the version: %s", got)
				}
				rows := storetest.QueryRows(t, e.db.SuperURL, `SELECT l.panel_id, array_to_string(l.refs, ','), l.link_state FROM alert_rule_links l
					JOIN alert_rules r ON r.id = l.rule_id WHERE r.uid = $1 AND l.board_uid = $2`, uid, tc.board)
				if len(rows) != 1 || rows[0][0] != id || rows[0][1] != "C" || rows[0][2] != "inSync" {
					t.Errorf("link rows %v, want [%s C inSync]", rows, id)
				}
			}
		})
	}
}

func TestPinErrors(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			b := e.boardAt(t, e.org, 42)
			uid := e.linkedRule(t, b, func(m map[string]any) {
				m["queries"] = append(m["queries"].([]any), map[string]any{"ref": "B", "lang": "promql", "text": "up"})
			})
			text := map[string]any{"id": "txt", "title": "Notes", "grid": map[string]int{"x": 6, "y": 0, "w": 6, "h": 4},
				"vis": map[string]any{"kind": "text", "options": map[string]any{"content": "hi"}}}
			lq := panelJSON("lq", "")
			lq["query"] = map[string]string{"lang": "logql", "text": `count_over_time({job="x"}[1m])`}
			lq["grid"] = map[string]int{"x": 0, "y": 8, "w": 6, "h": 8}
			other := e.newBoard(t, boardJSON(t, "Other", []any{panelJSON("p-1", "rate(x[5m])"), text, lq}, nil))
			full := make([]any, 0, 200)
			for i := range 200 {
				p := panelJSON("f-"+strconv.Itoa(i), "up")
				p["grid"] = map[string]int{"x": 0, "y": i * 8, "w": 6, "h": 8}
				full = append(full, p)
			}
			fullBoard := e.newBoard(t, boardJSON(t, "Full", full, nil))
			eight := e.createRule(t, e.org, specMap(t, func(m map[string]any) {
				var ls []any
				for i := range 8 {
					ls = append(ls, map[string]any{"board": "x" + strconv.Itoa(i), "panel": "p", "refs": []string{"A"}, "origin": false,
						"source": map[string]any{"boardVersion": 1, "queryHash": zeroHash}})
				}
				m["links"] = ls
			}))
			// A condition on B alone: a new panel would show it as ref A, so the pin is refused.
			onB := e.linkedRule(t, b, func(m map[string]any) {
				m["queries"] = append(m["queries"].([]any), map[string]any{"ref": "B", "lang": "promql", "text": "up"})
				m["condition"] = map[string]any{"type": "threshold", "ref": "B", "op": "above", "value": 1}
			})
			for _, tc := range []struct {
				name, uid string
				body      string
				field     string
			}{
				{"shape", uid, `{"board":"` + other + `","bogus":1}`, "/bogus rule.json.unknownKey"},
				{"neither", uid, `{"board":"` + other + `"}`, " rule.pin.target.invalid"},
				{"both", uid, `{"board":"` + other + `","panel":"p-1","refs":["A"],"newPanel":true}`, " rule.pin.target.invalid"},
				{"refs required", uid, `{"board":"` + other + `","panel":"p-1"}`, "/refs rule.pin.refs.required"},
				{"refs unexpected", uid, `{"board":"` + other + `","newPanel":true,"refs":["A"]}`, "/refs rule.pin.refs.unexpected"},
				{"ref unknown", uid, `{"board":"` + other + `","panel":"p-1","refs":["D"]}`, "/refs/0 rule.pin.ref.unknown"},
				{"too many", eight, `{"board":"` + other + `","panel":"p-1","refs":["A"]}`, " rule.pin.links.tooMany"},
				{"duplicate", uid, `{"board":"` + b + `","panel":"p-1","refs":["A"]}`, "/panel rule.pin.duplicate"},
				{"board unknown", uid, `{"board":"nope","panel":"p-1","refs":["A"]}`, "/board rule.pin.board.unknown"},
				{"board unknown, new panel", uid, `{"board":"nope","newPanel":true}`, "/board rule.pin.board.unknown"},
				{"panel unknown", uid, `{"board":"` + other + `","panel":"p-9","refs":["A"]}`, "/panel rule.pin.panel.unknown"},
				{"not data", uid, `{"board":"` + other + `","panel":"txt","refs":["A"]}`, "/panel rule.pin.panel.notData"},
				{"lang mismatch", uid, `{"board":"` + other + `","panel":"lq","refs":["A"]}`, "/panel rule.pin.lang.mismatch"},
				{"ref missing on the panel", uid, `{"board":"` + other + `","panel":"p-1","refs":["B"]}`, "/refs/0 rule.pin.panel.refMissing"},
				{"board full", uid, `{"board":"` + fullBoard + `","newPanel":true}`, "/board rule.pin.board.full"},
				{"new panel of a non-A condition", onB, `{"board":"` + other + `","newPanel":true}`, "/newPanel rule.pin.newPanel.ref"},
			} {
				before := e.writes(t)
				r := do(t, h, http.MethodPost, rulesPath+"/"+tc.uid+"/links", []byte(tc.body), e.etagOf(t, tc.uid))
				er, _ := r.body["error"].(map[string]any)
				if r.status != http.StatusBadRequest || !slices.Equal(fieldsOf(r), []string{tc.field}) || er["message"] != "invalid pin" {
					t.Errorf("%s: %d %s, want 400 invalid pin [%s]", tc.name, r.status, r.raw, tc.field)
				}
				if got := e.writes(t); got != before {
					t.Errorf("%s wrote", tc.name)
				}
			}
		})
	}
}

func TestLinkRoutesAuthz(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			b, uid := drifted(t, e)
			target := e.newBoard(t, boardJSON(t, "Target", []any{panelJSON("p-1", "rate(x[5m])")}, nil))
			id := uuid.MustParse(e.ruleID(t, uid))
			fx := &authztest.Fixture{Rules: func(context.Context) ([]core.RuleAuthzRef, error) {
				return []core.RuleAuthzRef{{ID: id, UID: uid, OwnerTeam: "payments"}}, nil
			}, By: map[string]authztest.Grants{
				"viewer":            {ReadBoards: []string{b, target}},
				"viewer-r":          {ReadRules: []uuid.UUID{id}, ReadBoards: []string{b, target}},
				"payments-editor":   {ReadTeams: []string{"payments"}, WriteTeams: []string{"payments"}},
				"payments-editor-2": {ReadTeams: []string{"payments"}, WriteTeams: []string{"payments"}, ReadBoards: []string{b, target}},
			}}
			h := gateway.New(gateway.Deps{AlertRules: NewWith(e.app, nil, Options{Authz: fx}), Org: e.org, Authz: fx, Identify: authztest.Identify})
			call := func(principal, method, path string, body []byte) resp {
				r := httptest.NewRequest(method, path, strings.NewReader(string(body)))
				r.Header.Set(authztest.PrincipalHeader, principal)
				r.Header.Set("If-Match", e.etagOf(t, uid))
				return serve(h, r)
			}
			reasonOf := func(r resp) string {
				er, _ := r.body["error"].(map[string]any)
				hint, _ := er["hint"].(map[string]any)
				s, _ := hint["reason"].(string)
				return s
			}
			pin := pinBody(t, map[string]any{"board": target, "panel": "p-1", "refs": []string{"A"}})
			newPanel := pinBody(t, map[string]any{"board": target, "newPanel": true})
			before := e.writes(t)
			for _, tc := range []struct {
				name, principal, method, path string
				body                          []byte
				status                        int
				reason                        string
			}{
				{"no read: pin", "viewer", http.MethodPost, rulesPath + "/" + uid + "/links", pin, http.StatusNotFound, ""},
				{"no read: drift", "viewer", http.MethodGet, linkPath(uid, b, "p-1", "/drift"), nil, http.StatusNotFound, ""},
				{"no read: resync", "viewer", http.MethodPost, linkPath(uid, b, "p-1", "/resync"), nil, http.StatusNotFound, ""},
				{"read only: pin", "viewer-r", http.MethodPost, rulesPath + "/" + uid + "/links", pin, http.StatusForbidden, "alert.rule.write"},
				{"read only: resync", "viewer-r", http.MethodPost, linkPath(uid, b, "p-1", "/resync"), nil, http.StatusForbidden, "alert.rule.write"},
				{"no board.read: pin", "payments-editor", http.MethodPost, rulesPath + "/" + uid + "/links", pin, http.StatusForbidden, "board.read"},
				{"no board.read: drift", "payments-editor", http.MethodGet, linkPath(uid, b, "p-1", "/drift"), nil, http.StatusForbidden, "board.read"},
				{"no board.read: resync", "payments-editor", http.MethodPost, linkPath(uid, b, "p-1", "/resync"), nil, http.StatusForbidden, "board.read"},
				{"no board.write: new panel", "payments-editor-2", http.MethodPost, rulesPath + "/" + uid + "/links", newPanel, http.StatusForbidden, "board.write"},
			} {
				r := call(tc.principal, tc.method, tc.path, tc.body)
				if r.status != tc.status || reasonOf(r) != tc.reason {
					t.Errorf("%s: %d %s, want %d %s", tc.name, r.status, r.raw, tc.status, tc.reason)
				}
			}
			if got := e.writes(t); got != before {
				t.Errorf("refused requests wrote: %s, want %s", got, before)
			}
		})
	}
}

// batchLinked is a spec over A rate(x[5m]) titled title, linked to p-1 of each board (source
// version 1, the panel's hash).
func batchLinked(t *testing.T, title string, boards ...string) []byte {
	t.Helper()
	return specMap(t, func(m map[string]any) {
		m["title"] = title
		m["queries"] = []any{map[string]any{"ref": "A", "lang": "promql", "text": "rate(x[5m])"}}
		m["condition"] = map[string]any{"type": "threshold", "ref": "A", "op": "above", "value": 1}
		delete(m, "vars")
		delete(m, "varAll")
		var ls []any
		for i, b := range boards {
			ls = append(ls, map[string]any{"board": b, "panel": "p-1", "refs": []string{"A"}, "origin": i == 0,
				"source": map[string]any{"boardVersion": 1, "queryHash": rateHash(t, "rate(x[5m])")}})
		}
		m["links"] = ls
	})
}

// TestBatchLinkStates (review r1, #527 × #579): a batch whose specs link to several boards writes
// every link row with its computed state; two concurrent batches over overlapping boards, locked
// in opposite spec order, both commit without a deadlock.
func TestBatchLinkStates(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			b1 := e.newBoard(t, boardJSON(t, "One", []any{panelJSON("p-1", "rate(x[5m])")}, nil))
			b2 := e.newBoard(t, boardJSON(t, "Two", []any{panelJSON("p-1", "rate(x[1m])")}, nil))
			r := postBatch(t, h, "", batchLinked(t, "first", b1), batchLinked(t, "second", b2, b1, "no-such"))
			if r.status != http.StatusCreated {
				t.Fatalf("batch: %d %s", r.status, r.raw)
			}
			uids := batchUIDs(r)
			want(t, "first on b1", e.linkRow(t, uids[0], b1), []string{"inSync", "", "", "1", "false"})
			want(t, "second on b2", e.linkRow(t, uids[1], b2), []string{"drifted", "panel", "", "1", "false"})
			want(t, "second on b1", e.linkRow(t, uids[1], b1), []string{"inSync", "", "", "1", "false"})
			want(t, "second on a missing board", e.linkRow(t, uids[1], "no-such"), []string{"unlinked", "", "boardMissing", "0", "false"})
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_links WHERE link_state = 'unverified'"); n != 0 {
				t.Errorf("%d unverified link rows after the batch, want 0", n)
			}

			// Concurrent batches over {b1, b2} and {b2, b1}, ten rounds.
			for round := range 10 {
				var wg sync.WaitGroup
				results := make([]resp, 2)
				for i, bs := range [][]string{{b1, b2}, {b2, b1}} {
					wg.Add(1)
					go func() {
						defer wg.Done()
						results[i] = postBatch(t, h, "", batchLinked(t, "x"+strconv.Itoa(round)+strconv.Itoa(i), bs...),
							batchLinked(t, "y"+strconv.Itoa(round)+strconv.Itoa(i), bs[1], bs[0]))
					}()
				}
				wg.Wait()
				for i, res := range results {
					if res.status != http.StatusCreated {
						t.Fatalf("round %d batch %d: %d %s", round, i, res.status, res.raw)
					}
				}
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_links WHERE link_state = 'unverified'"); n != 0 {
				t.Errorf("%d unverified link rows after the concurrent batches, want 0", n)
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_links WHERE board_uid = $1 AND link_state <> 'inSync'", b1); n != 0 {
				t.Errorf("%d rows on b1 not in sync", n)
			}
		})
	}
}

// ratioPanel is panel p-1 over queries, each {ref, lang, text, dataInterval}; an empty interval is none.
func ratioPanel(queries ...[4]string) map[string]any {
	p := panelJSON("p-1", "")
	delete(p, "query")
	qs := make([]any, 0, len(queries))
	for _, q := range queries {
		m := map[string]any{"ref": q[0], "lang": q[1], "text": q[2]}
		if q[3] != "" {
			m["dataInterval"] = q[3]
		}
		qs = append(qs, m)
	}
	p["queries"] = qs
	return p
}

// itest:rule-link-lifecycle, ADR-0092: a query that a re-sync adds to the rule brings the panel's data
// interval, as the drift answer says; one that is a variable is read where the rule binds it and
// refused where it doesn't. A ref the rule has keeps its own.
func TestResyncDataInterval(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			before := [][4]string{{"A", "promql", "rate(x[5m])", ""}, {"C", "expression", "A * 2", ""}}
			for _, tc := range []struct {
				name, interval string
				vars           map[string]any
				varAll         map[string]any
				want           any // B's scrapeMs, nil for none
				refused        bool
			}{
				{"a duration", "1m", nil, nil, float64(60000), false},
				{"the default", "15s", nil, nil, nil, false},
				{"none", "", nil, nil, nil, false},
				{"a bound variable", "$res", map[string]any{"res": []string{"5m"}}, nil, float64(300000), false},
				{"in braces", "${res}", map[string]any{"res": []string{"5m"}}, nil, float64(300000), false},
				// The panel takes nothing from these either.
				{"bound to no duration", "$res", map[string]any{"res": []string{"auto"}}, nil, nil, false},
				{"bound to several", "$res", map[string]any{"res": []string{"1m", "5m"}}, nil, nil, false},
				{"bound to All", "$res", map[string]any{"res": []string{}}, map[string]any{"res": ".*"}, nil, false},
				{"unbound", "$res", nil, nil, nil, true},
			} {
				t.Run(tc.name, func(t *testing.T) {
					b := e.boardAt(t, e.org, 42)
					uid := e.linkedRule(t, b, func(m map[string]any) {
						used := "rate(x[5m])"
						if tc.vars != nil {
							used, m["vars"] = `rate(x{res=~"$res"}[5m])`, tc.vars
						}
						if tc.varAll != nil {
							m["varAll"] = tc.varAll
						}
						m["queries"] = []any{map[string]any{"ref": "A", "lang": "promql", "text": used, "scrapeMs": 120000},
							map[string]any{"ref": "C", "lang": "expression", "text": "A * 2"}}
						m["condition"].(map[string]any)["ref"] = "C"
						m["links"].([]any)[0].(map[string]any)["refs"] = []string{"C"}
					})
					qs := append([][4]string{}, before[0], [4]string{"B", "promql", "rate(y[$__rate_interval])", tc.interval},
						[4]string{"C", "expression", "A / B", ""})
					e.saveBoard(t, b, boardJSON(t, "Checkout 43", []any{ratioPanel(qs...)}, nil))

					var drift struct {
						Refs []struct {
							Ref         string
							Rule, Panel map[string]any
						} `json:"refs"`
					}
					r := do(t, h, http.MethodGet, linkPath(uid, b, "p-1", "/drift"), nil, "")
					if err := json.Unmarshal(r.raw, &drift); err != nil || len(drift.Refs) != 3 {
						t.Fatalf("drift %d %s", r.status, r.raw)
					}
					side := drift.Refs[1].Panel
					var interval any
					if tc.interval != "" {
						interval = tc.interval
					}
					if side["dataInterval"] != interval || side["scrapeMs"] != tc.want {
						t.Errorf("drift B's panel side %v, want dataInterval %v and scrapeMs %v", side, interval, tc.want)
					}
					if drift.Refs[0].Rule["scrapeMs"] != float64(120000) {
						t.Errorf("drift A's rule side %v, want scrapeMs 120000", drift.Refs[0].Rule)
					}

					writes := e.writes(t)
					r = do(t, h, http.MethodPost, linkPath(uid, b, "p-1", "/resync"), nil, e.etagOf(t, uid))
					if tc.refused {
						if r.status != http.StatusBadRequest || !slices.Equal(fieldsOf(r), []string{"/queries/2/scrapeMs rule.resync.interval.unbound"}) {
							t.Errorf("resync %d %s, want 400 /queries/2/scrapeMs rule.resync.interval.unbound", r.status, r.raw)
						}
						if got := e.writes(t); got != writes {
							t.Error("the refusal wrote")
						}
						return
					}
					if r.status != http.StatusOK {
						t.Fatalf("resync %d %s", r.status, r.raw)
					}
					rule, _ := r.body["rule"].(map[string]any)
					spec, _ := rule["spec"].(map[string]any)
					got := map[string]any{}
					for _, q := range spec["queries"].([]any) {
						m := q.(map[string]any)
						got[m["ref"].(string)] = m["scrapeMs"]
					}
					if got["A"] != float64(120000) || got["B"] != tc.want || got["C"] != nil {
						t.Errorf("scrapeMs after the re-sync %v, want A 120000, B %v, C none", got, tc.want)
					}
				})
			}
		})
	}
}

// itest:rule-link-lifecycle, ADR-0092: a rule pinned as a new chart gives the chart its data intervals, in
// whole seconds; an expression has none.
func TestPinNewPanelDataInterval(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			panelOf := func(uid string) map[string]any {
				t.Helper()
				b := e.newBoard(t, boardJSON(t, "Flat", []any{panelJSON("p-1", "up")}, nil))
				r := do(t, h, http.MethodPost, rulesPath+"/"+uid+"/links", pinBody(t, map[string]any{"board": b, "newPanel": true}), e.etagOf(t, uid))
				if r.status != http.StatusOK {
					t.Fatalf("pin: %d %s", r.status, r.raw)
				}
				want(t, "the new link", e.linkRow(t, uid, b)[:1], []string{"inSync"})
				cur, err := e.boards.GetBoard(itestCtx(t), e.rc(e.org), b)
				if err != nil {
					t.Fatal(err)
				}
				var m struct {
					Panels []map[string]any `json:"panels"`
				}
				if err := json.Unmarshal(cur.Spec, &m); err != nil {
					t.Fatal(err)
				}
				return m.Panels[len(m.Panels)-1]
			}
			many := e.createRule(t, e.org, specMap(t, func(m map[string]any) {
				for i, ms := range []int{60000, 90500, 300000} {
					m["queries"].([]any)[i].(map[string]any)["scrapeMs"] = ms
				}
			}))
			var got []any
			for _, q := range panelOf(many)["queries"].([]any) {
				got = append(got, q.(map[string]any)["dataInterval"])
			}
			if !slices.Equal(got, []any{"1m", "91s", nil}) {
				t.Errorf("dataInterval of A, B, C: %v, want 1m, 91s, none", got)
			}
			one := e.createRule(t, e.org, specMap(t, func(m map[string]any) {
				m["queries"] = []any{map[string]any{"ref": "A", "lang": "promql", "text": "up", "scrapeMs": 86400000}}
				m["condition"] = map[string]any{"type": "threshold", "ref": "A", "op": "above", "value": 1}
				delete(m, "vars")
				delete(m, "varAll")
			}))
			if q := panelOf(one)["query"].(map[string]any); q["dataInterval"] != "1d" {
				t.Errorf("query %v, want dataInterval 1d", q)
			}
		})
	}
}

// itest:rule-link-lifecycle, ADR-0092: a rule made on a panel stores an interval on its expression too, and
// the planner takes that one first. A re-sync therefore raises it to the largest of the inputs it then has:
// else B of every 5 min would be read over A's window and the rule stay silent. It never lowers one, and
// gives none to an expression without: the planner takes the largest itself.
func TestResyncRaisesExpressionInterval(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			for _, tc := range []struct {
				name     string
				own      any // C's scrapeMs before
				interval string
				want     any // and after
				named    any // what the drift answer says C gets
			}{
				{"below the new input", 60000, "5m", float64(300000), float64(300000)},
				{"below an input it had", 30000, "", float64(60000), float64(60000)},
				{"above them all, by hand", 600000, "5m", float64(600000), nil},
				{"equal", 300000, "5m", float64(300000), nil},
				{"none", nil, "5m", nil, nil},
			} {
				t.Run(tc.name, func(t *testing.T) {
					b := e.boardAt(t, e.org, 42)
					uid := e.linkedRule(t, b, func(m map[string]any) {
						cq := map[string]any{"ref": "C", "lang": "expression", "text": "A * 2"}
						if tc.own != nil {
							cq["scrapeMs"] = tc.own
						}
						m["queries"] = []any{map[string]any{"ref": "A", "lang": "promql", "text": "rate(x[5m])", "scrapeMs": 60000}, cq}
						m["condition"].(map[string]any)["ref"] = "C"
						m["links"].([]any)[0].(map[string]any)["refs"] = []string{"C"}
					})
					e.saveBoard(t, b, boardJSON(t, "Checkout 43", []any{ratioPanel([4]string{"A", "promql", "rate(x[5m])", "1m"},
						[4]string{"B", "promql", "rate(y[$__rate_interval])", tc.interval}, [4]string{"C", "expression", "A / B", ""})}, nil))
					var drift struct {
						Refs []struct {
							Ref   string
							Panel map[string]any
						} `json:"refs"`
					}
					r := do(t, h, http.MethodGet, linkPath(uid, b, "p-1", "/drift"), nil, "")
					if err := json.Unmarshal(r.raw, &drift); err != nil || len(drift.Refs) != 3 {
						t.Fatalf("drift %d %s", r.status, r.raw)
					}
					if got := drift.Refs[2].Panel["scrapeMs"]; got != tc.named {
						t.Errorf("drift: C gets %v, want %v", got, tc.named)
					}
					r = do(t, h, http.MethodPost, linkPath(uid, b, "p-1", "/resync"), nil, e.etagOf(t, uid))
					if r.status != http.StatusOK {
						t.Fatalf("resync %d %s", r.status, r.raw)
					}
					spec := r.body["rule"].(map[string]any)["spec"].(map[string]any)
					for _, q := range spec["queries"].([]any) {
						if m := q.(map[string]any); m["ref"] == "C" && m["scrapeMs"] != tc.want {
							t.Errorf("C after the re-sync %v, want scrapeMs %v", m, tc.want)
						} else if m["ref"] == "A" && m["scrapeMs"] != float64(60000) {
							t.Errorf("A after the re-sync %v, want its own 60000", m)
						}
					}
				})
			}
		})
	}
}

// itest:rule-link-lifecycle, ADR-0092 (#883): a query whose text a re-sync replaces takes the panel's data
// interval when that is longer than the rule's own, as the drift answer says: else the new text, of slower
// data, would be read over too short a window and the rule stay silent. It never lowers one, an unchanged
// query keeps its own, and so does one whose panel has a variable that the rule doesn't bind; every
// expression over a raised query is raised with it, linked or not.
func TestResyncRaisesQueryInterval(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			const was, now = "rate(x[5m])", "rate(y[$__rate_interval])"
			for _, tc := range []struct {
				name, text, interval string
				own                  any // A's scrapeMs before
				want, named          any // A's after, and what the drift answer says A gets
				wantD                any // D's after: an expression over A that is not linked, 60 000 before
			}{
				{"none of its own", now, "5m", nil, float64(300000), float64(300000), float64(300000)},
				{"a shorter one", now, "5m", 60000, float64(300000), float64(300000), float64(300000)},
				{"a longer one", now, "1m", 600000, float64(600000), nil, float64(60000)},
				{"equal", now, "5m", 300000, float64(300000), nil, float64(60000)},
				{"the panel has none", now, "", 60000, float64(60000), nil, float64(60000)},
				{"text unchanged", was, "5m", 60000, float64(60000), nil, float64(60000)},
				{"a variable without a value", now, "$res", 60000, float64(60000), nil, float64(60000)},
				{"text unchanged, a variable without a value", was, "$res", 60000, float64(60000), nil, float64(60000)},
			} {
				t.Run(tc.name, func(t *testing.T) {
					b := e.boardAt(t, e.org, 42)
					uid := e.linkedRule(t, b, func(m map[string]any) {
						a := map[string]any{"ref": "A", "lang": "promql", "text": was}
						if tc.own != nil {
							a["scrapeMs"] = tc.own
						}
						m["queries"] = []any{a, map[string]any{"ref": "B", "lang": "promql", "text": "up"},
							map[string]any{"ref": "D", "lang": "expression", "text": "A * 2", "scrapeMs": 60000}}
						m["condition"].(map[string]any)["ref"] = "D"
						m["links"].([]any)[0].(map[string]any)["refs"] = []string{"A", "B"}
					})
					// B drifts always, so there is something to re-sync.
					e.saveBoard(t, b, boardJSON(t, "Checkout 43", []any{ratioPanel([4]string{"A", "promql", tc.text, tc.interval},
						[4]string{"B", "promql", "up == 1", ""})}, nil))
					var drift struct {
						Refs []struct {
							Ref   string
							Panel map[string]any
						} `json:"refs"`
					}
					r := do(t, h, http.MethodGet, linkPath(uid, b, "p-1", "/drift"), nil, "")
					if err := json.Unmarshal(r.raw, &drift); err != nil || len(drift.Refs) != 2 {
						t.Fatalf("drift %d %s", r.status, r.raw)
					}
					if got := drift.Refs[0].Panel["scrapeMs"]; got != tc.named {
						t.Errorf("the drift names %v for A, want %v", got, tc.named)
					}
					r = do(t, h, http.MethodPost, linkPath(uid, b, "p-1", "/resync"), nil, e.etagOf(t, uid))
					if r.status != http.StatusOK {
						t.Fatalf("resync %d %s", r.status, r.raw)
					}
					rule, _ := r.body["rule"].(map[string]any)
					spec, _ := rule["spec"].(map[string]any)
					got := map[string]any{}
					for _, q := range spec["queries"].([]any) {
						m := q.(map[string]any)
						got[m["ref"].(string)] = m["scrapeMs"]
					}
					if got["A"] != tc.want || got["B"] != nil || got["D"] != tc.wantD {
						t.Errorf("scrapeMs after the re-sync %v, want A %v, B none, D %v", got, tc.want, tc.wantD)
					}
				})
			}
		})
	}
}
