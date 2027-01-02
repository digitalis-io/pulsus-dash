//go:build itest

package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/auditlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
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
			return out, text + e.exported(k, filter, out)
		}
		before = "&before=" + l.Items[len(l.Items)-1].Id
	}
}

// exported is the export of the filter, which must have the entries that were answered one by one, and nothing else.
func (e *rolesEnv) exported(k aToken, filter string, want []api.AuditEntry) string {
	e.t.Helper()
	body := e.may(k, "GET", "/audit/export?format=jsonl&"+filter, "")
	lines := strings.Split(strings.TrimSuffix(body, "\n"), "\n")
	if end := lines[len(lines)-1]; end != fmt.Sprintf(`{"end":true,"entries":%d}`, len(want)) {
		e.t.Errorf("the export ends with %s, want %d entries", end, len(want))
	}
	for i, l := range lines[:len(lines)-1] {
		var x api.AuditEntry
		if err := json.Unmarshal([]byte(l), &x); err != nil {
			e.t.Fatal(err)
		}
		if i < len(want) && !reflect.DeepEqual(x, want[i]) {
			e.t.Errorf("the export has\n%+v\nthe entry\n%+v", x, want[i])
		}
	}
	return body + e.may(k, "GET", "/audit/export?format=csv&"+filter, "")
}

// auditSaid is an entry in short: what, the name now, and what there is about it.
func auditSaid(x api.AuditEntry) string {
	s := x.Action
	if x.Resource.Name != nil {
		s += " " + *x.Resource.Name
	}
	if x.Resource.Exists != nil && !*x.Resource.Exists {
		s += " gone"
	}
	return s
}

