//go:build itest

package push_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/push"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// TestPushVapidKeyItest (#662 §3.4, T18-019, T11-003): eight first uses at once in organisation A
// agree on one 65-byte key, from one secrets row {orgs, A, alerting.push.vapid} and one
// secret.create audit; organisation B gets another key; B's binding cannot read A's row.
func TestPushVapidKeyItest(t *testing.T) {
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
			db, err := store.Open(itestCtx(t), tdb.AppURL, 12)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			kek := make([]byte, 32)
			_, _ = rand.Read(kek)
			ring, err := secrets.NewKeyring(kek, nil)
			if err != nil {
				t.Fatal(err)
			}
			sec := secrets.New(db, ring, nil)
			a := core.OrgID(uuid.MustParse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
			b, _ := core.NewOrgID()
			storetest.Exec(t, tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'b', 'b')", uuid.UUID(b))

			keys := make([][]byte, 8)
			errs := make([]error, 8)
			var wg sync.WaitGroup
			for i := range keys {
				wg.Add(1)
				go func() {
					defer wg.Done()
					keys[i], errs[i] = push.PublicKey(itestCtx(t), db, sec, a)
				}()
			}
			wg.Wait()
			for i := range keys {
				if errs[i] != nil || len(keys[i]) != 65 || keys[i][0] != 0x04 || !bytes.Equal(keys[i], keys[0]) {
					t.Fatalf("use %d: %x, %v", i, keys[i], errs[i])
				}
			}
			if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM secrets WHERE org_id = $1 AND owner_table = 'orgs' AND owner_id = $1 AND field = $2",
				uuid.UUID(a), push.VAPIDField); n != 1 {
				t.Errorf("%d VAPID rows in A, want 1", n)
			}
			if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE org_id = $1 AND action = 'secret.create'", uuid.UUID(a)); n != 1 {
				t.Errorf("%d secret.create audits in A, want 1", n)
			}
			kb, err := push.PublicKey(itestCtx(t), db, sec, b)
			if err != nil || len(kb) != 65 || bytes.Equal(kb, keys[0]) {
				t.Errorf("B's key %x, %v; want another 65-byte key", kb, err)
			}
			err = db.Tx(itestCtx(t), b, func(ctx context.Context, tx *store.OrgTx) error {
				if _, found, err := tx.SecretByOwner(ctx, "orgs", uuid.UUID(a), push.VAPIDField); err != nil || found {
					t.Errorf("B reads A's VAPID row: found %v, %v", found, err)
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}
