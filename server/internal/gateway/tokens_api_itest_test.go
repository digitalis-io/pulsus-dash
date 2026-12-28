//go:build itest

package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed/feedtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

const (
	accountsPath = "/api/dash/v1/service-accounts"
	allTokens    = "/api/dash/v1/tokens"    // #nosec G101 -- a path
	myTokens     = "/api/dash/v1/me/tokens" // #nosec G101 -- a path
)

type (
	aView struct {
		ID, Name, Role string
		Active         bool
		CreatedAt      time.Time
		ETag           string `json:"etag"`
	}
	tView struct {
		ID, Name                   string
		Owner                      struct{ Kind, ID, Name string }
		Role, EffectiveRole, Last4 string
		CreatedAt, ExpiresAt       time.Time
		CreatedBy                  struct{ Kind, ID, Name string }
		LastUsedAt, RevokedAt      *time.Time
		LastUsedIP                 string `json:"lastUsedIp"`
		State                      string
	}
	tMade struct {
		Token  tView
		Secret string
	}
	tList struct {
		Items                []tView
		DefaultDays, MaxDays int
	}
)

func readAs[T any](t *testing.T, a answer) T {
	t.Helper()
	var v T
	if err := json.Unmarshal([]byte(a.raw), &v); err != nil {
		t.Fatalf("%v in %d %s", err, a.status, a.raw)
	}
	return v
}

// atField reports a 400 with the key at the field.
func atField(a answer, pointer, key string) bool {
	return a.status == 400 && strings.Contains(a.raw, `{"message_key":"`+key+`","pointer":"`+pointer+`"}`)
}

func (e *authEnv) signedIn(mail, password string) map[string]string {
	e.t.Helper()
	jar := map[string]string{}
	e.want(mail+" signs in", e.send(jar, "POST", authPasswordPath, signInBody(mail, password)), 200, "")
	return jar
}

// thief has the session of a browser, and nothing else of it.
func thief(jar map[string]string) map[string]string {
	return map[string]string{sessionCookie: jar[sessionCookie]}
}

func tokenBody(name, role string, days int, password string) string {
	b, _ := json.Marshal(map[string]any{"name": name, "role": role, "expiresInDays": days, "password": password})
	return string(b)
}

func bearerOfText(s string) []string { return []string{"Authorization", "Bearer " + s} }

