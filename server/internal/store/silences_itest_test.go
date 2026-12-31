//go:build itest

package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

var silenceBy = core.Actor{Kind: core.ActorUser, ID: uuid.MustParse("00000000-0000-0000-0000-000000000005")}

// inOrg runs fn in a transaction of the application's role.
func inOrg(t *testing.T, d *Db, org core.OrgID, fn func(ctx context.Context, tx *OrgTx) error) {
	t.Helper()
	if err := d.Tx(itestCtx(t), org, fn); err != nil {
		t.Fatal(err)
	}
}

func addSilence(t *testing.T, d *Db, org core.OrgID, uid string, ws ...SilenceWindow) SilenceRow {
	t.Helper()
	r := SilenceRow{ID: uuid.New(), UID: uid, Etag: 1, Scope: []byte(`{"rules": ["r"]}`), Schedule: []byte(`{"until": 1}`), Reason: "disk swap",
		LastEnd: ws[len(ws)-1].End, CreatedAt: ws[0].Start, CreatedBy: silenceBy}
	inOrg(t, d, org, func(ctx context.Context, tx *OrgTx) error {
		ok, err := tx.InsertSilence(ctx, r, ws)
		if err == nil && !ok {
			err = errors.New("the uid is taken")
		}
		return err
	})
	return r
}

func windowsOf(t *testing.T, d *Db, org core.OrgID, id uuid.UUID) string {
	t.Helper()
	var out []string
	inOrg(t, d, org, func(ctx context.Context, tx *OrgTx) error {
		ws, err := tx.SilenceWindows(ctx, id)
		for _, w := range ws {
			s := w.Start.Format("15:04") + "-" + w.End.Format("15:04")
			if w.PlannedEnd != nil {
				s += " not " + w.PlannedEnd.Format("15:04")
			}
			out = append(out, s)
		}
		return err
	})
	return strings.Join(out, ", ")
}

