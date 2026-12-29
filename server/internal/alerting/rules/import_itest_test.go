//go:build itest

package rules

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

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-import (#682 §5, ALR-103, T11-019, T11-020, T16-036): the dry run, the all-or-none
// commit under its digest, restore under the same id, and the refusals, over the store.

// yamlDoc is one import document of spec (any JSON object) as part A writes it.
func yamlDoc(t *testing.T, uid, folder string, spec []byte) string {
	t.Helper()
	b, err := ruleyaml.Document(ruleyaml.Doc{UID: uid, Folder: folder, Spec: spec})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// headDoc is the live or deleted rule's head as an import document.
func (e *env) headDoc(t *testing.T, uid string) string {
	t.Helper()
	spec := storetest.QueryString(t, e.db.SuperURL, `SELECT v.spec::text FROM alert_rules r JOIN alert_rule_versions v
		ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version WHERE r.uid = $1`, uid)
	return yamlDoc(t, uid, "root", []byte(spec))
}

func dryRun(t *testing.T, svc *Service, rc *core.RequestCtx, body string) core.RuleImportReport {
	t.Helper()
	rep, err := svc.ImportRules(itestCtx(t), rc, []byte(body), core.RuleImportRequest{DryRun: true})
	if err != nil {
		t.Fatalf("dry run: %v", err)
	}
	return rep
}

func commit(svc *Service, ctx context.Context, rc *core.RequestCtx, body, digest string) (core.RuleImportReport, error) {
	return svc.ImportRules(ctx, rc, []byte(body), core.RuleImportRequest{Digest: digest})
}

// actions are the report's items as "uid:action" (and ":reason" when refused).
func actions(rep core.RuleImportReport) []string {
	out := make([]string, 0, len(rep.Items))
	for _, it := range rep.Items {
		s := it.UID + ":" + string(it.Action)
		if it.Reason != "" {
			s += ":" + string(it.Reason)
		}
		out = append(out, s)
	}
	return out
}

// importWrites is what a refused or dry import must leave as it was: e.writes, the pause spans
// and every rule's pause flag and deletion.
func (e *env) importWrites(t *testing.T) string {
	t.Helper()
	return e.writes(t) + " " + storetest.QueryString(t, e.db.SuperURL, `SELECT count(*)::text || '/' || count(resumed_at)::text FROM rule_pause_spans`) +
		" " + storetest.QueryString(t, e.db.SuperURL, `SELECT coalesce(string_agg(uid || ':' || paused || ':' || (deleted_at IS NULL), ',' ORDER BY uid), '') FROM alert_rules`)
}

// importFixture is live U (the file changes its title), live N (the file has its head), deleted D
// and the new uid c-new, in that order in the file.
func (e *env) importFixture(t *testing.T) (u, n, d string, body string) {
	t.Helper()
	u = e.createRule(t, e.org, ruleSpec(t, "U", "a", "up", "threshold", "SEV2", nil))
	n = e.createRule(t, e.org, ruleSpec(t, "N", "a", "up", "threshold", "SEV2", nil))
	d = e.createRule(t, e.org, ruleSpec(t, "D", "a", "up", "threshold", "SEV2", nil))
	dDoc := e.headDoc(t, d)
	if err := e.svc.DeleteRule(itestCtx(t), e.rc(e.org), d, 1); err != nil {
		t.Fatal(err)
	}
	body = yamlDoc(t, u, "root", ruleSpec(t, "U renamed", "a", "up", "threshold", "SEV2", nil)) + e.headDoc(t, n) + dDoc +
		yamlDoc(t, "c-new", "root", ruleSpec(t, "C", "a", "up", "threshold", "SEV2", nil))
	return u, n, d, body
}

func TestImportDryRunWritesNothing(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			u, n, d, body := e.importFixture(t)
			before := e.importWrites(t)
			rep := dryRun(t, e.svc, e.rc(e.org), body)
			want := []string{u + ":update", n + ":unchanged", d + ":restore", "c-new:create"}
			if !slices.Equal(actions(rep), want) || !rep.Committable || !rep.DryRun || !strings.HasPrefix(rep.Digest, "sha256:") || len(rep.Digest) != 71 {
				t.Fatalf("report %v committable %v digest %q, want %v", actions(rep), rep.Committable, rep.Digest, want)
			}
			if rep.Items[0].Title != "U renamed" || rep.Items[3].Index != 3 || rep.Items[0].Line != 1 {
				t.Errorf("items %+v", rep.Items)
			}
			if after := e.importWrites(t); after != before {
				t.Errorf("a dry run wrote: %s, want %s", after, before)
			}
			if again := dryRun(t, e.svc, e.rc(e.org), body); again.Digest != rep.Digest {
				t.Errorf("digest %s then %s", rep.Digest, again.Digest)
			}
		})
	}
}

