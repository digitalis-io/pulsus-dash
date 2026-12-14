//go:build itest

package contacts_test

import (
	"encoding/json"
	"net/http"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The template library itests (itest:template-library, #628 §5, ALR-064, T11-005, T11-017):
// PostgreSQL 15 and 16 as pulsus_app behind the gateway.

// ntBody is a create body.
func ntBody(t *testing.T, name, body string) string {
	t.Helper()
	b, err := json.Marshal(map[string]string{"name": name, "body": body})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// ntWrite is a PUT body.
func ntWrite(t *testing.T, body string) string {
	t.Helper()
	b, err := json.Marshal(map[string]string{"body": body})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// createTemplate posts an entry and fails unless it is created; it returns its ETag.
func (e *env) createTemplate(t *testing.T, name, body string) string {
	t.Helper()
	r := e.do(t, http.MethodPost, ntRoute, ntBody(t, name, body))
	if r.status != http.StatusCreated {
		t.Fatalf("create template %s: %d %s", name, r.status, r.raw)
	}
	return r.header.Get("ETag")
}

// cpTemplates is a contact point body with one webhook integration and the templates JSON.
func cpTemplates(t *testing.T, uid, templates string) string {
	t.Helper()
	body := newCP(uid, 10, map[string]any{"url": value("https://hook.example.test/" + uid)})
	return strings.TrimSuffix(body.json(t), "}") + `,"templates":` + templates + `}`
}

// refsOf is a 409's hint.reason and hint.refs.
func refsOf(r resp) (string, core.TemplateRefs) {
	_, reason := errorOf(r)
	m, _ := r.body["error"].(map[string]any)
	h, _ := m["hint"].(map[string]any)
	refs, _ := h["refs"].(map[string]any)
	strs := func(v any) []string {
		out := []string{}
		xs, _ := v.([]any)
		for _, x := range xs {
			s, _ := x.(string)
			out = append(out, s)
		}
		return out
	}
	return reason, core.TemplateRefs{ContactPoints: strs(refs["contactPoints"]), Templates: strs(refs["templates"])}
}

// libraryRows is every row of notification_templates as JSON: what a refused write must leave.
func (e *env) libraryRows(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, "SELECT coalesce(json_agg(x ORDER BY org_id, name)::text, '') FROM notification_templates x")
}

var tagPattern = regexp.MustCompile(`^"([0-9a-f-]{36})\.(\d+)"$`)

// TestTemplateLibraryCRUD (itest:template-library, T11-005, T11-017): create, list, get, a stale
// and an unchanged and a real save, delete, and their audit events with the body in the diff.
func TestTemplateLibraryCRUD(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			body := `{{ define "footer" }}— {{ .CommonLabels.team }}{{ end }}{{ define "footer.sig" }}sig{{ end }}`
			r := e.do(t, http.MethodPost, ntRoute, ntBody(t, "footer", body))
			m := tagPattern.FindStringSubmatch(r.header.Get("ETag"))
			if r.status != http.StatusCreated || m == nil || m[2] != "1" || r.body["version"] != 1.0 || r.header.Get("Location") != ntRoute+"/footer" {
				t.Fatalf("create: %d %q %s", r.status, r.header.Get("ETag"), r.raw)
			}
			id := m[1]
			if r.body["etag"] != `"`+id+`.1"` { // the header's strong tag, verbatim (#628 review r1)
				t.Errorf("etag member %v", r.body["etag"])
			}
			l := e.do(t, http.MethodGet, ntRoute, "")
			items, _ := l.body["items"].([]any)
			if l.status != http.StatusOK || len(items) != 1 {
				t.Fatalf("list: %d %s", l.status, l.raw)
			}
			if it, _ := items[0].(map[string]any); !reflect.DeepEqual(it["defines"], []any{"footer.sig"}) || it["body"] != nil {
				t.Errorf("list item %v, want defines [footer.sig] and no body", it)
			}
			g := e.do(t, http.MethodGet, ntRoute+"/footer", "")
			if g.status != http.StatusOK || g.header.Get("ETag") != `"`+id+`.1"` || g.body["body"] != body {
				t.Errorf("get: %d %q %s", g.status, g.header.Get("ETag"), g.raw)
			}
			s := e.do(t, http.MethodPut, ntRoute+"/footer", ntWrite(t, "new"), "If-Match", `"`+id+`.7"`)
			if _, reason := errorOf(s); s.status != http.StatusConflict || reason != "stale" || s.body["current"] == nil {
				t.Errorf("stale: %d %s", s.status, s.raw)
			}
			audits := len(e.audits(t))
			u := e.do(t, http.MethodPut, ntRoute+"/footer", ntWrite(t, body), "If-Match", `"`+id+`.1"`)
			if u.status != http.StatusOK || u.body["changed"] != false || u.header.Get("ETag") != `"`+id+`.1"` {
				t.Errorf("same body: %d %s", u.status, u.raw)
			}
			if n := len(e.audits(t)); n != audits {
				t.Errorf("an unchanged save wrote %d audit events", n-audits)
			}
			body2 := `{{ define "footer" }}— {{ .CommonLabels.team }}!{{ end }}`
			u = e.do(t, http.MethodPut, ntRoute+"/footer", ntWrite(t, body2), "If-Match", `"`+id+`.1"`)
			tpl, _ := u.body["template"].(map[string]any)
			if u.status != http.StatusOK || u.body["changed"] != true || u.header.Get("ETag") != `"`+id+`.2"` || tpl["version"] != 2.0 {
				t.Fatalf("save: %d %s", u.status, u.raw)
			}
			if d := e.do(t, http.MethodDelete, ntRoute+"/footer", "", "If-Match", `"`+id+`.2"`); d.status != http.StatusNoContent {
				t.Fatalf("delete: %d %s", d.status, d.raw)
			}
			if g := e.do(t, http.MethodGet, ntRoute+"/footer", ""); g.status != http.StatusNotFound {
				t.Errorf("get after delete: %d", g.status)
			}
			if got := strings.Join(e.audits(t), ","); got != "notification_template.create,notification_template.update,notification_template.delete" {
				t.Errorf("audit %s", got)
			}
			for action, want := range map[string]string{"create": "sig", "update": "!", "delete": "!"} {
				diff := storetest.QueryString(t, e.tdb.SuperURL, "SELECT diff::text FROM audit_events WHERE action = $1", "notification_template."+action)
				if !strings.Contains(diff, "body") || !strings.Contains(diff, want) {
					t.Errorf("%s diff %s, want the body", action, diff)
				}
			}
			if n := storetest.QueryString(t, e.tdb.SuperURL, "SELECT resource_kind || ':' || resource_id FROM audit_events WHERE action = 'notification_template.create'"); n != "notification_template:footer" {
				t.Errorf("audit resource %s", n)
			}
			verifyChain(t, e)
		})
	}
}