// itest:me-tokens (#60 §7): somebody's own tokens, made with their own password, seen and ended by themselves only.
func TestMyTokens(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		for _, x := range [][2]string{{"GET", myTokens}, {"POST", myTokens}, {"DELETE", myTokens + "/" + uuid.NewString()}} {
			e.want("off, "+x[0], e.send(nil, x[0], x[1], tokenBody("laptop", "viewer", 30, adaPass)), 409, "sign_in.off")
		}
		e.turn(true)
		e.want("nobody", e.send(nil, "GET", myTokens, ""), 401, "signed_out")
		ada, vic := e.signedIn(adaMail, adaPass), e.signedIn(vicMail, vicPass)
		if l := e.send(vic, "GET", myTokens, ""); l.status != 200 || l.raw != `{"items":[],"defaultDays":90,"maxDays":366}`+"\n" || l.header.Get("Cache-Control") != "no-store" {
			t.Errorf("none yet: %d %s", l.status, l.raw)
		}
		for what, x := range map[string]struct{ body, at, key string }{ // #nosec G101 -- message keys
			"no name":             {tokenBody(" ", "viewer", 30, vicPass), "/name", "tokens.name"},
			"a line break":        {tokenBody("a\nb", "viewer", 30, vicPass), "/name", "tokens.name"},
			"no such role":        {tokenBody("x", "owner", 30, vicPass), "/role", "tokens.role"},
			"above one's own":     {tokenBody("x", "admin", 30, vicPass), "/role", "tokens.role"},
			"no days":             {tokenBody("x", "viewer", 0, vicPass), "/expiresInDays", "tokens.expiry"},
			"a day over":          {tokenBody("x", "viewer", 367, vicPass), "/expiresInDays", "tokens.expiry"},
			"another's password":  {tokenBody("x", "viewer", 30, adaPass), "/password", "password.wrong"},
			"an empty password":   {tokenBody("x", "viewer", 30, ""), "/password", "password.required"},
			"without a password":  {`{"name":"x","role":"viewer","expiresInDays":30}`, "/password", "password.required"},
			"half a day":          {`{"name":"x","role":"viewer","expiresInDays":0.5,"password":"` + vicPass + `"}`, "", "auth.schema.invalid"},
			"days as text":        {`{"name":"x","role":"viewer","expiresInDays":"30","password":"` + vicPass + `"}`, "", "auth.schema.invalid"},
			"an owner":            {`{"name":"x","role":"viewer","password":"` + vicPass + `","user":"` + e.ada.ID.String() + `"}`, "", "auth.schema.invalid"},
			"the name twice":      {`{"name":"x","Name":"y","role":"viewer","password":"` + vicPass + `"}`, "", "auth.schema.invalid"},
			"without a role":      {`{"name":"x","password":"` + vicPass + `"}`, "", "auth.schema.invalid"},
			"nothing of a object": {`null`, "", "auth.schema.invalid"},
		} {
			if a := e.send(vic, "POST", myTokens, x.body); !atField(a, x.at, x.key) || strings.Contains(a.raw, vicPass) || strings.Contains(a.raw, adaPass) {
				t.Errorf("%s: %d %s, want %s at %q", what, a.status, a.raw, x.key, x.at)
			}
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM api_tokens"); n != 0 {
			t.Fatalf("%d tokens after refusals", n)
		}
		a := e.send(vic, "POST", myTokens, `{"name":" laptop ","role":"viewer","password":"`+vicPass+`"}`)
		made := readAs[tMade](t, a)
		k := made.Token
		if a.status != 201 || a.header.Get("Cache-Control") != "no-store" || a.header.Get("ETag") != "" || !strings.HasPrefix(made.Secret, "pulsus_pat_") || !strings.HasSuffix(made.Secret, k.Last4) ||
			k.Name != "laptop" || k.Role != "viewer" || k.EffectiveRole != "viewer" || k.State != "live" || k.Owner.Kind != "user" || k.Owner.ID != e.vic.ID.String() || k.CreatedBy.ID != k.Owner.ID ||
			k.ExpiresAt.Sub(k.CreatedAt).Round(time.Hour) != 90*24*time.Hour || k.LastUsedAt != nil || k.RevokedAt != nil {
			t.Fatalf("made: %d %v %+v", a.status, a.header, k)
		}
		if b := e.send(nil, "GET", bootstrapPath, "", bearerOfText(made.Secret)...); b.status != 200 || !strings.Contains(b.raw, `"role":"viewer"`) || !strings.Contains(b.raw, e.vic.ID.String()) {
			t.Errorf("it doesn't work: %d %s", b.status, b.raw)
		}
		hers := readAs[tMade](t, e.send(ada, "POST", myTokens, tokenBody("hers", "admin", 366, adaPass)))
		l := e.send(vic, "GET", myTokens, "")
		if got := readAs[tList](t, l); len(got.Items) != 1 || got.Items[0].ID != k.ID || got.Items[0].LastUsedAt == nil || got.Items[0].LastUsedIP != "127.0.0.1" ||
			strings.Contains(l.raw, made.Secret) || strings.Contains(l.raw, "hash") || strings.Contains(l.raw, "Ada") {
			t.Errorf("the list: %s", l.raw)
		}
		// Somebody else's is as if it weren't there, for an administrator too.
		for _, x := range []struct {
			jar map[string]string
			id  string
		}{{vic, hers.Token.ID}, {ada, k.ID}, {vic, uuid.NewString()}, {vic, "x"}, {vic, strings.ToUpper(k.ID)}} {
			if a := e.send(x.jar, "DELETE", myTokens+"/"+x.id, ""); a.status != 404 {
				t.Errorf("revoke %s: %d %s", x.id, a.status, a.raw)
			}
		}
		for _, s := range []string{made.Secret, hers.Secret} {
			if a := e.send(nil, "GET", bootstrapPath, "", bearerOfText(s)...); a.status != 200 {
				t.Errorf("somebody else ended it: %d", a.status)
			}
		}
		for range 2 { // again, when the answer was lost
			e.want("revoke", e.send(vic, "DELETE", myTokens+"/"+k.ID, ""), 204, "")
		}
		e.want("after it", e.send(nil, "GET", bootstrapPath, "", bearerOfText(made.Secret)...), 401, "token.revoked")
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE actor_id = $1 AND resource_id = $2 AND action IN ('token.create', 'token.revoke') AND request_id <> ''", e.vic.ID, k.ID); n != 2 {
			t.Errorf("%d events, want 2", n)
		}
		// Ten, however many ask at once.
		var wg sync.WaitGroup
		status := make([]int, 13)
		for i := range status {
			wg.Go(func() {
				status[i] = e.send(map[string]string{sessionCookie: vic[sessionCookie], deviceCookie: vic[deviceCookie]}, "POST", myTokens, tokenBody(fmt.Sprint("n", i), "viewer", 1, vicPass)).status
			})
		}
		wg.Wait()
		for storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM api_tokens WHERE user_id = $1 AND revoked_at IS NULL", e.vic.ID) < 10 {
			if a := e.send(vic, "POST", myTokens, tokenBody("more", "viewer", 1, vicPass)); a.status != 201 {
				t.Fatalf("fewer than ten, %v at once: %d %s", status, a.status, a.raw)
			}
		}
		e.want("the 11th", e.send(vic, "POST", myTokens, tokenBody("x", "viewer", 1, vicPass)), 409, "tokens.many")
		// Their own new password leaves them; an administrator's ends them.
		live := func() int64 {
			return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM api_tokens WHERE user_id = $1 AND revoked_at IS NULL", e.vic.ID)
		}
		e.want("their own new password", e.send(vic, "POST", authChangePath, `{"current":"`+vicPass+`","new":"another teich 42"}`), 204, "")
		if live() != 10 {
			t.Errorf("their own new password leaves %d", live())
		}
		u := e.userAsSeen(ada, e.vic.ID)
		e.want("an administrator's", e.send(ada, "POST", usersRoute+"/"+u.ID+"/password", "", "If-Match", `"`+u.ETag+`"`), 200, "")
		if live() != 0 {
			t.Errorf("an administrator's new password leaves %d", live())
		}
	})
}

func (e *authEnv) userAsSeen(ada map[string]string, id uuid.UUID) userJSON {
	e.t.Helper()
	for _, u := range readAs[userListJSON](e.t, e.send(ada, "GET", usersRoute, "")).Items {
		if u.ID == id.String() {
			return u
		}
	}
	e.t.Fatalf("no user %s", id)
	return userJSON{}
}

