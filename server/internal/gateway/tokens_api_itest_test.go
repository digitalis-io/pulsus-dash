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
		e.want("an administrator's", e.send(ada, "POST", usersRoute+"/"+u.ID+"/password", `{"password":"`+adaPass+`"}`, "If-Match", `"`+u.ETag+`"`), 200, "")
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
		for q, n := range map[string]int{"": 1, "?name=Terraform": 1, "?name=tERRAFORM": 1, "?name=%20terraform": 1, "?name=terra": 0, "?name=": -1, "?name=%zz": -1, "?name=%00": -1, "?name=a%00b": -1, "?name=%ff": -1, "?name=x&name=y": -1, "?nam=x": -1, "?name=Terraform&x=": -1} {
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
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE resource_kind IN ('service_account', 'token') AND NOT diff ? 'name' AND action NOT LIKE '%.update'"); n != 0 {
			t.Errorf("%d events lack the name", n)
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

// What people, accounts and tokens are, as the database has it.
const accessSQL = `SELECT (SELECT string_agg(u.id || u.role || u.active || u.etag || u.display_name, ' ' ORDER BY u.id) FROM users u) || (SELECT string_agg(p.user_id || ' ' || p.version, ' ' ORDER BY p.user_id) FROM user_passwords p)
	|| coalesce((SELECT string_agg(a.id || a.role || a.active || a.etag, ' ' ORDER BY a.id) FROM service_accounts a), '') || coalesce((SELECT string_agg(t.id || coalesce(t.revoked_at::text, ''), ' ' ORDER BY t.id) FROM api_tokens t), '')
	|| (SELECT count(*) FROM audit_events)`

// itest:own-password (#60, ADR-0089): the own password is asked for whatever gives somebody else access or more of it, or takes an administrator's
// away. Every route that changes users, service accounts or tokens stands here, with each role and state before and after: a route that is
// missing fails the test. Asked means refused without the password, with nothing written, and made with it; free means made without.
func TestOwnPassword(t *testing.T) {
	const none = "none of this route's changes gives anybody access, or takes an administrator's away"
	free := map[string]string{
		"POST " + usersRoute + "/{id}/boards/share": none, "DELETE " + usersRoute + "/{id}/boards": none, "POST " + accountsPath: "an account without a token can do nothing",
		"DELETE " + allTokens + "/{id}": none, "DELETE " + myTokens + "/{id}": none}
	type state struct {
		role   string
		active bool
	}
	var states []state
	for _, r := range core.Roles {
		states = append(states, state{r, true}, state{r, false})
	}
	rank := func(r string) int { return slices.Index(core.Roles, r) }
	authClusters(t, func(e *authEnv) {
		e.turn(true)
		ada, super, n := e.signedIn(adaMail, adaPass), e.tdb.SuperURL, 0
		ran := map[string]bool{}
		send := func(jar map[string]string, route string, target uuid.UUID, body, password string) answer {
			method, path, _ := strings.Cut(route, " ")
			ran[route] = true
			table := "users"
			if strings.HasPrefix(path, accountsPath) {
				table = "service_accounts"
			}
			if password != "" {
				body = strings.Replace(strings.Replace(body, "}", `,"password":"`+password+`"}`, 1), "{,", "{", 1)
			}
			etag := storetest.QueryString(t, super, "SELECT coalesce((SELECT etag FROM "+table+" WHERE id = $1), 1)::text", target)
			return e.send(jar, method, strings.Replace(path, "{id}", target.String(), 1), body, "If-Match", `"`+etag+`"`, "X-Forwarded-For", fmt.Sprintf("198.51.%d.%d", n/250, n%250))
		}
		// check sends a change as a thief does, and then, if it was refused, as she does.
		check := func(what, route string, target uuid.UUID, body string, asks bool) {
			t.Helper()
			before := storetest.QueryString(t, super, accessSQL)
			a := send(thief(ada), route, target, body, "")
			if !asks {
				if a.status/100 != 2 {
					t.Errorf("%s, %s: %d %s, want it made without a password", route, what, a.status, a.raw)
				}
				return
			}
			if !atField(a, "/password", "password.required") {
				t.Errorf("%s, %s: %d %s, want it refused without a password", route, what, a.status, a.raw)
			}
			if !ran["wrong, "+route] {
				ran["wrong, "+route] = true
				if a := send(thief(ada), route, target, body, vicPass); !atField(a, "/password", "password.wrong") {
					t.Errorf("%s, %s: %d %s, want it refused with a wrong password", route, what, a.status, a.raw)
				}
			}
			if storetest.QueryString(t, super, accessSQL) != before {
				t.Errorf("%s, %s: a refusal has written something", route, what)
			}
			if a := send(ada, route, target, body, adaPass); a.status/100 != 2 {
				t.Errorf("%s, %s: %d %s, want it made with the password", route, what, a.status, a.raw)
			}
		}
		person := func(s state) uuid.UUID {
			n++
			id := uuid.New()
			storetest.Exec(t, super, "INSERT INTO users (org_id, id, email, display_name, role, active) VALUES ($1, $2, $3, 'Dora', $4, $5)", uuid.UUID(e.org), id, fmt.Sprintf("d%d@example.org", n), s.role, s.active)
			storetest.Exec(t, super, "INSERT INTO user_passwords (org_id, user_id, hash) SELECT org_id, $1, hash FROM user_passwords WHERE user_id = $2", id, e.vic.ID)
			return id
		}
		for _, role := range core.Roles {
			n++
			check(role, "POST "+usersRoute, uuid.Nil, fmt.Sprintf(`{"email":"new%d@example.org","name":"New","role":"%s"}`, n, role), true)
			check(role, "POST "+myTokens, uuid.Nil, `{"name":"x","role":"`+role+`"}`, true)
		}
		for _, was := range states {
			check(fmt.Sprint(was), "POST "+usersRoute+"/{id}/password", person(was), "{}", true)
			for _, now := range states {
				asks := rank(now.role) > rank(was.role) || now.active && !was.active || was.role == core.RoleAdmin && (now.role != core.RoleAdmin || was.active && !now.active)
				check(fmt.Sprint(was, " to ", now), "PATCH "+usersRoute+"/{id}", person(was), fmt.Sprintf(`{"name":"Dora L.","role":"%s","active":%v}`, now.role, now.active), asks)
			}
		}
		account := func(s state, token string) uuid.UUID {
			n++
			id := uuid.New()
			storetest.Exec(t, super, "DELETE FROM api_tokens WHERE service_account_id IS NOT NULL") // or there are more than fit
			storetest.Exec(t, super, "DELETE FROM service_accounts")
			storetest.Exec(t, super, "INSERT INTO service_accounts (org_id, id, name, name_key, role, active) VALUES ($1, $2, $3, $3, $4, $5)", uuid.UUID(e.org), id, fmt.Sprint("acc", n), s.role, s.active)
			if token != "" {
				storetest.Exec(t, super, `INSERT INTO api_tokens (org_id, id, secret_hash, service_account_id, name, role, last4, expires_at, created_by_kind)
					VALUES ($1, gen_random_uuid(), sha256($4::bytea), $2, 'x', $3, 'abcd', now() + interval '1 day', 'system')`, uuid.UUID(e.org), id, token, id[:])
			}
			return id
		}
		for _, was := range states {
			for _, token := range append([]string{""}, core.Roles...) {
				may := func(s state) int { // what its token may do
					if token == "" || !s.active {
						return -1
					}
					return min(rank(token), rank(s.role))
				}
				for _, now := range states {
					check(fmt.Sprintf("%v to %v, a live token %q", was, now, token), "PATCH "+accountsPath+"/{id}", account(was, token), fmt.Sprintf(`{"role":"%s","active":%v}`, now.role, now.active), may(now) > may(was))
				}
			}
			if was.active {
				check(fmt.Sprint(was), "POST "+accountsPath+"/{id}/tokens", account(was, ""), `{"name":"x","role":"viewer"}`, true)
			}
		}
		for route := range registered(t, e.srv.Config.Handler) {
			method, path, _ := strings.Cut(route, " ")
			if method != http.MethodGet && method != http.MethodHead && (strings.Contains(path, "/users") || strings.Contains(path, "/service-accounts") || strings.Contains(path, "tokens")) && !ran[route] && free[route] == "" {
				t.Errorf("%s isn't here: say which of its changes need the own password", route)
			}
		}
	})
}

// The two ways round the rule by the repair (#923's review): somebody with a stolen session takes an administrator's access away, gets a password for
// them, and waits until it is given back. Neither gets past the first step now, nor past the second one alone.
func TestStolenSessionWaitsForRepair(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		e.turn(true)
		ada := e.signedIn(adaMail, adaPass)
		stolen := thief(ada)
		for i, away := range []string{`{"active":false}`, `{"role":"editor"}`} {
			mail := fmt.Sprintf("bob%d@example.org", i)
			bobs := e.invited(ada, mail, "admin", adaPass)
			bob := e.signedIn(mail, bobs)
			id := readAs[struct{ Principal struct{ ID uuid.UUID } }](t, e.send(bob, "GET", bootstrapPath, "")).Principal.ID
			change := func(jar map[string]string, method, rest, body string) answer {
				return e.send(jar, method, usersRoute+"/"+id.String()+rest, body, "If-Match", `"`+e.userAsSeen(ada, id).ETag+`"`)
			}
			if a := change(stolen, "PATCH", "", away); !atField(a, "/password", "password.required") {
				t.Errorf("%s by a stolen session: %d %s", away, a.status, a.raw)
			}
			e.want("Bob goes on", e.send(bob, "GET", usersRoute, ""), 200, "")
			// Had Ada done it herself: the thief gets no password for him either.
			withPassword := strings.Replace(away, "}", `,"password":"`+adaPass+`"}`, 1)
			e.want("Ada does it", change(ada, "PATCH", "", withPassword), 200, "")
			a := change(stolen, "POST", "/password", "")
			if !atField(a, "/password", "password.required") {
				t.Errorf("a new password for him, after %s: %d %s", away, a.status, a.raw)
			}
			chosen := func() { // the thief goes on as far as it leads
				if a.status == 200 {
					in, _ := json.Marshal(map[string]string{"email": mail, "password": readAs[temporaryPasswordJSON](t, a).TemporaryPassword, "new_password": "the thief's own words"}) // #nosec G101 -- a password of a throwaway database
					e.send(nil, "POST", authPasswordPath, string(in))
				}
			}
			chosen()
			back := `{"active":true,"role":"admin","password":"` + adaPass + `"}`
			e.want("the repair", change(ada, "PATCH", "", back), 200, "")
			chosen()
			if a := e.send(nil, "POST", authPasswordPath, signInBody(mail, "the thief's own words")); a.status == 200 {
				t.Errorf("after the repair of %s the thief is an administrator", away)
			}
		}
	})
}

