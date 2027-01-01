//go:build itest

package gateway_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz/authztest"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:board-visibility (#879, IA-029): a personal board or folder is, to everyone but its owner, one
// that never existed: the same status, headers and body in every route. To alerting it is that for its
// owner too. The users are fixture principals; nothing is kept from them but by the areas.

const (
	owner = "payments-editor"
	other = "search-editor"
	apiV1 = "/api/dash/v1"
)

var (
	volatile = regexp.MustCompile(`\d{4}-\d\d-\d\dT[\d:.]+Z|"(created|updated)_?[aA]t":\d+|sha256:[0-9a-f]{64}`)
)

// script is the answers of a run of requests, comparable with another run's.
type script struct {
	t     *testing.T
	h     http.Handler
	as    string
	names []string // pairs of a uid and what stands for it
	out   []string
}

// do sends one request and notes its whole answer.
func (s *script) do(method, path string, body []byte, kv ...string) rbacResp {
	s.t.Helper()
	r := call(s.t, s.h, s.as, method, apiV1+path, body, kv...)
	head := r.header.Clone()
	head.Del("X-Request-Id")
	var hs []string
	for k, v := range head {
		hs = append(hs, k+"="+strings.Join(v, ","))
	}
	slices.Sort(hs)
	s.out = append(s.out, fmt.Sprintf("%s %s\n  %d %s\n  %s", method, path, r.status, strings.Join(hs, "; "), r.raw))
	return r
}

// name makes uid read as as in the answers.
func (s *script) name(uid, as string) { s.names = append(s.names, uid, as) }

func (s *script) lines() []string {
	rep := strings.NewReplacer(s.names...)
	out := make([]string, len(s.out))
	for i, l := range s.out {
		out[i] = volatile.ReplaceAllString(rep.Replace(l), "~")
	}
	return out
}

// same compares two runs.
func same(t *testing.T, what string, got, want *script) {
	t.Helper()
	g, w := got.lines(), want.lines()
	if len(g) != len(w) {
		t.Fatalf("%s: %d answers, want %d", what, len(g), len(w))
	}
	for i := range g {
		if g[i] != w[i] {
			t.Errorf("%s answers\n%s\na uid that never existed\n%s", what, g[i], w[i])
		}
	}
}

func boardBody(title, folder string) []byte {
	b, _ := json.Marshal(map[string]any{"folder": folder, "spec": json.RawMessage(boardDoc(title))})
	return b
}

// boardDoc is a board with the panel p that the rules of ruleSpec link to.
func boardDoc(title string) []byte {
	b, _ := json.Marshal(map[string]any{"title": title, "tags": []string{"team:secret"}, "sections": []any{},
		"panels": []any{map[string]any{"id": "p", "title": "Secret rate", "grid": map[string]int{"x": 0, "y": 0, "w": 6, "h": 8},
			"query": map[string]string{"lang": "promql", "text": "rate(x[5m])"}, "vis": map[string]string{"kind": "line"}}}})
	return b
}

func neverUsed(t *testing.T) string {
	t.Helper()
	uid, err := boards.NewUID()
	if err != nil {
		t.Fatal(err)
	}
	return uid
}

func TestBoardVisibility(t *testing.T) { boardVisibility(t, false) }

// The same once people sign in, when the database keeps them apart too (#60 part E).
func TestBoardVisibilitySignIn(t *testing.T) { boardVisibility(t, true) }