// itest:service-accounts-api (#60 §7): make, read, change, disable and find again, with refusals that a program can tell apart.
func TestServiceAccountsAPI(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		id := uuid.NewString()
		routes := [][3]string{{"GET", accountsPath, ""}, {"POST", accountsPath, `{"name":"x","role":"admin"}`}, {"GET", accountsPath + "/" + id, ""}, {"PATCH", accountsPath + "/" + id, `{"active":true}`},
			{"POST", accountsPath + "/" + id + "/tokens", tokenBody("x", "admin", 30, adaPass)}, {"GET", allTokens, ""}, {"DELETE", allTokens + "/" + id, ""}}
		for _, x := range routes {
			e.want("off, "+x[0]+" "+x[1], e.send(nil, x[0], x[1], x[2], "If-Match", `"1"`), 409, "sign_in.off")
		}
		e.turn(true)
		ada, vic := e.signedIn(adaMail, adaPass), e.signedIn(vicMail, vicPass)
		for _, x := range routes {
			e.want("a viewer, "+x[0]+" "+x[1], e.send(vic, x[0], x[1], x[2], "If-Match", `"1"`), 403, "user.manage")
			if x[0] != "GET" {
				e.want("from another site, "+x[0]+" "+x[1], e.send(ada, x[0], x[1], x[2], "Sec-Fetch-Site", "cross-site", "If-Match", `"1"`), 403, "cross_origin")
			}
		}
		for body, want := range map[string][2]string{`{"name":"a\u200bb","role":"admin"}`: {"/name", "service_accounts.name"}, `{"name":"","role":"admin"}`: {"/name", "service_accounts.name"},
			`{"name":"x","role":"root"}`: {"/role", "service_accounts.role"}, `{"name":"x"}`: {"", "auth.schema.invalid"}, `{"name":"x","role":"viewer","active":false}`: {"", "auth.schema.invalid"}} {
			if a := e.send(ada, "POST", accountsPath, body); !atField(a, want[0], want[1]) {
				t.Errorf("%s: %d %s, want %s", body, a.status, a.raw, want)
			}
		}
		made := e.send(ada, "POST", accountsPath, `{"name":"Terraform","role":"editor"}`)
		tf := readAs[aView](t, made)
		if made.status != 201 || tf.Name != "Terraform" || tf.Role != "editor" || !tf.Active || tf.CreatedAt.IsZero() || made.header.Get("ETag") != `"`+tf.ETag+`"` || made.header.Get("Location") != accountsPath+"/"+tf.ID {
			t.Fatalf("made: %d %v %s", made.status, made.header, made.raw)
		}
		path := accountsPath + "/" + tf.ID
		type accounts struct{ Items []aView }
		if a := e.send(ada, "GET", path, ""); a.status != 200 || readAs[aView](t, a) != tf || a.header.Get("ETag") != made.header.Get("ETag") {
			t.Errorf("by id: %d %s", a.status, a.raw)
		}
		for q, n := range map[string]int{"": 1, "?name=Terraform": 1, "?name=tERRAFORM": 1, "?name=%20terraform": 1, "?name=terra": 0, "?name=": 0, "?name=%zz": -1} {
			a := e.send(ada, "GET", accountsPath+q, "")
			if n < 0 {
				if a.status != 400 {
					t.Errorf("%s: %d %s", q, a.status, a.raw)
				}
				continue
			}
			if got := readAs[accounts](t, a).Items; a.status != 200 || got == nil || len(got) != n || n == 1 && got[0] != tf {
				t.Errorf("%s: %d %s, want %d", q, a.status, a.raw, n)
			}
		}
		for _, x := range []string{id, "x", strings.ToUpper(tf.ID), e.ada.ID.String()} {
			for _, r := range []struct{ method, rest, body string }{{"GET", "", ""}, {"PATCH", "", `{"role":"viewer"}`}, {"POST", "/tokens", tokenBody("x", "viewer", 30, adaPass)}} {
				if a := e.send(ada, r.method, accountsPath+"/"+x+r.rest, r.body, "If-Match", `"1"`); a.status != 404 {
					t.Errorf("%s %s%s: %d %s", r.method, x, r.rest, a.status, a.raw)
				}
			}
		}
		// The name taken: whose it is, so that a program can go on.
		type conflict struct{ Current aView }
		taken := e.send(ada, "POST", accountsPath, `{"name":"TERRAFORM","role":"viewer"}`)
		e.want("a name taken", taken, 409, "service_accounts.exists")
		if readAs[conflict](t, taken).Current != tf {
			t.Errorf("whose: %s", taken.raw)
		}
		other := readAs[aView](t, e.send(ada, "POST", accountsPath, `{"name":"reports","role":"viewer"}`))
		renamed := e.send(ada, "PATCH", accountsPath+"/"+other.ID, `{"name":"terraform"}`, "If-Match", `"`+other.ETag+`"`)
		e.want("renamed to it", renamed, 409, "service_accounts.exists")
		if readAs[conflict](t, renamed).Current != tf {
			t.Errorf("whose: %s", renamed.raw)
		}
		// Changes, as they were read.
		patch := func(body, etag string) answer { return e.send(ada, "PATCH", path, body, "If-Match", `"`+etag+`"`) }
		if a := e.send(ada, "PATCH", path, `{"role":"viewer"}`); a.status != 428 {
			t.Errorf("without If-Match: %d", a.status)
		}
		if a := e.send(ada, "PATCH", path, `{"role":"viewer"}`, "If-Match", "*"); a.status != 400 {
			t.Errorf("If-Match *: %d", a.status)
		}
		if a := patch(`{"role":"root"}`, tf.ETag); !atField(a, "/role", "service_accounts.role") {
			t.Errorf("a role: %d %s", a.status, a.raw)
		}
		if a := patch(`{"name":"\t"}`, tf.ETag); !atField(a, "/name", "service_accounts.name") {
			t.Errorf("a name: %d %s", a.status, a.raw)
		}
		if a := patch(`{"name":"Terraform","role":"editor","active":true}`, tf.ETag); a.status != 200 || readAs[aView](t, a) != tf {
			t.Errorf("nothing changes: %d %s", a.status, a.raw)
		}
		now := patch(`{"name":"terraform"}`, tf.ETag)
		v := readAs[aView](t, now)
		if now.status != 200 || v.Name != "terraform" || v.Role != "editor" || v.ETag == tf.ETag || now.header.Get("ETag") != `"`+v.ETag+`"` {
			t.Errorf("another name: %d %s", now.status, now.raw)
		}
		stale := patch(`{"role":"viewer"}`, tf.ETag)
		e.want("as it was read before", stale, 409, "service_accounts.changed")
		if readAs[conflict](t, stale).Current != v {
			t.Errorf("how it is now: %s", stale.raw)
		}

		// Its tokens.
		tokens := path + "/tokens"
		if a := e.send(ada, "POST", tokens, tokenBody("ci", "admin", 30, adaPass)); !atField(a, "/role", "tokens.role") {
			t.Errorf("above the account: %d %s", a.status, a.raw)
		}
		for pass, key := range map[string]string{"": "password.required", vicPass: "password.wrong"} { // #nosec G101 -- message keys
			if a := e.send(ada, "POST", tokens, tokenBody("ci", "editor", 30, pass)); !atField(a, "/password", key) {
				t.Errorf("password %q: %d %s", pass, a.status, a.raw)
			}
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT failures FROM sign_in_failures WHERE failures > 0 ORDER BY failures DESC LIMIT 1"); n != 1 {
			t.Errorf("%d failures counted, want 1", n)
		}
		ci := e.send(ada, "POST", tokens, tokenBody("ci", "editor", 30, adaPass))
		k := readAs[tMade](t, ci)
		if ci.status != 201 || ci.header.Get("Cache-Control") != "no-store" || ci.header.Get("ETag") != "" || ci.header.Get("Location") != "" || !strings.HasPrefix(k.Secret, "pulsus_sa_") ||
			k.Token.Owner.Kind != "service_account" || k.Token.Owner.ID != tf.ID || k.Token.Owner.Name != "terraform" || k.Token.CreatedBy.ID != e.ada.ID.String() || k.Token.CreatedBy.Name != "Ada Okafor" {
			t.Fatalf("made: %d %v %+v", ci.status, ci.header, k.Token)
		}
		his := readAs[tMade](t, e.send(vic, "POST", myTokens, tokenBody("laptop", "viewer", 10, vicPass)))
		byCommand := e.program("cli", core.RoleViewer, core.RoleViewer)
		l := e.send(ada, "GET", allTokens, "")
		all := readAs[tList](t, l)
		if len(all.Items) != 3 || all.DefaultDays != 90 || all.MaxDays != 366 || all.Items[0].ID != his.Token.ID || all.Items[0].Owner.Name != "Vic Marsh" || strings.Contains(l.raw, k.Secret) || strings.Contains(l.raw, his.Secret) {
			t.Errorf("everybody's: %s", l.raw)
		}
		if i := slices.IndexFunc(all.Items, func(v tView) bool { return v.ID == byCommand.id.String() }); i < 0 || all.Items[i].CreatedBy.Kind != "system" || all.Items[i].CreatedBy.ID != "" || all.Items[i].CreatedBy.Name != "System" {
			t.Errorf("a command's: %+v", all.Items)
		}

		// A new password for whoever made it lists it.
		cleo := e.invited(ada, "cleo@example.org", "admin", adaPass)
		cleos := e.signedIn("cleo@example.org", cleo)
		hers := readAs[tMade](t, e.send(cleos, "POST", tokens, tokenBody("cleo's", "viewer", 30, cleo)))
		gone := readAs[tMade](t, e.send(cleos, "POST", tokens, tokenBody("gone", "viewer", 30, cleo)))
		own := readAs[tMade](t, e.send(cleos, "POST", myTokens, tokenBody("her own", "viewer", 30, cleo)))
		for range 2 {
			e.want("revoked", e.send(ada, "DELETE", allTokens+"/"+gone.Token.ID, ""), 204, "")
		}
		u := e.userAsSeen(ada, uuid.MustParse(hers.Token.CreatedBy.ID))
		reset := e.send(ada, "POST", usersRoute+"/"+u.ID+"/password", `{"password":"`+adaPass+`"}`, "If-Match", `"`+u.ETag+`"`)
		if m := readAs[struct{ MadeTokens []tView }](t, reset).MadeTokens; reset.status != 200 || len(m) != 1 || m[0].ID != hers.Token.ID || m[0].Owner.Name != "terraform" {
			t.Errorf("what she made: %d %+v", reset.status, m)
		}
		e.want("her own", e.send(nil, "GET", bootstrapPath, "", bearerOfText(own.Secret)...), 401, "token.revoked")
		e.want("the program's", e.send(nil, "GET", bootstrapPath, "", bearerOfText(hers.Secret)...), 200, "")

		// An administrator ends a person's; what isn't there is 404.
		e.want("Vic's", e.send(ada, "DELETE", allTokens+"/"+his.Token.ID, ""), 204, "")
		e.want("Vic's program", e.send(nil, "GET", bootstrapPath, "", bearerOfText(his.Secret)...), 401, "token.revoked")
		for _, x := range []string{uuid.NewString(), "x"} {
			if a := e.send(ada, "DELETE", allTokens+"/"+x, ""); a.status != 404 {
				t.Errorf("revoke %s: %d", x, a.status)
			}
		}

		// Disabled while it is in use: over at once, and for good. Its name stays its own, and whoever wants it back finds it there.
		off := patch(`{"active":false}`, v.ETag)
		v = readAs[aView](t, off)
		if off.status != 200 || v.Active {
			t.Fatalf("disabled: %d %s", off.status, off.raw)
		}
		e.want("in use", e.send(nil, "GET", bootstrapPath, "", bearerOfText(k.Secret)...), 401, "token.revoked")
		e.want("a token for it", e.send(ada, "POST", tokens, tokenBody("x", "viewer", 30, adaPass)), 409, "service_accounts.disabled")
		again := e.send(ada, "POST", accountsPath, `{"name":"terraform","role":"editor"}`)
		e.want("made again", again, 409, "service_accounts.exists")
		if c := readAs[conflict](t, again).Current; c != v {
			t.Errorf("it is %+v", c)
		}
		v = readAs[aView](t, patch(`{"active":true}`, v.ETag))
		e.want("enabled again", e.send(nil, "GET", bootstrapPath, "", bearerOfText(k.Secret)...), 401, "token.revoked")

		// As many as fit.
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO service_accounts (org_id, id, name, name_key, role) SELECT $1, gen_random_uuid(), 'n' || i, 'n' || i, 'viewer' FROM generate_series(1, 97) i", uuid.UUID(e.org))
		e.want("the 101st", e.send(ada, "POST", accountsPath, `{"name":"one more","role":"viewer"}`), 409, "service_accounts.many")
		// Beside a node that ignores tokens none is made; its name goes to the log.
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO members (instance, name, version, roles, started_at, heartbeat, capabilities) VALUES (gen_random_uuid(), 'old-node', '0', '{web}', now(), now(), '{sign_in_v1}')")
		a := e.send(ada, "POST", tokens, tokenBody("x", "viewer", 30, adaPass))
		e.want("an older node", a, 409, "tokens.nodes")
		if strings.Contains(a.raw, "old-node") || !strings.Contains(e.log.String(), "old-node") {
			t.Errorf("the node's name: %s", a.raw)
		}

		// Demoted behind the server's back.
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE users SET role = 'viewer' WHERE id = $1", e.ada.ID)
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM members WHERE name = 'old-node'")
		before := storetest.QueryString(t, e.tdb.SuperURL, "SELECT (SELECT count(*) FROM api_tokens) || ' ' || (SELECT string_agg(etag::text, ',' ORDER BY id) FROM service_accounts)")
		for _, x := range [][3]string{{"GET", accountsPath, ""}, {"GET", accountsPath + "?name=cli", ""}, {"POST", accountsPath, `{"name":"x","role":"admin"}`}, {"GET", path, ""}, {"PATCH", path, `{"active":false}`},
			{"POST", tokens, tokenBody("x", "viewer", 30, adaPass)}, {"GET", allTokens, ""}, {"DELETE", allTokens + "/" + byCommand.id.String(), ""}} {
			e.want("demoted, "+x[0]+" "+x[1], e.send(ada, x[0], x[1], x[2], "If-Match", `"`+v.ETag+`"`), 403, "user.manage")
		}
		if after := storetest.QueryString(t, e.tdb.SuperURL, "SELECT (SELECT count(*) FROM api_tokens) || ' ' || (SELECT string_agg(etag::text, ',' ORDER BY id) FROM service_accounts)"); after != before {
			t.Errorf("something was written: %s, before %s", after, before)
		}

		// The secrets and passwords: each in the answer that made it, and nowhere else.
		everything := e.log.String() + storetest.QueryString(t, e.tdb.SuperURL, `SELECT (SELECT string_agg(a::text, ' ') FROM audit_events a) || (SELECT string_agg(t::text, ' ') FROM api_tokens t) || (SELECT string_agg(p::text, ' ') FROM user_passwords p)`)
		for _, s := range []string{k.Secret, his.Secret, hers.Secret, own.Secret, adaPass, vicPass, cleo} {
			if strings.Contains(everything, s) || len(s) > 40 && strings.Contains(everything, s[11:40]) {
				t.Error("a secret is in the log or the database")
			}
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE resource_kind IN ('service_account', 'token') AND diff::text ~* 'terraform|laptop|cleo'"); n != 0 {
			t.Errorf("%d events have a name", n)
		}
	})
}