// TestSilenceTablesTenancy (T11-003): neither of two organisations reads or writes the other's silences, windows or marks, with the
// same uid in both; and nothing is there without an organisation.
func TestSilenceTablesTenancy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			t0 := time.Date(2027, 1, 5, 1, 0, 0, 0, time.UTC)
			w := SilenceWindow{Start: t0, End: t0.Add(2 * time.Hour)}
			sa, sb := addSilence(t, d, a, "same", w), addSilence(t, d, b, "same", w)
			for org, id := range map[core.OrgID]uuid.UUID{a: sa.ID, b: sb.ID} {
				storetest.Exec(t, db.SuperURL, `INSERT INTO silenced_alerts (org_id, rule_id, labels_hash, starts_at, state, silence_id, muted_from)
					VALUES ($1, gen_random_uuid(), '\x0102030405060708', now(), 'firing', $2, now())`, uuid.UUID(org), id)
			}
			inOrg(t, d, a, func(ctx context.Context, tx *OrgTx) error {
				got, err := tx.ActiveSilences(ctx, t0)
				if err != nil {
					return err
				}
				if len(got) != 1 || got[0].ID != sa.ID {
					t.Errorf("a's active silences: %+v", got)
				}
				if ws, err := tx.SilenceWindows(ctx, sb.ID); err != nil || len(ws) != 0 {
					t.Errorf("b's windows for a: %v, %v", ws, err)
				}
				other := sb
				other.UpdatedAt, other.UpdatedBy = t0, silenceBy
				if _, err := tx.UpdateSilence(ctx, other, true, true, []SilenceWindow{}); !errors.Is(err, ErrSilenceChanged) {
					t.Errorf("a updates b's silence: %v", err)
				}
				return nil
			})
			for _, sql := range []string{"UPDATE %s SET org_id = org_id", "DELETE FROM %s"} {
				for _, table := range []string{"silenced_alerts", "silence_windows", "silences"} {
					storetest.OrgExec(t, db.AppURL, a, fmt.Sprintf(sql, table))
				}
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT (SELECT string_agg(id::text, ',') FROM silences) || ' ' || (SELECT count(*) FROM silence_windows) || ' ' ||
				(SELECT count(*) FROM silenced_alerts)`); got != sb.ID.String()+" 1 1" {
				t.Errorf("after a deleted all it sees: %q, want b's alone", got)
			}
			if got := storetest.OrgExecCode(t, db.AppURL, a, `INSERT INTO silence_windows (org_id, silence_id, starts_at, ends_at) VALUES ($1, $2, now(), now())`,
				uuid.UUID(b), sb.ID); got != "42501" {
				t.Errorf("a writes b's window: SQLSTATE %q, want 42501", got)
			}
			if got := storetest.QueryString(t, db.AppURL, "SELECT count(*)::text FROM silences"); got != "0" {
				t.Errorf("%s silences without an organisation", got)
			}
		})
	}
}

// TestSilenceStore: a silence holds from its start until before its end; what a person ended stays ended whatever is written
// later; a change needs the version that was read; and a silence that is ended can't be changed.
func TestSilenceStore(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-a")
			t0 := time.Date(2027, 1, 5, 1, 0, 0, 0, time.UTC)
			h := func(n float64) time.Time { return t0.Add(time.Duration(n * float64(time.Hour))) }
			r := addSilence(t, d, org, "nightly", SilenceWindow{Start: h(0), End: h(2)}, SilenceWindow{Start: h(4), End: h(6)}, SilenceWindow{Start: h(8), End: h(10)})
			active := func(at time.Time) int {
				t.Helper()
				n := 0
				inOrg(t, d, org, func(ctx context.Context, tx *OrgTx) error {
					got, err := tx.ActiveSilences(ctx, at)
					n = len(got)
					if n == 1 && (got[0].UID != "nightly" || got[0].By != silenceBy || got[0].Reason != "disk swap" || !got[0].End.After(at)) {
						t.Errorf("active: %+v", got[0])
					}
					return err
				})
				return n
			}
			for at, want := range map[time.Time]int{h(0).Add(-time.Microsecond): 0, h(0): 1, h(2).Add(-time.Microsecond): 1, h(2): 0, h(3): 0, h(5): 1} {
				if got := active(at); got != want {
					t.Errorf("at %v: %d active, want %d", at, got, want)
				}
			}
			update := func(r SilenceRow, ended bool, ws []SilenceWindow) (etag int64, err error) {
				r.UpdatedAt, r.UpdatedBy = h(1), silenceBy
				err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) (err error) {
					etag, err = tx.UpdateSilence(ctx, r, ended, true, ws)
					return err
				})
				return etag, err
			}
			planned := h(2)
			etag, err := update(r, false, []SilenceWindow{{Start: h(0), End: h(1), PlannedEnd: &planned, EndedBy: silenceBy}, {Start: h(4), End: h(7)}})
			if err != nil || etag != 2 {
				t.Fatalf("ending a window: %d, %v", etag, err)
			}
			if got := windowsOf(t, d, org, r.ID); got != "01:00-02:00 not 03:00, 05:00-08:00" {
				t.Errorf("after it: %s", got)
			}
			if active(h(1.5)) != 0 || active(h(5)) != 1 {
				t.Error("the window that was ended is active, or the next one isn't")
			}
			if _, err := update(r, false, nil); !errors.Is(err, ErrSilenceChanged) {
				t.Errorf("an update over the old version: %v", err)
			}
			// A writer that got it wrong: neither the drop nor the write touches the row.
			r.Etag = 2
			if _, err = update(r, false, []SilenceWindow{{Start: h(0), End: h(3)}}); err != nil {
				t.Fatal(err)
			}
			r.Etag = 3
			if _, err = update(r, false, []SilenceWindow{{Start: h(5), End: h(6)}}); err != nil {
				t.Fatal(err)
			}
			if got := windowsOf(t, d, org, r.ID); got != "01:00-02:00 not 03:00, 06:00-07:00" {
				t.Errorf("after two more writes: %s", got)
			}
			// Without windows only the rest changes.
			r.Etag, r.Reason = 4, "disk swap, day 2"
			if _, err = update(r, false, nil); err != nil || windowsOf(t, d, org, r.ID) != "01:00-02:00 not 03:00, 06:00-07:00" {
				t.Errorf("a change of the reason: %v, %s", err, windowsOf(t, d, org, r.ID))
			}
			r.Etag = 5
			if _, err = update(r, true, nil); err != nil || active(h(5.5)) != 0 {
				t.Errorf("ended, but it is active (%v)", err)
			}
			r.Etag = 6
			if _, err = update(r, false, nil); !errors.Is(err, ErrSilenceChanged) {
				t.Errorf("an update of an ended one: %v", err)
			}
			inOrg(t, d, org, func(ctx context.Context, tx *OrgTx) error {
				got, ok, err := tx.SilenceForUpdate(ctx, "nightly")
				if err != nil || !ok || got.Etag != 6 || got.Reason != "disk swap, day 2" || got.EndedAt == nil || got.EndedBy != silenceBy || got.CreatedBy != silenceBy {
					t.Errorf("the row: %+v, %v, %v", got, ok, err)
				}
				if ok, err := tx.InsertSilence(ctx, SilenceRow{ID: uuid.New(), UID: "nightly", Scope: []byte("{}"), Schedule: []byte("{}"), Reason: "again", CreatedBy: silenceBy}, nil); ok || err != nil {
					t.Errorf("a uid that is taken: %v, %v", ok, err)
				}
				_, ok, err = tx.SilenceForUpdate(ctx, "other")
				if ok {
					t.Error("a silence that isn't there")
				}
				return err
			})
		})
	}
}

// TestSilencesLock: a save waits for the deadlines being decided and they for it, but not one deadline for another nor one
// organisation for another; the time is the database's after the wait.
func TestSilencesLock(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			try := func(org core.OrgID, shared bool) string {
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					if err := tx.SetLockTimeout(ctx, 200*time.Millisecond); err != nil {
						return err
					}
					if shared {
						_, err := tx.LockSilencesShared(ctx)
						return err
					}
					_, err := tx.LockSilences(ctx)
					return err
				})
				return SQLState(err)
			}
			inOrg(t, d, a, func(ctx context.Context, tx *OrgTx) error {
				if _, err := tx.LockSilencesShared(ctx); err != nil {
					return err
				}
				if s, x, o := try(a, true), try(a, false), try(b, false); s != "" || x != "55P03" || o != "" {
					t.Errorf("beside a deadline: another deadline %q, a save %q, another organisation's save %q", s, x, o)
				}
				return nil
			})
			inOrg(t, d, a, func(ctx context.Context, tx *OrgTx) error {
				var began time.Time
				if err := tx.tx.QueryRow(ctx, "SELECT now()").Scan(&began); err != nil {
					return err
				}
				time.Sleep(20 * time.Millisecond)
				at, err := tx.LockSilences(ctx)
				if err != nil {
					return err
				}
				if !at.After(began.Add(15 * time.Millisecond)) {
					t.Errorf("the time %v is that of the transaction's start %v", at, began)
				}
				if s, o := try(a, true), try(b, true); s != "55P03" || o != "" {
					t.Errorf("beside a save: a deadline %q, another organisation's %q", s, o)
				}
				return nil
			})
		})
	}
}

// TestRulePlaces: where a rule is. A folder that is gone reads as the root, and a board that is deleted, or in somebody's
// Personal area, or that the link no longer means, isn't there.
func TestRulePlaces(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-a")
			o := uuid.UUID(org)
			exec := func(sql string) { t.Helper(); storetest.Exec(t, db.SuperURL, sql, o) }
			exec(`INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/')`)
			exec(`INSERT INTO folders (org_id, id, uid, title, path, parent_id) SELECT $1, gen_random_uuid(), 'infra', 'Infra', '/infra/', id FROM folders WHERE org_id = $1 AND uid = 'root'`)
			exec(`INSERT INTO folders (org_id, id, uid, title, path, parent_id) SELECT $1, gen_random_uuid(), 'db', 'DB', '/infra/db/', id FROM folders WHERE org_id = $1 AND uid = 'infra'`)
			exec(`INSERT INTO folders (org_id, id, uid, title, path, parent_id, deleted_at) SELECT $1, gen_random_uuid(), 'gone', 'Gone', '/gone/', id, now() FROM folders WHERE org_id = $1 AND uid = 'root'`)
			exec(`INSERT INTO folders (org_id, id, uid, title, path, managed_by, owner_id) VALUES ($1, gen_random_uuid(), 'mine', 'Personal', '/mine/', 'system', gen_random_uuid())`)
			for uid, folder := range map[string]string{"b1": "db", "b2": "root", "b-deleted": "db", "b-personal": "mine", "b-again": "db"} {
				exec(`INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag) SELECT $1, gen_random_uuid(), '` + uid + `', id, 't', 1, 1 FROM folders WHERE org_id = $1 AND uid = '` + folder + `'`)
			}
			exec(`UPDATE boards SET deleted_at = now() WHERE org_id = $1 AND uid = 'b-deleted'`)
			ids := map[string]uuid.UUID{}
			for uid, folder := range map[string]string{"in-db": "db", "in-root": "root", "in-gone": "gone"} {
				id := uuid.New()
				ids[uid] = id
				storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
					SELECT $1, $2, $3, id, $2, 't', 'threshold', 1, 1, 0 FROM folders WHERE org_id = $1 AND uid = $4`, o, id, uid, folder)
			}
			for board, panels := range map[string][]string{"b1": {"p1", "p2"}, "b2": {"p1"}, "b-deleted": {"p1"}, "b-personal": {"p1"}, "b-again": {"p1"}, "b-none": {"p1"}} {
				for _, p := range panels {
					storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rule_links (org_id, rule_id, board_uid, panel_id, refs, origin, source_board_version, source_query_hash, rule_query_hash, board_gone)
						VALUES ($1, $2, $3, $4, '{A}', $5, 1, sha256('x'), sha256('x'), $3 = 'b-again')`, o, ids["in-db"], board, p, board == "b1" && p == "p1")
				}
			}
			inOrg(t, d, org, func(ctx context.Context, tx *OrgTx) error {
				got, err := tx.RulePlaces(ctx, []uuid.UUID{ids["in-db"], ids["in-root"], ids["in-gone"], uuid.New()})
				if err != nil {
					return err
				}
				if len(got) != 3 {
					t.Errorf("%d places, want 3", len(got))
				}
				for uid, want := range map[string]RulePlace{"in-db": {"/infra/db/", []string{"b1", "b2"}}, "in-root": {Path: "/"}, "in-gone": {Path: "/"}} {
					if p := got[ids[uid]]; p.Path != want.Path || !slices.Equal(p.Boards, want.Boards) {
						t.Errorf("%s: %+v, want %+v", uid, p, want)
					}
				}
				return nil
			})
			other := newOrg(t, db, "org-b")
			inOrg(t, d, other, func(ctx context.Context, tx *OrgTx) error {
				got, err := tx.RulePlaces(ctx, []uuid.UUID{ids["in-db"]})
				if len(got) != 0 {
					t.Errorf("another organisation sees %v", got)
				}
				return err
			})
		})
	}
}

