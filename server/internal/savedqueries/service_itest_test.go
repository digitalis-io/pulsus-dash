//go:build itest

package savedqueries

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

type env struct {
	tdb *storetest.TestDB
	db  *store.Db
	svc *Service
	org core.OrgID
}

// each runs f on every cluster with a database of its own.
func each(t *testing.T, f func(t *testing.T, e *env)) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			tdb := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			d, err := store.Open(itestCtx(t), tdb.AppURL, 8)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(d.Close)
			st, err := d.InstallState(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			f(t, &env{tdb: tdb, db: d, svc: New(d, nil), org: st.BootstrapOrg})
		})
	}
}

// caller is a request: its context has the viewer that the middleware gives it.
type caller struct {
	name string
	ctx  context.Context
	rc   *core.RequestCtx
}

func (e *env) caller(t *testing.T, name string, kind core.ActorKind, role string) caller {
	c := caller{name: name, rc: &core.RequestCtx{Org: e.org, Actor: core.Actor{Kind: kind, ID: uuid.New(), Name: name}, Principal: core.Principal{Name: name, Role: role}, RequestID: "itest-1"}}
	switch kind {
	case core.ActorLocal:
		c.rc.Actor, c.rc.Principal = core.LocalActor(), core.LocalPrincipal
		c.ctx = store.WithViewer(itestCtx(t), core.LocalPrincipalID)
	case core.ActorServiceAccount:
		c.ctx = store.WithShared(itestCtx(t))
	default:
		c.ctx = store.WithViewer(itestCtx(t), c.rc.Actor.ID)
	}
	return c
}

func (e *env) user(t *testing.T, name, role string) caller {
	return e.caller(t, name, core.ActorUser, role)
}

func (e *env) signIn(t *testing.T, on bool) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE install_state SET sign_in_since = CASE WHEN $1 THEN now() END", on)
}

func promql(text string) []byte {
	return fmt.Appendf(nil, `{"lang":"promql","queries":[{"ref":"A","text":%q}]}`, text)
}

func logql(text string) []byte {
	return fmt.Appendf(nil, `{"lang":"logql","queries":[{"ref":"A","text":%q}]}`, text)
}

func traceql(text, by string) []byte {
	return fmt.Appendf(nil, `{"lang":"traceql","queries":[{"ref":"A","text":%q}],"traces":{"by":%q}}`, text, by)
}

func (e *env) make(c caller, uid string, area core.SavedQueryArea) (core.SavedQuery, error) {
	return e.svc.Create(c.ctx, c.rc, core.SavedQueryNew{UID: uid, Title: "Query " + uid, Area: area, Spec: promql(uid)})
}

func (e *env) mustMake(t *testing.T, c caller, uid string, area core.SavedQueryArea) core.SavedQuery {
	t.Helper()
	q, err := e.make(c, uid, area)
	if err != nil {
		t.Fatalf("%s saves %s in %s: %v", c.name, uid, area, err)
	}
	return q
}

func (e *env) change(c caller, q core.SavedQuery, ch core.SavedQueryChange) (core.SavedQuery, error) {
	out, _, err := e.svc.Update(c.ctx, c.rc, q.UID, q.ETag, ch)
	return out, err
}

func to(a core.SavedQueryArea) core.SavedQueryChange { return core.SavedQueryChange{Area: &a} }

func titled(s string) core.SavedQueryChange { return core.SavedQueryChange{Title: &s} }

func (e *env) list(t *testing.T, c caller, lang string) []string {
	t.Helper()
	l, err := e.svc.List(c.ctx, c.rc, lang)
	if err != nil {
		t.Fatalf("%s lists: %v", c.name, err)
	}
	out := []string{}
	for _, q := range l.Items {
		out = append(out, q.UID)
	}
	slices.Sort(out)
	return out
}

// state is every row and the number of audit events.
func (e *env) state(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, "SELECT coalesce((SELECT string_agg(q::text, ',' ORDER BY org_id, uid) FROM saved_queries q), '') || (SELECT count(*) FROM audit_events)")
}

// said is an answer in words.
func said(err error) string {
	var refused *core.SavedQueryError
	var conflict *core.SavedQueryConflictError
	var taken *core.UIDTakenError
	var no *core.ForbiddenError
	switch {
	case err == nil:
		return "ok"
	case err == core.ErrNotFound: //nolint:errorlint // exactly this one, with nothing about the query around it
		return "not found"
	case errors.As(err, &refused):
		return refused.Pointer + " " + refused.Key
	case errors.As(err, &conflict):
		return "stale, now " + conflict.Current.Title
	case errors.As(err, &taken):
		return "taken " + taken.UID
	case errors.As(err, &no):
		return "needs " + string(no.Permission)
	case errors.Is(err, core.ErrSignInOn):
		return "sign in"
	}
	return "error: " + err.Error()
}

