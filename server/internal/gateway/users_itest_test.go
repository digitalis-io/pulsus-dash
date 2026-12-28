//go:build itest

package gateway

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The users over HTTP (#60 §5): add, first sign-in, another role, disabled, a new password; who sees what; and the
// temporary password in one answer and nowhere else.
func TestUsersRoutes(t *testing.T) {
	type withPassword struct {
		User              userJSON `json:"user"`
		TemporaryPassword string   `json:"temporaryPassword"`
	}
	read := func(a answer, v any) {
		t.Helper()
		if err := json.Unmarshal([]byte(a.raw), v); err != nil {
			t.Fatalf("%v in %s", err, a.raw)
		}
	}
	authClusters(t, func(e *authEnv) {
		newCleo := `{"email":"Cleo@example.org","name":"Cleo Marsh","role":"editor"}`
		routes := [][3]string{{"GET", usersRoute, ""}, {"POST", usersRoute, newCleo}, {"PATCH", usersRoute + "/" + e.vic.ID.String(), `{"role":"admin"}`},
			{"POST", usersRoute + "/" + e.vic.ID.String() + "/password", ""}}
		// While sign-in is off everybody would be an administrator, so nobody gets to see or prepare an account.
		for _, x := range routes {
			a := e.send(nil, x[0], x[1], x[2], "If-Match", `"1"`)
			e.want("off, "+x[0]+" "+x[1], a, 409, "sign_in.off")
			if strings.Contains(a.raw, "example.org") {
				t.Errorf("off: %s", a.raw)
			}
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM users"); n != 2 {
			t.Errorf("%d users after refusals, want 2", n)
		}
		e.turn(true)
		ada, vic := map[string]string{}, map[string]string{}
		e.want("Ada signs in", e.send(ada, "POST", authPasswordPath, signInBody(adaMail, adaPass)), 200, "")
		e.want("Vic signs in", e.send(vic, "POST", authPasswordPath, signInBody(vicMail, vicPass)), 200, "")
		for _, x := range routes {
			e.want("a viewer, "+x[0]+" "+x[1], e.send(vic, x[0], x[1], x[2], "If-Match", `"1"`), 403, "user.manage")
			e.want("from another site, "+x[0], e.send(ada, "POST", usersRoute, newCleo, "Sec-Fetch-Site", "cross-site"), 403, "cross_origin")
		}

		for body, field := range map[string]string{ // #nosec G101 -- message keys
			`{"email":"cleo","name":"Cleo","role":"viewer"}`:                            "users.email",
			`{"email":"cleo@example.org","name":"","role":"viewer"}`:                    "users.name",
			`{"email":"cleo@example.org","name":"Cleo","role":"owner"}`:                 "users.role",
			`{"email":"cleo@example.org","name":"Cleo"}`:                                "auth.schema.invalid",
			`{"email":"cleo@example.org","name":"Cleo","role":"viewer","active":false}`: "auth.schema.invalid",
			`{"email":"cleo@example.org","name":"Cleo","role":"viewer","password":"x"}`: "auth.schema.invalid",
		} {
			if a := e.send(ada, "POST", usersRoute, body); a.status != 400 || !strings.Contains(a.raw, `"`+field+`"`) {
				t.Errorf("%s: %d %s, want %s", body, a.status, a.raw, field)
			}
		}
		added := e.send(ada, "POST", usersRoute, newCleo)
		var cleo withPassword
		read(added, &cleo)
		if added.status != 201 || cleo.User.Email != "cleo@example.org" || cleo.User.Password != "temporary" || len(cleo.TemporaryPassword) != 20 ||
			added.header.Get("ETag") != `"`+cleo.User.ETag+`"` || added.header.Get("Cache-Control") != "no-store" {
			t.Fatalf("added: %d %v", added.status, added.header)
		}
		e.want("the e-mail again", e.send(ada, "POST", usersRoute, newCleo), 409, "users.exists")
		list := e.send(ada, "GET", usersRoute, "")
		var users userListJSON
		read(list, &users)
		if len(users.Items) != 3 || users.Items[0].Email != adaMail || users.Items[0].Kept != core.KeptLastAdmin || users.Items[1].ID != cleo.User.ID || users.Items[2].Kept != "" ||
			strings.Contains(list.raw, cleo.TemporaryPassword) || strings.Contains(list.raw, "argon2") {
			t.Errorf("the list: %+v", users.Items)
		}

		path := usersRoute + "/" + cleo.User.ID
		first := map[string]string{}
		e.want("the temporary password alone", e.send(first, "POST", authPasswordPath, signInBody("cleo@example.org", cleo.TemporaryPassword)), 403, "password.change_required")
		e.want("with an own one", e.send(first, "POST", authPasswordPath, `{"email":"cleo@example.org","password":"`+cleo.TemporaryPassword+`","new_password":"`+vicPass+`"}`), 200, "")
		e.want("without If-Match", e.send(ada, "PATCH", path, `{"role":"viewer"}`), 428, "")
		e.want("a bad If-Match", e.send(ada, "PATCH", path, `{"role":"viewer"}`, "If-Match", "1"), 400, "")
		stale := e.send(ada, "PATCH", path, `{"role":"viewer"}`, "If-Match", `"`+cleo.User.ETag+`"`)
		e.want("as Ada read her before", stale, 409, "users.changed")
		var now userConflictJSON
		read(stale, &now)
		if now.Current.Password != "own" || now.Current.LastSignInAt == nil {
			t.Errorf("the user now: %+v", now.Current)
		}
		edited := e.send(ada, "PATCH", path, `{"role":"viewer","name":"Cleo M."}`, "If-Match", `"`+now.Current.ETag+`"`)
		e.want("another role", edited, 200, "")
		if a := e.send(first, "GET", bootstrapPath, ""); !strings.Contains(a.raw, `"role":"viewer"`) || !strings.Contains(a.raw, "Cleo M.") {
			t.Errorf("her open page: %d %s", a.status, a.raw)
		}
		var u userJSON
		read(edited, &u)
		reset := e.send(ada, "POST", path+"/password", "", "If-Match", `"`+u.ETag+`"`)
		var again withPassword
		read(reset, &again)
		e.want("a new password", reset, 200, "")
		e.want("her open page", e.send(first, "GET", bootstrapPath, ""), 401, "signed_out")
		e.want("disabled", e.send(ada, "PATCH", path, `{"active":false}`, "If-Match", `"`+again.User.ETag+`"`), 200, "")
		e.want("she tries it", e.send(first, "POST", authPasswordPath, signInBody("cleo@example.org", again.TemporaryPassword)), 401, "sign_in.failed")

		own := usersRoute + "/" + e.ada.ID.String()
		e.want("the last administrator", e.send(ada, "PATCH", own, `{"active":false}`, "If-Match", `"1"`), 409, "users.last_admin")
		e.want("her password", e.send(ada, "POST", own+"/password", "", "If-Match", `"1"`), 409, "users.last_admin")
		for _, id := range []string{"x", "00000000-0000-0000-0000-000000000001", strings.ToUpper(e.vic.ID.String()), "%7B" + e.vic.ID.String() + "%7D"} {
			if a := e.send(ada, "PATCH", usersRoute+"/"+id, `{"role":"admin"}`, "If-Match", `"1"`); a.status != 404 {
				t.Errorf("user %s: %d %s", id, a.status, a.raw)
			}
		}

		if !strings.Contains(e.log.String(), `"msg":"user_change_refused","reason":"users.last_admin","user_id":"`+e.ada.ID.String()+`","target":"`+e.ada.ID.String()+`","address":"127.0.0.1"`) {
			t.Error("the refusal isn't in the log")
		}
		e.want("null", e.send(ada, "PATCH", path, "null", "If-Match", `"1"`), 400, "")

		// Demoted behind the server's back: the session in memory still says administrator, the database doesn't.
		e.want("Ada before", e.send(ada, "GET", usersRoute, ""), 200, "")
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE users SET role = 'viewer' WHERE id = $1", e.ada.ID)
		for _, x := range [][2]string{{"POST", usersRoute}, {"GET", usersRoute}} {
			e.want("Ada after, "+x[0], e.send(ada, x[0], x[1], `{"email":"x@example.org","name":"X","role":"admin"}`), 403, "user.manage")
			if !strings.Contains(e.log.String(), `"msg":"permission_denied","user_id":"`+e.ada.ID.String()+`","role":"admin","permission":"user.manage","route":"`+x[0]+" "+usersRoute+`","address":"127.0.0.1"`) {
				t.Errorf("%s: the refusal isn't in the log", x[0])
			}
		}

		all := e.log.String() + storetest.QueryString(t, e.tdb.SuperURL, `SELECT (SELECT string_agg(a::text, ' ') FROM audit_events a) || (SELECT string_agg(p::text, ' ') FROM user_passwords p)`)
		for _, secret := range []string{cleo.TemporaryPassword, again.TemporaryPassword, vicPass} {
			if strings.Contains(all, secret) {
				t.Error("the log or the database holds a password")
			}
		}
		if strings.Contains(e.log.String(), "example.org") {
			t.Error("the log holds an e-mail")
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE actor_id = $1 AND resource_id = $2 AND request_id <> ''", e.ada.ID, cleo.User.ID); n != 4 {
			t.Errorf("%d events by Ada about Cleo, want 4", n)
		}
	})
}
