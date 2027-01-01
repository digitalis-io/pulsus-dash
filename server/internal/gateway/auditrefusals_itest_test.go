//go:build itest

package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// refusals is what the stored entries of refused attempts say: how often, by action, reason and what it was tried with.
func (e *rolesEnv) refusals() map[string]int {
	e.t.Helper()
	if err := e.gather.Write(context.Background()); err != nil {
		e.t.Fatal(err)
	}
	out := map[string]int{}
	for _, x := range storetest.AuditEntries(e.t, e.tdb.SuperURL, e.org) {
		if !strings.HasSuffix(x.Action, ".refused") {
			continue
		}
		var v struct{ Reasons map[string]int }
		if err := json.Unmarshal(x.Diff, &v); err != nil {
			e.t.Fatal(err)
		}
		for why, n := range v.Reasons {
			out[x.Action+" "+why+" "+x.ResourceID] += n
		}
	}
	return out
}

// itest:audit-refusals-no-lock (T06-023, T11-017): refused attempts never wait for the audit log: who has no right to anything can't hold up those who do, nor they
// them.
func TestRefusalsTakeNoLock(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		db, err := store.Open(context.Background(), e.tdb.AppURL, 2)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		held, free, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
		go func() {
			done <- db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				err := tx.LockAudit(ctx)
				close(held)
				<-free
				return err
			})
		}()
		<-held
		began := time.Now()
		for i := range 2000 {
			code, want := 0, 403
			switch i % 4 {
			case 0:
				code, want = e.call("", "POST", authPasswordPath, strings.NewReader(signInBody(vicMail, "wrong "+vicPass))).Code, 401
				if code == 429 {
					want = 429
				}
			case 1:
				code, want = e.ask("GET", "/api/dash/v1/boards", nil, "Authorization", "Bearer "+fmt.Sprint("somebody", i)).Code, 401
			default:
				code = e.call(core.RoleViewer, "POST", "/api/dash/v1/boards", strings.NewReader("{}")).Code
			}
			if code != want {
				t.Fatalf("refusal %d: %d, want %d", i, code, want)
			}
		}
		if took := time.Since(began); took > time.Minute {
			t.Errorf("2,000 refusals took %v", took)
		}
		close(free)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		got, vic, sum := e.refusals(), e.vic.ID.String(), 0
		for k, n := range got {
			sum += n
			if strings.HasPrefix(k, "sign_in.refused") && !strings.HasSuffix(k, vic) {
				t.Errorf("%q: %d", k, n)
			}
		}
		if got["access.refused board.write "+e.org.String()] != 1000 || got["sign_in.refused failed "+vic]+got["sign_in.refused throttled "+vic] != 500 || sum != 2000 {
			t.Errorf("counted: %v", got)
		}
	})
}