// itest:saved-queries-private (T11-028, IA-029): somebody else's personal query is one that never was, whoever asks and however.
func TestSavedQueriesPrivate(t *testing.T) {
	each(t, func(t *testing.T, e *env) {
		ada := e.user(t, "Ada", core.RoleViewer)
		ben, root := e.user(t, "Ben", core.RoleEditor), e.user(t, "Root", core.RoleAdmin)
		robot := e.caller(t, "Robot", core.ActorServiceAccount, core.RoleAdmin)
		far := e.user(t, "Far", core.RoleAdmin)
		far.rc.Org, _ = core.NewOrgID()
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'far', 'Far')", uuid.UUID(far.rc.Org))
		mine := e.mustMake(t, ada, "ada-1", core.SavedQueryPersonal)
		e.mustMake(t, ben, "ben-1", core.SavedQueryPersonal)
		e.mustMake(t, ben, "all-1", core.SavedQueryShared)
		for _, on := range []bool{false, true} {
			e.signIn(t, on)
			before := e.state(t)
			for _, c := range []caller{ben, root, robot, far} {
				if !on {
					// Nobody is named, so row security shows everything: the statements keep it by themselves.
					c.ctx = itestCtx(t)
				}
				for _, uid := range []string{"ada-1", "never-was"} {
					q := core.SavedQuery{UID: uid, ETag: mine.ETag}
					got := map[string]error{}
					_, got["get"] = e.svc.Get(c.ctx, c.rc, uid)
					_, got["rename"] = e.change(c, q, titled("x"))
					_, got["share"] = e.change(c, q, to(core.SavedQueryShared))
					_, got["rewrite"] = e.change(c, q, core.SavedQueryChange{Spec: logql("x")})
					got["delete"] = e.svc.Delete(c.ctx, c.rc, uid, mine.ETag)
					got["delete, stale"] = e.svc.Delete(c.ctx, c.rc, uid, 1)
					if c.name != "Robot" {
						_, got["take"] = e.change(c, q, to(core.SavedQueryPersonal))
					}
					for what, err := range got {
						if said(err) != "not found" {
							t.Errorf("sign-in %v: %s, %s of %s: %s", on, c.name, what, uid, said(err))
						}
					}
				}
			}
			if after := e.state(t); after != before {
				t.Errorf("sign-in %v: somebody wrote something:\n%s\n%s", on, before, after)
			}
			for _, x := range []struct {
				caller
				want string
			}{{ada, "ada-1 all-1"}, {ben, "all-1 ben-1"}, {root, "all-1"}, {robot, "all-1"}, {far, ""}} {
				if !on {
					x.ctx = itestCtx(t)
				}
				if got := strings.Join(e.list(t, x.caller, ""), " "); got != x.want {
					t.Errorf("sign-in %v: %s lists %q, want %q", on, x.name, got, x.want)
				}
			}
			if l, err := e.svc.List(ada.ctx, ada.rc, "promql"); err != nil || l.Private != on {
				t.Errorf("private %v while sign-in is %v, %v", l.Private, on, err)
			}
			// Its uid can't be had, and that is all that is said.
			for _, x := range []struct {
				caller
				uid, want string
			}{{ben, "ada-1", "taken "}, {root, "ada-1", "taken "}, {ada, "ada-1", "taken ada-1"}, {root, "all-1", "taken all-1"}} {
				area := core.SavedQueryShared
				if x.name == "Ada" {
					area = core.SavedQueryPersonal
				}
				if _, err := e.make(x.caller, x.uid, area); said(err) != x.want {
					t.Errorf("%s creates %s: %q, want %q", x.name, x.uid, said(err), x.want)
				}
			}
		}

		// Statements that forget the filter: the database keeps it. Sign-in is on now.
		all := []string{"ada-1", "all-1", "ben-1"}
		for _, on := range []bool{true, false} {
			e.signIn(t, on)
			nobody := all
			if on {
				nobody = []string{"all-1"}
			}
			for _, x := range []struct {
				name string
				ctx  context.Context
				want []string
			}{{"Ada", ada.ctx, []string{"ada-1", "all-1"}}, {"an administrator", root.ctx, []string{"all-1"}}, {"a service account", robot.ctx, []string{"all-1"}},
				{"nobody", itestCtx(t), nobody}, {"the system", store.WithSystem(itestCtx(t)), all}} {
				if err := e.db.Tx(x.ctx, e.org, func(ctx context.Context, tx *store.OrgTx) error {
					got, err := tx.QueryStringsForTest(ctx, "SELECT uid FROM saved_queries ORDER BY 1")
					if !slices.Equal(got, x.want) {
						t.Errorf("sign-in %v: SQL shows %s %v, want %v", on, x.name, got, x.want)
					}
					return err
				}); err != nil {
					t.Fatal(err)
				}
			}
		}
		e.signIn(t, true)
		others := "SELECT string_agg(q::text, ',' ORDER BY uid) FROM saved_queries q WHERE owner_id IS NOT NULL"
		before := storetest.QueryString(t, e.tdb.SuperURL, others)
		for sql, code := range map[string]string{
			"UPDATE saved_queries SET title = 'taken over'": "",
			"DELETE FROM saved_queries":                     "",
			"UPDATE saved_queries SET owner_id = '" + ada.rc.Actor.ID.String() + "' WHERE uid = 'all-1'": "42501",
			"INSERT INTO saved_queries SELECT org_id, gen_random_uuid(), 'planted', '" + ada.rc.Actor.ID.String() +
				"', title, lang, created_by_kind, created_by, spec, 1, now(), updated_by_kind, updated_by FROM saved_queries": "42501",
		} {
			undo := errors.New("undo")
			err := e.db.Tx(root.ctx, e.org, func(ctx context.Context, tx *store.OrgTx) error {
				if err := tx.ExecForTest(ctx, sql); err != nil {
					return err
				}
				if strings.HasPrefix(sql, "DELETE") {
					return undo // Shared is his to delete, and the next statement needs it
				}
				return nil
			})
			if store.SQLState(err) != code || code == "" && err != nil && !errors.Is(err, undo) {
				t.Errorf("%s: %v, want SQLSTATE %q", sql, err, code)
			}
		}
		if err := e.db.Tx(root.ctx, e.org, func(ctx context.Context, tx *store.OrgTx) error {
			return tx.ExecForTest(ctx, "DELETE FROM saved_queries")
		}); err != nil {
			t.Fatal(err)
		}
		if after := storetest.QueryString(t, e.tdb.SuperURL, others); after != before {
			t.Errorf("an administrator's statements changed what is personal:\n%s\n%s", before, after)
		}
	})
}