// invited adds a user who then chooses a password, and returns it.
func (e *authEnv) invited(by map[string]string, mail, role, password string) string {
	e.t.Helper()
	a := e.send(by, "POST", usersRoute, `{"email":"`+mail+`","name":"Cleo Marsh","role":"`+role+`","password":"`+password+`"}`)
	if a.status != 201 {
		e.t.Fatalf("invite: %d %s", a.status, a.raw)
	}
	own := "a quiet harbour " + role
	in, _ := json.Marshal(map[string]string{"email": mail, "password": readAs[temporaryPasswordJSON](e.t, a).TemporaryPassword, "new_password": own})
	e.want("the first sign-in", e.send(nil, "POST", authPasswordPath, string(in)), 200, "")
	return own
}

// Who holds an administrator's access, as the database has it: the active ones, by the version of their password, and the live tokens that act as one.
const reachSQL = `SELECT coalesce(string_agg(x, ' ' ORDER BY x), '') FROM (
	SELECT 'user ' || u.id || ' ' || p.version AS x FROM users u JOIN user_passwords p ON p.org_id = u.org_id AND p.user_id = u.id WHERE u.active AND u.role = 'admin'
	UNION ALL SELECT 'token ' || t.id FROM api_tokens t LEFT JOIN users u ON u.id = t.user_id LEFT JOIN service_accounts s ON s.id = t.service_account_id
	 WHERE t.revoked_at IS NULL AND t.expires_at > now() AND t.role = 'admin' AND coalesce(u.role, s.role) = 'admin' AND coalesce(u.active, s.active)) y`