// itest:audit-administrators (T06-023): administrators alone read the log, and their tokens and those of an account with that role.
func TestAuditOnlyAdministrators(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		admin := e.program("reader", core.RoleAdmin, core.RoleAdmin)
		entries, _ := e.audit(admin, "")
		for _, path := range []string{"/api/dash/v1/audit", "/api/dash/v1/audit/" + entries[0].Id, "/api/dash/v1/audit/export?format=csv", "/api/dash/v1/audit/copy", "/api/dash/v1/audit/check"} {
			method := "GET"
			if strings.HasSuffix(path, "check") {
				method = "POST"
			}
			for _, role := range append([]string{""}, core.Roles...) {
				want, token := 403, "a program of a viewer's role"
				switch role {
				case "":
					want = 401
				case core.RoleAdmin:
					want, token = 200, ""
				}
				w := e.call(role, method, path, nil)
				if w.Code != want || want == 403 && !strings.Contains(w.Body.String(), `"reason":"audit.read","request_access":{"role":"admin"}`) {
					t.Errorf("%q, %s: %d %s", role, path, w.Code, w.Body)
				}
				if role != "" && token != "" {
					if w := e.ask(method, path, nil, e.program(path[len(path)-3:]+role, core.RoleAdmin, role).auth()...); w.Code != 403 {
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

// itest:audit-personal (ENT-018, ADR-0106): every name and text of what is done in a Personal area is in the log for each administrator, whoever owns it, with whose area the thing is in now; also of what was
// deleted there, and of the area of somebody who left.
func TestAuditPersonalTold(t *testing.T) {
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
		// Deleted there, a query is gone altogether; another one was in Shared.
		for uid, area := range map[string]string{"r": "personal", "s": "shared"} {
			e.may(ada, "POST", "/saved-queries", fmt.Sprintf(`{"uid":%q,"title":"Gone","area":%q,"spec":{"lang":"promql","queries":[{"ref":"A","text":"up"}]}}`, uid, area))
			etag := storetest.QueryString(t, e.tdb.SuperURL, "SELECT etag::text FROM saved_queries WHERE uid = $1", uid)
			e.may(ada, "DELETE", "/saved-queries/"+uid, "", "If-Match", `"`+etag+`"`)
		}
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
		said, owners := map[string]bool{}, map[string]string{}
		for _, x := range entries {
			said[auditSaid(x)] = true
			if x.Withheld || x.Actor.Name == "" || !x.HasDiff && x.Action != "board.delete" && x.Action != "session.open" {
				t.Errorf("not told in full: %+v", x)
			}
			if o := x.Resource.Owner; o != nil {
				owners[x.Resource.Kind+" "+x.Resource.Id] = o.Name
			}
		}
		for i := range n {
			if m := fmt.Sprintf("Mark %d", i+1); strings.Count(text, m+`"`)+strings.Count(text, m+`\"`) < 2 {
				t.Errorf("%s isn't in both an entry and the export", m)
			}
		}
		if got := fmt.Sprint(owners["board "+b], "|", owners["folder f"], "|", owners["saved_query q"], "|", owners["saved_query r"], "|", owners["board "+dead], owners["saved_query s"], "|", len(owners)); got != "Ada Okafor|Ada Okafor|Ada Okafor|Ada Okafor||6" {
			t.Errorf("in whose area: %s", got)
		}
		// All entries of the deleted query say it, in every form.
		subject := "subject=" + storetest.QueryString(t, e.tdb.SuperURL, "SELECT subject_id::text FROM audit_events WHERE action = 'saved_query.delete' AND resource_id = 'r'")
		_, of := e.audit(adi, subject)
		if owner := fmt.Sprintf(`"owner":{"id":%q,"name":"Ada Okafor"}`, e.ada.ID); strings.Count(of, owner) != 6 { // two entries in the list, by themselves and in the export
			t.Errorf("whose the deleted query was: %s", of)
		}
		if table := e.may(adi, "GET", "/audit/export?format=csv&"+subject, ""); strings.Count(table, "Ada Okafor") != 4 { // who did it, and whose it was
			t.Errorf("whose the deleted query was, as a table: %s", table)
		}
		for _, s := range []string{"board.create Left to all", "board.create Mark 11 gone", "board.delete Mark 11 gone", "folder.delete Mark 12 gone", "saved_query.create Mark 8", "folder.create Mark 5",
			"board.delete Seen by all gone", "folder.delete Seen folder gone", "user.boards_share Lee"} {
			if !said[s] {
				t.Errorf("not there: %s, in %v", s, said)
			}
		}
		if _, of := e.audit(adi, "resource=board:"+b); strings.Count(of, `"action":"board.create"`) != 3 || !strings.Contains(of, "Mark 1") { // the list, the entry and the export
			t.Errorf("by the uid of somebody else's Personal board: %s", of)
		}
		if _, of := e.audit(adi, "kind=user"); !strings.Contains(of, `"title":"Left to all"`) {
			t.Errorf("which boards were shared isn't told: %s", of)
		}
		for who, k := range map[string]aToken{"another administrator": adi, "who deleted it": e.own(lee, core.RoleAdmin), "a program": e.program("p", core.RoleAdmin, core.RoleAdmin)} {
			// The tokens made meanwhile have entries of their own: compared from the newest one that ada saw.
			if _, got := e.audit(k, fmt.Sprintf("to=%d", entries[0].At.UnixMilli())); got != second(e.audit(ada, fmt.Sprintf("to=%d", entries[0].At.UnixMilli()))) {
				t.Errorf("%s is told something else", who)
			}
		}
	})
}

// itest:audit-old-personal (ADR-0106): of entries from before, which say nothing of what was personal, the log tells who, when, the name now and, of a board, the facts that were kept; and that there is no more.
func TestAuditOldPersonalEntries(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		ada := e.own(e.ada, core.RoleAdmin)
		e.may(ada, "POST", "/boards", `{"uid":"b","folder":"personal","spec":`+auditSpec("One")+`}`)
		e.may(ada, "PUT", "/boards/b", `{"spec":`+auditSpec("Two")+`}`, "If-Match", `"1"`)
		e.may(ada, "POST", "/saved-queries", `{"uid":"q","title":"Mine","area":"personal","spec":{"lang":"promql","queries":[{"ref":"A","text":"up"}]}}`)
		e.may(ada, "DELETE", "/saved-queries/q", "", "If-Match", `"`+storetest.QueryString(t, e.tdb.SuperURL, "SELECT etag::text FROM saved_queries")+`"`)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE audit_events SET diff = NULL WHERE resource_kind IN ('board', 'saved_query')")
		for _, subject := range []bool{true, false} {
			if !subject { // from before migration 57
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE audit_events SET subject_id = NULL, subject_version = NULL WHERE resource_kind IN ('board', 'saved_query')")
			}
			entries, _ := e.audit(ada, "kind=board&kind=saved_query")
			var got []string
			for _, x := range entries {
				got = append(got, auditSaid(x))
				if x.Withheld || x.HasDiff || x.Diff != nil {
					t.Errorf("%+v", x)
				}
			}
			want := "saved_query.delete gone, saved_query.create gone, board.update Two, board.create Two"
			if !subject {
				want = "saved_query.delete, saved_query.create, board.update Two, board.create Two"
			}
			if s := strings.Join(got, ", "); s != want {
				t.Errorf("with a subject %v: %s, want %s", subject, s, want)
			}
			if f := entries[2].Facts; (f != nil) != subject || subject && !strings.Contains(string(*f), "One") {
				t.Errorf("with a subject %v, the facts: %v", subject, f)
			}
		}
	})
}

// itest:audit-sign-in-guard (ADR-0089 §14): a server that believes that sign-in is off, while the database has it on, tells nothing of the log and says that one is signed out.
func TestAuditKeepsSignInGuard(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		ada := e.own(e.ada, core.RoleAdmin)
		e.may(ada, "POST", "/boards", auditBoard("personal", "Secret"))
		entries, _ := e.audit(ada, "")
		db, err := store.Open(t.Context(), e.tdb.AppURL, 2)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		pol, err := redact.NewLoader(redact.LoaderOptions{})
		if err != nil {
			t.Fatal(err)
		}
		behind := New(Deps{Logger: slog.New(slog.DiscardHandler), Org: e.org, AuditLog: auditlog.New(db, pol)}) // no sign-in at all: everybody is the local administrator
		before := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events")
		for _, on := range []bool{true, false} {
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE install_state SET sign_in_since = CASE WHEN $1 THEN now() END", on)
			for _, path := range []string{"GET /audit", "GET /audit/" + entries[0].Id, "GET /audit?resource=user:" + e.ada.ID.String(), "GET /audit/copy", "POST /audit/check", "GET /audit/export?format=csv"} {
				method, p, _ := strings.Cut(path, " ")
				w := httptest.NewRecorder()
				behind.ServeHTTP(w, httptest.NewRequest(method, "/api/dash/v1"+p, nil))
				if on && (w.Code != 401 || !strings.Contains(w.Body.String(), `"reason":"signed_out"`) || strings.Contains(w.Body.String(), "Ada")) || !on && w.Code != 200 {
					t.Errorf("sign-in %v, %s: %d %s", on, path, w.Code, w.Body)
				}
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events"); on && n != before {
				t.Errorf("%d entries, want %d", n, before)
			}
		}
	})
}