// itest:saved-queries-roles: who may do what, for each role, the local principal and service accounts.
func TestSavedQueriesRoles(t *testing.T) {
	each(t, func(t *testing.T, e *env) {
		maker := e.user(t, "Maker", core.RoleEditor)
		const no = "needs board.write"
		for _, x := range []struct {
			caller
			personal, shared string
		}{
			{e.user(t, "viewer", core.RoleViewer), "ok", no},
			{e.user(t, "responder", core.RoleResponder), "ok", no},
			{e.user(t, "editor", core.RoleEditor), "ok", "ok"},
			{e.user(t, "admin", core.RoleAdmin), "ok", "ok"},
			{e.caller(t, "local", core.ActorLocal, ""), "ok", "ok"},
			{e.caller(t, "sa-viewer", core.ActorServiceAccount, core.RoleViewer), "/area savedQueries.area.personal", no},
			{e.caller(t, "sa-editor", core.ActorServiceAccount, core.RoleEditor), "/area savedQueries.area.personal", "ok"},
		} {
			c := x.caller
			is := func(what, want string, f func() error) {
				t.Helper()
				before := e.state(t)
				got := said(f())
				if got != want {
					t.Errorf("%s, %s: %q, want %q", c.name, what, got, want)
				}
				if got != "ok" && e.state(t) != before {
					t.Errorf("%s, %s: refused, and yet something was written", c.name, what)
				}
			}
			theirs := e.mustMake(t, maker, c.name+"-s", core.SavedQueryShared)
			var err error
			is("read shared", "ok", func() error { _, err := e.svc.Get(c.ctx, c.rc, theirs.UID); return err })
			is("save shared", x.shared, func() error { _, err := e.make(c, c.name+"-s2", core.SavedQueryShared); return err })
			is("rename shared", x.shared, func() error {
				q, err := e.change(c, theirs, titled("Renamed"))
				if err == nil {
					theirs = q
				}
				return err
			})
			is("change shared", x.shared, func() error {
				q, err := e.change(c, theirs, core.SavedQueryChange{Spec: promql("changed")})
				if err == nil {
					theirs = q
				}
				return err
			})
			take := x.shared
			if x.personal != "ok" {
				take = x.personal
			}
			is("take shared", take, func() error {
				q, err := e.change(c, theirs, to(core.SavedQueryPersonal))
				if err == nil {
					theirs = q
				}
				return err
			})
			if take == "ok" {
				if _, err := e.svc.Get(maker.ctx, maker.rc, theirs.UID); said(err) != "not found" {
					t.Errorf("%s has taken it, and its maker reads it: %v", c.name, err)
				}
				is("share again", "ok", func() error { theirs, err = e.change(c, theirs, to(core.SavedQueryShared)); return err })
			}
			is("delete shared", x.shared, func() error { return e.svc.Delete(c.ctx, c.rc, theirs.UID, theirs.ETag) })

			var own core.SavedQuery
			is("save personal", x.personal, func() error { own, err = e.make(c, c.name+"-p", core.SavedQueryPersonal); return err })
			if x.personal != "ok" {
				continue
			}
			is("rename personal", "ok", func() error { own, err = e.change(c, own, titled("Mine")); return err })
			is("change personal, naming its area", "ok", func() error {
				p := core.SavedQueryPersonal
				own, err = e.change(c, own, core.SavedQueryChange{Area: &p, Spec: promql("mine")})
				return err
			})
			is("share", x.shared, func() error { _, err := e.change(c, own, to(core.SavedQueryShared)); return err })
			if x.shared == "ok" {
				continue
			}
			is("delete personal", "ok", func() error { return e.svc.Delete(c.ctx, c.rc, own.UID, own.ETag) })
		}
	})
}