// itest:own-password (#60, ADR-0089): a stolen session of an administrator leads to no access that outlasts it. Every route that changes users,
// service accounts or tokens stands in the table: one that is missing fails the test. The change is refused without the password, and with a wrong
// one, and nothing is written; with it, it is made.
func TestOwnPasswordForAdministrators(t *testing.T) {
	type state struct {
		role   string
		active bool
		// token is the role of a live token, "" for none.
		token string
	}
	type change struct {
		what, body string
		of         state
		asks       bool
	}
	const none = "none of this route's changes gives anybody access"
	table := map[string]struct {
		changes []change
		why     string
	}{
		"POST " + usersRoute: {changes: []change{
			{"an administrator", `{"email":"new@example.org","name":"New","role":"admin"%s}`, state{}, true},
			{"an editor", `{"email":"new@example.org","name":"New","role":"editor"%s}`, state{}, false}}},
		"PATCH " + usersRoute + "/{id}": {changes: []change{
			{"raised", `{"role":"admin"%s}`, state{"viewer", true, ""}, true},
			{"raised and renamed", `{"name":"N","role":"admin"%s}`, state{"editor", true, ""}, true},
			{"a disabled administrator enabled", `{"active":true%s}`, state{"admin", false, ""}, true},
			{"enabled and raised", `{"active":true,"role":"admin"%s}`, state{"viewer", false, ""}, true},
			{"raised while disabled", `{"role":"admin"%s}`, state{"viewer", false, ""}, false},
			{"to editor", `{"role":"editor"%s}`, state{"viewer", true, ""}, false},
			{"an administrator renamed", `{"name":"N"%s}`, state{"admin", true, ""}, false},
			{"an administrator lowered", `{"role":"viewer"%s}`, state{"admin", true, ""}, false},
			{"an administrator disabled", `{"active":false%s}`, state{"admin", true, ""}, false},
			{"an editor enabled", `{"active":true%s}`, state{"editor", false, ""}, false}}},
		"POST " + usersRoute + "/{id}/password": {changes: []change{
			{"an administrator's", `{%s}`, state{"admin", true, ""}, true},
			{"a disabled administrator's", `{%s}`, state{"admin", false, ""}, false},
			{"an editor's", `{%s}`, state{"editor", true, ""}, false}}},
		"POST " + usersRoute + "/{id}/boards/share": {why: none},
		"DELETE " + usersRoute + "/{id}/boards":     {why: none},
		"POST " + accountsPath:                      {why: "an account without a token can do nothing"},
		"PATCH " + accountsPath + "/{id}": {changes: []change{
			{"raised, with an administrator's token", `{"role":"admin"%s}`, state{"viewer", true, "admin"}, true},
			{"raised, with an editor's token", `{"role":"admin"%s}`, state{"editor", true, "editor"}, false},
			{"raised, without a token", `{"role":"admin"%s}`, state{"viewer", true, ""}, false},
			{"to editor, with an administrator's token", `{"role":"editor"%s}`, state{"viewer", true, "admin"}, false},
			{"enabled, with a live token that shouldn't be", `{"active":true%s}`, state{"admin", false, "admin"}, true},
			{"enabled, as it is in life", `{"active":true%s}`, state{"admin", false, ""}, false},
			{"disabled", `{"active":false%s}`, state{"admin", true, "admin"}, false}}},
		"POST " + accountsPath + "/{id}/tokens": {changes: []change{
			{"an administrator's", `{"name":"x","role":"admin"%s}`, state{"admin", true, ""}, true},
			{"a viewer's", `{"name":"x","role":"viewer"%s}`, state{"admin", true, ""}, true}}},
		"DELETE " + allTokens + "/{id}": {why: none},
		"POST " + myTokens: {changes: []change{
			{"an administrator's", `{"name":"x","role":"admin"%s}`, state{}, true},
			{"a viewer's", `{"name":"x","role":"viewer"%s}`, state{}, true}}},
		"DELETE " + myTokens + "/{id}": {why: none},
	}
	authClusters(t, func(e *authEnv) {
		for route := range registered(t, e.srv.Config.Handler) {
			method, path, _ := strings.Cut(route, " ")
			if x := table[route]; method != http.MethodGet && method != http.MethodHead && (strings.Contains(path, "/users") || strings.Contains(path, "/service-accounts") || strings.Contains(path, "tokens")) && len(x.changes) == 0 && x.why == "" {
				t.Errorf("%s isn't in the table: say which of its changes need the own password", route)
			}
		}
		e.turn(true)
		ada := e.signedIn(adaMail, adaPass)
		super := e.tdb.SuperURL
		n := 0
		for route, x := range table {
			method, pattern, _ := strings.Cut(route, " ")
			for _, c := range x.changes {
				n++
				storetest.Exec(t, super, "DELETE FROM user_passwords WHERE user_id IN (SELECT id FROM users WHERE email = 'new@example.org')")
				storetest.Exec(t, super, "DELETE FROM users WHERE email = 'new@example.org'")
				at := route + ", " + c.what
				path, target := pattern, uuid.New()
				if strings.Contains(pattern, "{id}") {
					path = strings.Replace(pattern, "{id}", target.String(), 1)
					kind := "service_account_id"
					if strings.HasPrefix(pattern, usersRoute) {
						kind = "user_id"
						storetest.Exec(t, super, "INSERT INTO users (org_id, id, email, display_name, role, active) VALUES ($1, $2, $3, 'Dora', $4, $5)", uuid.UUID(e.org), target, fmt.Sprintf("d%d@example.org", n), c.of.role, c.of.active)
						storetest.Exec(t, super, "INSERT INTO user_passwords (org_id, user_id, hash) SELECT org_id, $1, hash FROM user_passwords WHERE user_id = $2", target, e.vic.ID)
					} else {
						storetest.Exec(t, super, "INSERT INTO service_accounts (org_id, id, name, name_key, role, active) VALUES ($1, $2, $3, $3, $4, $5)", uuid.UUID(e.org), target, fmt.Sprint("acc", n), c.of.role, c.of.active)
					}
					if c.of.token != "" {
						storetest.Exec(t, super, "INSERT INTO api_tokens (org_id, id, secret_hash, "+kind+", name, role, last4, expires_at, created_by_kind) VALUES ($1, gen_random_uuid(), sha256($4::bytea), $2, 'x', $3, 'abcd', now() + interval '1 day', 'system')",
							uuid.UUID(e.org), target, c.of.token, target[:])
					}
				}
				etag := func() string {
					table := "users"
					if strings.HasPrefix(pattern, accountsPath) {
						table = "service_accounts"
					}
					return `"` + storetest.QueryString(t, super, "SELECT coalesce((SELECT etag FROM "+table+" WHERE id = $1), 1)::text", target) + `"`
				}
				try := func(jar map[string]string, password string) answer {
					body := c.body
					if password != "" {
						password = `,"password":"` + password + `"`
					}
					if body = fmt.Sprintf(body, password); strings.HasPrefix(body, "{,") {
						body = "{" + body[2:]
					}
					return e.send(jar, method, path, body, "If-Match", etag(), "X-Forwarded-For", fmt.Sprintf("198.51.100.%d", n)) // an address of its own, or the thief has to wait
				}
				before, events := storetest.QueryString(t, super, reachSQL), storetest.QueryInt(t, super, "SELECT count(*) FROM audit_events")
				a := try(thief(ada), "")
				if !c.asks {
					if a.status/100 != 2 {
						t.Errorf("%s: %d %s, want it made without a password", at, a.status, a.raw)
					}
					for _, x := range strings.Fields(storetest.QueryString(t, super, reachSQL)) {
						if !strings.Contains(before, x) {
							t.Errorf("%s: a stolen session has made an administrator: %s", at, x)
						}
					}
					continue
				}
				if !atField(a, "/password", "password.required") {
					t.Errorf("%s: %d %s, want it refused without a password", at, a.status, a.raw)
				}
				if a := try(thief(ada), vicPass); !atField(a, "/password", "password.wrong") {
					t.Errorf("%s: %d %s, want it refused with a wrong password", at, a.status, a.raw)
				}
				if got, now := storetest.QueryString(t, super, reachSQL), storetest.QueryInt(t, super, "SELECT count(*) FROM audit_events"); got != before || now != events {
					t.Errorf("%s: a refusal has written something: %d events, before %d; %s, before %s", at, now, events, got, before)
				}
				if a := try(ada, adaPass); a.status/100 != 2 {
					t.Errorf("%s: %d %s, want it made with the password", at, a.status, a.raw)
				}
			}
		}
	})
}

