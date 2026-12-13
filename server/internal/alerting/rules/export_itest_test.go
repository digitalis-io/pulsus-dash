//go:build itest

package rules

import (
	"bytes"
	"errors"
	"slices"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-export (#672 §5, ALR-102, ALR-103, T11-024): the export's filters, order, read
// filtering, cap, scope and board checks over the store.

// exportFixture is team a's linked and standalone rules, team b's rule and a deleted rule of team
// a; it returns their uids in that order.
func (e *env) exportFixture(t *testing.T) (linked, standalone, teamB, deleted string) {
	t.Helper()
	e.liveBoard(t, e.org, "checkout-overview", "Checkout overview")
	linked = e.createRule(t, e.org, ruleSpec(t, "a linked", "a", "up", "threshold", "SEV2", [][2]string{{"checkout-overview", "p1"}}))
	standalone = e.createRule(t, e.org, ruleSpec(t, "a standalone", "a", "up", "threshold", "SEV3", nil))
	teamB = e.createRule(t, e.org, ruleSpec(t, "b standalone", "b", "up", "threshold", "SEV3", nil))
	deleted = e.createRule(t, e.org, ruleSpec(t, "a deleted", "a", "up", "threshold", "SEV3", nil))
	if err := e.svc.DeleteRule(itestCtx(t), e.rc(e.org), deleted, 1); err != nil {
		t.Fatal(err)
	}
	return linked, standalone, teamB, deleted
}

func uidsOf(x core.RuleExport) []string {
	out := make([]string, 0, len(x.Docs))
	for _, d := range x.Docs {
		out = append(out, d.UID)
	}
	return out
}

var readAll = core.RuleSet{All: true}

func TestExportFiltersAndOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			linked, standalone, teamB, deleted := e.exportFixture(t)
			x, err := e.svc.ExportRules(itestCtx(t), e.rc(e.org), core.RuleFilter{Team: "a", Readable: readAll})
			if err != nil {
				t.Fatal(err)
			}
			want := []string{linked, standalone}
			slices.Sort(want)
			if x.Count != 2 || !slices.Equal(uidsOf(x), want) {
				t.Fatalf("team a: count %d, uids %v; want 2, %v", x.Count, uidsOf(x), want)
			}
			for _, d := range x.Docs {
				r, err := e.svc.GetRule(itestCtx(t), e.rc(e.org), d.UID)
				if err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(d.Spec, r.Spec) || d.Folder != "root" {
					t.Errorf("%s: folder %q, spec %s; want root, %s", d.UID, d.Folder, d.Spec, r.Spec)
				}
			}
			if slices.Contains(uidsOf(x), deleted) || slices.Contains(uidsOf(x), teamB) {
				t.Errorf("team a lists %v", uidsOf(x))
			}
			x, err = e.svc.ExportRules(itestCtx(t), e.rc(e.org), core.RuleFilter{Link: core.LinkLinked, Readable: readAll})
			if err != nil {
				t.Fatal(err)
			}
			if x.Count != 1 || !slices.Equal(uidsOf(x), []string{linked}) {
				t.Errorf("linked: count %d, uids %v; want 1, [%s]", x.Count, uidsOf(x), linked)
			}
			// Limit and After are ignored: every match is exported.
			x, err = e.svc.ExportRules(itestCtx(t), e.rc(e.org), core.RuleFilter{Readable: readAll, Limit: 1,
				After: &core.RuleCursor{UID: "zzz"}})
			if err != nil {
				t.Fatal(err)
			}
			if x.Count != 3 || len(x.Docs) != 3 {
				t.Errorf("no filter: count %d, uids %v; want 3", x.Count, uidsOf(x))
			}
		})
	}
}