// itest:saved-queries-etag: nobody writes over what they haven't seen, also under a uid that was used before; and the order of the refusals.
func TestSavedQueriesEtag(t *testing.T) {
	each(t, func(t *testing.T, e *env) {
		ada, ben := e.user(t, "Ada", core.RoleEditor), e.user(t, "Ben", core.RoleEditor)
		viewer := e.user(t, "Vic", core.RoleViewer)
		q := e.mustMake(t, ada, "one", core.SavedQueryShared)
		for round := range 10 {
			var wg sync.WaitGroup
			errs := make([]error, 2)
			got := make([]core.SavedQuery, 2)
			for i, c := range []caller{ada, ben} {
				wg.Go(func() { got[i], errs[i] = e.change(c, q, titled(fmt.Sprintf("%s %d", c.name, round))) })
			}
			wg.Wait()
			won := slices.Index(errs, nil)
			if won < 0 || said(errs[1-won]) != "stale, now "+got[won].Title || got[won].ETag != q.ETag+1 {
				t.Fatalf("round %d: %v, etag %d after %d", round, errs, got[won&1].ETag, q.ETag)
			}
			q = got[won]
		}
		if q.UpdatedBy.Kind != core.ActorUser || q.UpdatedBy.ID == uuid.Nil {
			t.Errorf("changed by %+v", q.UpdatedBy)
		}
		stale := q
		stale.ETag--
		before := e.state(t)
		many, none := strings.Repeat("ü", 201), core.SavedQueryArea("everybody")
		for _, x := range []struct {
			what string
			caller
			q    core.SavedQuery
			ch   core.SavedQueryChange
			want string
		}{
			{"nothing to change", ada, q, core.SavedQueryChange{}, " savedQueries.schema.invalid"},
			{"no title", ada, q, titled(" \t"), "/title savedQueries.title.required"},
			{"a long title", ada, q, titled(many), "/title savedQueries.title.tooLong"},
			{"a line break", ada, q, titled("a\nb"), "/title savedQueries.title.invalid"},
			{"no such area", ada, q, core.SavedQueryChange{Area: &none}, "/area savedQueries.schema.invalid"},
			{"a text", ada, q, core.SavedQueryChange{Spec: promql(" ")}, "/spec/queries/0/text savedQueries.text.required"},
			{"the body before 404", ada, core.SavedQuery{UID: "none"}, titled(""), "/title savedQueries.title.required"},
			{"404", viewer, core.SavedQuery{UID: "none"}, titled("x"), "not found"},
			{"403 before 409", viewer, stale, titled("x"), "needs board.write"},
			{"409 before the language", ada, stale, core.SavedQueryChange{Spec: logql("x")}, "stale, now " + q.Title},
			{"another language", ada, q, core.SavedQueryChange{Spec: logql("x")}, "/spec/lang savedQueries.lang.fixed"},
		} {
			if _, err := e.change(x.caller, x.q, x.ch); said(err) != x.want {
				t.Errorf("%s: %q, want %q", x.what, said(err), x.want)
			}
		}
		if err := e.svc.Delete(ada.ctx, ada.rc, q.UID, stale.ETag); said(err) != "stale, now "+q.Title {
			t.Errorf("a stale delete: %v", err)
		}
		// So already: the same again, written another way.
		same, shared := "  "+q.Title+" ", core.SavedQueryShared
		got, changed, err := e.svc.Update(ada.ctx, ada.rc, q.UID, q.ETag, core.SavedQueryChange{Title: &same, Area: &shared,
			Spec: []byte(`{ "queries": [ {"text": "one", "ref": "A"} ], "lang": "promql" }`)})
		if err != nil || changed || got.ETag != q.ETag || string(got.Spec) != string(q.Spec) {
			t.Errorf("no change: %+v, %v, %v", got, changed, err)
		}
		if after := e.state(t); after != before {
			t.Errorf("something was written:\n%s\n%s", before, after)
		}
		// The next one of the uid isn't the one that was read.
		if err := e.svc.Delete(ben.ctx, ben.rc, q.UID, q.ETag); err != nil {
			t.Fatal(err)
		}
		again := e.mustMake(t, ben, "one", core.SavedQueryShared)
		if _, err := e.change(ada, q, titled("x")); said(err) != "stale, now "+again.Title {
			t.Errorf("the ETag of a deleted query: %v", err)
		}
		if err := e.svc.Delete(ada.ctx, ada.rc, "one", q.ETag); said(err) != "stale, now "+again.Title {
			t.Errorf("a delete with the ETag of a deleted query: %v", err)
		}
		// What comes back is what was sent; and the list.
		full := `{"chart":{"compare":"1h30m","limit":1e+21,"vis":"bars"},"filters":[{"name":"env","value":"a<b"}],"lang":"promql","queries":[{"ref":"B","text":"` +
			strings.Repeat("ü", 301) + `"},{"hidden":true,"ref":"C","text":"x"}]}`
		made, err := e.svc.Create(ada.ctx, ada.rc, core.SavedQueryNew{Title: " Full ", Area: core.SavedQueryPersonal, Spec: []byte(full)})
		if err != nil || string(made.Spec) != full || made.Title != "Full" || len(made.UID) != 14 || made.Area != core.SavedQueryPersonal {
			t.Errorf("made: %+v, %v", made, err)
		}
		if got, changed, err := e.svc.Update(ada.ctx, ada.rc, made.UID, made.ETag, core.SavedQueryChange{Spec: []byte(full)}); err != nil || changed {
			t.Errorf("the same spec again: %+v, %v, %v", got, changed, err)
		}
		if _, err := e.svc.Create(ada.ctx, ada.rc, core.SavedQueryNew{UID: "logs", Title: "Logs", Area: core.SavedQueryShared, Spec: logql("{}")}); err != nil {
			t.Fatal(err)
		}
		l, err := e.svc.List(ada.ctx, ada.rc, "promql")
		if err != nil || len(l.Items) != 2 || l.Items[0].UID != made.UID || l.Items[0].Queries != 2 || l.Items[0].Text != strings.Repeat("ü", 300) || l.Items[0].Lang != "promql" || l.Items[1].UID != "one" {
			t.Errorf("the list: %+v, %v", l, err)
		}
		if got := e.list(t, ada, "logql"); !slices.Equal(got, []string{"logs"}) {
			t.Errorf("LogQL: %v", got)
		}
		for _, uid := range []string{"Upper", "a/b", strings.Repeat("a", 41)} {
			if _, err := e.make(ada, uid, core.SavedQueryShared); said(err) != "/uid savedQueries.schema.invalid" {
				t.Errorf("uid %q: %v", uid, err)
			}
		}
	})
}

