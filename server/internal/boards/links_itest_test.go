//go:build itest

package boards_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-link-lifecycle, the board side (plan #579 §5): a board's creation against a link to
// its uid, the lock order of the rule and board writers, and their mixed writes.

type linkEnv struct {
	tdb *storetest.TestDB
	app *store.Db
	org core.OrgID
}

func linkCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

func newLinkEnv(t *testing.T, c storetest.Cluster) *linkEnv {
	t.Helper()
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(linkCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	app, err := store.Open(linkCtx(t), tdb.AppURL, 40)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(app.Close)
	st, err := app.InstallState(linkCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	return &linkEnv{tdb: tdb, app: app, org: st.BootstrapOrg}
}

func (e *linkEnv) rc() *core.RequestCtx {
	return &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-links", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
}

// boardsWithUID is a board service whose next board gets uid.
func (e *linkEnv) boardsWithUID(uid string) *boards.Service {
	s := boards.New(e.app, nil)
	s.SetNewUID(func() (string, error) { return uid, nil })
	return s
}

func boardSpec(t *testing.T, title, text string) []byte {
	t.Helper()
	b, err := json.Marshal(map[string]any{"title": title, "sections": []any{},
		"panels": []any{map[string]any{"id": "p-1", "title": "Rate", "grid": map[string]int{"x": 0, "y": 0, "w": 6, "h": 8},
			"query": map[string]string{"lang": "promql", "text": text}, "vis": map[string]string{"kind": "line"}}}})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func hashOf(t *testing.T, text string) string {
	t.Helper()
	h, err := alertlinks.QueryHash([]alertlinks.Query{{Ref: "A", Lang: "promql", Text: text}}, []string{"A"})
	if err != nil {
		t.Fatal(err)
	}
	return h
}

// ruleOn is a rule over A rate(x[5m]) linked to boards' p-1 (source version 1).
func ruleOn(t *testing.T, title string, boardUIDs ...string) []byte {
	t.Helper()
	ref, op, v := "A", "above", 1.0
	r := rulespec.Rule{Title: title, OwnerTeam: "payments", Kind: "threshold",
		Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: "rate(x[5m])"}},
		Condition: rulespec.Condition{Type: "threshold", Ref: &ref, Op: &op, Value: &v}, Interval: "1m", For: "0", Severity: "SEV2"}
	for i, b := range boardUIDs {
		r.Links = append(r.Links, rulespec.Link{Board: b, Panel: "p-1", Refs: []string{"A"}, Origin: i == 0,
			Source: rulespec.LinkSource{BoardVersion: 1, QueryHash: hashOf(t, "rate(x[5m])")}})
	}
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// state is the rule's link row on board: state and checked version, or "none".
func (e *linkEnv) state(t *testing.T, ruleUID, board string) string {
	t.Helper()
	rows := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT l.link_state || coalesce('·' || l.unlinked_reason, '') || '@' || coalesce(l.checked_board_version::text, 'NULL')
		FROM alert_rule_links l JOIN alert_rules r ON r.id = l.rule_id WHERE r.uid = $1 AND l.board_uid = $2`, ruleUID, board)
	if len(rows) != 1 {
		return "none"
	}
	return rows[0][0]
}

// waiters waits until n sessions wait for an advisory lock.
func (e *linkEnv) waiters(t *testing.T, n int64) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted") < n {
		if time.Now().After(deadline) {
			t.Fatalf("fewer than %d advisory lock waiters after 30 s", n)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// wait waits for ch to close, at most 30 s.
func wait(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(30 * time.Second):
		t.Fatalf("%s did not run within 30 s", what)
	}
}

// lockKey is the SQL of a board's link lock key.
const lockKey = "hashtextextended('pulsus.boardlinks:' || $1::uuid::text || ':' || $2::text, 0)"

func TestBoardCreateRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newLinkEnv(t, c)
			ctx := linkCtx(t)

			// (a) The create is held after its insert while a linking rule commits.
			bs := e.boardsWithUID("race-1")
			entered, release := make(chan struct{}), make(chan struct{})
			bs.SetAfterInsert(func() { close(entered); <-release })
			done := make(chan error, 1)
			go func() {
				_, err := bs.CreateBoard(ctx, e.rc(), boardSpec(t, "Race 1", "rate(x[5m])"))
				done <- err
			}()
			wait(t, entered, "(a) the create's hook")
			ra, err := rules.New(e.app, nil).CreateRule(ctx, e.rc(), ruleOn(t, "a", "race-1"))
			if err != nil {
				t.Fatalf("(a) rule: %v", err)
			}
			close(release)
			if err := <-done; err != nil {
				t.Fatalf("(a) board: %v", err)
			}
			if s := e.state(t, ra.UID, "race-1"); s != "inSync@1" {
				t.Errorf("(a) %s, want inSync@1", s)
			}

			// (b) The rule is held after its link lock during the create.
			entered2, release2 := make(chan struct{}), make(chan struct{})
			var once sync.Once
			rs := rules.NewWith(e.app, nil, rules.Options{AfterLinkLock: func() { once.Do(func() { close(entered2); <-release2 }) }})
			ruleDone := make(chan error, 1)
			var rb core.AlertRule
			go func() {
				var err error
				rb, err = rs.CreateRule(ctx, e.rc(), ruleOn(t, "b", "race-2"))
				ruleDone <- err
			}()
			wait(t, entered2, "(b) the rule's hook")
			boardDone := make(chan error, 1)
			go func() {
				_, err := e.boardsWithUID("race-2").CreateBoard(ctx, e.rc(), boardSpec(t, "Race 2", "rate(x[5m])"))
				boardDone <- err
			}()
			e.waiters(t, 1)
			close(release2)
			if err := <-ruleDone; err != nil {
				t.Fatalf("(b) rule: %v", err)
			}
			if err := <-boardDone; err != nil {
				t.Fatalf("(b) board: %v", err)
			}
			if s := e.state(t, rb.UID, "race-2"); s != "inSync@1" {
				t.Errorf("(b) %s, want inSync@1", s)
			}

			// (c) 50 concurrent pairs: no live board's link is boardMissing.
			var wg sync.WaitGroup
			ruleUIDs := make([]string, 50)
			errs := make(chan error, 100)
			for i := range 50 {
				uid := "race-c-" + strconv.Itoa(i)
				wg.Add(2)
				go func() {
					defer wg.Done()
					if _, err := e.boardsWithUID(uid).CreateBoard(ctx, e.rc(), boardSpec(t, uid, "rate(x[5m])")); err != nil {
						errs <- fmt.Errorf("board %s: %w", uid, err)
					}
				}()
				go func() {
					defer wg.Done()
					r, err := rules.New(e.app, nil).CreateRule(ctx, e.rc(), ruleOn(t, uid, uid))
					if err != nil {
						errs <- fmt.Errorf("rule %s: %w", uid, err)
						return
					}
					ruleUIDs[i] = r.UID
				}()
			}
			wg.Wait()
			close(errs)
			for err := range errs {
				t.Fatal(err)
			}
			for i, ru := range ruleUIDs {
				if s := e.state(t, ru, "race-c-"+strconv.Itoa(i)); s != "inSync@1" {
					t.Errorf("(c) pair %d: %s, want inSync@1", i, s)
				}
			}
		})
	}
}

func TestLinkLockOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newLinkEnv(t, c)
			ctx := linkCtx(t)
			x, y := "lo-x", "lo-y"
			for _, uid := range []string{x, y} {
				if _, err := e.boardsWithUID(uid).CreateBoard(ctx, e.rc(), boardSpec(t, uid, "rate(x[5m])")); err != nil {
					t.Fatal(err)
				}
			}
			svc := rules.New(e.app, nil)
			for _, tc := range []struct {
				name string
				r1   func(r1 core.AlertRule) error
				r1On []string
			}{
				{"pin y", func(r1 core.AlertRule) error {
					_, err := svc.PinLink(ctx, e.rc(), r1.UID, r1.ETag, core.RulePin{Board: y, Panel: "p-1", Refs: []string{"A"}})
					return err
				}, []string{x}},
				{"new panel on y", func(r1 core.AlertRule) error {
					_, err := svc.PinLink(ctx, e.rc(), r1.UID, r1.ETag, core.RulePin{Board: y, NewPanel: true})
					return err
				}, []string{x}},
				{"re-sync y", func(r1 core.AlertRule) error {
					_, err := svc.ResyncLink(ctx, e.rc(), r1.UID, y, "p-1", r1.ETag, nil)
					return err
				}, []string{x, y}},
			} {
				t.Run(tc.name, func(t *testing.T) {
					r1, err := svc.CreateRule(ctx, e.rc(), ruleOn(t, "r1 "+tc.name, tc.r1On...))
					if err != nil {
						t.Fatal(err)
					}
					r2, err := svc.CreateRule(ctx, e.rc(), ruleOn(t, "r2 "+tc.name, x))
					if err != nil {
						t.Fatal(err)
					}
					commit := storetest.InTx(t, e.tdb.SuperURL, "SELECT pg_advisory_xact_lock("+lockKey+")", uuid.UUID(e.org), x)
					done := make(chan error, 2)
					go func() { done <- tc.r1(r1) }()
					go func() {
						_, err := svc.SaveRule(ctx, e.rc(), r2.UID, r2.ETag, ruleOn(t, "r2 "+tc.name, y))
						done <- err
					}()
					e.waiters(t, 2)
					if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT pg_try_advisory_xact_lock("+lockKey+")::text", uuid.UUID(e.org), y); got != "true" {
						t.Errorf("the lock of %s is held while both writers wait on %s", y, x)
					}
					commit()
					for range 2 {
						if err := <-done; err != nil {
							t.Errorf("writer: %v (SQLSTATE %q)", err, store.SQLState(err))
						}
					}
				})
			}
		})
	}
}

func TestLockOrderNoDeadlock(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newLinkEnv(t, c)
			ctx := linkCtx(t)
			x, y := "dl-x", "dl-y"
			bsvc := boards.New(e.app, nil)
			for _, uid := range []string{x, y} {
				if _, err := e.boardsWithUID(uid).CreateBoard(ctx, e.rc(), boardSpec(t, uid, "rate(x[5m])")); err != nil {
					t.Fatal(err)
				}
			}
			svc := rules.New(e.app, nil)
			var ruleUIDs []string
			for i := range 4 {
				on := x
				if i%2 == 1 {
					on = y
				}
				r, err := svc.CreateRule(ctx, e.rc(), ruleOn(t, "r"+strconv.Itoa(i), on))
				if err != nil {
					t.Fatal(err)
				}
				ruleUIDs = append(ruleUIDs, r.UID)
			}
			acceptable := func(err error) bool {
				var ce *core.ConflictError
				var rce *core.RuleConflictError
				var ve *rulespec.ValidationError
				return err == nil || errors.As(err, &ce) || errors.As(err, &rce) || errors.As(err, &ve)
			}
			var wg sync.WaitGroup
			errs := make(chan error, 20)
			for g := range 20 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					board := []string{x, y}[g%2]
					uid := ruleUIDs[g%4]
					var err error
					switch g % 4 {
					case 0:
						var cur core.Board
						if cur, err = bsvc.GetBoard(ctx, e.rc(), board); err == nil {
							_, err = bsvc.SaveBoard(ctx, e.rc(), board, cur.ETag, boardSpec(t, board, "rate(x["+strconv.Itoa(g+1)+"m])"), "")
						}
					case 1:
						var cur core.AlertRule
						if cur, err = svc.GetRule(ctx, e.rc(), uid); err == nil {
							_, err = svc.SaveRule(ctx, e.rc(), uid, cur.ETag, ruleOn(t, "r"+strconv.Itoa(g%4), x, y))
						}
					case 2:
						var cur core.AlertRule
						if cur, err = svc.GetRule(ctx, e.rc(), uid); err == nil {
							_, err = svc.PinLink(ctx, e.rc(), uid, cur.ETag, core.RulePin{Board: board, Panel: "p-1", Refs: []string{"A"}})
						}
					default:
						var cur core.AlertRule
						if cur, err = svc.GetRule(ctx, e.rc(), uid); err == nil {
							_, err = svc.SaveRule(ctx, e.rc(), uid, cur.ETag, ruleOn(t, "r"+strconv.Itoa(g%4), board))
						}
					}
					if store.SQLState(err) == "40P01" || !acceptable(err) {
						errs <- fmt.Errorf("goroutine %d: %w (SQLSTATE %q)", g, err, store.SQLState(err))
					}
				}()
			}
			wg.Wait()
			close(errs)
			for err := range errs {
				t.Error(err)
			}
			// Every row is what Evaluate makes of its board's committed head.
			err := e.app.Tx(ctx, e.org, func(ctx context.Context, tx *store.OrgTx) error {
				for _, board := range []string{x, y} {
					lb, err := tx.LinkBoard(ctx, board)
					if err != nil {
						return err
					}
					v, err := linkstate.View(lb)
					if err != nil {
						return err
					}
					links, err := tx.BoardLinkRows(ctx, board)
					if err != nil {
						return err
					}
					if len(links) == 0 {
						return fmt.Errorf("no link rows on %s", board)
					}
					for _, l := range links {
						res := linkstate.Evaluate(v, l.PanelID, l.Refs, l.SourceHash, l.RuleHash)
						got := storetest.QueryString(t, e.tdb.SuperURL, `SELECT link_state || '/' || coalesce(drift, '') || '/' || coalesce(unlinked_reason, '') || '/' || coalesce(checked_board_version::text, 'NULL')
							FROM alert_rule_links WHERE rule_id = $1 AND board_uid = $2 AND panel_id = $3`, l.RuleID, board, l.PanelID)
						if exp := fmt.Sprintf("%s/%s/%s/%d", res.State, res.Drift, res.Reason, lb.Version); got != exp {
							t.Errorf("row %s/%s: %s, want %s", board, l.RuleID, got, exp)
						}
					}
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}