func boardVisibility(t *testing.T, on bool) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE install_state SET sign_in_since = CASE WHEN $1 THEN now() END", on)
		// Both are administrators: the role opens nobody's Personal area (#60).
		h := e.gateway(t, nil, func(r *http.Request) (core.Principal, core.Actor) {
			p, a := authztest.Identify(r)
			p.Role = core.RoleAdmin
			return p, a
		})
		make := func(as, method, path string, body []byte) string {
			t.Helper()
			r := call(t, h, as, method, apiV1+path, body)
			uid, _ := r.body["uid"].(string)
			if r.status != http.StatusCreated || uid == "" {
				t.Fatalf("%s %s: %d %s", method, path, r.status, r.raw)
			}
			return uid
		}
		folderBody := func(title, parent string) []byte {
			return []byte(`{"title":"` + title + `","parent":"` + parent + `"}`)
		}
		ok := func(as, method, path string, body string, kv ...string) {
			t.Helper()
			if r := call(t, h, as, method, apiV1+path, []byte(body), kv...); r.status > 299 {
				t.Fatalf("%s %s: %d %s", method, path, r.status, r.raw)
			}
		}
		shared := make(owner, "POST", "/boards", boardBody("Open board", "root"))
		// The other user starred and viewed a board that then goes to Personal.
		taken := make(owner, "POST", "/boards", boardBody("Secret taken", "root"))
		ok(other, "PUT", "/me/starred-boards/"+shared, "")
		ok(other, "PUT", "/me/recent-boards/"+shared, "")

		// Every list and count the other user reads, and the filters of the rules.
		lists := func(as string) *script {
			s := &script{t: t, h: h, as: as}
			for _, p := range []string{"/boards", "/boards?q=secret", "/boards?q=team:secret", "/boards?tag=team:secret", "/board-tree", "/me/starred-boards", "/me/recent-boards?limit=50",
				"/alerting/rules", "/alerting/rules?folder=root", "/alerting/rule-filter-options?field=board", "/alerting/rule-filter-options?field=board&q=secret",
				"/alerting/rule-filter-options?field=folder", "/alerting/rules/export"} {
				if r := s.do("GET", p, nil); r.status != http.StatusOK {
					t.Fatalf("GET %s: %d %s", p, r.status, r.raw)
				}
			}
			return s
		}
		ok(owner, "PUT", "/boards/"+taken+"/folder", `{"folder":"personal","confirm":true}`)
		before := lists(other)
		ok(owner, "PUT", "/boards/"+taken+"/folder", `{"folder":"root","shares":1}`)
		ok(other, "PUT", "/me/starred-boards/"+taken, "")
		ok(other, "PUT", "/me/recent-boards/"+taken, "")
		if r := call(t, h, other, "GET", apiV1+"/me/starred-boards", nil); !bytes.Contains(r.raw, []byte(taken)) {
			t.Fatalf("starred: %s", r.raw)
		}
		ok(owner, "PUT", "/boards/"+taken+"/folder", `{"folder":"personal","confirm":true}`)
		folder := make(owner, "POST", "/folders", folderBody("Secret folder", "personal"))
		inner := make(owner, "POST", "/folders", folderBody("Secret inner", folder))
		board := make(owner, "POST", "/boards", boardBody("Secret board", inner))
		deleted := make(owner, "POST", "/boards", boardBody("Secret deleted", folder))
		ok(owner, "DELETE", "/boards/"+deleted, "", "If-Match", `"1"`)
		// A stale tags cache counts for its owner alone.
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE boards SET deleted_at = deleted_at WHERE uid = $1", board)
		root := storetest.QueryString(t, e.tdb.SuperURL, "SELECT uid FROM folders WHERE owner_id = $1 AND parent_id IS NULL", authztest.ActorID(owner))
		same(t, "the lists beside someone's Personal area", lists(other), before)

		// The owner sees them, marked.
		for path, want := range map[string]string{"/boards?q=secret%20board": `"personal":true`, "/board-tree": `"folder":"` + inner + `"`, "/boards/" + board: `"title":"Secret board"`} {
			if r := call(t, h, owner, "GET", apiV1+path, nil); r.status != http.StatusOK || !bytes.Contains(r.raw, []byte(want)) {
				t.Errorf("the owner's GET %s: %d %s, want %s", path, r.status, r.raw, want)
			}
		}
		if r := call(t, h, owner, "GET", apiV1+"/board-tree", nil); bytes.Contains(r.raw, []byte(root)) || bytes.Contains(r.raw, []byte(authztest.ActorID(owner).String())) ||
			r.body["private"] != on {
			t.Errorf("the owner's tree: %s", r.raw)
		}

		rows := func() string {
			return storetest.QueryString(t, e.tdb.SuperURL, `SELECT (SELECT string_agg(b::text, ',' ORDER BY b.id) FROM boards b JOIN folders f ON f.id = b.folder_id WHERE f.owner_id = $1)
				|| (SELECT string_agg(f::text, ',' ORDER BY f.id) FROM folders f WHERE owner_id = $1) || (SELECT string_agg(s::text, ',' ORDER BY s::text) FROM stars s)
				|| (SELECT string_agg(r::text, ',' ORDER BY r::text) FROM recent_views r)`, authztest.ActorID(owner))
		}
		untouched := rows()

		// The routes of boards and folders, for the other user.
		update, _ := json.Marshal(map[string]any{"spec": json.RawMessage(boardDoc("Taken over"))})
		routes := func(uid string) *script {
			s := &script{t: t, h: h, as: other}
			s.name(uid, "UID")
			for _, etag := range []string{`"1"`, `"7"`, ``, `x`} {
				s.do("PUT", "/boards/"+uid, update, "If-Match", etag)
				s.do("DELETE", "/boards/"+uid, nil, "If-Match", etag)
			}
			s.do("GET", "/boards/"+uid, nil)
			for _, p := range []string{"", "?before=2&limit=1", "?limit=0", "/1", "/2", "/1/diff/2", "/1/diff/1"} {
				s.do("GET", "/boards/"+uid+"/versions"+p, nil)
			}
			for _, n := range []string{"1", "2", "9"} {
				s.do("GET", "/boards/"+uid+"/versions/"+n+"/restore", nil)
				for _, body := range []string{`{}`, `{"showPrivate":true}`, `{"no":1}`} {
					s.do("POST", "/boards/"+uid+"/versions/"+n+"/restore", []byte(body))
					s.do("POST", "/boards/"+uid+"/versions/"+n+"/restore", []byte(body), "If-Match", `"1"`)
				}
			}
			for _, body := range []string{`{}`, `{"folder":"root"}`, `{"folder":"personal"}`, `{"folder":"nope"}`} {
				s.do("POST", "/deleted-boards/"+uid+"/restore", []byte(body))
			}
			for _, to := range []string{"root", "personal", "nope", uid} {
				s.do("PUT", "/boards/"+uid+"/folder", []byte(`{"folder":"`+to+`"}`))
				s.do("PUT", "/boards/"+uid+"/folder", []byte(`{"folder":"`+to+`","confirm":true}`))
			}
			s.do("PUT", "/me/starred-boards/"+uid, nil)
			s.do("DELETE", "/me/starred-boards/"+uid, nil)
			s.do("PUT", "/me/recent-boards/"+uid, nil)
			s.do("PATCH", "/folders/"+uid, []byte(`{"title":"Taken over"}`))
			s.do("PATCH", "/folders/"+uid, []byte(`{"parent":"root"}`))
			s.do("PATCH", "/folders/"+uid, []byte(`{"title":"Secret folder","parent":"personal"}`))
			s.do("DELETE", "/folders/"+uid, nil)
			s.do("POST", "/folders", folderBody("Secret inner", uid))
			s.do("POST", "/boards", boardBody("In there", uid))
			s.do("PUT", "/boards/"+shared+"/folder", []byte(`{"folder":"`+uid+`"}`))
			return s
		}
		for what, uid := range map[string]string{"a personal board": board, "a deleted personal board": deleted, "a personal board that was shared": taken,
			"a personal folder": folder, "a folder in it": inner, "the root of Personal": root} {
			same(t, what, routes(uid), routes(neverUsed(t)))
		}
		if after := rows(); after != untouched {
			t.Errorf("the other user changed\n%s\nto\n%s", untouched, after)
		}

		// The routes of alerting: for the owner and the other user alike.
		alerting := func(as, uid string) *script {
			s := &script{t: t, h: h, as: as}
			s.name(uid, "UID")
			linked := ruleSpec(t, "On it", "payments", rbacLink{board: uid, panel: "p"})
			r := s.do("POST", "/alerting/rules", wrap(linked))
			rule, _ := r.body["uid"].(string)
			if r.status != http.StatusCreated {
				t.Fatalf("a rule that links to %s: %d %s", uid, r.status, r.raw)
			}
			s.name(rule, "RULE")
			at := "/alerting/rules/" + rule
			s.do("GET", at, nil)
			s.do("GET", "/alerting/rules?board="+uid, nil)
			s.do("GET", "/alerting/rules/export?board="+uid, nil)
			s.do("GET", "/alerting/rule-filter-options?field=board&q="+uid, nil)
			s.do("GET", at+"/links/"+uid+"/p/drift", nil)
			s.do("POST", at+"/links/"+uid+"/p/resync", nil, "If-Match", `"1"`)
			s.do("PUT", at, wrap(ruleSpec(t, "Still on it", "payments", rbacLink{board: uid, panel: "p"})), "If-Match", `"1"`)
			s.do("POST", at+"/links", []byte(`{"board":"`+uid+`","panel":"other","refs":["A"]}`), "If-Match", `"2"`)
			s.do("POST", at+"/links", []byte(`{"board":"`+uid+`","newPanel":true}`), "If-Match", `"2"`)
			s.do("DELETE", at+"/links/"+uid+"/p", nil, "If-Match", `"2"`)
			s.do("PUT", at, wrap(linked), "If-Match", `"3"`)
			s.do("GET", "/alerting/boards/"+uid+"/overlays"+window(), nil)
			s.out[len(s.out)-1] = s.out[len(s.out)-1][strings.Index(s.out[len(s.out)-1], "\n"):]
			doc := func(id, folder string) []byte {
				b, err := ruleyaml.Document(ruleyaml.Doc{UID: id, Folder: folder, Spec: linked})
				if err != nil {
					t.Fatal(err)
				}
				return b
			}
			yaml := []string{"Content-Type", "application/yaml"}
			id := "imp-" + rule
			s.name(id, "IMPORTED")
			dry := s.do("POST", "/alerting/rules/import?dryRun=true", doc(id, "root"), yaml...)
			digest, _ := dry.body["digest"].(string)
			if done := s.do("POST", "/alerting/rules/import?dryRun=false&digest="+digest, doc(id, "root"), yaml...); done.status != http.StatusOK {
				t.Fatalf("import: %d %s", done.status, done.raw)
			}
			s.do("GET", "/alerting/rules/"+id, nil)
			// As a folder.
			s.do("GET", "/alerting/rules?folder="+uid, nil)
			s.do("GET", "/alerting/rules/export?folder="+uid, nil)
			s.do("GET", "/alerting/rule-filter-options?field=folder&q="+uid, nil)
			s.do("POST", "/alerting/rules/import?dryRun=true", doc(rule, uid), yaml...)
			s.do("POST", "/alerting/rules/import?dryRun=true", doc("new-"+rule, uid), yaml...)
			for _, r := range []string{rule, id} {
				storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM alert_rule_links WHERE rule_id = (SELECT id FROM alert_rules WHERE uid = $1)", r)
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = now() WHERE uid = $1", r)
			}
			return s
		}
		for _, as := range []string{owner, other} {
			for what, uid := range map[string]string{"a personal board": board, "a deleted personal board": deleted, "a personal folder": inner, "the root of Personal": root} {
				same(t, "alerting to "+as+" about "+what, alerting(as, uid), alerting(as, neverUsed(t)))
			}
		}
		if after := rows(); after != untouched {
			t.Errorf("alerting changed\n%s\nto\n%s", untouched, after)
		}
		// A rule that a race left in somebody's Personal folder is at the top level of Shared, for everyone.
		stray, _ := call(t, h, owner, "POST", apiV1+"/alerting/rules", wrap(ruleSpec(t, "Stray", "payments"))).body["uid"].(string)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET folder_id = (SELECT id FROM folders WHERE uid = $2) WHERE uid = $1", stray, inner)
		for _, as := range []string{owner, other} {
			for _, p := range []string{"/alerting/rules/" + stray, "/alerting/rules?folder=root", "/alerting/rules/export?folder=root", "/alerting/rule-filter-options?field=folder"} {
				if r := call(t, h, as, "GET", apiV1+p, nil); r.status != http.StatusOK || bytes.Contains(r.raw, []byte(inner)) || !strings.Contains(p, "options") && !bytes.Contains(r.raw, []byte("Stray")) {
					t.Errorf("a stray rule to %s, GET %s: %d %s", as, p, r.status, r.raw)
				}
			}
		}
		// Shared again, it is back in the other user's lists.
		ok(owner, "PUT", "/boards/"+taken+"/folder", `{"folder":"root","shares":1}`)
		for _, p := range []string{"/me/starred-boards", "/me/recent-boards?limit=50", "/boards?q=secret", "/board-tree"} {
			if r := call(t, h, other, "GET", apiV1+p, nil); !bytes.Contains(r.raw, []byte(taken)) || bytes.Contains(r.raw, []byte(board)) {
				t.Errorf("GET %s once it is shared: %s", p, r.raw)
			}
		}
	})
}