// TestTemplateLibraryInUse (itest:template-library, ALR-064, #628 review r1 #2, #4): a write that
// would stop a saved override compiling is refused with its referrers and writes nothing; GET
// lists what calls an entry.
func TestTemplateLibraryInUse(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			sharedTag := e.createTemplate(t, "shared", `{{ define "footer" }}— on-call{{ end }}shared`)
			if r := e.do(t, http.MethodPost, cpRoute, cpTemplates(t, "cp-a", `{"text":"{{ template \"footer\" . }}"}`)); r.status != http.StatusCreated {
				t.Fatalf("contact point A: %d %s", r.status, r.raw)
			}
			check := func(what string, r resp, want core.TemplateRefs) {
				t.Helper()
				if reason, refs := refsOf(r); r.status != http.StatusConflict || reason != "template_in_use" || !reflect.DeepEqual(refs, want) {
					t.Errorf("%s: %d %s, want 409 template_in_use %+v", what, r.status, r.raw, want)
				}
			}
			// (a) shared without the footer it defines.
			check("(a)", e.do(t, http.MethodPut, ntRoute+"/shared", ntWrite(t, "shared"), "If-Match", sharedTag),
				core.TemplateRefs{ContactPoints: []string{"cp-a"}, Templates: []string{}})
			g := e.do(t, http.MethodGet, ntRoute+"/shared", "")
			if used, _ := g.body["usedBy"].(map[string]any); !reflect.DeepEqual(used["contactPoints"], []any{"cp-a"}) {
				t.Errorf("usedBy %v, want cp-a", g.body["usedBy"])
			}
			// (b) hdr, called by its name.
			hdrTag := e.createTemplate(t, "hdr", "header")
			if r := e.do(t, http.MethodPost, cpRoute, cpTemplates(t, "cp-b", `{"title":"{{ template \"hdr\" . }}"}`)); r.status != http.StatusCreated {
				t.Fatalf("contact point B: %d %s", r.status, r.raw)
			}
			before := e.libraryRows(t)
			check("(b)", e.do(t, http.MethodDelete, ntRoute+"/hdr", "", "If-Match", hdrTag), core.TemplateRefs{ContactPoints: []string{"cp-b"}, Templates: []string{}})
			// (c) C defines and calls sig: a library define of sig collides.
			if r := e.do(t, http.MethodPost, cpRoute, cpTemplates(t, "cp-c", `{"text":"{{ define \"sig\" }}mine{{ end }}{{ template \"sig\" . }}"}`)); r.status != http.StatusCreated {
				t.Fatalf("contact point C: %d %s", r.status, r.raw)
			}
			want := core.TemplateRefs{ContactPoints: []string{"cp-c"}, Templates: []string{}}
			check("(c) create", e.do(t, http.MethodPost, ntRoute, ntBody(t, "sig2", `{{ define "sig" }}theirs{{ end }}`)), want)
			check("(c) update", e.do(t, http.MethodPut, ntRoute+"/shared", ntWrite(t, `{{ define "footer" }}— on-call{{ end }}{{ define "sig" }}x{{ end }}shared`),
				"If-Match", sharedTag), want)
			if after := e.libraryRows(t); after != before {
				t.Errorf("a refused write changed the library:\n%s\n%s", before, after)
			}
			if n := e.count(t, "SELECT count(*) FROM audit_events WHERE action LIKE 'notification_template.%'"); n != 2 {
				t.Errorf("%d library audit events, want the 2 creates", n)
			}
		})
	}
}

