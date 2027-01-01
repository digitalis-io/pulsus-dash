//go:build itest

package auditlog_test

import (
	"context"
	"log/slog"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/auditlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func live() uint64 {
	runtime.GC()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.HeapAlloc
}

// itest:audit-export (ENT-018): 50,000 entries, and 40 whose diffs are 2 MB each: every one that was there when the export began comes once, the newest first, with its diff, and never more than
// a few MB are held. The export is an entry itself, which isn't in it. When the database goes it ends with an error.
func TestAuditExport(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
			defer cancel()
			tdb := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation", Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatal(err)
			}
			db, err := store.Open(ctx, tdb.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			st, err := db.InstallState(ctx)
			if err != nil {
				t.Fatal(err)
			}
			pol, err := redact.NewLoader(redact.LoaderOptions{Logger: slog.New(slog.DiscardHandler)})
			if err != nil {
				t.Fatal(err)
			}
			org := uuid.UUID(st.BootstrapOrg)
			for k := -2; k < 0; k++ {
				storetest.CreateLeaf(t, tdb.OwnerURL, k)
			}
			storetest.Exec(t, tdb.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, resource_kind, resource_id, diff, hash)
				SELECT $1, 13, now() - g * interval '1 minute', gen_random_uuid(), 'system', CASE WHEN g % 100 = 0 THEN 'user.update' ELSE 'alert_rule.update' END, CASE WHEN g % 100 = 0 THEN 'user' ELSE 'alert_rule' END, 'r-' || g % 997,
					'[{"op": "add", "path": "/title", "value": "A title"}]', sha256(int4send(g)) FROM generate_series(1, 50000) g`, org)
			storetest.Exec(t, tdb.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, resource_kind, resource_id, diff, hash)
				SELECT $1, 13, now() - interval '1 hour' - g * interval '1 second', gen_random_uuid(), 'system', 'alert_rule.create', 'alert_rule', 'big',
					jsonb_build_object('text', (SELECT string_agg(md5(g || ' ' || i), '') FROM generate_series(1, 65536) i)), sha256('x') FROM generate_series(1, 40) g`, org)
			log, rc := auditlog.New(db, pol), &core.RequestCtx{Org: st.BootstrapOrg, Actor: core.LocalActor(), RequestID: "itest"}
			total := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM audit_events")

			base, most := live(), uint64(0)
			next, err := log.AuditExport(ctx, rc, core.AuditFilter{}, "csv")
			if err != nil {
				t.Fatal(err)
			}
			n, big, pages, last, more := int64(0), 0, 0, time.Now().Add(time.Hour), true
			for more {
				var page []core.AuditView
				if page, more, err = next(ctx); err != nil {
					t.Fatal(err)
				}
				for _, v := range page {
					if !v.At.Before(last) || v.Action == "audit.export" || !v.HasDiff || v.Diff == nil {
						t.Fatalf("after %s: %s %s, a diff %t", last, v.At, v.Action, v.Diff != nil)
					}
					if last = v.At; len(v.Diff) > 1<<21 {
						big++
					}
				}
				if n, pages = n+int64(len(page)), pages+1; len(page) > 500 {
					t.Errorf("a page of %d", len(page))
				}
				if pages == 1 { // what comes later isn't in it
					storetest.Exec(t, tdb.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash) SELECT $1, 13, clock_timestamp(), gen_random_uuid(), 'system', 'session.close', sha256('x')`, org)
				}
				if pages < 60 || pages%10 == 0 {
					most = max(most, live())
				}
				runtime.KeepAlive(page)
			}
			if n != total || big != 40 {
				t.Errorf("%d entries, %d large ones; want %d and 40", n, big, total)
			}
			if most > base+20<<20 {
				t.Errorf("%d MB more in memory", (most-base)>>20)
			}
			t.Logf("%d pages, at most %d MB more in memory", pages, (max(most, base)-base)>>20)

			next, err = log.AuditExport(ctx, rc, core.AuditFilter{Kinds: []string{"user"}, From: last, Before: last.Add(1000 * time.Minute)}, "jsonl")
			if err != nil {
				t.Fatal(err)
			}
			if page, more, err := next(ctx); err != nil || more || len(page) != 10 || page[0].ResourceKind != "user" {
				t.Errorf("with a filter: %d entries, more %t, %v", len(page), more, err)
			}
			own, _, err := log.AuditEntries(ctx, rc, core.AuditFilter{Kinds: []string{"organisation"}}, 10)
			if err != nil || len(own) != 2 || own[0].Action != "audit.export" || own[0].ResourceID != org.String() || own[0].RequestID != "itest" || string(own[1].Values) != `{"filter":{},"format":"csv"}` ||
				!strings.Contains(string(own[0].Values), `"kind":["user"]`) || !strings.Contains(string(own[0].Values), `"format":"jsonl"`) {
				t.Errorf("the entries about the exports: %+v, %v", own, err)
			}

			if next, err = log.AuditExport(ctx, rc, core.AuditFilter{}, "csv"); err != nil {
				t.Fatal(err)
			}
			if _, more, err := next(ctx); err != nil || !more {
				t.Fatal(more, err)
			}
			db.Close()
			if page, more, err := next(ctx); err == nil {
				t.Errorf("without the database: %d entries, more %t", len(page), more)
			}
		})
	}
}