// itest:audit-refused-nobody (ENT-017, T11-017): what was typed or sent is in no entry, answer or log; whoever is known has their id. Administrators read these entries as
// all others, with the filters.
func TestRefusedSignInNamesNobody(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		e.log.Reset()
		const mail, password = "mallory.nobody@example.net", "hunter2 hunter2 hunter2"
		gone := e.program("gone", core.RoleAdmin, core.RoleAdmin)
		if _, err := e.svc.RevokeToken(context.Background(), asSystem, gone.id, ""); err != nil {
			t.Fatal(err)
		}
		secrets := []string{mail, "mallory", password, gone.text}
		for range 3 {
			e.call("", "POST", authPasswordPath, strings.NewReader(signInBody(mail, password)))
			e.call("", "POST", authPasswordPath, strings.NewReader(signInBody("  VIC@example.org ", password)))
			e.ask("GET", "/api/dash/v1/boards", nil, gone.auth()...)
		}
		typed := "pulsus_sa_" + strings.Repeat("Zk3", 17)[:49]
		secrets = append(secrets, "Zk3Zk3")
		for _, kv := range [][]string{{"Authorization", "Bearer " + typed}, {"Authorization", "Bearer some opaque Zk3Zk3"}} {
			if w := e.ask("GET", "/api/dash/v1/boards", nil, kv...); w.Code != 401 {
				t.Errorf("%v: %d", kv, w.Code)
			}
		}
		e.must(core.RoleAdmin, "POST", authChangePath, `{"current":"`+password+`","new":"`+vicPass+`"}`, 400)
		w := e.call(core.RoleAdmin, "POST", usersRoute, strings.NewReader(`{"email":"x@example.org","name":"X","role":"viewer","password":"`+password+`"}`))
		if w.Code != 400 {
			t.Errorf("a wrong own password: %d %s", w.Code, w.Body)
		}
		viewer := e.program("ci", core.RoleViewer, core.RoleViewer)
		e.ask("POST", "/api/dash/v1/boards", strings.NewReader("{}"), viewer.auth()...)
		e.ask("GET", usersRoute, nil, viewer.auth()...) // closed to every token

		got := e.refusals()
		for k, n := range map[string]int{"sign_in.refused failed ": 3, "sign_in.refused failed " + e.vic.ID.String(): 3, "sign_in.refused failed " + e.ada.ID.String(): 2,
			"token.refused token.revoked " + gone.id.String(): 3, "access.refused board.write " + e.org.String(): 1, "access.refused token.not_allowed " + e.org.String(): 1} {
			if got[k] != n {
				t.Errorf("%q: %d, want %d of %v", k, got[k], n, got)
			}
		}
		// Who reads them, and how.
		admin := e.program("reader", core.RoleAdmin, core.RoleAdmin)
		if w := e.call(core.RoleEditor, "GET", "/api/dash/v1/audit?change=access", nil); w.Code != 403 {
			t.Errorf("an editor reads them: %d", w.Code)
		}
		all, text := e.audit(admin, "")
		names := map[string]string{}
		for _, x := range all {
			if !strings.HasSuffix(x.Action, ".refused") {
				continue
			}
			exists := "-"
			if x.Resource.Exists != nil {
				exists = fmt.Sprint(*x.Resource.Exists)
			}
			name := ""
			if x.Resource.Name != nil {
				name = *x.Resource.Name
			}
			names[x.Action+" "+x.Resource.Id] = fmt.Sprint(x.Actor.Kind, " ", x.Actor.Name, ", ", name, " ", exists)
			if x.Values == nil || !x.HasDiff || x.Withheld || x.Change != "access" {
				t.Errorf("%+v", x)
			}
		}
		for k, want := range map[string]string{"sign_in.refused ": "nobody Unknown,  -", "sign_in.refused " + e.vic.ID.String(): "nobody Unknown, Vic Marsh true",
			"token.refused " + gone.id.String(): "nobody Unknown, production true", "access.refused " + e.org.String(): "service_account ci,  true"} {
			if names[k] != want {
				t.Errorf("%q: %q, want %q", k, names[k], want)
			}
		}
		for filter, n := range map[string]int{"kind=user&change=access&resource=user:" + e.vic.ID.String(): 2, "actor=" + viewer.owner.String(): 1, "token=" + viewer.id.String(): 1} {
			if l, _ := e.audit(admin, filter); len(l) != n {
				t.Errorf("%s: %d entries, want %d", filter, len(l), n)
			}
		}
		for _, s := range secrets {
			if strings.Contains(strings.ToLower(text+e.log.String()), strings.ToLower(s)) {
				t.Errorf("%q is in an answer or the log", s)
			}
			if n := storetest.QueryString(t, e.tdb.SuperURL, "SELECT count(*)::text FROM audit_events e WHERE position(lower($1) in lower(to_jsonb(e)::text)) > 0", s); n != "0" {
				t.Errorf("%q is in %s entries", s, n)
			}
		}
		if !strings.Contains(e.log.String(), `"msg":"sign_in_refused"`) || !strings.Contains(e.log.String(), `"msg":"token_refused"`) {
			t.Error("the log doesn't say any more what was refused")
		}
	})
}