// itest:saved-queries-traces: a query for traces is kept, listed, changed and deleted as one of metrics or logs, with what its rows are by, and
// the audit log has the same of it.
func TestSavedQueriesTraces(t *testing.T) {
	each(t, func(t *testing.T, e *env) {
		ada := e.user(t, "Ada", core.RoleEditor)
		e.mustMake(t, ada, "metrics", core.SavedQueryShared)
		was, is := traceql("{ status = error }", "resource.service.name"), traceql("{ status = error }", "name")
		q, err := e.svc.Create(ada.ctx, ada.rc, core.SavedQueryNew{UID: "failed", Title: "Failed", Area: core.SavedQueryShared, Spec: was})
		if err != nil || string(q.Spec) != string(was) {
			t.Fatalf("made: %+v, %v", q, err)
		}
		if got, all := e.list(t, ada, "traceql"), e.list(t, ada, ""); !slices.Equal(got, []string{"failed"}) || !slices.Equal(all, []string{"failed", "metrics"}) {
			t.Errorf("TraceQL: %v, all: %v", got, all)
		}
		if _, err := e.change(ada, q, core.SavedQueryChange{Spec: logql("{}")}); said(err) != "/spec/lang savedQueries.lang.fixed" {
			t.Errorf("another language: %v", err)
		}
		if _, err := e.change(ada, q, core.SavedQueryChange{Spec: traceql("{ }", "duration")}); said(err) != "/spec/traces/by savedQueries.schema.invalid" {
			t.Errorf("by what nothing is told apart by: %v", err)
		}
		if q, err = e.change(ada, q, titled("Renamed")); err != nil || string(q.Spec) != string(was) {
			t.Errorf("a new name: %s, %v", q.Spec, err)
		}
		if q, err = e.change(ada, q, core.SavedQueryChange{Spec: is}); err != nil {
			t.Fatal(err)
		}
		if got, err := e.svc.Get(ada.ctx, ada.rc, "failed"); err != nil || string(got.Spec) != string(is) {
			t.Errorf("read: %s, %v", got.Spec, err)
		}
		if err := e.svc.Delete(ada.ctx, ada.rc, "failed", q.ETag); err != nil {
			t.Fatal(err)
		}
		doc := func(title string, spec []byte) string {
			return `{"area":"shared","spec":` + string(spec) + `,"title":"` + title + `"}`
		}
		want := []string{
			`[{"op":"add","path":"","value":` + doc("Failed", was) + `}]`,
			`[{"op":"replace","path":"/title","value":"Renamed"}]`,
			`[{"op":"replace","path":"/spec/traces/by","value":"name"}]`,
			`[{"op":"test","path":"","value":` + doc("Renamed", is) + `},{"op":"remove","path":""}]`,
		}
		var got []string
		for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT diff::text FROM audit_events WHERE resource_id = 'failed' ORDER BY at") {
			got = append(got, canonical(t, r[0]))
		}
		if !slices.Equal(got, want) {
			t.Errorf("audited:\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
		}
	})
}

