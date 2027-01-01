//go:build itest

package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func auditSpec(title string) string {
	return fmt.Sprintf(`{"title":%q,"panels":[],"sections":[]}`, title)
}

func auditBoard(folder, title string) string {
	return fmt.Sprintf(`{"folder":%q,"spec":%s}`, folder, auditSpec(title))
}

// may sends a request with a token, which must succeed, and returns the answer.
func (e *rolesEnv) may(k aToken, method, path, body string, kv ...string) string {
	e.t.Helper()
	w := e.ask(method, "/api/dash/v1"+path, strings.NewReader(body), append(k.auth(), kv...)...)
	if w.Code >= 300 {
		e.t.Fatalf("%s %s %s: %d %s", method, path, body, w.Code, w.Body)
	}
	return w.Body.String()
}

// audit is every entry that a filter leaves, page after page, newest first, as it is answered by itself; text is all that was answered.
func (e *rolesEnv) audit(k aToken, filter string) (out []api.AuditEntry, text string) {
	e.t.Helper()
	before := ""
	for {
		page := e.may(k, "GET", "/audit?limit=7&"+filter+before, "")
		text += page
		var l api.AuditList
		if err := json.Unmarshal([]byte(page), &l); err != nil {
			e.t.Fatal(err)
		}
		for _, i := range l.Items {
			one := e.may(k, "GET", "/audit/"+i.Id, "")
			text += one
			var x api.AuditEntry
			if err := json.Unmarshal([]byte(one), &x); err != nil {
				e.t.Fatal(err)
			}
			if i.Diff != nil || (x.Diff != nil) != i.HasDiff {
				e.t.Errorf("%s: a diff in the list, or none in the entry: %s", i.Action, one)
			}
			diff := x.Diff
			if x.Diff = nil; !reflect.DeepEqual(x, i) {
				e.t.Errorf("the list has\n%+v\nthe entry\n%+v", i, x)
			}
			x.Diff = diff
			out = append(out, x)
		}
		if !l.More {
			return out, text
		}
		before = "&before=" + l.Items[len(l.Items)-1].Id
	}
}

// auditSaid is an entry in short: what, the name now, and what there is about it.
func auditSaid(x api.AuditEntry) string {
	s := x.Action
	if x.Resource.Name != nil {
		s += " " + *x.Resource.Name
	}
	for word, is := range map[string]bool{" gone": !*x.Resource.Exists, " withheld": x.Withheld} {
		if is && (word != " gone" || !x.Withheld) {
			s += word
		}
	}
	return s
}

// itest:audit-administrators (T06-023): administrators alone read the log, and their tokens and those of an account with that role.
func TestAuditOnlyAdministrators(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		admin := e.program("reader", core.RoleAdmin, core.RoleAdmin)
		entries, _ := e.audit(admin, "")
		for _, path := range []string{"/api/dash/v1/audit", "/api/dash/v1/audit/" + entries[0].Id} {
			for _, role := range append([]string{""}, core.Roles...) {
				want, token := 403, "a program of a viewer's role"
				switch role {
				case "":
					want = 401
				case core.RoleAdmin:
					want, token = 200, ""
				}
				w := e.call(role, "GET", path, nil)
				if w.Code != want || want == 403 && !strings.Contains(w.Body.String(), `"reason":"audit.read","request_access":{"role":"admin"}`) {
					t.Errorf("%q, %s: %d %s", role, path, w.Code, w.Body)
				}
				if role != "" && token != "" {
					if w := e.ask("GET", path, nil, e.program(path[len(path)-3:]+role, core.RoleAdmin, role).auth()...); w.Code != 403 {
						t.Errorf("a token of the role %s, %s: %d", role, path, w.Code)
					}
				}
			}
		}
		// How long the log is kept no token changes, whatever its role; a person who is administrator does.
		const keep = "/api/dash/v1/retention/audit"
		if w := e.ask("PUT", keep, strings.NewReader(`{"class":84}`), admin.auth()...); w.Code != 403 || !strings.Contains(w.Body.String(), "token.not_allowed") {
			t.Errorf("a token changes how long the log is kept: %d %s", w.Code, w.Body)
		}
		if w := e.ask("PUT", "/api/dash/v1/retention/alert_history", strings.NewReader(`{"class":25}`), admin.auth()...); w.Code != 200 {
			t.Errorf("a token changes the alert history: %d %s", w.Code, w.Body)
		}
		if w := e.call(core.RoleEditor, "PUT", keep, strings.NewReader(`{"class":84}`)); w.Code != 403 {
			t.Errorf("an editor changes how long the log is kept: %d", w.Code)
		}
		e.must(core.RoleAdmin, "PUT", keep, `{"class":84}`, 200)
		if l, _ := e.audit(admin, "kind=retention_policy&resource=retention_policy:audit"); len(l) != 1 || l[0].Actor.Name != e.ada.Name || string(*l[0].Values) != `{"from":13,"to":84}` {
			t.Errorf("the change in the log: %+v", l)
		}
		for _, id := range []string{"1", "x", "-1", uuid.NewString()} {
			if w := e.ask("GET", "/api/dash/v1/audit/"+id, nil, admin.auth()...); w.Code != 404 {
				t.Errorf("entry %s: %d %s", id, w.Code, w.Body)
			}
		}
	})
}

