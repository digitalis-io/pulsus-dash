//go:build itest

package store

import (
	"bytes"
	"context"
	"io/fs"
	"net/netip"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// appendAs56 appends an entry as a server of schema 56 does: with its columns, and a hash that knows no others.
func appendAs56(t *testing.T, db *storetest.TestDB, org core.OrgID) {
	t.Helper()
	ev := core.AuditEvent{ID: uuid.New(), At: time.Now().UTC().Truncate(time.Microsecond), Actor: core.LocalActor(), Action: "board.update", ResourceKind: "board", ResourceID: "b",
		RequestID: "old", Diff: []byte(`[{"op":"add","path":"/n","value":1.0}]`)}
	var prev []byte
	if log := storetest.AuditEntries(t, db.SuperURL, org); len(log) > 0 {
		last := log[len(log)-1]
		prev = last.Hash
		if !ev.At.After(last.At) {
			ev.At = last.At.Add(time.Microsecond)
		}
	}
	h, err := AuditHash(prev, org, ev)
	if err != nil {
		t.Fatal(err)
	}
	storetest.OrgExec(t, db.AppURL, org, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, actor_id, action, resource_kind, resource_id, diff, request_id, token_id, prev_hash, hash)
		VALUES ($1, 13, $2, $3, 'local', $4, 'board.update', 'board', 'b', $5, 'old', NULL, $6, $7)`, uuid.UUID(org), ev.At, ev.ID, ev.Actor.ID, string(ev.Diff), prev, h[:])
	storetest.OrgExec(t, db.AppURL, org, `INSERT INTO audit_chain_heads (org_id, last_at, last_id, last_hash) VALUES ($1, $2, $3, $4)
		ON CONFLICT (org_id) DO UPDATE SET last_at = excluded.last_at, last_id = excluded.last_id, last_hash = excluded.last_hash`, uuid.UUID(org), ev.At, ev.ID, h[:])
}

// itest:audit-hash-fields (T11-012, T11-017): one chain from before migration 57, over it, and with a server of the release before
// beside this one; a subject, a version or an address that was changed, added or taken away is found.
func TestAuditHashNewFields(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			migrateTo(t, db, 56)
			org := bootstrapOrg(t, db)
			appendAs56(t, db, org)
			appendAs56(t, db, org)
			before := storetest.AuditEntries(t, db.SuperURL, org)
			migrateTo(t, db, 57)
			d := openApp(t, db)
			subject := uuid.New()
			add := func(ev core.AuditEvent) core.AuditEvent {
				t.Helper()
				ev.ID, ev.At, ev.Action, ev.ResourceKind, ev.ResourceID = uuid.New(), time.Now(), "board.update", "board", "b"
				ev.Actor.Kind, ev.Actor.ID = core.ActorUser, uuid.New()
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					var err error
					ev, err = tx.AppendAudit(ctx, ev)
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
				return ev
			}
			address := func(s string) core.Actor { return core.Actor{Address: netip.MustParseAddr(s)} }
			full := add(core.AuditEvent{Subject: subject, Version: 7, Actor: address("192.0.2.7")})
			appendAs56(t, db, org)
			add(core.AuditEvent{})
			add(core.AuditEvent{Subject: subject})
			// What inet doesn't hold as it is: an IPv4 address in IPv6, and a zone.
			if got := add(core.AuditEvent{Actor: address("::ffff:192.0.2.8")}).Actor.Address.String(); got != "192.0.2.8" {
				t.Errorf("stored address %s", got)
			}
			if got := add(core.AuditEvent{Actor: address("fe80::1%eth0")}).Actor.Address.String(); got != "fe80::1" {
				t.Errorf("stored address %s", got)
			}
			log := storetest.AuditEntries(t, db.SuperURL, org)
			if n := storetest.BrokenAudit(t, db.SuperURL, org, AuditHash); len(log) != 8 || n != 0 {
				t.Fatalf("%d entries, %d don't hold", len(log), n)
			}
			for i, e := range before {
				if log[i].ID != e.ID || !bytes.Equal(log[i].Hash, e.Hash) {
					t.Errorf("entry %d changed over the migration", i)
				}
			}
			if e := log[2]; e.Subject != subject || e.Version != 7 || e.Actor.Address != netip.MustParseAddr("192.0.2.7") {
				t.Errorf("stored: %+v", e)
			}
			// By hand in the database, one thing at a time.
			for _, set := range []string{"subject_id = gen_random_uuid()", "subject_id = NULL", "subject_version = 8", "subject_version = NULL", "ip = '192.0.2.9'", "ip = NULL"} {
				storetest.Exec(t, db.SuperURL, "UPDATE audit_events SET "+set+" WHERE id = $1", full.ID)
				if storetest.BrokenAudit(t, db.SuperURL, org, AuditHash) == 0 {
					t.Errorf("not found: %s", set)
				}
				storetest.Exec(t, db.SuperURL, "UPDATE audit_events SET subject_id = $2, subject_version = 7, ip = '192.0.2.7' WHERE id = $1", full.ID, subject)
			}
			for _, column := range []string{"subject_id = gen_random_uuid()", "subject_version = 1", "ip = '192.0.2.9'"} {
				name, _, _ := strings.Cut(column, " ")
				storetest.Exec(t, db.SuperURL, "UPDATE audit_events SET "+column+" WHERE id = $1", before[0].ID)
				if storetest.BrokenAudit(t, db.SuperURL, org, AuditHash) == 0 {
					t.Errorf("not found, in an entry from before: %s", column)
				}
				storetest.Exec(t, db.SuperURL, "UPDATE audit_events SET "+name+" = NULL WHERE id = $1", before[0].ID)
			}
			if n := storetest.BrokenAudit(t, db.SuperURL, org, AuditHash); n != 0 {
				t.Errorf("put back, %d don't hold", n)
			}
		})
	}
}

// The mask comes before the hash and before the lock (T11-017): an entry that can't be masked leaves no lock behind, and the stored hash is
// that of what is stored.
func TestAuditMaskBeforeLock(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d, org := openApp(t, db), bootstrapOrg(t, db)
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				ev := core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.LocalActor(), Action: "test", Diff: []byte(`{"a":"ada@example.test"`)}
				if _, err := tx.AppendAudit(ctx, ev); err == nil || tx.AuditLocked() {
					t.Errorf("half a document: %v, locked %v", err, tx.AuditLocked())
				}
				ev.Diff = []byte(`{"a":"ada@example.test"}`)
				ev, err := tx.AppendAudit(ctx, ev)
				if string(ev.Diff) != `{"a":"[redacted-email]"}` {
					t.Errorf("as stored: %s", ev.Diff)
				}
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			if got := string(storetest.AuditEntries(t, db.SuperURL, org)[0].Diff); got != `{"a": "[redacted-email]"}` || storetest.BrokenAudit(t, db.SuperURL, org, AuditHash) != 0 {
				t.Errorf("stored: %s", got)
			}
		})
	}
}

// auditLeafIndexes is "leaf: its valid indexes but those of before migration 57", for the leaf of this month.
func auditLeafIndexes(t *testing.T, db *storetest.TestDB) string {
	t.Helper()
	leaf, _, _ := storetest.Leaf(0)
	return storetest.QueryString(t, db.SuperURL, `SELECT string_agg(regexp_replace(pg_get_indexdef(indexrelid), '^.* USING btree ', ''), '; ' ORDER BY pg_get_indexdef(indexrelid, 2, true), indnatts)
		FROM pg_index WHERE indrelid = $1::text::regclass AND indisvalid AND (pg_get_indexdef(indexrelid) ~ 'subject|token_id' OR indnatts = 4 AND pg_get_indexdef(indexrelid) ~ 'actor_id')`, leaf)
}

const auditIndexes57 = "(org_id, actor_id, action, at); (org_id, subject_id, at) WHERE (subject_id IS NOT NULL); " +
	"(org_id, token_id, at) WHERE (token_id IS NOT NULL); (org_id, token_id, action, at) WHERE (token_id IS NOT NULL)"

// limited57 is the migrations up to 57, with another limit on what it builds indexes of by itself.
func limited57(t *testing.T, limit string) fs.FS {
	t.Helper()
	all, ok := storetest.AheadFS(t, 57).(fstest.MapFS)
	if !ok {
		t.Fatal("not a MapFS")
	}
	n := 0
	for name, f := range all {
		if strings.HasPrefix(name, "00057_") {
			n = bytes.Count(f.Data, []byte("'1 GB'"))
			f.Data = bytes.ReplaceAll(f.Data, []byte("'1 GB'"), []byte("'"+limit+"'"))
		}
	}
	if n != 1 {
		t.Fatalf("the limit stands %d times in migration 57", n)
	}
	return all
}

// itest:audit-index-migration (T11-012, T11-013): migration 57 changes no row; it stops for too much data without an index, and not once the
// indexes were built month by month, which it then takes as they are. A month made later has them too.
func TestMigration57(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			migrateTo(t, db, 56)
			org := bootstrapOrg(t, db)
			storetest.Exec(t, db.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash)
				SELECT $1, 13, now() + g * interval '1 microsecond', gen_random_uuid(), 'local', 'test', sha256(int4send(g)) FROM generate_series(1, 2000) g`, uuid.UUID(org))
			leaf, _, _ := storetest.Leaf(0)
			state := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT (SELECT relfilenode::text FROM pg_class WHERE oid = $1::text::regclass) || ' ' ||
					md5(string_agg((to_jsonb(e) - 'subject_id' - 'subject_version')::text, ',' ORDER BY at)) FROM audit_events e`, leaf)
			}
			before := state()
			migrate := func(limit string) error {
				_, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{FS: limited57(t, limit), Seed: testSeed})
				return err
			}
			stops := func(what string) {
				t.Helper()
				if err := migrate("64 kB"); err == nil || !strings.Contains(err.Error(), "audit_index_size") {
					t.Fatalf("%s: %v, want audit_index_size", what, err)
				}
			}
			stops("no index")
			build := []string{"(org_id, actor_id, action, at)", "(org_id, token_id, at) WHERE token_id IS NOT NULL", "(org_id, token_id, action, at) WHERE token_id IS NOT NULL"}
			for i, def := range build {
				storetest.Exec(t, db.OwnerURL, "CREATE INDEX CONCURRENTLY ON "+leaf+" "+def)
				if i < len(build)-1 {
					stops("only " + def)
				}
			}
			invalid := func(is bool) {
				storetest.Exec(t, db.SuperURL, "UPDATE pg_index SET indisvalid = NOT $2::boolean WHERE indrelid = $1::text::regclass AND pg_get_indexdef(indexrelid) ~ 'token_id, action'", leaf, is)
			}
			invalid(true)
			stops("an index whose build failed")
			invalid(false)
			if err := migrate("64 kB"); err != nil {
				t.Fatalf("with the indexes: %v", err)
			}
			if got := auditLeafIndexes(t, db); got != auditIndexes57 {
				t.Errorf("indexes of %s: %s", leaf, got)
			}
			if after := state(); after != before {
				t.Errorf("rows or files changed: %s, %s", before, after)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM pg_index WHERE NOT indisvalid"); n != 0 {
				t.Errorf("%d indexes aren't valid", n)
			}
			storetest.Exec(t, db.OwnerURL, "DROP TABLE "+leaf)
			storetest.Exec(t, db.OwnerURL, "SELECT public.pulsus_audit_partitions_maintain(1)")
			if got := auditLeafIndexes(t, db); got != auditIndexes57 {
				t.Errorf("indexes of a new month: %s", got)
			}
		})
	}
}

// TestMigration57BesideWriter: an audited change that stays open keeps migration 57 waiting, and no other change for more than a moment.
func TestMigration57BesideWriter(t *testing.T) {
	besideWriter(t, 57, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash)
		SELECT bootstrap_org_id, 13, now(), gen_random_uuid(), 'local', 'test', sha256('x') FROM install_state; SELECT pg_sleep(0.02)`, "audit_events")
}