// A change that says nothing of the spec leaves it as it is stored, with what a later release has put there; one that has a spec replaces it.
func TestSavedQueriesSpecStays(t *testing.T) {
	each(t, func(t *testing.T, e *env) {
		ada := e.user(t, "Ada", core.RoleEditor)
		q := e.mustMake(t, ada, "one", core.SavedQueryShared)
		storetest.Exec(t, e.tdb.SuperURL, `UPDATE saved_queries SET spec = spec || '{"later":{"a":1}}' WHERE uid = 'one'`)
		later := func() string {
			return storetest.QueryString(t, e.tdb.SuperURL, "SELECT coalesce(spec->>'later', 'gone') || ' ' || (spec->'queries'->0->>'text') FROM saved_queries WHERE uid = 'one'")
		}
		for _, x := range []struct {
			ch   core.SavedQueryChange
			want string
		}{{titled("Renamed"), `{"a": 1} one`}, {to(core.SavedQueryPersonal), `{"a": 1} one`}, {core.SavedQueryChange{Spec: promql("two")}, "gone two"}} {
			var err error
			if q, err = e.change(ada, q, x.ch); err != nil {
				t.Fatal(err)
			}
			if got := later(); got != x.want {
				t.Errorf("stored after %+v: %s, want %s", x.ch, got, x.want)
			}
		}
	})
}