func TestImportCommit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			u, n, d, body := e.importFixture(t)
			if _, err := e.svc.SetPaused(itestCtx(t), e.rc(e.org), u, 1, core.PauseOn); err != nil {
				t.Fatal(err)
			}
			nETag := e.etagOf(t, n)
			rep := dryRun(t, e.svc, e.rc(e.org), body)
			out, err := commit(e.svc, itestCtx(t), e.rc(e.org), body, rep.Digest)
			if err != nil {
				t.Fatalf("commit: %v", err)
			}
			if out.DryRun || out.Digest != rep.Digest || !slices.Equal(actions(out), actions(rep)) {
				t.Errorf("commit report %+v", out)
			}
			if v := []int64{out.Items[0].Version, out.Items[1].Version, out.Items[2].Version, out.Items[3].Version}; !slices.Equal(v, []int64{2, 0, 2, 1}) {
				t.Errorf("versions written %v, want [2 0 2 1]", v)
			}
			q := func(sql string, args ...any) string { return storetest.QueryString(t, e.db.SuperURL, sql, args...) }
			row := func(uid string) string {
				return q(`SELECT head_version || '/' || paused || '/' || (deleted_at IS NULL) || '/' || eval_epoch FROM alert_rules WHERE uid = $1`, uid)
			}
			spans := func(uid string) string {
				return q(`SELECT count(*)::text || '/' || count(*) FILTER (WHERE s.resumed_at IS NULL)::text FROM rule_pause_spans s
					JOIN alert_rules r ON r.id = s.rule_id WHERE r.uid = $1`, uid)
			}
			source := func(uid string) string {
				return q(`SELECT v.source FROM alert_rule_versions v JOIN alert_rules r ON r.id = v.rule_id AND v.version = r.head_version WHERE r.uid = $1`, uid)
			}
			audit := func(uid string) string {
				return q(`SELECT action FROM audit_events WHERE resource_id = $1 ORDER BY at DESC, action LIMIT 1`, uid)
			}
			if got := row("c-new"); got != "1/true/true/0" || spans("c-new") != "1/1" || source("c-new") != "import" || audit("c-new") != "alert_rule.import.create" {
				t.Errorf("C: %s spans %s source %s audit %s", got, spans("c-new"), source("c-new"), audit("c-new"))
			}
			if got := row(u); got != "2/true/true/0" || source(u) != "import" || audit(u) != "alert_rule.import.update" || spans(u) != "1/1" {
				t.Errorf("U: %s spans %s source %s audit %s, want 2/true/true/0 (still paused)", got, spans(u), source(u), audit(u))
			}
			if got := row(d); got != "2/true/true/1" || spans(d) != "1/1" || source(d) != "import" || audit(d) != "alert_rule.import.restore" {
				t.Errorf("D: %s spans %s source %s audit %s, want 2/true/true/1 with one open span", got, spans(d), source(d), audit(d))
			}
			if got := e.etagOf(t, n); got != nETag || row(n) != "1/false/true/0" {
				t.Errorf("N: etag %s row %s, want %s unchanged", got, row(n), nETag)
			}
			if r, err := e.svc.GetRule(itestCtx(t), e.rc(e.org), d); err != nil || r.Title != "D" || !r.Paused {
				t.Errorf("restored D: %+v %v", r.RuleSummary, err)
			}
		})
	}
}

