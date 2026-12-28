//go:build itest

package store

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func migrateTo(t *testing.T, db *storetest.TestDB, v int64) {
	t.Helper()
	if _, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{FS: storetest.AheadFS(t, v), Seed: testSeed}); err != nil {
		t.Fatalf("migrate to %d: %v", v, err)
	}
}

// itest:audit-hash-chain (T11-017, #60 §3): a chain written before migration 51 and gone on with after it, with and without a token,
// verifies; a token_id that was changed, taken away or added doesn't.
func TestAuditHashToken(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			migrateTo(t, db, 50)
			org := bootstrapOrg(t, db)
			// As the release before wrote it: the same function, without the column.
			var prev []byte
			at := time.Now().Add(-time.Minute).UTC().Truncate(time.Microsecond)
			for i := range 3 {
				ev := core.AuditEvent{ID: uuid.New(), At: at.Add(time.Duration(i) * time.Second), Actor: core.Actor{Kind: core.ActorUser, ID: uuid.New()}, Action: "board.update", ResourceKind: "board", ResourceID: "b",
					RequestID: "r", Diff: json.RawMessage(`[{"op":"add"}]`)}
				h, err := AuditHash(prev, org, ev)
				if err != nil {
					t.Fatal(err)
				}
				storetest.Exec(t, db.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, actor_id, action, resource_kind, resource_id, diff, request_id, prev_hash, hash)
					VALUES ($1, 13, $2, $3, 'user', $4, 'board.update', 'board', 'b', $5, 'r', $6, $7)`, uuid.UUID(org), ev.At, ev.ID, ev.Actor.ID, string(ev.Diff), prev, h[:])
				prev = h[:]
				storetest.Exec(t, db.SuperURL, `INSERT INTO audit_chain_heads (org_id, last_at, last_id, last_hash) VALUES ($1, $2, $3, $4)
					ON CONFLICT (org_id) DO UPDATE SET last_at = excluded.last_at, last_id = excluded.last_id, last_hash = excluded.last_hash`, uuid.UUID(org), ev.At, ev.ID, prev)
			}
			migrateTo(t, db, 51)
			d := openApp(t, db)
			token := uuid.New()
			for _, k := range []uuid.UUID{uuid.Nil, token, uuid.Nil} {
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.AppendAudit(ctx, core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.Actor{Kind: core.ActorServiceAccount, ID: uuid.New(), Token: k}, Action: "board.create", ResourceKind: "board", ResourceID: "b", RequestID: "r"})
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			verify := func() int { // how many rows hold
				t.Helper()
				ok := 0
				var prev []byte
				for _, r := range storetest.QueryRows(t, db.SuperURL, `SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), id::text, actor_kind, actor_id::text, coalesce(token_id::text, ''), action, coalesce(diff::text, ''), encode(hash, 'hex')
					FROM audit_events ORDER BY at`) {
					at, err := time.Parse(time.RFC3339Nano, r[0])
					if err != nil {
						t.Fatal(err)
					}
					ev := core.AuditEvent{ID: uuid.MustParse(r[1]), At: at, Actor: core.Actor{Kind: core.ActorKind(r[2]), ID: uuid.MustParse(r[3])}, Action: r[5], ResourceKind: "board", ResourceID: "b", RequestID: "r"}
					if r[4] != "" {
						ev.Actor.Token = uuid.MustParse(r[4])
					}
					if r[6] != "" {
						ev.Diff = json.RawMessage(r[6])
					}
					h, err := AuditHash(prev, org, ev)
					if err != nil {
						t.Fatal(err)
					}
					if hex.EncodeToString(h[:]) == r[7] {
						ok++
					}
					prev, _ = hex.DecodeString(r[7])
				}
				return ok
			}
			if n := verify(); n != 6 {
				t.Errorf("%d of 6 events verify", n)
			}
			for _, sql := range []string{"UPDATE audit_events SET token_id = gen_random_uuid() WHERE token_id IS NOT NULL", "UPDATE audit_events SET token_id = NULL WHERE token_id IS NOT NULL",
				"UPDATE audit_events SET token_id = gen_random_uuid() WHERE at = (SELECT min(at) FROM audit_events)"} {
				storetest.Exec(t, db.SuperURL, sql)
				if verify() == 6 {
					t.Errorf("not noticed: %s", sql)
				}
				storetest.Exec(t, db.SuperURL, "UPDATE audit_events SET token_id = NULL WHERE at = (SELECT min(at) FROM audit_events)")
				storetest.Exec(t, db.SuperURL, "UPDATE audit_events SET token_id = $1 WHERE id = (SELECT id FROM audit_events ORDER BY at OFFSET 4 LIMIT 1)", token)
				if verify() != 6 {
					t.Fatal("not put back")
				}
			}
		})
	}
}

// Migration 51 beside a server that works (#60 §3, review 9): one transaction that has written an audit event, or a user, and stays
// open keeps the migration waiting, and nobody else for more than a moment; reads aren't held up at all.
func TestMigration51BesideWriter(t *testing.T) {
	const most = 2500 * time.Millisecond
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for name, open := range map[string]string{
				"an audited write": "INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash) SELECT bootstrap_org_id, 13, now(), gen_random_uuid(), 'local', 'x', sha256('x') FROM install_state",
				"a changed user":   "UPDATE users SET etag = etag + 1",
			} {
				db := storetest.NewDB(t, c)
				migrateTo(t, db, 50)
				storetest.Exec(t, db.SuperURL, "INSERT INTO users (org_id, id, email, display_name, role) SELECT bootstrap_org_id, gen_random_uuid(), 'ada@example.org', 'Ada', 'admin' FROM install_state")
				commit := storetest.InTx(t, db.SuperURL, open)
				done := make(chan error, 1)
				go func() {
					_, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{FS: storetest.AheadFS(t, 51), Seed: testSeed})
					done <- err
				}()
				stop := make(chan struct{})
				type wait struct {
					what    string
					longest time.Duration
					err     error
				}
				waits := make(chan wait, 3)
				others := map[string]string{
					"an audited write": "INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash) SELECT bootstrap_org_id, 13, now(), gen_random_uuid(), 'local', 'x', sha256('x') FROM install_state",
					"a new user":       "INSERT INTO users (org_id, id, email, display_name, role) SELECT bootstrap_org_id, gen_random_uuid(), gen_random_uuid()::text, 'Ben', 'admin' FROM install_state",
					"a look-up":        "SELECT count(*) FROM users u LEFT JOIN user_passwords p ON p.user_id = u.id, install_state",
				}
				for what, sql := range others {
					go func() {
						l, err := storetest.Reader(db.SuperURL, sql+"; SELECT pg_sleep(0.02)", stop)
						waits <- wait{what, l, err}
					}()
				}
				time.Sleep(6 * time.Second)
				select {
				case err := <-done:
					t.Fatalf("%s: the migration didn't wait: %v", name, err)
				default:
				}
				commit()
				if err := <-done; err != nil {
					t.Errorf("%s: after it ended: %v", name, err)
				}
				close(stop)
				for range others {
					w := <-waits
					limit := most
					if w.what == "a look-up" {
						limit = time.Second
					}
					if w.err != nil || w.longest > limit {
						t.Errorf("beside %s: %s waited %v (%v), want %v at most", name, w.what, w.longest, w.err, limit)
					}
				}
			}
		})
	}
}
