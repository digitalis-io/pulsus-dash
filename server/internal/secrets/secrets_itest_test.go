//go:build itest

package secrets

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// syncBuffer is a log sink shared by goroutines.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return bytes.Clone(b.buf.Bytes())
}

// harness is one migrated database with the fake owner table, an app-role pool, the bootstrap
// organisation and a Store logging at debug into logs.
type harness struct {
	db   *storetest.TestDB
	pool *store.Db
	org  core.OrgID
	ring *Keyring
	s    *Store
	logs *syncBuffer
}

func ictx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

func newHarness(t *testing.T, c storetest.Cluster) *harness {
	t.Helper()
	db := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(ictx(t), db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	storetest.Exec(t, db.SuperURL, `CREATE TABLE secret_test_owners (org_id uuid NOT NULL, id uuid NOT NULL,
		refs jsonb NOT NULL DEFAULT '{}', last_error jsonb, PRIMARY KEY (org_id, id));
		ALTER TABLE secret_test_owners ENABLE ROW LEVEL SECURITY; ALTER TABLE secret_test_owners FORCE ROW LEVEL SECURITY;
		CREATE POLICY org_isolation ON secret_test_owners USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
		GRANT SELECT, INSERT, UPDATE ON secret_test_owners TO pulsus_app`)
	pool, err := store.Open(ictx(t), db.AppURL, 16)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	org, err := uuid.Parse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
	if err != nil {
		t.Fatal(err)
	}
	ring, err := NewKeyring(testKey(t), nil)
	if err != nil || ring == nil {
		t.Fatalf("NewKeyring: %v", err)
	}
	logs := &syncBuffer{}
	logger := slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	return &harness{db: db, pool: pool, org: core.OrgID(org), ring: ring, s: New(pool, ring, logger), logs: logs}
}

// newOrg inserts a fresh organisation as the superuser.
func (h *harness) newOrg(t *testing.T) core.OrgID {
	t.Helper()
	org, _ := core.NewOrgID()
	storetest.Exec(t, h.db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $2)", uuid.UUID(org), "o-"+org.String()[24:])
	return org
}

// newOwner inserts a fake owner row.
func (h *harness) newOwner(t *testing.T, org core.OrgID) uuid.UUID {
	t.Helper()
	id, _ := core.NewID()
	storetest.Exec(t, h.db.SuperURL, "INSERT INTO secret_test_owners (org_id, id) VALUES ($1, $2)", uuid.UUID(org), id)
	return id
}

func in(t testing.TB, raw string) Input {
	t.Helper()
	var i Input
	if err := json.Unmarshal([]byte(raw), &i); err != nil {
		t.Fatalf("input: %v", err)
	}
	return i
}

func setIn(t testing.TB, v string) Input {
	t.Helper()
	b, _ := json.Marshal(map[string]string{"value": v})
	return in(t, string(b))
}

// ownerTx is the fake owner's write: it locks the owner row (FOR UPDATE), then runs ApplyAll, then
// stores the returned refs; the row lock always precedes ApplyAll (the #572 contract).
func (h *harness) ownerTx(ctx context.Context, s *Store, org core.OrgID, id uuid.UUID, inputs map[string]Input,
	afterLock func(), beforeCommit func()) (map[string]uuid.UUID, error) {
	var refs map[string]uuid.UUID
	err := h.pool.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.ExecForTest(ctx, "SELECT 1 FROM secret_test_owners WHERE org_id = $1 AND id = $2 FOR UPDATE", uuid.UUID(org), id); err != nil {
			return err
		}
		if afterLock != nil {
			afterLock()
		}
		var err error
		if refs, err = s.ApplyAll(ctx, tx, core.LocalActor(), OwnerRow{Table: "contact_points", ID: id}, inputs); err != nil {
			return err
		}
		// The owner keeps one ref per field: the fields this write named are replaced by its result.
		b, _ := json.Marshal(refs)
		names := make([]string, 0, len(inputs))
		for f := range inputs {
			names = append(names, f)
		}
		if err := tx.ExecForTest(ctx, "UPDATE secret_test_owners SET refs = (refs - $4::text[]) || $3::jsonb WHERE org_id = $1 AND id = $2",
			uuid.UUID(org), id, string(b), names); err != nil {
			return err
		}
		if beforeCommit != nil {
			beforeCommit()
		}
		return nil
	})
	return refs, err
}