// TestSilencedAlertNotice: a mark that begins or ends reaches the alert feed; any other write doesn't.
func TestSilencedAlertNotice(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-a")
			now := time.Now().UTC()
			s := addSilence(t, d, org, "s", SilenceWindow{Start: now, End: now.Add(time.Hour)})
			rule := uuid.New()
			want := uuid.UUID(org).String() + ":" + rule.String() + ":0102030405060708"
			l := storetest.Listen(t, db.SuperURL, "dash_alert_feed")
			do := func(sql string) { t.Helper(); storetest.OrgExec(t, db.AppURL, org, sql) }
			do(fmt.Sprintf(`INSERT INTO silenced_alerts (org_id, rule_id, labels_hash, starts_at, state, silence_id, muted_from)
				VALUES ('%s', '%s', '\x0102030405060708', now(), 'firing', '%s', now())`, uuid.UUID(org), rule, s.ID))
			if got := l.Next(t, 5*time.Second); got != want {
				t.Errorf("begin: %q, want %q", got, want)
			}
			do("UPDATE silenced_alerts SET muted_to = NULL")
			do("UPDATE silenced_alerts SET muted_to = now()")
			if got := l.Next(t, 5*time.Second); got != want {
				t.Errorf("end: %q, want %q", got, want)
			}
			do("NOTIFY dash_alert_feed, 'last'")
			if got := l.Next(t, 5*time.Second); got != "last" {
				t.Errorf("one notice too many: %q", got)
			}
		})
	}
}