func TestImportAllOrNone(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			_, n, _, body := e.importFixture(t)
			e.manage(t, n, "git:ops")
			before := e.importWrites(t)
			rep := dryRun(t, e.svc, e.rc(e.org), body)
			if rep.Committable || rep.Items[1].Action != core.ImportRefused || rep.Items[1].Reason != core.ImportManaged {
				t.Fatalf("report %v committable %v, want N refused managed", actions(rep), rep.Committable)
			}
			_, err := commit(e.svc, itestCtx(t), e.rc(e.org), body, rep.Digest)
			var re *core.ImportRefusedError
			if !errors.As(err, &re) || re.Report.Digest != rep.Digest || re.Report.Committable {
				t.Errorf("commit: %v, want *ImportRefusedError with the report", err)
			}
			if after := e.importWrites(t); after != before {
				t.Errorf("a refused commit wrote: %s, want %s", after, before)
			}
		})
	}
}

func TestImportChanged(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			u, _, _, body := e.importFixture(t)
			rep := dryRun(t, e.svc, e.rc(e.org), body)
			if _, err := e.svc.SaveRule(itestCtx(t), e.rc(e.org), u, 1, ruleSpec(t, "U saved", "a", "up", "threshold", "SEV2", nil)); err != nil {
				t.Fatal(err)
			}
			before := e.importWrites(t)
			if _, err := commit(e.svc, itestCtx(t), e.rc(e.org), body, rep.Digest); !errors.Is(err, core.ErrImportChanged) {
				t.Errorf("commit after a save: %v, want ErrImportChanged", err)
			}
			if after := e.importWrites(t); after != before {
				t.Errorf("a changed commit wrote: %s, want %s", after, before)
			}
		})
	}
}

// pairBodies are two files of the new uids x and y, in opposite orders.
func pairBodies(t *testing.T, x, y string) (string, string) {
	t.Helper()
	sx := yamlDoc(t, x, "root", ruleSpec(t, "X", "a", "up", "threshold", "SEV2", nil))
	sy := yamlDoc(t, y, "root", ruleSpec(t, "Y", "a", "up", "threshold", "SEV2", nil))
	return sx + sy, sy + sx
}

func TestImportOpposingOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			// A is held before its COMMIT while B starts: B waits on A's uid locks, then finds the
			// rows A wrote and refuses (its dry run saw none).
			bodyA, bodyB := pairBodies(t, "x-0", "y-0")
			repA, repB := dryRun(t, e.svc, e.rc(e.org), bodyA), dryRun(t, e.svc, e.rc(e.org), bodyB)
			held, release := make(chan struct{}), make(chan struct{})
			svcA := New(e.app, nil)
			svcA.beforeCommit = func(context.Context) { close(held); <-release }
			errA := make(chan error, 1)
			go func() { _, err := commit(svcA, itestCtx(t), e.rc(e.org), bodyA, repA.Digest); errA <- err }()
			<-held
			errB := make(chan error, 1)
			go func() { _, err := commit(e.svc, itestCtx(t), e.rc(e.org), bodyB, repB.Digest); errB <- err }()
			time.Sleep(300 * time.Millisecond)
			close(release)
			if err := <-errA; err != nil {
				t.Errorf("A: %v", err)
			}
			if err := <-errB; !errors.Is(err, core.ErrImportChanged) {
				t.Errorf("B: %v, want ErrImportChanged", err)
			}
			// Twenty unheld pairs race: one writes both rules, the other is refused; no deadlock.
			for i := 1; i <= 20; i++ {
				x, y := fmt.Sprintf("x-%d", i), fmt.Sprintf("y-%d", i)
				bodyA, bodyB := pairBodies(t, x, y)
				repA, repB := dryRun(t, e.svc, e.rc(e.org), bodyA), dryRun(t, e.svc, e.rc(e.org), bodyB)
				var wg sync.WaitGroup
				errs := make([]error, 2)
				for k, b := range []struct{ body, digest string }{{bodyA, repA.Digest}, {bodyB, repB.Digest}} {
					wg.Go(func() { _, errs[k] = commit(e.svc, itestCtx(t), e.rc(e.org), b.body, b.digest) })
				}
				wg.Wait()
				ok, changed := 0, 0
				for _, err := range errs {
					switch {
					case err == nil:
						ok++
					case errors.Is(err, core.ErrImportChanged):
						changed++
					default:
						t.Errorf("pair %d: %v", i, err)
					}
				}
				if ok != 1 || changed != 1 {
					t.Errorf("pair %d: %v, want one commit and one ErrImportChanged", i, errs)
				}
				if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rules WHERE uid = ANY($1)", []string{x, y}); n != 2 {
					t.Errorf("pair %d: %d rules, want 2", i, n)
				}
			}
		})
	}
}