func (h *harness) apply(t *testing.T, org core.OrgID, id uuid.UUID, inputs map[string]Input) map[string]uuid.UUID {
	t.Helper()
	refs, err := h.ownerTx(ictx(t), h.s, org, id, inputs, nil, nil)
	if err != nil {
		t.Fatalf("ApplyAll: %v", err)
	}
	return refs
}

func (h *harness) statuses(t *testing.T, org core.OrgID, id uuid.UUID) map[string]Status {
	t.Helper()
	var st map[string]Status
	err := h.pool.Tx(ictx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		st, err = h.s.Statuses(ctx, tx, "contact_points", id)
		return err
	})
	if err != nil {
		t.Fatalf("Statuses: %v", err)
	}
	return st
}

// reveal returns the value GetForUse gives for ref (through Use), or the error.
func (h *harness) reveal(ctx context.Context, s *Store, org core.OrgID, ref uuid.UUID, o Owner) (string, error) {
	var out string
	err := h.pool.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		p, err := s.GetForUse(ctx, tx, ref, o)
		if err != nil {
			return err
		}
		return p.Use(func(b []byte) error {
			out = string(b)
			return nil
		})
	})
	return out, err
}

func (h *harness) secretActions(t *testing.T, org core.OrgID) []string {
	t.Helper()
	var out []string
	for _, r := range storetest.QueryRows(t, h.db.SuperURL, "SELECT action FROM audit_events WHERE org_id = $1 AND action LIKE 'secret.%' ORDER BY at", uuid.UUID(org)) {
		out = append(out, r[0])
	}
	return out
}

func hookOwner(id uuid.UUID) Owner { return Owner{Table: "contact_points", ID: id, Field: "hook.url"} }

// TestSecretWriteOnly is itest:secret-write-only (ALR-062, T18-020, T18-030, T11-004, T11-017).
func TestSecretWriteOnly(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			id := h.newOwner(t, h.org)
			v1, v2 := "hook-Zq8v-plain-value-17", "hook-Zq8v-plain-value-29"
			var haystack [][]byte

			refs := h.apply(t, h.org, id, map[string]Input{"hook.url": setIn(t, v1)})
			ref := refs["hook.url"]
			if ref == uuid.Nil {
				t.Fatalf("Set returned refs %v", refs)
			}
			st := h.statuses(t, h.org, id)["hook.url"]
			if !st.Set || st.Last4 == nil || *st.Last4 != "e-17" || st.RotatedAt == nil {
				t.Fatalf("status after Set = %+v", st)
			}
			j1, _ := json.Marshal(st)
			haystack = append(haystack, j1)
			first := *st.RotatedAt

			time.Sleep(2 * time.Millisecond)
			refs = h.apply(t, h.org, id, map[string]Input{"hook.url": setIn(t, v2)})
			if refs["hook.url"] != ref {
				t.Errorf("Replace changed the ref: %v -> %v", ref, refs["hook.url"])
			}
			st = h.statuses(t, h.org, id)["hook.url"]
			if st.Last4 == nil || *st.Last4 != "e-29" || st.RotatedAt == nil || !st.RotatedAt.After(first) {
				t.Errorf("status after Replace = %+v", st)
			}
			j2, _ := json.Marshal(st)
			haystack = append(haystack, j2)
			haystack = append(haystack, []byte(fmt.Sprint(storetest.QueryRows(t, h.db.SuperURL, "SELECT row_to_json(s)::text FROM secrets s"))))

			refs = h.apply(t, h.org, id, map[string]Input{"hook.url": {}})
			if refs["hook.url"] != ref {
				t.Errorf("Keep returned %v, want %v", refs["hook.url"], ref)
			}
			if got := h.secretActions(t, h.org); fmt.Sprint(got) != "[secret.set secret.replace]" {
				t.Errorf("audit after Keep = %v (Keep must not audit)", got)
			}
			// An invalid input's error carries no value.
			var bad Input
			badErr := json.Unmarshal([]byte(`{"value":"`+v1+`\u0000"}`), &bad)
			if badErr == nil {
				t.Error("a NUL value was accepted")
			} else {
				haystack = append(haystack, []byte(badErr.Error()))
			}

			refs = h.apply(t, h.org, id, map[string]Input{"hook.url": in(t, "null")})
			if _, ok := refs["hook.url"]; ok {
				t.Errorf("Clear returned a ref")
			}
			if st := h.statuses(t, h.org, id); len(st) != 0 {
				t.Errorf("statuses after Clear = %v, want {}", st)
			}
			if n := storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM secrets"); n != 0 {
				t.Errorf("%d secrets rows after Clear, want 0", n)
			}
			if got := h.secretActions(t, h.org); fmt.Sprint(got) != "[secret.set secret.replace secret.delete]" {
				t.Errorf("audit = %v", got)
			}
			audit := storetest.QueryRows(t, h.db.SuperURL, "SELECT row_to_json(a)::text FROM audit_events a WHERE action LIKE 'secret.%'")
			haystack = append(haystack, []byte(fmt.Sprint(audit)), h.logs.Bytes())
			for _, needle := range []string{"e-17", "e-29"} {
				if bytes.Contains([]byte(fmt.Sprint(audit)), []byte(needle)) {
					t.Errorf("audit carries last4 %q", needle)
				}
			}
			secretstest.AssertAbsent(t, []byte(v1), haystack...)
			secretstest.AssertAbsent(t, []byte(v2), haystack...)
		})
	}
}