// itest:audit-personal (T11-031, ENT-018): what isn't in Shared now has no title or text in the log, of any time, for anybody, also its owner; nor has what was deleted in a
// Personal area that became shared when its owner left, also for her when she is back. That it was changed, and by whom, is there.
func TestAuditPersonalStaysPrivate(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		person := func(name string) (core.User, aToken) {
			t.Helper()
			u, err := e.svc.AddUser(context.Background(), asSystem, auth.NewUser{Email: strings.ToLower(name) + "@example.org", Name: name, Role: core.RoleAdmin, Password: vicPass}, "")
			if err != nil {
				t.Fatal(err)
			}
			return u, e.own(u, core.RoleAdmin)
		}
		ada := e.own(e.ada, core.RoleAdmin)
		_, adi := person("Adi")
		lee, leeToken := person("Lee")
		n := 0
		mark := func() string { n++; return fmt.Sprintf("Mark %d", n) }
		board := func(k aToken, folder, title string) string {
			var b struct{ UID string }
			if err := json.Unmarshal([]byte(e.may(k, "POST", "/boards", auditBoard(folder, title))), &b); err != nil {
				t.Fatal(err)
			}
			return b.UID
		}
		save := func(k aToken, uid, title, etag string) {
			e.may(k, "PUT", "/boards/"+uid, `{"spec":`+auditSpec(title)+`}`, "If-Match", `"`+etag+`"`)
		}
		const toShared, toPersonal = `{"folder":"root","shares":1}`, `{"folder":"personal","confirm":true}`
		folder := func(k aToken, uid, title, parent string) {
			e.may(k, "POST", "/folders", fmt.Sprintf(`{"uid":%q,"title":%q,"parent":%q}`, uid, title, parent))
		}
		query := func(body string) { // the next change of the query, whatever its ETag
			etag := storetest.QueryString(t, e.tdb.SuperURL, "SELECT etag::text FROM saved_queries WHERE uid = 'q'")
			e.may(ada, "PATCH", "/saved-queries/q", body, "If-Match", `"`+etag+`"`)
		}
		// Made in Personal, shared, changed there, and taken back.
		b := board(ada, "personal", mark())
		save(ada, b, mark(), "1")
		e.may(ada, "PUT", "/boards/"+b+"/folder", toShared)
		save(ada, b, mark(), "2")
		e.may(ada, "PUT", "/boards/"+b+"/folder", toPersonal)
		folder(ada, "f", mark(), "personal")
		e.may(ada, "PATCH", "/folders/f", `{"parent":"root","shares":0}`)
		e.may(ada, "PATCH", "/folders/f", fmt.Sprintf(`{"title":%q}`, mark()))
		e.may(ada, "PATCH", "/folders/f", `{"parent":"personal","confirm":true}`)
		e.may(ada, "POST", "/saved-queries", fmt.Sprintf(`{"uid":"q","title":%q,"area":"personal","spec":{"lang":"promql","queries":[{"ref":"A","text":%q}]}}`, mark(), mark()))
		query(`{"area":"shared"}`)
		query(fmt.Sprintf(`{"title":%q}`, mark()))
		query(`{"area":"personal"}`)
		// Made in Shared, then taken.
		e.may(ada, "PUT", "/boards/"+board(ada, "root", mark())+"/folder", toPersonal)
		folder(ada, "g", mark(), "root")
		e.may(ada, "PATCH", "/folders/g", `{"parent":"personal","confirm":true}`)
		// Deleted in the Personal area of somebody who leaves.
		dead := board(leeToken, "personal", mark())
		e.may(leeToken, "DELETE", "/boards/"+dead, "", "If-Match", `"1"`)
		folder(leeToken, "h", mark(), "personal")
		e.may(leeToken, "DELETE", "/folders/h", "")
		board(leeToken, "personal", "Left to all")
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE users SET active = false WHERE id = $1", lee.ID)
		e.must(core.RoleAdmin, "POST", "/api/dash/v1/users/"+lee.ID.String()+"/boards/share", "", 200, "If-Match", `"1"`)
		if got := storetest.QueryInt(t, e.tdb.SuperURL, `SELECT (SELECT count(*) FROM boards b JOIN folders f ON f.id = b.folder_id WHERE b.uid = $1 AND f.owner_id IS NULL) + (SELECT count(*) FROM folders WHERE uid = 'h' AND owner_id IS NULL)`, dead); got != 2 {
			t.Fatalf("%d of the two deleted ones came along into Shared", got)
		}
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE users SET active = true WHERE id = $1", lee.ID)
		// To compare with: deleted in Shared, where everybody saw it.
		open := board(ada, "root", "Seen by all")
		e.may(ada, "DELETE", "/boards/"+open, "", "If-Match", `"1"`)
		folder(ada, "o", "Seen folder", "root")
		e.may(ada, "DELETE", "/folders/o", "")

		entries, text := e.audit(ada, "")
		withheld, names := 0, map[string]bool{}
		for _, x := range entries {
			if x.Withheld {
				withheld++
				if x.Resource.Name != nil || *x.Resource.Exists || x.Facts != nil || x.Values != nil || x.Diff != nil || x.HasDiff || x.Actor.Name == "" {
					t.Errorf("withheld, and yet: %+v", x)
				}
			} else {
				names[auditSaid(x)] = true
			}
		}
		if strings.Contains(text, "Mark") || withheld != 21 {
			t.Errorf("%d entries withheld, want 21; %d times a title or text", withheld, strings.Count(text, "Mark"))
		}
		for _, s := range []string{"board.create Left to all", "board.create Seen by all gone", "board.delete Seen by all gone", "folder.delete Seen folder gone"} {
			if !names[s] {
				t.Errorf("not there: %s, in %v", s, names)
			}
		}
		for who, k := range map[string]aToken{"another administrator": adi, "who deleted it": e.own(lee, core.RoleAdmin), "a program": e.program("p", core.RoleAdmin, core.RoleAdmin)} {
			// The tokens made meanwhile have entries of their own: compared from the newest one that ada saw.
			if _, got := e.audit(k, fmt.Sprintf("to=%d", entries[0].At.UnixMilli())); got != second(e.audit(ada, fmt.Sprintf("to=%d", entries[0].At.UnixMilli()))) {
				t.Errorf("%s is told something else", who)
			}
		}
	})
}