// A stolen session has the guesses of a stranger, and leaves the person theirs: on their own browser they go on, with signing in and with making tokens.
func TestStolenSessionGuesses(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		e.turn(true)
		ada := e.signedIn(adaMail, adaPass)
		stolen := thief(ada)
		from := []string{"X-Forwarded-For", "198.51.100.7"}
		ask := func(jar map[string]string, path, password string, kv ...string) answer {
			if path == usersRoute {
				return e.send(jar, "POST", path, `{"email":"thief@example.org","name":"T","role":"admin","password":"`+password+`"}`, kv...)
			}
			return e.send(jar, "POST", path, tokenBody("x", "admin", 30, password), kv...)
		}
		var last answer
		tries := 0
		for i := range 12 { // whichever route, and signing in: one count
			switch path := []string{myTokens, usersRoute, authPasswordPath}[i%3]; path {
			case authPasswordPath:
				last = e.send(nil, "POST", path, signInBody(adaMail, "wrong"), from...)
			default:
				last = ask(stolen, path, "wrong", from...)
			}
			if last.status == 429 {
				break
			}
			tries++
		}
		if tries != 5 || last.reason() != "sign_in.throttled" || last.header.Get("Retry-After") == "" {
			t.Errorf("%d guesses, then %d %s", tries, last.status, last.raw)
		}
		e.want("the right one now, from there", ask(stolen, myTokens, adaPass, from...), 429, "sign_in.throttled")
		if a := ask(ada, myTokens, adaPass, from...); a.status != 201 { // the same address, her browser
			t.Errorf("she makes a token: %d %s", a.status, a.raw)
		}
		e.want("she signs in", e.send(map[string]string{deviceCookie: ada[deviceCookie]}, "POST", authPasswordPath, signInBody(adaMail, adaPass), from...), 200, "")
		if !strings.Contains(e.log.String(), `"msg":"sign_in_refused","result":"failed","reason":"wrong","address":"198.51.100.7"`) {
			t.Error("the guesses aren't in the log")
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM users"); n != 2 {
			t.Errorf("%d users", n)
		}
		// What is wrong with the request is said before the password is looked at, so that no answer tells whether it was right.
		if a := ask(stolen, myTokens, adaPass, append(from, "X-Request-Id", "x")...); a.status != 429 {
			t.Errorf("still held back: %d", a.status)
		}
	})
}

