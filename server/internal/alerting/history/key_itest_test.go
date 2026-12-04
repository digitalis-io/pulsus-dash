//go:build itest

package history_test

import (
	"net/http"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

const instancesRoute = "/api/dash/v1/alerting/instances"

// instanceKeyField is the organisation secret that keys instance ids and cursors.
const instanceKeyField = "alerting.instance-key"

// oneFiring creates a rule with one firing instance.
func (e *henv) oneFiring(t *testing.T) (uuid.UUID, string) {
	t.Helper()
	id, uid := e.createRule(t, spec("keyed"))
	e.insertInstance(t, instanceRow{rule: id, hash: lh(1), labels: map[string]string{"job": "a"}, state: "firing"})
	return id, uid
}

func (e *henv) keyRows(t *testing.T) (secretsN, audits int64) {
	t.Helper()
	return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM secrets WHERE owner_table = 'orgs' AND field = $1", instanceKeyField),
		storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE action = 'secret.create'")
}

// TestInstanceKeyProvisioning (#576 §4.1): (a) an organisation whose key exists is served with it
// (no second row, no audit); (b) a new organisation's first read provisions the key (one row, one
// secret.create audit) and answers 200; (c) two replicas' first reads at once agree on one key:
// the same instance id on both, one row, one audit.
func TestInstanceKeyProvisioning(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Run("existing", func(t *testing.T) {
				e := newHEnv(t, c)
				e.oneFiring(t)
				ref, err := notify.EnsureOrgKey(itestCtx(t), e.db, e.sec, e.org, instanceKeyField)
				if err != nil || ref == uuid.Nil {
					t.Fatalf("EnsureOrgKey: %v %v", ref, err)
				}
				r := get(t, e.h, instancesRoute)
				if r.status != http.StatusOK || len(r.items()) != 1 {
					t.Fatalf("%d %s", r.status, r.raw)
				}
				if n, a := e.keyRows(t); n != 1 || a != 1 {
					t.Errorf("%d key rows, %d audits, want 1 and 1 (the provisioning only)", n, a)
				}
				if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM secrets WHERE field = $1", instanceKeyField); got != ref.String() {
					t.Errorf("key ref %s, want %s", got, ref)
				}
			})
			t.Run("new", func(t *testing.T) {
				e := newHEnv(t, c)
				e.oneFiring(t)
				if n, _ := e.keyRows(t); n != 0 {
					t.Fatalf("%d key rows before the first read", n)
				}
				r := get(t, e.h, instancesRoute)
				if r.status != http.StatusOK || len(r.items()) != 1 {
					t.Fatalf("%d %s", r.status, r.raw)
				}
				if n, a := e.keyRows(t); n != 1 || a != 1 {
					t.Errorf("%d key rows, %d audits, want 1 and 1", n, a)
				}
				if again := get(t, e.h, instancesRoute); again.items()[0]["instance"] != r.items()[0]["instance"] {
					t.Error("the instance id changed between two reads")
				}
			})
			t.Run("concurrent", func(t *testing.T) {
				e := newHEnv(t, c)
				e.oneFiring(t)
				var hs []http.Handler
				for range 2 {
					db, err := store.Open(itestCtx(t), e.tdb.AppURL, 4)
					if err != nil {
						t.Fatal(err)
					}
					t.Cleanup(db.Close)
					hs = append(hs, e.handler(e.newService(db, e.newSecrets(t, db))))
				}
				var wg sync.WaitGroup
				out := make([]resp, 2)
				start := make(chan struct{})
				for i, h := range hs {
					wg.Add(1)
					go func() {
						defer wg.Done()
						<-start
						out[i] = get(t, h, instancesRoute)
					}()
				}
				close(start)
				wg.Wait()
				for i, r := range out {
					if r.status != http.StatusOK || len(r.items()) != 1 {
						t.Fatalf("replica %d: %d %s", i, r.status, r.raw)
					}
				}
				if a, b := out[0].items()[0]["instance"], out[1].items()[0]["instance"]; a != b {
					t.Errorf("replicas disagree on the instance id: %v, %v", a, b)
				}
				if n, a := e.keyRows(t); n != 1 || a != 1 {
					t.Errorf("%d key rows, %d audits, want 1 and 1", n, a)
				}
			})
		})
	}
}

// TestKeyNotCached (#576 review r5 #1): a replica that answered with the key reads it again on
// the next request; when the key can no longer be opened (its sealed value broken under the
// replica, as a removed KEK leaves it), the next read is 503 secret_store_unconfigured and carries
// no instance id and no cursor.
func TestKeyNotCached(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, _ := e.oneFiring(t)
			e.insertInstance(t, instanceRow{rule: id, hash: lh(2), labels: map[string]string{"job": "b"}, state: "firing"})
			if r := get(t, e.h, instancesRoute+"?limit=1"); r.status != http.StatusOK || r.next() == "" {
				t.Fatalf("warm read: %d %s", r.status, r.raw)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE secrets SET ciphertext = sha256(ciphertext) || ciphertext WHERE field = $1", instanceKeyField)
			r := get(t, e.h, instancesRoute+"?limit=1")
			if r.status != http.StatusServiceUnavailable || r.reason() != "secret_store_unconfigured" {
				t.Fatalf("after the key broke: %d %s, want 503 secret_store_unconfigured", r.status, r.raw)
			}
			if r.next() != "" || len(r.items()) != 0 {
				t.Errorf("a failed read issued ids or a cursor: %s", r.raw)
			}
		})
	}
}
