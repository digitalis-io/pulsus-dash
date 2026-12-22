//go:build itest

package notify_test

import (
	"context"
	"crypto/rand"
	"errors"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestDeliveryAfterKEKLoss (#603): the documented procedure (docs/operations/secrets-kek.md, "Losing
// the KEK") ends with notifications that arrive: a new KEK, recover with the server-made keys
// replaced, the contact point's secret entered again.
func TestDeliveryAfterKEKLoss(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 1, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			groupID := func() (string, error) {
				var id string
				err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					var err error
					id, err = notify.GroupID(ctx, e.sec, tx, "a-group")
					return err
				})
				return id, err
			}
			send := func(what, want string) {
				t.Helper()
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
				w := e.start(t, wopts{})
				waitFor(t, 30*time.Second, what, e.done(t, id))
				w.stop()
				if j := e.job(t, id); j.status != want {
					t.Errorf("%s: job %+v, want %s", what, j, want)
				}
			}
			send("before the loss", "delivered")
			oldID, err := groupID()
			if err != nil {
				t.Fatal(err)
			}
			lost := storetest.QueryString(t, e.tdb.SuperURL, "SELECT DISTINCT kek_ref FROM data_keys")

			key := make([]byte, 32)
			if _, err := rand.Read(key); err != nil {
				t.Fatal(err)
			}
			ring, err := secrets.NewKeyring(key, nil)
			if err != nil {
				t.Fatal(err)
			}
			e.sec = secrets.New(e.db, ring, e.logger) // every replica restarted with a new KEK
			if _, err := groupID(); !errors.Is(err, secrets.ErrKEKUnavailable) {
				t.Fatalf("GroupID after the loss: %v, want ErrKEKUnavailable", err)
			}
			send("after the loss", "failed")

			maint, err := store.Open(itestCtx(t), e.tdb.MaintURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer maint.Close()
			rep, err := secrets.Recover(itestCtx(t), e.db, maint, ring, secrets.RecoverOptions{LostKEK: lost, ReplaceServerKeys: true}, core.Actor{Kind: core.ActorSystem})
			if err != nil || rep.Retired != 1 || len(rep.ServerKeys) != 1 || rep.ServerKeys[0].Field != secrets.GroupKeyField {
				t.Fatalf("Recover = %+v, %v, want 1 key retired and the group key replaced", rep, err)
			}
			notifytest.ReplaceSecret(t, e.db, e.sec, e.org, cp, "hook.url", rc.URL+"/again")
			send("after the procedure", "delivered")
			newID, err := groupID()
			if err != nil || newID == oldID {
				t.Errorf("GroupID after the procedure: %v (same id %v), want a new one", err, newID == oldID)
			}
			if got := rc.all(); len(got) != 2 || got[1].path != "/again" {
				t.Errorf("the receiver got %d requests, want 2, the last at the re-entered URL", len(got))
			}
		})
	}
}