// TestSecretAADBinding is itest:secret-aad-binding (T18-019).
func TestSecretAADBinding(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			const v = "aad-binding-value-123"
			id := h.newOwner(t, h.org)
			ref := h.apply(t, h.org, id, map[string]Input{"hook.url": setIn(t, v)})["hook.url"]
			o := hookOwner(id)

			orgB := h.newOrg(t)
			ownerB := h.newOwner(t, orgB)
			storetest.Exec(t, h.db.SuperURL, `INSERT INTO data_keys (org_id, id, wrapped_dek, kek_ref, created_at)
				SELECT $2::uuid, id, wrapped_dek, kek_ref, created_at FROM data_keys WHERE org_id = $1`, uuid.UUID(h.org), uuid.UUID(orgB))
			storetest.Exec(t, h.db.SuperURL, `INSERT INTO secrets (org_id, id, kind, owner_table, owner_id, field, ciphertext, nonce, dek_id, aad, last4, rotated_at)
				SELECT $2::uuid, id, kind, owner_table, $3::uuid, field, ciphertext, nonce, dek_id,
				  'v1:' || $2::uuid::text || ':contact_points:' || $3::uuid::text || ':hook.url', last4, rotated_at FROM secrets WHERE org_id = $1`,
				uuid.UUID(h.org), uuid.UUID(orgB), ownerB)
			if _, err := h.reveal(ictx(t), h.s, orgB, ref, hookOwner(ownerB)); !errors.Is(err, ErrBinding) {
				t.Errorf("copied to org B: %v, want ErrBinding", err)
			}
			// Org A, each tamper in turn (restored after).
			other := uuid.New()
			tampers := []struct {
				name, do, undo string
				owner          Owner
			}{
				{"owner_id moved", "UPDATE secrets SET owner_id = $2 WHERE org_id = $1 AND $3::uuid IS NOT NULL", "UPDATE secrets SET owner_id = $3 WHERE org_id = $1 AND $2::uuid IS NOT NULL", o},
				{"owner_id and aad moved", "UPDATE secrets SET owner_id = $2::uuid, aad = 'v1:' || $1::uuid::text || ':contact_points:' || $2::uuid::text || ':hook.url' WHERE org_id = $1 AND $3::uuid IS NOT NULL",
					"UPDATE secrets SET owner_id = $3::uuid, aad = 'v1:' || $1::uuid::text || ':contact_points:' || $3::uuid::text || ':hook.url' WHERE org_id = $1 AND $2::uuid IS NOT NULL",
					Owner{Table: "contact_points", ID: other, Field: "hook.url"}},
				{"field changed", "UPDATE secrets SET field = 'hook.urk' WHERE org_id = $1 AND $2::uuid IS NOT NULL AND $3::uuid IS NOT NULL", "UPDATE secrets SET field = 'hook.url' WHERE org_id = $1 AND $2::uuid IS NOT NULL AND $3::uuid IS NOT NULL", o},
				{"aad tampered", "UPDATE secrets SET aad = aad || 'x' WHERE org_id = $1 AND $2::uuid IS NOT NULL AND $3::uuid IS NOT NULL", "UPDATE secrets SET aad = left(aad, -1) WHERE org_id = $1 AND $2::uuid IS NOT NULL AND $3::uuid IS NOT NULL", o},
			}
			for _, tc := range tampers {
				storetest.Exec(t, h.db.SuperURL, tc.do, uuid.UUID(h.org), other, id)
				if _, err := h.reveal(ictx(t), h.s, h.org, ref, tc.owner); !errors.Is(err, ErrBinding) {
					t.Errorf("%s: %v, want ErrBinding", tc.name, err)
				}
				storetest.Exec(t, h.db.SuperURL, tc.undo, uuid.UUID(h.org), other, id)
			}
			if _, err := h.reveal(ictx(t), h.s, h.org, ref, Owner{Table: "contact_points", ID: id, Field: "hook.secret"}); !errors.Is(err, ErrBinding) {
				t.Errorf("caller's owner differs: %v, want ErrBinding", err)
			}
			if got, err := h.reveal(ictx(t), h.s, h.org, ref, o); err != nil || got != v {
				t.Errorf("untouched row: %v", err)
			}
		})
	}
}

