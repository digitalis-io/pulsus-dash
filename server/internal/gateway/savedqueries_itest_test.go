//go:build itest

package gateway

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// itest:saved-queries-api (SRF-083, T06-030, T11-028): over HTTP, with sign-in, sessions and tokens. Somebody else's personal query
// answers on every route as a uid that never was, administrators and their tokens included; what each role may do; the ETags.
func TestSavedQueriesAPI(t *testing.T) {
	const metrics, lines = `{"lang":"promql","queries":[{"ref":"A","text":"up"}]}`, `{"lang":"logql","queries":[{"ref":"A","text":"{a=\"b\"}"}]}`
	body := func(uid, title, area, spec string) string {
		return fmt.Sprintf(`{"uid":%q,"title":%q,"area":%q,"spec":%s}`, uid, title, area, spec)
	}
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		type caller struct {
			name string
			do   func(method, path, body string, kv ...string) *httptest.ResponseRecorder
		}
		person := func(role string) caller {
			return caller{role, func(method, path, body string, kv ...string) *httptest.ResponseRecorder {
				return e.call(role, method, path, strings.NewReader(body), kv...)
			}}
		}
		token := func(name string, k aToken) caller {
			return caller{name, func(method, path, body string, kv ...string) *httptest.ResponseRecorder {
				return e.ask(method, path, strings.NewReader(body), append(k.auth(), kv...)...)
			}}
		}
		want := func(c caller, method, path, body string, code int, part string, kv ...string) string {
			t.Helper()
			w := c.do(method, path, body, kv...)
			if w.Code != code || !strings.Contains(w.Body.String(), part) {
				t.Errorf("%s %s %s as %s: %d %s, want %d with %s", method, path, body, c.name, w.Code, w.Body, code, part)
			}
			return w.Header().Get("ETag")
		}
		viewer, responder, editor, admin := person(core.RoleViewer), person(core.RoleResponder), person(core.RoleEditor), person(core.RoleAdmin)
		adminsToken := token("the administrator's token", e.own(e.users[core.RoleAdmin], core.RoleAdmin))
		program, reader := token("a program", e.program("terraform", core.RoleAdmin, core.RoleAdmin)), token("a program that reads", e.program("report", core.RoleViewer, core.RoleViewer))

		tag := want(editor, "POST", savedPath, body("edies", "Edie's own words", "personal", metrics), 201, `"area":"personal"`)
		want(editor, "POST", savedPath, body("everybodys", "Free memory", "shared", metrics), 201, `"kind":"user"`)
		if tag == "" {
			t.Fatal("no ETag")
		}
		for _, c := range []caller{viewer, responder, admin, adminsToken, program, reader} {
			for _, x := range [][2]string{{"GET", ""}, {"DELETE", ""}, {"PATCH", `{}`}, {"PATCH", `{"title":"Mine"}`}, {"PATCH", `{"title":" "}`}, {"PATCH", `{"area":"shared"}`},
				{"PATCH", `{"area":"personal"}`}, {"PATCH", `{"spec":` + lines + `}`}, {"PATCH", `{"no":1}`}} {
				for _, match := range []string{"", tag, `"1"`, "*"} {
					answer := func(uid string) string {
						w := c.do(x[0], savedPath+"/"+uid, x[1], "If-Match", match)
						if w.Code < 400 {
							t.Errorf("%s %s of %s with %s as %s: %d %s", x[0], x[1], uid, match, c.name, w.Code, w.Body)
						}
						return fmt.Sprint(w.Code, w.Header(), strings.ReplaceAll(w.Body.String(), uid, "UID"))
					}
					if got, none := answer("edies"), answer("no-such-uid"); got != none {
						t.Errorf("%s %s with %s as %s: %s, of one that doesn't exist: %s", x[0], x[1], match, c.name, got, none)
					}
				}
			}
			for _, path := range []string{savedPath, savedPath + "?lang=promql"} {
				w := c.do("GET", path, "")
				if s := w.Body.String(); w.Code != 200 || strings.Contains(s, "edies") || strings.Contains(s, "own words") || !strings.Contains(s, "everybodys") || !strings.Contains(s, `"private":true`) {
					t.Errorf("GET %s as %s: %d %s", path, c.name, w.Code, s)
				}
			}
			if w := c.do("GET", savedPath+"?lang=logql", ""); !strings.Contains(w.Body.String(), `"items":[]`) {
				t.Errorf("LogQL as %s: %s", c.name, w.Body)
			}
		}
		// A create on its uid says that it is taken, and no more; on a shared one's also by which.
		if w := admin.do("POST", savedPath, body("edies", "x", "shared", metrics)); w.Code != 409 || !strings.Contains(w.Body.String(), `"hint":{"reason":"uid_taken"}`) {
			t.Errorf("a create on Edie's uid: %d %s", w.Code, w.Body)
		}
		want(viewer, "POST", savedPath, body("everybodys", "x", "personal", metrics), 409, `"uid":"everybodys"`)
		want(editor, "GET", savedPath+"/edies", "", 200, "Edie's own words")

		// Who only looks keeps queries of their own, and none for everybody. The role is asked before the ETag.
		const role = `"hint":{"reason":"board.write","request_access":{"role":"editor"}}`
		for _, c := range []caller{viewer, responder, token("a viewer's token", e.own(e.users[core.RoleEditor], core.RoleViewer))} {
			own := savedPath + "/own"
			at := want(c, "POST", savedPath, body("own", "Own", "personal", lines), 201, `"area":"personal"`)
			at = want(c, "PATCH", own, `{"title":"Renamed"}`, 200, `"changed":true`, "If-Match", at)
			want(c, "PATCH", own, `{"title":"Renamed"}`, 200, `"changed":false`, "If-Match", at)
			want(c, "PATCH", own, `{"area":"shared"}`, 403, role, "If-Match", at)
			want(c, "PATCH", own, `{"spec":`+metrics+`}`, 400, `"savedQueries.lang.fixed"`, "If-Match", at)
			want(c, "PATCH", own, `{"title":"x"}`, 428, "", "If-Match", "")
			want(c, "DELETE", own, "", 409, `"title":"Renamed"`, "If-Match", `"1"`)
			want(c, "DELETE", own, "", 204, "", "If-Match", at)
			want(c, "GET", own, "", 404, "")
			want(c, "POST", savedPath, body("for-all", "x", "shared", lines), 403, role)
			want(c, "GET", savedPath+"/for-all", "", 404, "")
			want(c, "PATCH", savedPath+"/everybodys", `{"title":"x"}`, 403, role, "If-Match", `"1"`)
			want(c, "DELETE", savedPath+"/everybodys", "", 403, role, "If-Match", `"1"`)
		}
		// A program has Shared alone, and as much of it as its role allows.
		const nothing = `"message_key":"savedQueries.area.personal"`
		want(program, "POST", savedPath, body("by-program", "By a program", "personal", metrics), 400, nothing)
		at := want(program, "POST", savedPath, body("by-program", "By a program", "shared", metrics), 201, `"kind":"service_account"`)
		want(program, "PATCH", savedPath+"/by-program", `{"area":"personal"}`, 400, nothing, "If-Match", at)
		want(reader, "POST", savedPath, body("by-reader", "x", "shared", metrics), 403, role)
		at = want(editor, "PATCH", savedPath+"/by-program", `{"area":"personal"}`, 200, `"area":"personal"`, "If-Match", at)
		want(program, "GET", savedPath+"/by-program", "", 404, "")
		at = want(editor, "PATCH", savedPath+"/by-program", `{"area":"shared"}`, 200, `"area":"shared"`, "If-Match", at)
		want(program, "DELETE", savedPath+"/by-program", "", 204, "", "If-Match", at)

		// With sign-in off everybody has one Personal area, and what people had in theirs is out of sight.
		e.turn(false)
		local := caller{"the local user", e.askText}
		want(local, "GET", savedPath, "", 200, `"private":false`)
		want(local, "GET", savedPath+"/edies", "", 404, "")
		want(local, "POST", savedPath, body("ours", "Ours", "personal", metrics), 201, `"kind":"local"`)
		want(program, "GET", savedPath+"/ours", "", 404, "")
		e.turn(true)
		want(admin, "GET", savedPath+"/ours", "", 404, "") // only the switch itself, which this test goes round, shares it
		want(editor, "GET", savedPath+"/edies", "", 200, "Edie's own words")
	})
}

// askText is ask with a body that is text.
func (e *rolesEnv) askText(method, path, body string, kv ...string) *httptest.ResponseRecorder {
	return e.ask(method, path, strings.NewReader(body), kv...)
}
