//go:build itest

package store

import (
	"context"
	"math/rand/v2"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:audit-check-before (T11-017), of random entries of the release before: jsonb changes nothing in them but numbers, so none is ever taken for changed; and asStored writes numbers as jsonb does. One that
// has thousands of numbers is given up in time.
func TestAuditMatchOfOld(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d, org := openApp(t, db), bootstrapOrg(t, db)
			seed := uint64(time.Now().UnixNano()) //nolint:gosec // a seed
			t.Logf("seed %d", seed)
			r := oddJSON{rand.New(rand.NewPCG(seed, 2))} //nolint:gosec // a test
			found := map[AuditMatch]int{}
			many := "[" + strings.Repeat("1e-9,2.50,0.001e3,", 100_000) + "1000e-12]"
			if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				for i := range 1000 {
					ev := r.event()
					if i == 0 {
						ev.Diff = []byte(many)
					}
					sum, err := auditSum(nil, org, ev)
					if err != nil {
						return err
					}
					sent := ev.Diff
					if ev.Diff, err = tx.storedJSON(ctx, sent); err != nil {
						return err
					}
					begin := time.Now()
					m, err := AuditMatchOf(sum[:], nil, org, ev)
					if err != nil {
						return err
					}
					if took := time.Since(begin); took > 2*time.Second {
						t.Errorf("%.100s took %v", sent, took)
					}
					if found[m]++; m == AuditDiffers {
						t.Errorf("taken for changed: %s", sent)
					}
				}
				for range 500 {
					n := r.number()
					if got, err := tx.storedJSON(ctx, []byte(n)); err != nil || asStored(n) != string(got) {
						t.Errorf("%s is stored as %.100s, not %.100s, %v", n, got, asStored(n), err)
					}
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			t.Logf("%d found out, %d not", found[AuditMatches], found[AuditUnclear])
			if found[AuditMatches] < 500 {
				t.Errorf("only %d of 1000 are found out", found[AuditMatches])
			}
		})
	}
}