// TestGetForUse (T16-022): the only decrypting path, and the DEK cache.
func TestGetForUse(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			const v = "get-for-use-value-77"
			id := h.newOwner(t, h.org)
			ref := h.apply(t, h.org, id, map[string]Input{"hook.url": setIn(t, v)})["hook.url"]
			if got, err := h.reveal(ictx(t), h.s, h.org, ref, hookOwner(id)); err != nil || got != v {
				t.Fatalf("Use: %v", err)
			}
			if _, err := h.reveal(ictx(t), h.s, h.org, uuid.New(), hookOwner(id)); !errors.Is(err, ErrNotFound) {
				t.Errorf("unknown ref: %v, want ErrNotFound", err)
			}
			storetest.Exec(t, h.db.SuperURL, "UPDATE data_keys SET wrapped_dek = decode(repeat('00', 60), 'hex')")
			if got, err := h.reveal(ictx(t), h.s, h.org, ref, hookOwner(id)); err != nil || got != v {
				t.Errorf("same Store after the wrapped DEK was zeroed: %v, want the cached DEK", err)
			}
			fresh := New(h.pool, h.ring, nil)
			if _, err := h.reveal(ictx(t), fresh, h.org, ref, hookOwner(id)); !errors.Is(err, ErrBinding) {
				t.Errorf("new Store: %v, want ErrBinding", err)
			}
		})
	}
}

// TestSendErrorNotStored (T18-030): what an owner keeps of a failed send carries no value.
func TestSendErrorNotStored(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			const v = "q7Lr2xWm9TzKv4Hp-stored"
			id := h.newOwner(t, h.org)
			ref := h.apply(t, h.org, id, map[string]Input{"hook.url": setIn(t, v)})["hook.url"]
			for i, fn := range []func(b []byte) error{
				func(b []byte) error { return fmt.Errorf("post %x failed", b) },
				func(b []byte) error { panic(fmt.Sprintf("%q", b)) },
			} {
				err := h.pool.Tx(ictx(t), h.org, func(ctx context.Context, tx *store.OrgTx) error {
					p, err := h.s.GetForUse(ctx, tx, ref, hookOwner(id))
					if err != nil {
						return err
					}
					useErr := p.Use(fn)
					var se *SendError
					if !errors.As(useErr, &se) {
						return fmt.Errorf("case %d: %T, want *SendError", i, useErr)
					}
					if se.Class != ClassInternal {
						t.Errorf("case %d: class %q, want internal", i, se.Class)
					}
					rec, _ := json.Marshal(map[string]any{"class": se.Class, "status": se.Status, "detail": se.Detail, "stack": se.Stack()})
					h.s.logger.Error("send failed", "err", useErr, "class", se.Class, "stack", se.Stack())
					return tx.ExecForTest(ctx, "UPDATE secret_test_owners SET last_error = $3::jsonb WHERE org_id = $1 AND id = $2", uuid.UUID(h.org), id, string(rec))
				})
				if err != nil {
					t.Fatal(err)
				}
				row := storetest.QueryString(t, h.db.SuperURL, "SELECT row_to_json(o)::text FROM secret_test_owners o WHERE id = $1", id)
				secretstest.AssertAbsent(t, []byte(v), []byte(row), h.logs.Bytes())
			}
		})
	}
}