// schema52 is a database at schema 52 with a row of every tenant table for two organisations, and bulk rows of the first in the
// tables that migration 53 changes.
func schema52(t *testing.T, c storetest.Cluster, bulk int) (*storetest.TestDB, uuid.UUID) {
	t.Helper()
	db := storetest.NewDB(t, c)
	migrateTo(t, db, 52)
	var orgs []uuid.UUID
	for _, slug := range []string{"org-1", "org-2"} {
		org := uuid.New()
		orgs = append(orgs, org)
		for _, table := range insertOrder {
			if !strings.HasPrefix(table, "silence") {
				storetest.Exec(t, db.SuperURL, fixtures[table].insert, org, uuid.New(), slug)
			}
		}
	}
	org := orgs[0]
	s := storetest.OpenSession(t, db.SuperURL)
	s.String("SELECT set_config('pulsus.dispatcher', '3', false)")
	s.String("SELECT set_config('session_replication_role', 'replica', false)")
	for _, sql := range []string{
		`INSERT INTO nflog (org_id, lineage_id, seq, idem_key, route_id, group_key, firing, resolved, firing_set_hash, resolved_set_hash, reason, jobs, window_start, sent_at, fence)
			SELECT $1, id, g + 1, sha256(int4send(g)), 'default', 'k', '[]', '[]', '\x00', '\x00', (ARRAY['first','new_alerts','some_resolved','all_resolved','repeat','reset'])[1 + g % 6], 1, now(), now(), 1
			FROM nflog_lineages, generate_series(1, $2) g WHERE org_id = $1`,
		`INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, rule_id, next_flush_at, created_at, fencing)
			SELECT $1, sha256(int4send(g)), 'default', 'k' || g, gen_random_uuid(), now(), now(), 1 FROM generate_series(1, $2 / 10) g`,
		`INSERT INTO notify_alerts (org_id, group_hash, alert_key, starts_at, state, rule_id, labels, event_id, origin, ends_at)
			SELECT $1, sha256(int4send(g / 10)), substring(sha512(int4send(g)) from 1 for 24), now(), 'firing', gen_random_uuid(), '{"host": "db"}', g, now(), CASE WHEN g % 3 = 0 THEN now() END FROM generate_series(1, $2) g`,
		`INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, integration_kind, kind, due_at, max_attempts, timeout_ms, expires_at, fencing, payload, status, done_at, order_key, order_seq)
			SELECT $1, gen_random_uuid(), sha256(int4send(g)), c.id, 'hook', 0, 'webhook', 'notification', now() + make_interval(secs => g % 100 - 50), 6, 10000, now() + interval '1 day', 1, '{"v": 1}',
			CASE WHEN g % 20 = 0 THEN 'pending' ELSE 'delivered' END, CASE WHEN g % 20 <> 0 THEN now() END, sha256(int4send(g)), g FROM contact_points c, generate_series(1, $2) g WHERE c.org_id = $1`,
	} {
		if _, err := s.Rows(sql, org, bulk); err != nil {
			t.Fatalf("%.60s: %v", sql, err)
		}
	}
	storetest.Exec(t, db.SuperURL, "ANALYZE")
	return db, org
}