func second[A, B any](_ A, b B) B { return b }

// itest:audit-reused-uid (T11-017): entries of a thing that gave its uid up never have the name of the one that has it now, whether they say a subject or not.
func TestAuditReusedUid(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		ada := e.own(e.ada, core.RoleAdmin)
		for _, title := range []string{"Old", "New"} {
			e.may(ada, "POST", "/boards", `{"uid":"x","folder":"root","spec":`+auditSpec(title)+`}`)
			e.may(ada, "POST", "/folders", `{"uid":"x","title":"`+title+`","parent":"root"}`)
			e.may(ada, "POST", "/saved-queries", `{"uid":"x","title":"`+title+`","area":"shared","spec":{"lang":"promql","queries":[{"ref":"A","text":"up"}]}}`)
			if title == "Old" {
				e.may(ada, "DELETE", "/boards/x", "", "If-Match", `"1"`)
				e.may(ada, "DELETE", "/folders/x", "")
				etag := storetest.QueryString(t, e.tdb.SuperURL, "SELECT etag::text FROM saved_queries WHERE uid = 'x'")
				e.may(ada, "DELETE", "/saved-queries/x", "", "If-Match", `"`+etag+`"`)
			}
		}
		// Contact points have no service here: the entries of two, as theirs are.
		old, now := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at, deleted_at)
			SELECT $1, v.id, v.uid, v.name, '[]', '{}', 1, now(), now(), v.gone FROM (VALUES ($2::uuid, 'y', 'Old', now()), ($3::uuid, 'x', 'New', NULL)) AS v (id, uid, name, gone)`, uuid.UUID(e.org), old, now)
		for i, x := range []struct {
			action string
			id     uuid.UUID
		}{{"create", old}, {"delete", old}, {"uid.free", old}, {"create", now}} {
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, resource_kind, resource_id, subject_id, hash)
				SELECT $1, 13, clock_timestamp() + ($2::int - 2) * interval '1 second', gen_random_uuid(), 'local', 'contact_point.' || $3, 'contact_point', 'x', $4, sha256('x')`, uuid.UUID(e.org), i, x.action, x.id)
		}
		check := func(when string, want map[string]string) {
			t.Helper()
			for kind, w := range want {
				entries, _ := e.audit(ada, "kind="+kind)
				got := make([]string, len(entries))
				for i, x := range entries {
					got[i] = strings.TrimPrefix(auditSaid(x), kind+".")
				}
				if s := strings.Join(got, ", "); s != w {
					t.Errorf("%s, %s:\n%s\nwant\n%s", when, kind, s, w)
				}
				of, _ := e.audit(ada, "resource="+url.QueryEscape(kind+":x"))
				if len(of) != 1 || auditSaid(of[0]) != kind+".create New" {
					t.Errorf("%s, by the uid of the %s: %d entries", when, kind, len(of))
				}
				if s := entries[len(entries)-1].Resource.Subject; s != nil {
					if of, _ := e.audit(ada, "subject="+s.String()); len(of) != len(entries)-1 {
						t.Errorf("%s, by the id of the old %s: %d entries", when, kind, len(of))
					}
				}
			}
		}
		const named, hidden = "create New, uid.free Old gone, delete Old gone, create Old gone", "create New, uid.free withheld, delete withheld, create withheld"
		check("with subjects", map[string]string{"board": named, "folder": named, "contact_point": named, "saved_query": "create New, delete withheld, create withheld"})
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE audit_events SET subject_id = NULL")
		check("without", map[string]string{"board": hidden, "folder": hidden, "contact_point": "create New, uid.free gone, delete gone, create gone", "saved_query": "create New, delete withheld, create withheld"})
	})
}