func TestImportUnreadableLooksUnknown(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			org2 := e.newOrg(t, "other")
			for _, org := range []core.OrgID{e.org, org2} {
				e.liveBoard(t, org, "k", "K")
				e.liveBoard(t, org, "shared", "Shared")
			}
			// Org 1 holds three team-b rules the caller cannot read: live, deleted, and one whose
			// head a newer server stored, linked to board k.
			live := e.createRule(t, e.org, ruleSpec(t, "B live", "b", "up", "threshold", "SEV2", nil))
			gone := e.createRule(t, e.org, ruleSpec(t, "B deleted", "b", "up", "threshold", "SEV2", nil))
			if err := e.svc.DeleteRule(itestCtx(t), e.rc(e.org), gone, 1); err != nil {
				t.Fatal(err)
			}
			newer := e.createRule(t, e.org, ruleSpec(t, "B newer", "b", "up", "threshold", "SEV2", [][2]string{{"k", "p-1"}}))
			storetest.Exec(t, e.db.SuperURL, `UPDATE alert_rule_versions v SET schema_version = 99 FROM alert_rules r
				WHERE r.id = v.rule_id AND v.version = r.head_version AND r.uid = $1`, newer)
			var body string
			for _, uid := range []string{live, gone, newer} {
				body += yamlDoc(t, uid, "root", ruleSpec(t, "Mine "+uid, "a", "up", "threshold", "SEV2", [][2]string{{"shared", "p-1"}}))
			}
			a := &testAuthz{t: t, superURL: e.db.SuperURL, readTeams: map[string]bool{"a": true}}
			svc := NewWith(e.app, nil, Options{Authz: a})
			// Board k's link lock is held elsewhere: the import never waits on it.
			hold := storetest.InTx(t, e.db.SuperURL, "SELECT pg_advisory_xact_lock(hashtextextended('pulsus.boardlinks:' || $1::uuid::text || ':k', 0))", uuid.UUID(e.org))
			defer hold()
			ctx, cancel := context.WithTimeout(itestCtx(t), 10*time.Second)
			defer cancel()
			r1, err := svc.ImportRules(ctx, e.rc(e.org), []byte(body), core.RuleImportRequest{DryRun: true})
			if err != nil {
				t.Fatalf("org 1 dry run: %v", err)
			}
			r2, err := svc.ImportRules(ctx, e.rc(org2), []byte(body), core.RuleImportRequest{DryRun: true})
			if err != nil {
				t.Fatalf("org 2 dry run: %v", err)
			}
			j1, _ := json.Marshal(r1)
			j2, _ := json.Marshal(r2)
			if string(j1) != string(j2) {
				t.Errorf("unreadable rules differ from unused uids:\n%s\n%s", j1, j2)
			}
			if !slices.Equal(actions(r1), []string{live + ":create", gone + ":create", newer + ":create"}) || !r1.Committable {
				t.Errorf("org 1: %v", actions(r1))
			}
			before := e.importWrites(t)
			start := time.Now()
			if _, err := commit(svc, ctx, e.rc(e.org), body, r1.Digest); !errors.Is(err, core.ErrImportChanged) {
				t.Errorf("org 1 commit: %v, want ErrImportChanged", err)
			}
			if d := time.Since(start); d > 5*time.Second {
				t.Errorf("the commit took %v", d)
			}
			if after := e.importWrites(t); after != before {
				t.Errorf("org 1 commit wrote: %s, want %s", after, before)
			}

			// A rule of team a the caller may read but not write is refused, forbidden.
			mine := e.createRule(t, e.org, ruleSpec(t, "A", "a", "up", "threshold", "SEV2", nil))
			a.set(func(a *testAuthz) { a.noWrite = map[string]bool{"a": true} })
			rep, err := svc.ImportRules(ctx, e.rc(e.org), []byte(yamlDoc(t, mine, "root", ruleSpec(t, "A2", "a", "up", "threshold", "SEV2", nil))),
				core.RuleImportRequest{DryRun: true})
			if err != nil || len(rep.Items) != 1 || rep.Items[0].Reason != core.ImportForbidden || rep.Items[0].Forbidden == nil ||
				rep.Items[0].Forbidden.Permission != core.PermRuleWrite || rep.Committable {
				t.Errorf("read-only a: %+v %v, want refused forbidden alert.rule.write", rep, err)
			}
		})
	}
}