// TestMigrationKeepsData (T11-012): every row of every table is byte for byte the same after migration 53, in the same files, also in
// tables of many rows, and the migration itself takes a moment. The indexes and the checks are there afterwards.
func TestMigrationKeepsData(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _ := schema52(t, c, 100000)
			s := storetest.OpenSession(t, db.SuperURL)
			before := map[string]string{}
			tables := strings.Fields(storetest.QueryString(t, db.SuperURL, `SELECT string_agg(c.relname, ' ') FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> 'goose_db_version'`))
			state := func(table string) string {
				t.Helper()
				return s.String(`SELECT count(*) || ' ' || coalesce(md5(string_agg(h, '' ORDER BY h)), '') || ' ' || pg_relation_filenode('public.` + table + `') FROM
					(SELECT md5((to_jsonb(x) - '{muted_by,unmuted_at,look_at,regular_at,after_mute}'::text[])::text) AS h FROM public.` + table + ` x) y`)
			}
			for _, table := range tables {
				before[table] = state(table)
			}
			t0 := time.Now()
			if _, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{FS: storetest.AheadFS(t, 53), Seed: testSeed, SkipFollowUps: true}); err != nil {
				t.Fatal(err)
			}
			took := time.Since(t0)
			if took > 5*time.Second {
				t.Errorf("the migration took %v", took)
			}
			checks := func() string {
				return s.String(`SELECT string_agg(convalidated::text, ' ') FROM pg_constraint WHERE conname IN ('nflog_reason_check', 'notify_digests_cause_check')`)
			}
			indexes := func() string {
				return s.String(`SELECT coalesce(string_agg(c.relname || ' ' || i.indisvalid, ', ' ORDER BY c.relname), '') FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
					WHERE c.relname IN ('notify_alerts_open', 'notify_groups_look', 'delivery_jobs_claim')`)
			}
			if got := checks() + "; " + indexes(); got != "false false; " {
				t.Errorf("right after the migration: %q; it scanned a table that holds rows", got)
			}
			t0 = time.Now()
			migrateTo(t, db, 53)
			t.Logf("the migration %v, its follow-ups %v", took, time.Since(t0))
			if got := checks() + "; " + indexes(); got != "true true; delivery_jobs_claim true, notify_alerts_open true, notify_groups_look true" {
				t.Errorf("after the follow-ups: %q", got)
			}
			for _, table := range tables {
				if after := state(table); after != before[table] {
					t.Errorf("%s changed: %s, before %s", table, after, before[table])
				}
			}
			if got := s.String(`SELECT (SELECT count(*) FROM notify_alerts WHERE muted_by IS NOT NULL OR unmuted_at IS NOT NULL) + (SELECT count(*) FROM delivery_jobs WHERE after_mute)
				+ (SELECT count(*) FROM notify_groups WHERE look_at IS NOT NULL OR regular_at IS NOT NULL OR muted_by IS NOT NULL) || ''`); got != "0" {
				t.Errorf("%s rows are marked", got)
			}
			oids := func() string {
				return s.String("SELECT string_agg(oid::text, ' ' ORDER BY oid) FROM pg_class WHERE relname IN ('notify_alerts_open', 'notify_groups_look', 'delivery_jobs_claim')")
			}
			o := oids()
			migrateTo(t, db, 53)
			if oids() != o {
				t.Error("a second migrate built a valid index again")
			}
			for sql, want := range map[string]string{
				"UPDATE nflog SET reason = 'unmuted' WHERE seq = 2":      "",
				"UPDATE nflog SET reason = 'other' WHERE seq = 2":        "23514",
				"UPDATE notify_digests SET cause = 'after_mute'":         "",
				"UPDATE notify_digests SET cause = 'other'":              "23514",
				"UPDATE nflog SET reason = 'all_resolved' WHERE seq = 2": "",
			} {
				if got := storetest.ExecCode(t, db.SuperURL, "SET pulsus.dispatcher = '3'; "+sql); got != want {
					t.Errorf("%s: SQLSTATE %q, want %q", sql, got, want)
				}
			}
		})
	}
}