// fill puts n rows into an area, uuid.Nil for Shared, without the service.
func (e *env) fill(t *testing.T, prefix string, n int, owner uuid.UUID) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO saved_queries (org_id, id, uid, owner_id, title, lang, spec, etag, created_by_kind, updated_by_kind)
		SELECT $1, gen_random_uuid(), $2 || i, nullif($4::uuid, '00000000-0000-0000-0000-000000000000'), 'x', 'promql', $5::text::jsonb, 1, 'local', 'local' FROM generate_series(1, $3::int) i`,
		uuid.UUID(e.org), prefix, n, owner, string(promql("x")))
}

// itest:saved-queries-bound: 500 in Shared and 500 of each person, also for many at once.
func TestSavedQueriesBound(t *testing.T) {
	each(t, func(t *testing.T, e *env) {
		ada, ben := e.user(t, "Ada", core.RoleEditor), e.user(t, "Ben", core.RoleEditor)
		const full = "/area savedQueries.tooMany"
		for _, x := range []struct {
			area   core.SavedQueryArea
			owner  uuid.UUID
			prefix string
		}{{core.SavedQueryShared, uuid.Nil, "s-"}, {core.SavedQueryPersonal, ada.rc.Actor.ID, "p-"}} {
			e.fill(t, x.prefix, 495, x.owner)
			errs := make([]error, 20)
			var wg sync.WaitGroup
			for i := range errs {
				wg.Go(func() { _, errs[i] = e.make(ada, fmt.Sprintf("%snew-%d", x.prefix, i), x.area) })
			}
			wg.Wait()
			made := 0
			for _, err := range errs {
				switch said(err) {
				case "ok":
					made++
				case full:
				default:
					t.Errorf("%s: %v", x.area, err)
				}
			}
			if made != 5 {
				t.Errorf("%s: %d were made at 495 of 500, want 5", x.area, made)
			}
			if x.area == core.SavedQueryShared {
				e.mustMake(t, ada, "p-other", core.SavedQueryPersonal)
				storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM saved_queries WHERE uid = 'p-other'")
			}
		}
		e.mustMake(t, ben, "ben-1", core.SavedQueryPersonal)
		if _, err := e.make(ada, "s-1", core.SavedQueryShared); said(err) != "taken s-1" {
			t.Errorf("a taken uid in a full area: %v", err)
		}
		// Over the bound, as the day sign-in is turned on may leave it.
		e.fill(t, "over-", 3, uuid.Nil)
		title, shared := "Renamed", core.SavedQueryShared
		at, err := e.svc.Get(ada.ctx, ada.rc, "over-1")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := e.change(ada, at, core.SavedQueryChange{Title: &title, Area: &shared}); err != nil {
			t.Errorf("a change that names the area it is in: %v", err)
		}
		mine, err := e.svc.Get(ada.ctx, ada.rc, "p-1")
		if err != nil {
			t.Fatal(err)
		}
		before := e.state(t)
		if _, err := e.change(ada, mine, to(core.SavedQueryShared)); said(err) != full {
			t.Errorf("sharing into a full area: %v", err)
		}
		other, err := e.svc.Get(ada.ctx, ada.rc, "over-2")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := e.change(ada, other, to(core.SavedQueryPersonal)); said(err) != full {
			t.Errorf("taking into a full area: %v", err)
		}
		if after := e.state(t); after != before {
			t.Error("a refusal wrote something")
		}
		if _, err := e.change(ben, other, to(core.SavedQueryPersonal)); err != nil {
			t.Errorf("Ben has room: %v", err)
		}
	})
}

func canonical(t *testing.T, raw string) string {
	t.Helper()
	b, err := spec.Canonical([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// itest:saved-queries-audit (T11-017): one event a write, with its diff in either area (ADR-0106), and who made it.
func TestSavedQueriesAudit(t *testing.T) {
	each(t, func(t *testing.T, e *env) {
		ada, ben := e.user(t, "Ada", core.RoleEditor), e.user(t, "Ben", core.RoleEditor)
		q := e.mustMake(t, ada, "one", core.SavedQueryPersonal)
		step := func(what string, c caller, ch core.SavedQueryChange) {
			t.Helper()
			var err error
			if q, err = e.change(c, q, ch); err != nil {
				t.Fatalf("%s: %v", what, err)
			}
			if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT created_by_kind || ' ' || created_by FROM saved_queries WHERE uid = 'one'"); got != "user "+ada.rc.Actor.ID.String() {
				t.Errorf("%s: made by %s", what, got)
			}
		}
		secret, area := "Secret", core.SavedQueryShared
		step("rename in Personal", ada, core.SavedQueryChange{Title: &secret, Spec: promql("secret")})
		open := "Open"
		step("share", ada, core.SavedQueryChange{Title: &open, Area: &area, Spec: promql("open")})
		step("Ben's change", ben, titled("Ben's"))
		private := core.SavedQueryPersonal
		step("Ben takes it", ben, core.SavedQueryChange{Title: &secret, Area: &private})
		step("Ben shares it", ben, to(core.SavedQueryShared))
		if err := e.svc.Delete(ada.ctx, ada.rc, "one", q.ETag); err != nil {
			t.Fatal(err)
		}
		mine := e.mustMake(t, ben, "two", core.SavedQueryPersonal)
		if err := e.svc.Delete(ben.ctx, ben.rc, "two", mine.ETag); err != nil {
			t.Fatal(err)
		}
		e.mustMake(t, ben, "three", core.SavedQueryShared)

		doc := func(area, title, text string) string {
			return `{"area":"` + area + `","spec":` + string(promql(text)) + `,"title":"` + title + `"}`
		}
		made := func(doc string) string { return `[{"op":"add","path":"","value":` + doc + `}]` }
		gone := func(doc string) string {
			return `[{"op":"test","path":"","value":` + doc + `},{"op":"remove","path":""}]`
		}
		moved := func(area string) string { return `{"op":"replace","path":"/area","value":"` + area + `"}` }
		title := func(s string) string { return `{"op":"replace","path":"/title","value":"` + s + `"}` }
		text := func(s string) string { return `{"op":"replace","path":"/spec/queries/0/text","value":"` + s + `"}` }
		want := [][3]string{
			{"saved_query.create one", ada.name, made(doc("personal", "Query one", "one"))},
			{"saved_query.update one", ada.name, "[" + text("secret") + "," + title("Secret") + "]"},
			{"saved_query.update one", ada.name, "[" + moved("shared") + "," + text("open") + "," + title("Open") + "]"},
			{"saved_query.update one", ben.name, "[" + title("Ben's") + "]"},
			{"saved_query.update one", ben.name, "[" + moved("personal") + "," + title("Secret") + "]"},
			{"saved_query.update one", ben.name, "[" + moved("shared") + "]"},
			{"saved_query.delete one", ada.name, gone(doc("shared", "Secret", "open"))},
			{"saved_query.create two", ben.name, made(doc("personal", "Query two", "two"))},
			{"saved_query.delete two", ben.name, gone(doc("personal", "Query two", "two"))},
			{"saved_query.create three", ben.name, made(doc("shared", "Query three", "three"))},
		}
		names := map[string]string{ada.rc.Actor.ID.String(): ada.name, ben.rc.Actor.ID.String(): ben.name}
		rows := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT action || ' ' || resource_id, actor_id::text, coalesce(diff::text, ''), resource_kind, request_id FROM audit_events WHERE action LIKE 'saved_query.%' ORDER BY at")
		if len(rows) != len(want) {
			t.Fatalf("%d events, want %d: %v", len(rows), len(want), rows)
		}
		for i, r := range rows {
			diff := ""
			if r[2] != "" {
				diff = canonical(t, r[2])
			}
			if got := [3]string{r[0], names[r[1]], diff}; got != want[i] || r[3] != "saved_query" || r[4] != "itest-1" {
				t.Errorf("event %d:\n%v\nwant\n%v", i, r, want[i])
			}
		}
	})
}

// itest:audit-subjects (T11-017), of saved queries: the entries of a deleted query keep its id, and so do those of the next one with its uid.
func TestAuditSubjects(t *testing.T) {
	each(t, func(t *testing.T, e *env) {
		ada := e.user(t, "Ada", core.RoleEditor)
		ids := map[uuid.UUID]string{}
		save := func(as string, area core.SavedQueryArea) core.SavedQuery {
			t.Helper()
			q := e.mustMake(t, ada, "one", area)
			ids[uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM saved_queries WHERE uid = 'one'"))] = as
			return q
		}
		q, err := e.change(ada, save("first", core.SavedQueryShared), titled("Other"))
		if err != nil {
			t.Fatal(err)
		}
		if err := e.svc.Delete(ada.ctx, ada.rc, "one", q.ETag); err != nil {
			t.Fatal(err)
		}
		save("second", core.SavedQueryPersonal)
		got := ""
		for _, a := range storetest.AuditEntries(t, e.tdb.SuperURL, e.org) {
			got += a.Action + " " + ids[a.Subject] + ", "
		}
		if got != "saved_query.create first, saved_query.update first, saved_query.delete first, saved_query.create second, " {
			t.Errorf("entries: %s", got)
		}
		if n := storetest.BrokenAudit(t, e.tdb.SuperURL, e.org, store.AuditHash); n != 0 {
			t.Errorf("%d don't verify", n)
		}
	})
}