func TestExportReadableOnly(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			linked, standalone, teamB, _ := e.exportFixture(t)
			a := &testAuthz{t: t, superURL: e.db.SuperURL, readTeams: map[string]bool{"a": true}}
			svc := NewWith(e.app, nil, Options{Authz: a})
			set, err := a.ReadableRules(itestCtx(t), e.rc(e.org))
			if err != nil {
				t.Fatal(err)
			}
			x, err := svc.ExportRules(itestCtx(t), e.rc(e.org), core.RuleFilter{Readable: set, ReadCheck: authz.ReadFilter(a)})
			if err != nil {
				t.Fatal(err)
			}
			want := []string{linked, standalone}
			slices.Sort(want)
			if x.Count != 2 || !slices.Equal(uidsOf(x), want) || slices.Contains(uidsOf(x), teamB) {
				t.Errorf("readable: count %d, uids %v; want 2, %v", x.Count, uidsOf(x), want)
			}
			// A rule revoked after the readable set was built is dropped by the re-check.
			a.set(func(a *testAuthz) { a.revoked = map[string]bool{linked: true} })
			x, err = svc.ExportRules(itestCtx(t), e.rc(e.org), core.RuleFilter{Readable: set, ReadCheck: authz.ReadFilter(a)})
			if err != nil {
				t.Fatal(err)
			}
			if x.Count != 1 || !slices.Equal(uidsOf(x), []string{standalone}) {
				t.Errorf("revoked: count %d, uids %v; want 1, [%s]", x.Count, uidsOf(x), standalone)
			}
			// An authoriser error fails the export.
			a.set(func(a *testAuthz) { a.readErr = true })
			if _, err := svc.ExportRules(itestCtx(t), e.rc(e.org), core.RuleFilter{Readable: set, ReadCheck: authz.ReadFilter(a)}); err == nil {
				t.Errorf("authoriser down: no error")
			}
		})
	}
}

func TestExportCap(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.exportFixture(t)
			svc := NewWith(e.app, nil, Options{ExportMax: 2})
			x, err := svc.ExportRules(itestCtx(t), e.rc(e.org), core.RuleFilter{Readable: readAll})
			if err != nil {
				t.Fatal(err)
			}
			if x.Docs != nil || x.Count != 3 {
				t.Errorf("over the cap: %d docs, count %d; want none, 3", len(x.Docs), x.Count)
			}
			x, err = svc.ExportRules(itestCtx(t), e.rc(e.org), core.RuleFilter{Team: "a", Readable: readAll})
			if err != nil {
				t.Fatal(err)
			}
			if len(x.Docs) != 2 || x.Count != 2 {
				t.Errorf("at the cap: %d docs, count %d; want 2, 2", len(x.Docs), x.Count)
			}
		})
	}
}

func TestExportScopeAndBoard(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			linked, _, _, _ := e.exportFixture(t)
			rc := e.rc(e.org)
			rc.Scope = core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"service": {"a"}}})
			if _, err := e.svc.ExportRules(itestCtx(t), rc, core.RuleFilter{Readable: readAll}); !errors.Is(err, core.ErrScopeDenied) {
				t.Errorf("restricted scope: %v, want ErrScopeDenied", err)
			}
			a := &testAuthz{t: t, superURL: e.db.SuperURL, denied: map[string]bool{"checkout-overview": true}}
			svc := NewWith(e.app, nil, Options{Authz: a})
			x, err := svc.ExportRules(itestCtx(t), e.rc(e.org), core.RuleFilter{Board: "checkout-overview", Readable: readAll})
			if err != nil {
				t.Fatal(err)
			}
			if x.Count != 0 || len(x.Docs) != 0 {
				t.Errorf("unreadable board: count %d, uids %v; want 0", x.Count, uidsOf(x))
			}
			x, err = e.svc.ExportRules(itestCtx(t), e.rc(e.org), core.RuleFilter{Board: "checkout-overview", Readable: readAll})
			if err != nil {
				t.Fatal(err)
			}
			if x.Count != 1 || !slices.Equal(uidsOf(x), []string{linked}) {
				t.Errorf("readable board: count %d, uids %v; want 1, [%s]", x.Count, uidsOf(x), linked)
			}
		})
	}
}