// TestMigration53BesideWriter: the migration beside a server that works. A transaction that has written to one of the tables and stays open keeps
// the migration waiting, and nobody else for more than a moment, whichever table it is and in whatever order others take them.
func TestMigration53BesideWriter(t *testing.T) {
	const most = 2500 * time.Millisecond
	for _, c := range storetest.Clusters(t) {
		for _, table := range []string{"delivery_jobs", "notify_groups", "notify_alerts", "nflog", "notify_digests", "orgs"} {
			t.Run(c.Name+"/"+table, func(t *testing.T) {
				t.Parallel()
				db := storetest.NewDB(t, c)
				migrateTo(t, db, 52)
				commit := storetest.InTx(t, db.SuperURL, "LOCK TABLE "+table+" IN ROW EXCLUSIVE MODE")
				done := make(chan error, 1)
				go func() {
					_, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{FS: storetest.AheadFS(t, 53), Seed: testSeed})
					done <- err
				}()
				stop := make(chan struct{})
				type wait struct {
					longest time.Duration
					err     error
				}
				waits := make(chan wait, 2)
				for _, order := range []string{"notify_groups, notify_alerts, nflog, notify_digests, delivery_jobs, orgs", "delivery_jobs, notify_digests, nflog, notify_alerts, notify_groups"} {
					go func() {
						l, err := storetest.Reader(db.SuperURL, "BEGIN; LOCK TABLE "+strings.ReplaceAll(order, ", ", " IN ROW EXCLUSIVE MODE; LOCK TABLE ")+" IN ROW EXCLUSIVE MODE; COMMIT; SELECT pg_sleep(0.02)", stop)
						waits <- wait{l, err}
					}()
				}
				time.Sleep(4 * time.Second)
				select {
				case err := <-done:
					t.Fatalf("the migration didn't wait: %v", err)
				default:
				}
				commit()
				if err := <-done; err != nil {
					t.Errorf("after it ended: %v", err)
				}
				close(stop)
				for range 2 {
					if w := <-waits; w.err != nil || w.longest > most {
						t.Errorf("a writer waited %v (%v), want %v at most", w.longest, w.err, most)
					}
				}
			})
		}
	}
}

