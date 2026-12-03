//go:build itest

package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestRedactionPolicyRLS (T11-003): an organisation's policy row is invisible to another
// organisation; the version read returns the document only when it changed.
func TestRedactionPolicyRLS(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			doc := []byte(`{"schemaVersion":1,"protectedKeys":["customer_id"]}`)
			err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				ok, err := tx.InsertRedactionPolicy(ctx, RedactionPolicyRow{Version: 1, SchemaVersion: 1, Doc: doc,
					UpdatedAt: time.Now(), UpdatedBy: core.LocalActor()})
				if err == nil && !ok {
					t.Error("insert in A: no row inserted")
				}
				return err
			})
			if err != nil {
				t.Fatalf("insert in A: %v", err)
			}
			read := func(org core.OrgID, known int64) (int64, []byte) {
				var v int64
				var got []byte
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					var err error
					v, got, err = tx.RedactionPolicyIfChanged(ctx, known)
					return err
				})
				if err != nil {
					t.Fatalf("read: %v", err)
				}
				return v, got
			}
			if v, got := read(b, 0); v != 0 || got != nil {
				t.Errorf("B reads (%d, %s), want (0, nil)", v, got)
			}
			if v, got := read(a, 1); v != 1 || got != nil {
				t.Errorf("A with known 1 reads (%d, %s), want (1, nil)", v, got)
			}
			if v, got := read(a, 0); v != 1 || len(got) == 0 {
				t.Errorf("A with known 0 reads (%d, %s), want version 1 with its document", v, got)
			}
			// B can neither see, update nor shadow A's row.
			err = d.Tx(itestCtx(t), b, func(ctx context.Context, tx *OrgTx) error {
				if _, found, err := tx.RedactionPolicy(ctx, true); err != nil || found {
					t.Errorf("B sees a row: %v, %v", found, err)
				}
				n, err := tx.UpdateRedactionPolicy(ctx, 1, RedactionPolicyRow{SchemaVersion: 1, Doc: doc, UpdatedAt: time.Now(), UpdatedBy: core.LocalActor()})
				if err != nil || n != 0 {
					t.Errorf("B updates A's row: %d, %v", n, err)
				}
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			if code := storetest.OrgExecCode(t, db.AppURL, b, "INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind) VALUES ($1, 1, 1, '{}', now(), 'local')", uuid.UUID(a)); code != "42501" {
				t.Errorf("B inserting A's row: SQLSTATE %q, want 42501", code)
			}
			if code := storetest.OrgExecCode(t, db.AppURL, a, "DELETE FROM redaction_policies WHERE org_id = $1", uuid.UUID(a)); code != "42501" {
				t.Errorf("deleting a policy row: SQLSTATE %q, want 42501 (never deleted)", code)
			}
		})
	}
}