func TestImportRefusals(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			root := e.createRule(t, e.org, ruleSpec(t, "Root", "a", "up", "threshold", "SEV2", nil))
			storetest.Exec(t, e.db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'f2', 'F2', '/f2/')", uuid.UUID(e.org))
			ok := func(title string) []byte { return ruleSpec(t, title, "a", "up", "threshold", "SEV2", nil) }
			noTitle := specMap(t, func(m map[string]any) { m["title"] = "" })
			tenant := specMap(t, func(m map[string]any) { m["tenant"] = "nope" })
			body := yamlDoc(t, "", "root", ok("1")) + yamlDoc(t, "Bad_Uid", "root", ok("2")) + yamlDoc(t, strings.Repeat("a", 41), "root", ok("3")) +
				yamlDoc(t, "export", "root", ok("4")) + yamlDoc(t, "twice", "root", ok("5")) + yamlDoc(t, "twice", "root", ok("6")) +
				yamlDoc(t, "in-nope", "nope", ok("7")) + yamlDoc(t, root, "f2", ok("8")) + yamlDoc(t, "untitled", "root", noTitle) +
				yamlDoc(t, "tenant", "root", tenant)
			before := e.importWrites(t)
			rep := dryRun(t, e.svc, e.rc(e.org), body)
			got := make([]string, 0, len(rep.Items))
			for _, it := range rep.Items {
				s := string(it.Action) + ":" + string(it.Reason)
				for _, f := range it.Errors {
					s += " " + f.Pointer + " " + f.Key
				}
				got = append(got, s)
			}
			want := []string{
				"refused:invalid /metadata/uid import.metadata.uid.invalid",
				"refused:invalid /metadata/uid import.metadata.uid.invalid",
				"refused:invalid /metadata/uid import.metadata.uid.invalid",
				"refused:reservedUid", "create:", "refused:duplicateUid", "refused:unknownFolder", "refused:folderMove",
				"refused:invalid /spec/title rule.title.invalid",
				"refused:invalid /spec/tenant rule.tenant.unknown",
			}
			if !slices.Equal(got, want) || rep.Committable {
				t.Errorf("items:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
			}
			var re *core.ImportRefusedError
			if _, err := commit(e.svc, itestCtx(t), e.rc(e.org), body, rep.Digest); !errors.As(err, &re) {
				t.Errorf("commit: %v, want *ImportRefusedError", err)
			}
			h := handler(e.svc, e.org)
			r := doImport(t, h, "?dryRun=false&digest="+rep.Digest, body)
			if r.status != http.StatusUnprocessableEntity {
				t.Errorf("commit route: %d %s, want 422", r.status, r.raw)
			}
			if after := e.importWrites(t); after != before {
				t.Errorf("refused imports wrote: %s, want %s", after, before)
			}
		})
	}
}