// itest:audit-only-reads (IA-029, ADR-0106): who reads in the log what somebody has in their Personal area still can't open, find or change any of it, before and after.
func TestAuditOpensNothingElse(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		u, err := e.svc.AddUser(context.Background(), asSystem, auth.NewUser{Email: "adi@example.org", Name: "Adi", Role: core.RoleAdmin, Password: vicPass}, "")
		if err != nil {
			t.Fatal(err)
		}
		ada, adi := e.own(e.ada, core.RoleAdmin), e.own(u, core.RoleAdmin)
		e.may(ada, "POST", "/folders", `{"uid":"f","title":"Secret f","parent":"personal"}`)
		e.may(ada, "POST", "/boards", `{"uid":"b","folder":"f","spec":`+auditSpec("Secret b")+`}`)
		e.may(ada, "PUT", "/boards/b", `{"spec":`+auditSpec("Secret c")+`}`, "If-Match", `"1"`)
		e.may(ada, "POST", "/boards", `{"uid":"d","folder":"f","spec":`+auditSpec("Secret d")+`}`)
		e.may(ada, "DELETE", "/boards/d", "", "If-Match", `"1"`)
		e.may(ada, "POST", "/saved-queries", `{"uid":"q","title":"Secret q","area":"personal","spec":{"lang":"promql","queries":[{"ref":"A","text":"up"}]}}`)
		closed := func() {
			t.Helper()
			for _, x := range [][4]string{{"GET", "/boards/b"}, {"GET", "/boards/b/versions"}, {"GET", "/boards/b/versions/1"}, {"GET", "/boards/b/diff?from=1&to=2"}, {"GET", "/folders/f"}, {"GET", "/saved-queries/q"},
				{"PUT", "/boards/b", `{"spec":` + auditSpec("Taken") + `}`}, {"DELETE", "/boards/b"}, {"PUT", "/boards/b/folder", `{"folder":"root","shares":2}`}, {"POST", "/deleted-boards/d/restore", `{}`},
				{"PATCH", "/saved-queries/q", `{"title":"Taken"}`}, {"DELETE", "/folders/f", "", "-"}} {
				kv := adi.auth()
				if x[3] == "" {
					kv = append(kv, "If-Match", `"2"`)
				}
				if w := e.ask(x[0], "/api/dash/v1"+x[1], strings.NewReader(x[2]), kv...); w.Code != 404 || strings.Contains(w.Body.String(), "Secret") {
					t.Errorf("%s %s: %d %s", x[0], x[1], w.Code, w.Body)
				}
			}
			for _, p := range []string{"/boards", "/boards?q=secret", "/board-tree", "/deleted-boards", "/saved-queries?lang=promql"} {
				if l := e.may(adi, "GET", p, ""); strings.Contains(l, "Secret") {
					t.Errorf("%s has it: %s", p, l)
				}
			}
		}
		closed()
		if _, text := e.audit(adi, ""); !strings.Contains(text, "Secret b") || !strings.Contains(text, "Secret d") || !strings.Contains(text, "Secret f") || !strings.Contains(text, "Secret q") {
			t.Errorf("the log doesn't tell it: %s", text)
		}
		closed()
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
				SELECT $1, 13, clock_timestamp() + least($2::int - 2, 0) * interval '1 second', gen_random_uuid(), 'local', 'contact_point.' || $3, 'contact_point', 'x', $4, sha256('x')`, uuid.UUID(e.org), i, x.action, x.id)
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
		const named, nobody = "create New, uid.free Old gone, delete Old gone, create Old gone", "create New, uid.free, delete, create"
		check("with subjects", map[string]string{"board": named, "folder": named, "contact_point": named, "saved_query": "create New, delete Old gone, create Old gone"})
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE audit_events SET subject_id = NULL")
		check("without", map[string]string{"board": nobody, "folder": nobody, "contact_point": nobody, "saved_query": "create New, delete, create"})
		// They keep what they say themselves, and the new one may be in a Personal area.
		e.may(ada, "PUT", "/boards/x/folder", `{"folder":"personal","confirm":true}`)
		entries, _ := e.audit(ada, "kind=board")
		if x := entries[len(entries)-1]; x.Resource.Name != nil || x.Resource.Owner != nil || x.Diff == nil || !strings.Contains(string(*x.Diff), "Old") {
			t.Errorf("the create of the old board: %+v", x)
		}
		if x := entries[1]; x.Action != "board.create" || x.Resource.Name == nil || *x.Resource.Name != "New" || x.Resource.Owner == nil || x.Resource.Owner.Name != e.ada.Name {
			t.Errorf("the create of the new one: %+v", x)
		}
	})
}

// itest:audit-answers (ENT-018, ADR-0104): a save has the facts of the board's history, after a version in private too; the values of a sentence; names of tokens; addresses masked in an entry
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
		if saves[1].Facts == nil || saves[1].Diff == nil || saves[3].Diff == nil {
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
		if v := entries[1]; v.Action != "user.update" || v.Values == nil || string(*v.Values) != `{"name":["Vic Marsh","Vic M"],"role":["viewer","editor"]}` || *v.Resource.Name != "Vic M" {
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

// itest:audit-export-access (T06-023): whoever asked for an export is asked for again at each page. With a token revoked, a role taken away, a session ended or a user deactivated midway it is
// cut, like one that can't be finished; another one goes on to its end.
func TestAuditExportAccess(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		ctx := t.Context()
		n := 0
		// person is another administrator, with a session.
		person := func() (core.User, []string) {
			t.Helper()
			n++
			mail := fmt.Sprintf("p%d@example.org", n)
			u, err := e.svc.AddUser(ctx, asSystem, auth.NewUser{Email: mail, Name: "P", Role: core.RoleAdmin, Password: vicPass}, "")
			if err != nil {
				t.Fatal(err)
			}
			jar := map[string]string{}
			if r := e.send(jar, "POST", authPasswordPath, signInBody(mail, vicPass)); r.status != 200 {
				t.Fatalf("sign in: %d", r.status)
			}
			return u, []string{"Cookie", sessionCookie + "=" + jar[sessionCookie]}
		}
		edit := func(u core.User, body string) func() {
			return func() {
				e.must(core.RoleAdmin, "PATCH", "/api/dash/v1/users/"+u.ID.String(), body, 200, "If-Match", `"`+storetest.QueryString(t, e.tdb.SuperURL, "SELECT etag::text FROM users WHERE id = $1", u.ID)+`"`)
			}
		}
		program := e.program("export", core.RoleAdmin, core.RoleAdmin)
		demoted, demotedCookie := person()
		other, _ := person()
		ofOther := e.own(other, core.RoleAdmin)
		_, signedOut := person()
		gone, goneCookie := person()
		for _, c := range []struct {
			what   string
			who    []string
			change func()
			cut    bool
		}{
			{"nothing changes, with a token", program.auth(), func() {}, false},
			{"nothing changes, with a session", demotedCookie, func() {}, false},
			{"the token is revoked", program.auth(), func() {
				if _, err := e.svc.RevokeToken(ctx, asSystem, program.id, ""); err != nil {
					t.Error(err)
				}
			}, true},
			{"the role is taken away, with a session", demotedCookie, edit(demoted, `{"role":"editor","password":"`+adaPass+`"}`), true},
			{"the role is taken away, with a token", ofOther.auth(), edit(other, `{"role":"editor","password":"`+adaPass+`"}`), true},
			{"the session ends", signedOut, func() {
				storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM sessions WHERE user_id <> ALL ($1)", []uuid.UUID{e.ada.ID, gone.ID})
				time.Sleep(2100 * time.Millisecond)
			}, true},
			{"the user is deactivated", goneCookie, edit(gone, `{"active":false,"password":"`+adaPass+`"}`), true},
		} {
			read := 0
			srv := httptest.NewServer(New(Deps{Logger: slog.New(slog.DiscardHandler), Auth: e.svc, Org: e.org, AuditLog: auditStub{pages: func(core.AuditFilter, string) core.AuditPages {
				return func(context.Context) ([]core.AuditView, bool, error) {
					if read++; read == 2 {
						c.change()
					}
					return []core.AuditView{auditView(read)}, read < 4, nil
				}
			}}}))
			res, body, err := getExport(t, srv, "format=jsonl", c.who...)
			srv.Close()
			if whole := strings.Contains(body, `"end":true`); res.StatusCode != 200 || (err != nil) != c.cut || whole == c.cut || c.cut && read != 2 {
				t.Errorf("%s: %d, %d pages read, whole %t, %v", c.what, res.StatusCode, read, whole, err)
			}
		}
	})
}

// itest:audit-export-thing (ENT-018): an export of one thing stays with that thing, whatever becomes of it or of its uid between two pages. No entry is lost, and each is as it is to be told at that moment.
func TestAuditExportThing(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		ada := e.own(e.ada, core.RoleAdmin)
		db, err := store.Open(t.Context(), e.tdb.AppURL, 4)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		pol, err := redact.NewLoader(redact.LoaderOptions{})
		if err != nil {
			t.Fatal(err)
		}
		log, rc := auditlog.New(db, pol), &core.RequestCtx{Org: e.org, Actor: core.LocalActor()}
		board := func(uid, title string) {
			e.may(ada, "POST", "/boards", `{"uid":"`+uid+`","folder":"root","spec":`+auditSpec(title)+`}`)
		}
		query := func(uid, title string) {
			e.may(ada, "POST", "/saved-queries", `{"uid":"`+uid+`","title":"`+title+`","area":"shared","spec":{"lang":"promql","queries":[{"ref":"A","text":"up"}]}}`)
		}
		dropQuery := func(uid string) {
			e.may(ada, "DELETE", "/saved-queries/"+uid, "", "If-Match", `"`+storetest.QueryString(t, e.tdb.SuperURL, "SELECT etag::text FROM saved_queries WHERE uid = '"+uid+"'")+`"`)
		}
		for _, c := range []struct {
			what, kind, uid string
			make            func(uid, title string)
			change          func(uid string)
			told            int // of those after the change, how many have its name: those that say a subject, and of a thing that keeps its uid the others too
		}{
			{"moved to Personal", "board", "moved", board, func(uid string) { e.may(ada, "PUT", "/boards/"+uid+"/folder", `{"folder":"personal","confirm":true}`) }, 901},
			{"deleted", "saved_query", "gone", query, dropQuery, 451},
			{"its uid taken by another", "saved_query", "taken", query, func(uid string) { dropQuery(uid); query(uid, "New") }, 451},
			{"its uid taken by another", "board", "taken", board, func(uid string) {
				e.may(ada, "DELETE", "/boards/"+uid, "", "If-Match", `"1"`)
				board(uid, "New")
			}, 451},
		} {
			c.make(c.uid, "Old")
			id := storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM "+map[string]string{"board": "boards", "saved_query": "saved_queries"}[c.kind]+" WHERE uid = '"+c.uid+"'")
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, resource_kind, resource_id, subject_id, hash)
				SELECT $1, 13, now() + g * interval '1 microsecond', gen_random_uuid(), 'local', $2 || '.update', $2, $3, CASE WHEN g % 2 = 0 THEN $4::uuid END, sha256('x') FROM generate_series(1, 1400) g`, uuid.UUID(e.org), c.kind, c.uid, id)
			time.Sleep(20 * time.Millisecond) // all of them are before the export
			next, err := log.AuditExport(t.Context(), rc, core.AuditFilter{Resource: &core.AuditResource{Kind: c.kind, ID: c.uid}}, "csv")
			if err != nil {
				t.Fatal(err)
			}
			entries, told, more := 0, 0, true
			for pages := 1; more; pages++ {
				var page []core.AuditView
				if page, more, err = next(t.Context()); err != nil {
					t.Fatal(err)
				}
				for i, v := range page {
					switch {
					case v.Withheld, pages == 1 && v.Name != "Old", v.Name == "New":
						t.Fatalf("%s %s, page %d: %+v", c.kind, c.what, pages, v)
					case pages > 1 && v.Name != "":
						told++
					}
					if i%100 == 0 {
						one, err := log.AuditEntry(t.Context(), rc, v.At)
						if err != nil || one.Name != v.Name || !reflect.DeepEqual(one.Exists, v.Exists) {
							t.Errorf("%s %s: the export has %+v, the entry %+v, %v", c.kind, c.what, v, one, err)
						}
					}
				}
				if entries += len(page); pages == 1 {
					c.change(c.uid)
				}
			}
			if entries != 1401 || told != c.told {
				t.Errorf("%s %s: %d entries, want 1401; %d told after the change, want %d", c.kind, c.what, entries, told, c.told)
			}
		}
	})
}