// TestClaimPlanAfter53: with 100 000 jobs, 5 000 of them unfinished, the claim of schema 52, which an older worker runs, still reads the unfinished ones over
// an index and is as quick; and the claim of new alerts reads them alone by the new index, however many marked ones wait.
func TestClaimPlanAfter53(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, o := schema52(t, c, 100000)
			org := core.OrgID(o)
			type result struct {
				plan string
				took time.Duration
			}
			old, err := os.ReadFile("testdata/claim_v52.sql")
			if err != nil {
				t.Fatal(err)
			}
			rec := &planRecorder{}
			_, _ = dbgen.New(rec).ClaimDeliveryJobs(itestCtx(t), dbgen.ClaimDeliveryJobsParams{Worker: pgUUID(uuid.New()), OrgID: pgUUID(org), N: 32,
				LatestKinds: testOrder.LatestKinds, PassMs: testOrder.PassAfter.Milliseconds()})
			oldArgs := []any{uuid.New(), o, testOrder.LatestKinds, testOrder.PassAfter.Milliseconds(), 32}
			claim := func() (r result) {
				d := openApp(t, db)
				for i := range 5 {
					err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
						if err := tx.tx.QueryRow(ctx, "EXPLAIN (FORMAT JSON) "+string(old), oldArgs...).Scan(&r.plan); err != nil {
							return err
						}
						if err := tx.DisableJIT(ctx); err != nil { // as the claim does
							return err
						}
						t0 := time.Now()
						got, err := tx.tx.Exec(ctx, string(old), oldArgs...)
						if took := time.Since(t0); i == 0 || took < r.took {
							r.took = took
						}
						if got.RowsAffected() != 32 {
							t.Errorf("claimed %d jobs, want 32", got.RowsAffected())
						}
						return err
					})
					if err != nil {
						t.Fatal(err)
					}
				}
				return r
			}
			before := claim()
			migrateTo(t, db, 53)
			storetest.Exec(t, db.SuperURL, "ANALYZE delivery_jobs")
			after := claim()
			t.Logf("a claim took %v before and %v after", before.took, after.took)
			if after.took > 3*before.took+20*time.Millisecond {
				t.Errorf("the claim is slower: %v, before %v", after.took, before.took)
			}
			nodes := func(plan string, fn func(planNode)) {
				var doc []struct {
					Plan planNode `json:"Plan"`
				}
				if err := json.Unmarshal([]byte(plan), &doc); err != nil || len(doc) != 1 {
					t.Fatalf("plan: %v", err)
				}
				doc[0].Plan.walk(fn)
			}
			reads := func(plan string) string {
				var out []string
				nodes(plan, func(n planNode) {
					if n.Index != "" || n.Relation == "delivery_jobs" && n.Type == "Seq Scan" {
						out = append(out, n.Type+" "+n.Index+" "+n.IndexCond)
					}
				})
				return strings.Join(out, "\n")
			}
			t.Logf("before:\n%s\nafter:\n%s", reads(before.plan), reads(after.plan))
			// The row security keeps the planner from comparing the due time in either index, so it reads all of the organisation's
			// unfinished jobs, as before, and either index will do.
			byIndex := false
			nodes(after.plan, func(n planNode) {
				if n.Type == "Seq Scan" && n.Relation == "delivery_jobs" {
					t.Error("the claim reads the whole table")
				}
				byIndex = byIndex || n.Index == "delivery_jobs_ready" || n.Index == "delivery_jobs_claim"
			})
			if !byIndex {
				t.Error("the claim doesn't read the unfinished jobs over an index")
			}
			// A backlog of messages after a mute, all due before the new ones.
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET after_mute = true, due_at = now() - interval '1 hour' WHERE done_at IS NULL AND order_seq % 200 <> 0")
			storetest.Exec(t, db.SuperURL, "ANALYZE delivery_jobs")
			var plan string
			if err := openApp(t, db).Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				return tx.tx.QueryRow(ctx, "EXPLAIN (FORMAT JSON) "+rec.sql, rec.args...).Scan(&plan)
			}); err != nil {
				t.Fatal(err)
			}
			byMark := false
			nodes(plan, func(n planNode) {
				byMark = byMark || n.Index == "delivery_jobs_claim" && strings.Contains(n.IndexCond, "after_mute")
			})
			if !byMark {
				t.Errorf("the claim of the unmarked jobs reads the marked ones too: %s", plan)
			}
			var took time.Duration
			for i := range 5 {
				if err := openApp(t, db).Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					o, t0 := testOrder, time.Now()
					o.AfterMute = 8
					got, err := tx.ClaimDeliveryJobs(ctx, uuid.New(), 16, o)
					if d := time.Since(t0); i == 0 || d < took {
						took = d
					}
					if len(got) == 0 {
						t.Error("nothing is claimed")
					}
					return err
				}); err != nil {
					t.Fatal(err)
				}
			}
			t.Logf("a claim with a backlog of marked jobs took %v", took)
			if took > 3*before.took+20*time.Millisecond {
				t.Errorf("the claim with a backlog of marked jobs is slower: %v", took)
			}

		})
	}
}