// The password changed, or its owner disabled or signed out by a reset, between the check and the write: nothing is made (#60 §7).
func TestPasswordChangedMeanwhile(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		e.turn(true)
		sa := e.program("terraform", core.RoleAdmin, core.RoleViewer)
		for what, end := range map[string]string{
			"another password":     "UPDATE user_passwords SET version = version + 1 WHERE user_id = $1",
			"a temporary password": "UPDATE user_passwords SET temporary_until = now() + interval '1 day', version = version + 1 WHERE user_id = $1",
			"disabled":             "UPDATE users SET active = false WHERE id = $1",
		} {
			for path, body := range map[string]string{
				myTokens: tokenBody("x", "viewer", 30, adaPass), accountsPath + "/" + sa.owner.String() + "/tokens": tokenBody("x", "viewer", 30, adaPass),
				usersRoute: `{"email":"x@example.org","name":"X","role":"admin","password":"` + adaPass + `"}`,
			} {
				ada := e.signedIn(adaMail, adaPass)
				ctx, stop := context.WithTimeout(context.Background(), 30*time.Second)
				s := storetest.OpenSession(t, e.tdb.SuperURL)
				// The write waits for her row, long after the password was found right.
				if _, err := s.Rows("BEGIN"); err != nil {
					t.Fatal(err)
				}
				if _, err := s.Rows("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", e.ada.ID); err != nil {
					t.Fatal(err)
				}
				got := make(chan answer, 1)
				go func() { got <- e.send(ada, "POST", path, body) }()
				for storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") == 0 {
					if ctx.Err() != nil {
						t.Fatalf("%s, %s: nothing waits; %+v", what, path, <-got)
					}
					time.Sleep(10 * time.Millisecond)
				}
				if _, err := s.Rows(end, e.ada.ID); err != nil {
					t.Fatal(err)
				}
				if _, err := s.Rows("COMMIT"); err != nil {
					t.Fatal(err)
				}
				if a := <-got; a.status != 401 && a.status != 403 {
					t.Errorf("%s, %s: %d %s", what, path, a.status, a.raw)
				}
				stop()
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE user_passwords SET temporary_until = NULL")
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE users SET active = true")
				if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT (SELECT count(*) FROM api_tokens) || ' ' || (SELECT count(*) FROM users)"); got != "1 2" {
					t.Fatalf("%s, %s: something was made: %s", what, path, got)
				}
			}
		}
	})
}