// What an administrator reads of a new password that somebody else gave, before they give access back (#923's review).
func TestPasswordResetIsTold(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		e.turn(true)
		ada := e.signedIn(adaMail, adaPass)
		type told struct {
			PasswordResetAt *time.Time
			ResetWhileAway  bool
			ResetByYou      bool
		}
		see := func() told {
			t.Helper()
			for _, u := range readAs[struct {
				Items []struct {
					told
					ID string
				}
			}](t, e.send(ada, "GET", usersRoute, "")).Items {
				if u.ID == e.vic.ID.String() {
					return u.told
				}
			}
			t.Fatal("no Vic")
			return told{}
		}
		change := func(method, rest, body string) {
			t.Helper()
			e.want(method+rest+" "+body, e.send(ada, method, usersRoute+"/"+e.vic.ID.String()+rest, strings.Replace(body, "}", `,"password":"`+adaPass+`"}`, 1), "If-Match", `"`+e.userAsSeen(ada, e.vic.ID).ETag+`"`), 200, "")
		}
		reset := func() { // the first member of the body has no comma before it
			t.Helper()
			e.want("a reset", e.send(ada, "POST", usersRoute+"/"+e.vic.ID.String()+"/password", `{"password":"`+adaPass+`"}`, "If-Match", `"`+e.userAsSeen(ada, e.vic.ID).ETag+`"`), 200, "")
		}
		want := func(what string, reset, away bool) {
			t.Helper()
			if got := see(); (got.PasswordResetAt != nil) != reset || got.ResetWhileAway != away || got.ResetByYou != reset || reset && time.Since(*got.PasswordResetAt) > time.Minute {
				t.Errorf("%s: %+v, want a reset %v, while away %v", what, got, reset, away)
			}
		}
		want("at first", false, false)
		change("PATCH", "", `{"active":false}`)
		want("disabled", false, false)
		reset()
		want("reset while disabled", true, true)
		change("PATCH", "", `{"active":true}`)
		want("enabled", true, false)
		change("PATCH", "", `{"active":false}`)
		want("disabled again, after the reset", true, false)
		change("PATCH", "", `{"active":true,"role":"admin"}`)
		change("PATCH", "", `{"role":"editor"}`)
		want("no administrator any more", true, false)
		reset()
		want("reset since", true, true)
		change("PATCH", "", `{"name":"Vic"}`)
		change("PATCH", "", `{"role":"viewer"}`)
		want("other changes since", true, true)
		change("PATCH", "", `{"active":false}`)
		want("disabled since", true, true)
		change("PATCH", "", `{"active":true,"role":"admin"}`)
		want("an administrator again", true, false)
		// By a command, which is nobody who asks.
		if _, err := e.svc.ResetPassword(context.Background(), asSystem, e.vic, ""); err != nil {
			t.Fatal(err)
		}
		if got := see(); got.PasswordResetAt == nil || got.ResetByYou {
			t.Errorf("by a command: %+v", got)
		}
		// The log no longer has the end of an administrator's time: then only the time of the reset is known.
		change("PATCH", "", `{"role":"editor"}`)
		reset()
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM audit_events WHERE action = 'user.update'")
		want("the log cut off", true, false)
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
		if tries != 3 || last.reason() != "sign_in.throttled" || last.header.Get("Retry-After") != "900" {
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