// itest:audit-answers (ENT-018, ADR-0104): a save has the facts of the board's history, none after a version in private; the values of a sentence; names of tokens; addresses masked in an entry
// from before they were; and nowhere a password or a token.
func TestAuditAnswers(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		ada := e.own(e.ada, core.RoleAdmin)
		var b struct{ UID string }
		if err := json.Unmarshal([]byte(e.may(ada, "POST", "/boards", auditBoard("personal", "One"))), &b); err != nil {
			t.Fatal(err)
		}
		e.may(ada, "PUT", "/boards/"+b.UID+"/folder", `{"folder":"root","shares":1}`)
		for i, title := range []string{"Two", "Three"} {
			e.may(ada, "PUT", "/boards/"+b.UID, `{"spec":`+auditSpec(title)+`}`, "If-Match", fmt.Sprintf(`"%d"`, i+1))
		}
		var history struct {
			Items []struct{ Changes json.RawMessage }
		}
		if err := json.Unmarshal([]byte(e.may(ada, "GET", "/boards/"+b.UID+"/versions", "")), &history); err != nil {
			t.Fatal(err)
		}
		saves, _ := e.audit(ada, "resource=board:"+b.UID)
		if len(saves) != 4 || saves[0].Facts == nil || string(*saves[0].Facts) != string(history.Items[0].Changes) || !strings.Contains(string(*saves[0].Facts), "Three") || *saves[0].Version != 3 {
			t.Errorf("the last save: %+v, want the facts %s", saves[0], history.Items[0].Changes)
		}
		if saves[1].Facts != nil || saves[1].Diff == nil || saves[3].Diff != nil {
			t.Errorf("the save after a version in private: %+v; the create in private: %+v", saves[1], saves[3])
		}
		if k := saves[0].Token; k == nil || k.Id != ada.id || k.Name == nil || *k.Name != "laptop" || saves[0].Actor.Name != "Ada Okafor" {
			t.Errorf("by: %+v", saves[0])
		}
		e.must(core.RoleAdmin, "PATCH", "/api/dash/v1/users/"+e.vic.ID.String(), `{"role":"editor","name":"Vic M","password":"`+adaPass+`"}`, 200, "If-Match", `"1"`)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, resource_kind, resource_id, diff, hash) SELECT $1, 13, clock_timestamp(), gen_random_uuid(), 'local', 'contact_point.update', 'contact_point', 'gone',
			'[{"op": "replace", "path": "/integrations/0/settings/to/0", "value": "root@mailhost"}]', sha256('x')`, uuid.UUID(e.org))
		entries, text := e.audit(ada, "")
		if d := entries[0].Diff; d == nil || !strings.Contains(string(*d), "[redacted-email]") || entries[0].Withheld {
			t.Errorf("an entry from before the mask: %+v", entries[0])
		}
		if v := entries[1]; v.Action != "user.update" || v.Values == nil || string(*v.Values) != `{"name":true,"role":["viewer","editor"]}` || *v.Resource.Name != "Vic M" {
			t.Errorf("a user's role: %+v", v)
		}
		if u := entries[1].Resource.Exists; u == nil || !*u {
			t.Errorf("a user that is there: %+v", entries[1].Resource)
		}
		// Of what isn't looked up it isn't said whether it is there.
		for _, kind := range []string{"annotation", "secret", "data_key", "alert_instance"} {
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, resource_kind, resource_id, hash) SELECT $1, 13, clock_timestamp(), gen_random_uuid(), 'local', 'test.x', $2, 'x', sha256('x')`, uuid.UUID(e.org), kind)
			if x := e.may(ada, "GET", "/audit?limit=1", ""); !strings.Contains(x, `"resource":{"id":"x","kind":"`+kind+`"}`) {
				t.Errorf("%s: %s", kind, x)
			}
		}
		// The facts of the versions asked for alone.
		other := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM boards WHERE uid = $1", b.UID))
		if err := json.Unmarshal([]byte(e.may(ada, "POST", "/boards", auditBoard("root", "1"))), &b); err != nil {
			t.Fatal(err)
		}
		for i := range 2 {
			e.may(ada, "PUT", "/boards/"+b.UID, `{"spec":`+auditSpec(fmt.Sprint(i+2))+`}`, "If-Match", fmt.Sprintf(`"%d"`, i+1))
		}
		id := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM boards WHERE uid = $1", b.UID))
		db, err := store.Open(t.Context(), e.tdb.AppURL, 1)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := db.Tx(t.Context(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
			facts, err := tx.AuditFacts(ctx, []store.BoardVersionKey{{Board: other, Version: 3}, {Board: id, Version: 2}})
			if len(facts) != 2 {
				t.Errorf("the facts of %d versions, want those of the 2", len(facts))
			}
			return err
		}); err != nil {
			t.Fatal(err)
		}
		for _, secret := range []string{adaPass, vicPass, ada.text, ada.text[11:], "mailhost", "@example.org"} {
			if strings.Contains(text, secret) {
				t.Errorf("the log tells %q", secret)
			}
		}
	})
}