// doImport posts body to the import route with query.
func doImport(t *testing.T, h http.Handler, query, body string) resp {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, rulesPath+"/import"+query, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/yaml")
	return serve(h, req)
}

func TestImportBoardMissing(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			body := yamlDoc(t, "lost", "root", ruleSpec(t, "Lost", "a", "up", "threshold", "SEV2", [][2]string{{"gone", "p"}}))
			rep := dryRun(t, e.svc, e.rc(e.org), body)
			if len(rep.Items) != 1 || rep.Items[0].Action != core.ImportCreate ||
				!slices.Equal(rep.Items[0].BoardMissing, []core.RuleLinkRef{{Board: "gone", Panel: "p"}}) {
				t.Fatalf("report %+v", rep)
			}
			if _, err := commit(e.svc, itestCtx(t), e.rc(e.org), body, rep.Digest); err != nil {
				t.Fatalf("commit: %v", err)
			}
			if got := e.linkRow(t, "lost", "gone"); got[0] != "unlinked" || got[2] != "boardMissing" {
				t.Errorf("link row %v, want unlinked boardMissing", got)
			}
			items, _, _, err := e.svc.ListRules(itestCtx(t), e.rc(e.org), core.RuleFilter{Readable: readAll, Limit: 10})
			if err != nil || len(items) != 1 || items[0].LinkSummary.Reason != "boardMissing" {
				t.Errorf("list: %+v %v, want reason boardMissing", items, err)
			}
		})
	}
}

