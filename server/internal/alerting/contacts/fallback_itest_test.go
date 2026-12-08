//go:build itest

package contacts_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// fallbackBody is a contact point body with one webhook integration and the given extra members.
func fallbackBody(uid, extra string) string {
	return `{"uid":"` + uid + `","name":"Fallback ` + uid + `"` + extra +
		`,"integrations":[{"uid":"a1","kind":"webhook","settings":{"url":{"value":"https://hook.example.test/` + uid + `"}}}]}`
}

// TestContactFallbackFlag (T16-017, plan #577 review r1 #9): one fallback per organisation (409
// fallback_taken); a PUT without isFallback (an older client's) keeps the flag and audits no
// change of it; an explicit false clears it; a non-boolean is a field error (422, as every
// contact-point field error).
func TestContactFallbackFlag(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			r := e.do(t, http.MethodPost, cpRoute, fallbackBody("fb", `,"isFallback":true`))
			if r.status != http.StatusCreated || r.body["isFallback"] != true {
				t.Fatalf("create the fallback: %d %s", r.status, r.raw)
			}
			if g := e.do(t, http.MethodGet, cpRoute+"/fb", ""); g.body["isFallback"] != true {
				t.Errorf("GET fb: %s, want isFallback true", g.raw)
			}
			list := e.do(t, http.MethodGet, cpRoute, "")
			items, _ := list.body["items"].([]any)
			if len(items) != 1 || items[0].(map[string]any)["isFallback"] != true {
				t.Errorf("list: %s, want fb with isFallback true", list.raw)
			}
			r = e.do(t, http.MethodPost, cpRoute, fallbackBody("other", `,"isFallback":true`))
			if code, reason := errorOf(r); r.status != http.StatusConflict || code != "conflict" || reason != "fallback_taken" {
				t.Errorf("a second fallback: %d %s, want 409 fallback_taken", r.status, r.raw)
			}
			if n := e.count(t, "SELECT count(*) FROM contact_points WHERE uid = 'other'"); n != 0 {
				t.Errorf("the refused create wrote %d rows", n)
			}
			r = e.do(t, http.MethodPost, cpRoute, fallbackBody("bad", `,"isFallback":"yes"`))
			if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/isFallback contact.isFallback.invalid") {
				t.Errorf("a non-boolean isFallback: %d %s, want contact.isFallback.invalid", r.status, r.raw)
			}
			// A legacy PUT: no isFallback member, a new name.
			p := e.do(t, http.MethodPut, cpRoute+"/fb", strings.Replace(fallbackBody("fb", ""), "Fallback fb", "Renamed", 1), "If-Match", `"1"`)
			if p.status != http.StatusOK || saved(p)["isFallback"] != true {
				t.Errorf("legacy PUT: %d %s, want the flag kept", p.status, p.raw)
			}
			if f := storetest.QueryString(t, e.tdb.SuperURL, "SELECT is_fallback::text FROM contact_points WHERE uid = 'fb'"); f != "true" {
				t.Errorf("is_fallback after a legacy PUT = %s, want true", f)
			}
			diff := storetest.QueryString(t, e.tdb.SuperURL, `SELECT diff::text FROM audit_events WHERE action = 'contact_point.update'
				AND resource_id = 'fb' ORDER BY at DESC, id LIMIT 1`)
			if strings.Contains(diff, "isFallback") || !strings.Contains(diff, "Renamed") {
				t.Errorf("legacy PUT audit diff %s, want the rename and no isFallback change", diff)
			}
			p = e.do(t, http.MethodPut, cpRoute+"/fb", fallbackBody("fb", `,"isFallback":false`), "If-Match", `"2"`)
			if p.status != http.StatusOK || saved(p)["isFallback"] != false {
				t.Errorf("explicit false: %d %s, want the flag cleared", p.status, p.raw)
			}
			diff = storetest.QueryString(t, e.tdb.SuperURL, `SELECT diff::text FROM audit_events WHERE action = 'contact_point.update'
				AND resource_id = 'fb' ORDER BY at DESC, id LIMIT 1`)
			if !strings.Contains(diff, "isFallback") {
				t.Errorf("clearing audit diff %s, want the isFallback change", diff)
			}
			if r := e.do(t, http.MethodPost, cpRoute, fallbackBody("other", `,"isFallback":true`)); r.status != http.StatusCreated {
				t.Errorf("a fallback once the flag is cleared: %d %s", r.status, r.raw)
			}
		})
	}
}

// saved is the contact point of a save's answer.
func saved(r resp) map[string]any {
	cp, _ := r.body["contactPoint"].(map[string]any)
	return cp
}
