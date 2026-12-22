//go:build itest

package store

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestKeyScanMaintOnly (#603, T11-003): only pulsus_maint enumerates data keys across
// organisations; the app and owner roles get 42501, and an app transaction sees its own only.
func TestKeyScanMaintOnly(t *testing.T) {
	const scan, census = "SELECT * FROM public.secrets_data_keys(NULL, NULL, 10)", "SELECT * FROM public.secrets_kek_census()"
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			var orgs []core.OrgID
			for range 3 {
				org, _ := core.NewOrgID()
				orgs = append(orgs, org)
				storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $2)", uuid.UUID(org), "o-"+org.String()[24:])
				storetest.Exec(t, db.SuperURL, `INSERT INTO data_keys (org_id, id, wrapped_dek, kek_ref, retired_at) VALUES
					($1, gen_random_uuid(), decode(repeat('00', 60), 'hex'), 'file#00000000000000aa', now()),
					($1, gen_random_uuid(), decode(repeat('00', 60), 'hex'), 'file#00000000000000bb', NULL)`, uuid.UUID(org))
			}
			m, err := Open(itestCtx(t), db.MaintURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(m.Close)
			var got [][]string
			after := OrgDataKey{}
			for range 4 {
				page, err := m.ScanDataKeys(itestCtx(t), after, 2)
				if err != nil {
					t.Fatalf("ScanDataKeys: %v", err)
				}
				if len(page) == 0 {
					break
				}
				if len(page) != 2 {
					t.Errorf("a page of %d, want 2", len(page))
				}
				for _, k := range page {
					got = append(got, []string{k.Org.String(), k.ID.String(), k.KekRef})
				}
				after = page[len(page)-1]
			}
			want := storetest.QueryRows(t, db.SuperURL, "SELECT org_id::text, id::text, kek_ref FROM data_keys ORDER BY org_id, id")
			if len(got) != 6 || len(want) != 6 {
				t.Fatalf("%d keys scanned, want 6", len(got))
			}
			for i := range want {
				for j := range want[i] {
					if got[i][j] != want[i][j] {
						t.Errorf("key %d = %v, want %v", i, got[i], want[i])
					}
				}
			}
			counts, err := m.KEKCensus(itestCtx(t))
			if err != nil || len(counts) != 2 || counts["file#00000000000000aa"] != 3 || counts["file#00000000000000bb"] != 3 {
				t.Errorf("KEKCensus = %v, %v, want 3 and 3", counts, err)
			}
			for _, lim := range []string{"0", "1001", "NULL"} {
				if code := storetest.ExecCode(t, db.MaintURL, "SELECT * FROM public.secrets_data_keys(NULL, NULL, "+lim+")"); code != "22023" {
					t.Errorf("lim %s: SQLSTATE %q, want 22023", lim, code)
				}
			}
			for role, dsn := range map[string]string{"app": db.AppURL, "owner": db.OwnerURL} {
				for _, q := range []string{scan, census} {
					if code := storetest.ExecCode(t, dsn, q); code != "42501" {
						t.Errorf("%s: %s: SQLSTATE %q, want 42501", role, q, code)
					}
				}
			}
			// The maintenance role reads neither the wrapped keys nor the secrets, and writes nothing.
			for _, q := range []string{"SELECT wrapped_dek FROM data_keys", "SELECT * FROM secrets", "UPDATE data_keys SET retired_at = now()", "DELETE FROM data_keys"} {
				if code := storetest.ExecCode(t, db.MaintURL, q); code != "42501" {
					t.Errorf("maint: %s: SQLSTATE %q, want 42501", q, code)
				}
			}
			// A role that may call the functions but is subject to row-level security would count
			// nothing: it is refused instead.
			storetest.Exec(t, db.SuperURL, "GRANT EXECUTE ON FUNCTION public.secrets_kek_census(), public.secrets_data_keys(uuid, uuid, int) TO pulsus_app")
			for _, q := range []string{scan, census} {
				if code := storetest.ExecCode(t, db.AppURL, q); code != "42501" {
					t.Errorf("granted, under RLS: %s: SQLSTATE %q, want 42501", q, code)
				}
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM pg_proc WHERE proname IN ('secrets_data_keys', 'secrets_kek_census') AND NOT prosecdef"); n != 2 {
				t.Errorf("%d invoker functions, want 2", n)
			}
			app := openApp(t, db)
			err = app.Tx(itestCtx(t), orgs[0], func(ctx context.Context, tx *OrgTx) error {
				own, err := tx.QueryIntForTest(ctx, "SELECT count(*) FROM data_keys")
				if err != nil {
					return err
				}
				others, err := tx.QueryIntForTest(ctx, "SELECT count(*) FROM data_keys WHERE org_id <> $1", uuid.UUID(orgs[0]))
				if own != 2 || others != 0 {
					t.Errorf("app transaction sees %d keys, %d of other organisations, want 2 and 0", own, others)
				}
				return err
			})
			if err != nil {
				t.Error(err)
			}
		})
	}
}