// A restored rule keeps its instances' rows, with what the dispatcher was last told of each; until the next tick, which starts them anew,
// none is shown as firing or acknowledged.
func TestImportRestoreStartsAnew(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			uid := e.createRule(t, e.org, ruleSpec(t, "R", "a", "up", "threshold", "SEV2", nil))
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since, fired_at,
				fencing, eval_state, history_since, flags, acked_by, acked_at, acked_episode) SELECT org_id, id, int8send(7), '{"job":"a"}', '{"job":"a"}', 'firing', now(), now(), 1,
				'{"state":"firing"}', now(), 1, gen_random_uuid(), now(), 0 FROM alert_rules WHERE uid = $1`, uid)
			body := e.headDoc(t, uid)
			if err := e.svc.DeleteRule(itestCtx(t), e.rc(e.org), uid, 1); err != nil {
				t.Fatal(err)
			}
			rep := dryRun(t, e.svc, e.rc(e.org), body)
			if _, err := commit(e.svc, itestCtx(t), e.rc(e.org), body, rep.Digest); err != nil || !slices.Equal(actions(rep), []string{uid + ":restore"}) {
				t.Fatalf("restore: %v %v", actions(rep), err)
			}
			if got := storetest.QueryString(t, e.db.SuperURL, `SELECT i.state || ' ' || (i.eval_state->>'state') || ' ' || (i.fired_at IS NULL) || ' ' || (i.acked_by IS NULL) || ' ' || i.flags
				|| ' ' || (i.episode > i.acked_episode) || ' ' || r.starts_fresh FROM alert_instances i JOIN alert_rules r ON r.id = i.rule_id WHERE r.uid = $1`, uid); got != "normal firing true true 0 true true" {
				t.Errorf("the instance after the restore: %s", got)
			}
			if got := storetest.QueryString(t, e.db.SuperURL, `SELECT r.paused || '/' || count(s.*) FILTER (WHERE s.resumed_at IS NULL) FROM alert_rules r
				LEFT JOIN rule_pause_spans s ON s.rule_id = r.id WHERE r.uid = $1 GROUP BY r.paused`, uid); got != "true/1" {
				t.Errorf("paused/open spans %s, want true/1", got)
			}
			rc := e.rc(e.org)
			rc.Scope = core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"service": {"a"}}})
			if _, err := e.svc.ImportRules(itestCtx(t), rc, []byte(body), core.RuleImportRequest{DryRun: true}); !errors.Is(err, core.ErrScopeDenied) {
				t.Errorf("restricted scope: %v, want ErrScopeDenied", err)
			}
		})
	}
}

// TestImportOwnerChangeRace (T16-036): a target that changes owner between the commit's read
// check and its row lock, or whose row is held, and an unused uid another create takes meanwhile,
// all answer the same generic 409, writing nothing.
func TestImportOwnerChangeRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			a := &testAuthz{t: t, superURL: e.db.SuperURL, readTeams: map[string]bool{"a": true}}
			var bodies []string
			for _, mode := range []string{"moved", "held", "taken"} {
				target := e.createRule(t, e.org, ruleSpec(t, "T "+mode, "a", "up", "threshold", "SEV2", nil))
				unused := "v-" + mode
				body := yamlDoc(t, target, "root", ruleSpec(t, "T2 "+mode, "a", "up", "threshold", "SEV2", nil)) +
					yamlDoc(t, unused, "root", ruleSpec(t, "V", "a", "up", "threshold", "SEV2", nil))
				var hold func()
				seam := func() {
					switch mode {
					case "moved", "held":
						sql := `UPDATE alert_rule_versions v SET spec = jsonb_set(v.spec, '{ownerTeam}', '"b"') FROM alert_rules r
							WHERE r.id = v.rule_id AND v.version = r.head_version AND r.uid = $1`
						if mode == "moved" {
							storetest.Exec(t, e.db.SuperURL, sql, target)
							return
						}
						hold = storetest.InTx(t, e.db.SuperURL, "SELECT 1 FROM alert_rules WHERE uid = $1 FOR UPDATE", target)
					case "taken":
						storetest.Exec(t, e.db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
							SELECT r.org_id, gen_random_uuid(), $2, r.folder_id, r.owner_sa_id, 'V', 'threshold', 1, 1, 0 FROM alert_rules r WHERE r.uid = $1`, target, unused)
					}
				}
				svc := NewWith(e.app, nil, Options{Authz: a, AfterReadCheck: seam})
				rep := dryRun(t, svc, e.rc(e.org), body)
				before := e.importWrites(t)
				start := time.Now()
				r := doImport(t, authzHandler(svc, e.org, a), "?dryRun=false&digest="+rep.Digest, body)
				took := time.Since(start)
				if hold != nil {
					if took > time.Second {
						t.Errorf("%s: answered after %v, want within 1 s", mode, took)
					}
					hold()
				}
				if r.status != http.StatusConflict {
					t.Errorf("%s: %d %s, want 409", mode, r.status, r.raw)
				}
				bodies = append(bodies, string(r.raw))
				if mode != "taken" {
					if after := e.importWrites(t); after != before {
						t.Errorf("%s: wrote %s, want %s", mode, after, before)
					}
				}
			}
			if bodies[0] != bodies[1] || bodies[1] != bodies[2] {
				t.Errorf("409 bodies differ:\n%s", strings.Join(bodies, "\n"))
			}
		})
	}
}

// authzHandler is the gateway over svc for org with the authoriser a.
func authzHandler(svc core.AlertRules, org core.OrgID, a core.Authorizer) http.Handler {
	return gateway.New(gateway.Deps{AlertRules: svc, Org: org, Authz: a})
}