// Programs that follow the feed have a number of their own for each token on a server, so that one token can't take all of its connections.
func TestTokenFeedPlaces(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		url := "ws" + strings.TrimPrefix(e.srv.URL, "http") + feedRoute
		k, other := e.program("bridge", core.RoleViewer, core.RoleViewer), e.program("other", core.RoleViewer, core.RoleViewer)
		var open []*feedtest.Conn
		defer func() {
			for _, c := range open {
				_ = c.Close()
			}
		}()
		dial := func(k aToken) error {
			c, err := feedtest.Dial(url, "", k.auth()...)
			if err == nil {
				open = append(open, c)
			}
			return err
		}
		for i := range 10 {
			if err := dial(k); err != nil {
				t.Fatalf("feed %d: %v", i+1, err)
			}
		}
		var refused *feedtest.ErrRefused
		if err := dial(k); !errors.As(err, &refused) || refused.Status != 429 {
			t.Errorf("the 11th: %v", err)
		}
		if a := e.send(nil, "GET", feedRoute, "", k.auth()...); a.status != 429 || a.reason() != "token.feeds" || a.header.Get("Retry-After") == "" {
			t.Errorf("the 11th: %d %s", a.status, a.raw)
		}
		if err := dial(other); err != nil {
			t.Errorf("another token: %v", err)
		}
		if a := e.send(nil, "GET", bootstrapPath, "", k.auth()...); a.status != 200 {
			t.Errorf("its requests: %d %s", a.status, a.raw)
		}
		_ = open[0].Close()
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			if err := dial(k); err == nil {
				break
			} else if time.Now().After(deadline) {
				t.Fatalf("after one has closed: %v", err)
			}
		}
		// A request that opens nothing keeps none.
		for range 30 {
			_ = e.send(nil, "GET", feedRoute, "", other.auth()...)
		}
		if err := dial(other); err != nil {
			t.Errorf("after 30 that opened nothing: %v", err)
		}
	})
}