// TestTemplateLibraryETagRecreate (itest:template-library, T11-005, #628 review r1 #3): a deleted
// and recreated entry has a new tag; the old one is stale for good.
func TestTemplateLibraryETagRecreate(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			t1 := e.createTemplate(t, "x", "one")
			if d := e.do(t, http.MethodDelete, ntRoute+"/x", "", "If-Match", t1); d.status != http.StatusNoContent {
				t.Fatalf("delete: %d %s", d.status, d.raw)
			}
			t2 := e.createTemplate(t, "x", "one")
			if t1 == t2 || tagPattern.FindStringSubmatch(t2) == nil {
				t.Fatalf("recreated tag %s, first %s", t2, t1)
			}
			row := e.libraryRows(t)
			for _, x := range []resp{
				e.do(t, http.MethodPut, ntRoute+"/x", ntWrite(t, "two"), "If-Match", t1),
				e.do(t, http.MethodDelete, ntRoute+"/x", "", "If-Match", t1),
			} {
				cur, _ := x.body["current"].(map[string]any)
				if _, reason := errorOf(x); x.status != http.StatusConflict || reason != "stale" || cur["etag"] != t2 {
					t.Errorf("old tag: %d %s, want 409 stale with current %s", x.status, x.raw, t2)
				}
			}
			if r := e.do(t, http.MethodPut, ntRoute+"/x", ntWrite(t, "two"), "If-Match", `"1"`); r.status != http.StatusBadRequest {
				t.Errorf("a version-only tag: %d, want 400", r.status)
			}
			if after := e.libraryRows(t); after != row {
				t.Errorf("row changed:\n%s\n%s", row, after)
			}
			if id := storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM notification_templates WHERE name = 'x'"); !strings.Contains(t2, id) {
				t.Errorf("row id %s, tag %s", id, t2)
			}
		})
	}
}

// TestTemplateLibraryTenancy (itest:template-library, T11-003): another organisation neither sees
// nor writes an entry, and its contact points cannot call it.
func TestTemplateLibraryTenancy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			tag := e.createTemplate(t, "footer", `{{ define "footer" }}A{{ end }}`)
			before := e.libraryRows(t)
			orgB, _ := core.NewOrgID()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-b', 'B')", uuid.UUID(orgB))
			srv := httptestServer(t, e, orgB)
			if l := e.call(t, srv, http.MethodGet, ntRoute, ""); l.status != http.StatusOK || len(l.body["items"].([]any)) != 0 {
				t.Errorf("B's list: %d %s", l.status, l.raw)
			}
			for _, x := range [][2]string{{http.MethodGet, ""}, {http.MethodPut, ntWrite(t, "B")}, {http.MethodDelete, ""}} {
				if r := e.call(t, srv, x[0], ntRoute+"/footer", x[1], "If-Match", tag); r.status != http.StatusNotFound {
					t.Errorf("B %s: %d %s, want 404", x[0], r.status, r.raw)
				}
			}
			r := e.call(t, srv, http.MethodPost, cpRoute, cpTemplates(t, "cp-b", `{"text":"{{ template \"footer\" . }}"}`))
			if r.status != http.StatusUnprocessableEntity || strings.Join(fields(r), ",") != "/templates/text contact.templates.text.invalid" {
				t.Errorf("B's contact point calling A's footer: %d %v", r.status, fields(r))
			}
			if after := e.libraryRows(t); after != before {
				t.Errorf("A's library changed:\n%s\n%s", before, after)
			}
		})
	}
}