// TestStatusEchoNoop (T18-020): an echoed SecretStatus creates, deletes and changes nothing.
func TestStatusEchoNoop(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			a, b := h.newOwner(t, h.org), h.newOwner(t, h.org)
			h.apply(t, h.org, b, map[string]Input{"hook.url": setIn(t, "echo-noop-value-0001")})
			const rowSQL = "SELECT id::text || encode(ciphertext, 'hex') || rotated_at::text || coalesce(last4, '') FROM secrets WHERE owner_id = $1"
			before := storetest.QueryString(t, h.db.SuperURL, rowSQL, b)
			auditBefore := len(h.secretActions(t, h.org))
			if refs := h.apply(t, h.org, a, map[string]Input{"hook.url": in(t, `{"set":false}`)}); len(refs) != 0 {
				t.Errorf("A: refs %v, want none", refs)
			}
			if n := storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM secrets WHERE owner_id = $1", a); n != 0 {
				t.Errorf("A: %d rows", n)
			}
			for _, raw := range []string{`{"set":false}`, `{"set":true,"last4":"zzzz"}`} {
				if refs := h.apply(t, h.org, b, map[string]Input{"hook.url": in(t, raw)}); len(refs) != 1 {
					t.Errorf("B %s: refs %v", raw, refs)
				}
			}
			if after := storetest.QueryString(t, h.db.SuperURL, rowSQL, b); after != before || before == "" {
				t.Error("B's row changed")
			}
			if n := len(h.secretActions(t, h.org)); n != auditBefore {
				t.Errorf("audit grew by %d", n-auditBefore)
			}
		})
	}
}

// TestDEKRotation (T18-020): a DEK older than 90 days is retired on the next write.
func TestDEKRotation(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			first := h.newOwner(t, h.org)
			const v1, v2, v3 = "rotation-value-first", "rotation-value-second", "rotation-value-third"
			ref := h.apply(t, h.org, first, map[string]Input{"hook.url": setIn(t, v1)})["hook.url"]
			h.s.now = func() time.Time { return time.Now().Add(91 * 24 * time.Hour) }
			second := h.newOwner(t, h.org)
			h.apply(t, h.org, second, map[string]Input{"hook.url": setIn(t, v2)})
			if n := storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM data_keys"); n != 2 {
				t.Errorf("%d data keys, want 2", n)
			}
			if n := storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM data_keys WHERE retired_at IS NOT NULL"); n != 1 {
				t.Errorf("%d retired keys, want 1", n)
			}
			if got, err := h.reveal(ictx(t), h.s, h.org, ref, hookOwner(first)); err != nil || got != v1 {
				t.Errorf("secret under the retired DEK: %v", err)
			}
			h.apply(t, h.org, first, map[string]Input{"hook.url": setIn(t, v3)})
			if n := storetest.QueryInt(t, h.db.SuperURL, `SELECT count(*) FROM secrets s JOIN data_keys k ON k.org_id = s.org_id AND k.id = s.dek_id
				WHERE k.retired_at IS NULL`); n != 2 {
				t.Errorf("%d secrets under the active DEK after Replace, want 2", n)
			}
			if got, err := h.reveal(ictx(t), h.s, h.org, ref, hookOwner(first)); err != nil || got != v3 {
				t.Errorf("replaced secret: %v", err)
			}
		})
	}
}

// TestStoreDisabled (T18 §9): without a KEK, Set answers ErrDisabled; the rest works.
func TestStoreDisabled(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			id := h.newOwner(t, h.org)
			ref := h.apply(t, h.org, id, map[string]Input{"hook.url": setIn(t, "disabled-store-value-1")})["hook.url"]
			off := New(h.pool, nil, nil)
			if off.Enabled() || !h.s.Enabled() {
				t.Error("Enabled is wrong")
			}
			if _, err := h.ownerTx(ictx(t), off, h.org, id, map[string]Input{"hook.url": setIn(t, "x")}, nil, nil); !errors.Is(err, ErrDisabled) {
				t.Errorf("Set: %v, want ErrDisabled", err)
			}
			if refs, err := h.ownerTx(ictx(t), off, h.org, id, map[string]Input{"hook.url": {}}, nil, nil); err != nil || refs["hook.url"] != ref {
				t.Errorf("Keep: %v %v", refs, err)
			}
			err := h.pool.Tx(ictx(t), h.org, func(ctx context.Context, tx *store.OrgTx) error {
				st, err := off.Statuses(ctx, tx, "contact_points", id)
				if err == nil && !st["hook.url"].Set {
					err = errors.New("status not set")
				}
				return err
			})
			if err != nil {
				t.Errorf("Statuses: %v", err)
			}
			if _, err := h.reveal(ictx(t), off, h.org, ref, hookOwner(id)); !errors.Is(err, ErrDisabled) {
				t.Errorf("GetForUse: %v, want ErrDisabled", err)
			}
			if _, err := h.ownerTx(ictx(t), off, h.org, id, map[string]Input{"hook.url": in(t, "null")}, nil, nil); err != nil {
				t.Errorf("Clear: %v", err)
			}
			if n := storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM secrets"); n != 0 {
				t.Errorf("%d rows after Clear", n)
			}
		})
	}
}
