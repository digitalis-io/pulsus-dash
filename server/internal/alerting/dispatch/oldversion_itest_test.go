//go:build itest

package dispatch

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// deleteCP deletes the contact point uid with the steps of the API's delete; before runs ahead of
// the commit.
func (e *henv) deleteCP(ctx context.Context, uid string, before func()) error {
	return e.db.Tx(ctx, e.org, func(ctx context.Context, tx *store.OrgTx) error {
		row, err := tx.LockContactPoint(ctx, uid)
		if err != nil {
			return err
		}
		if err := tx.LockRouting(ctx); err != nil {
			return err
		}
		if err := tx.BoundLeaseHold(ctx); err != nil {
			return err
		}
		if use, err := tx.PolicyUse(ctx); err != nil {
			return err
		} else if use.MovesOn() {
			if ok, err := tx.TakeOverPolicy(ctx); err != nil || !ok {
				return fmt.Errorf("no takeover: %w", err)
			}
		}
		if err := tx.SoftDeleteContactPoint(ctx, row.ID); err != nil {
			return err
		}
		before()
		return nil
	})
}

// TestDeleteThenOn (#771): delivery was on by version 1, which names x, and is off. While x is being
// deleted an alert fires; then delivery is turned on. The event waits for the delete, and the alert
// goes to y, by version 2.
func TestDeleteThenOn(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "x", false)
			y := e.cp(t, e.org, "y", false)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"x","groupWait":"1s","routes":[]}`)
			e.put(t, e.org, `{"receiver":"y","groupWait":"1s","routes":[]}`)
			w2 := e.leader(t) // a term of its own: the one that sent has ended
			fired := make(chan error, 1)
			ctx := itestCtx(t)
			err := e.deleteCP(ctx, "x", func() {
				go func() {
					fired <- e.db.FencedTx(ctx, e.org, w2.fence, func(ctx context.Context, tx *store.OrgTx) error {
						return tx.ExecForTest(ctx, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
							VALUES ($1, $2, $3, 'transition', sha256('e'), 1, jsonb_build_object('v', 1, 'to', 'firing', 'labels', '{}'::jsonb, 't', $4::text), $5)`,
							uuid.UUID(e.org), r, lhBytes(1), t0.Format("2006-01-02T15:04:05.000Z"), t0)
					})
				}()
				select {
				case err := <-fired:
					t.Errorf("the event did not wait for the delete (%v)", err)
					fired <- err
				case <-time.After(300 * time.Millisecond):
				}
			})
			if err != nil {
				t.Fatalf("delete: %v", err)
			}
			if err := <-fired; err != nil {
				t.Fatalf("the event: %v", err)
			}
			if v := e.routedVersion(e.org); v != 2 {
				t.Errorf("version %d in use after the delete, want 2", v)
			}
			d2, _ := e.dispatcher(t, tt)
			e.passTimes(t, d2, w2, t0, 0, 2*time.Second, 4*time.Second)
			js := e.jobs(t, e.org)
			if len(js) != 1 || js[0].ContactPoint != y.String() {
				t.Errorf("jobs %+v, want one for y", js)
			}
		})
	}
}

// TestFailedFirstPass (#771): a dispatcher's first transaction for an organisation took version 1 as
// its aim and failed, so nothing in the database tells of it. Version 2 is saved, and x, which only
// version 1 names, is deleted. The next pass aims at version 2.
func TestFailedFirstPass(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "x", false)
			e.cp(t, e.org, "y", false)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			e.put(t, e.org, `{"receiver":"x","groupWait":"1s","routes":[]}`)
			failed := false
			d.hooks.at = func(_ context.Context, p hookPoint, _ string) error {
				if p == hookCutAssigned && !failed {
					failed = true
					return errors.New("the database went away")
				}
				return nil
			}
			// The event keeps the switch from coming in the same pass.
			e.emit(t, e.org, e.ruleT(t, e.org, "a", "A"), 1, "firing", e.clock.Now(), time.Time{})
			e.pass(t, d, w)
			if n := e.n(t, "SELECT count(*) FROM dispatch_state WHERE org_id = $1", uuid.UUID(e.org)); !failed || n != 0 {
				t.Fatalf("failed %v, %d dispatcher states after it, want none", failed, n)
			}
			e.put(t, e.org, `{"receiver":"y","groupWait":"1s","routes":[]}`)
			if err := e.deleteCP(itestCtx(t), "x", func() {}); err != nil {
				t.Fatalf("delete: %v", err)
			}
			e.pass(t, d, w)
			if v := e.routedVersion(e.org); v != 2 {
				t.Errorf("version %d in use after the next pass, want 2", v)
			}
		})
	}
}
