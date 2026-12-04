//go:build itest

package notify_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:redaction-all-payloads (plan #604 §5): the tenant policy on the delivery path.

// savePolicy saves doc as org's policy at ifMatch through a fresh service (another replica).
func (e *env) savePolicy(t *testing.T, org core.OrgID, ifMatch int64, doc string) {
	t.Helper()
	rc := &core.RequestCtx{Org: org, Actor: core.LocalActor(), RequestID: "itest-notify", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
	if _, err := redact.NewService(e.db, nil).Save(itestCtx(t), rc, ifMatch, []byte(doc)); err != nil {
		t.Fatalf("save policy: %v", err)
	}
}

// outcomes is DeliveryOutcomeCounts of the contact point since since.
func (e *env) outcomes(t *testing.T, cp uuid.UUID, since time.Time) map[string]int64 {
	t.Helper()
	var counts map[string]int64
	err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		counts, err = tx.DeliveryOutcomeCounts(ctx, cp, since)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return counts
}

func assertAbsent(t *testing.T, what string, body []byte, leaks ...string) {
	t.Helper()
	for _, l := range leaks {
		if bytes.Contains(body, []byte(l)) {
			t.Errorf("the %s body contains %q", what, l)
		}
	}
}

const tenantPolicy = `{"schemaVersion":1,"protectedKeys":["customer_id"],"rules":[{"name":"customer-ref","match":"value","pattern":"CUST-[0-9]{6}"}]}`

// TestDeliveryTenantRedaction (ALR-067 acceptance, issue acceptance 1): the organisation's saved
// keys and rules mask labels, annotations, the reason and externalURL in the stored and the sent
// body alike.
func TestDeliveryTenantRedaction(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			e.savePolicy(t, e.org, 0, tenantPolicy)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			n := notifytest.Fixture(1)
			n.GroupKey = `{}:{customer_id="C-998877"}`
			n.GroupLabels = map[string]string{"customer_id": "C-998877"}
			n.Alerts[0].Labels["customer_id"] = "C-998877"
			n.Alerts[0].Annotations["contact"] = "contact ana@example.test"
			n.Reason = "for ops@example.test CUST-123456"
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			e.start(t, wopts{publicURL: "https://dash.example.test/?ref=CUST-654321"})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			stored := e.job(t, id).body
			if rc.count() != 1 || !bytes.Equal(rc.all()[0].body, stored) {
				t.Fatalf("the receiver got %d requests; want one with the stored body", rc.count())
			}
			leaks := []string{"C-998877", "ana@example.test", "ops@example.test", "CUST-123456", "CUST-654321"}
			assertAbsent(t, "stored", stored, leaks...)
			assertAbsent(t, "sent", rc.all()[0].body, leaks...)
			var b struct {
				Reason      string `json:"notificationReason"`
				ExternalURL string `json:"externalURL"`
			}
			if err := json.Unmarshal(stored, &b); err != nil {
				t.Fatal(err)
			}
			if b.Reason != "for [redacted-email] [redacted-customer-ref]" || b.ExternalURL != "https://dash.example.test/?ref=[redacted-customer-ref]" {
				t.Errorf("reason %q externalURL %q, want the masks", b.Reason, b.ExternalURL)
			}
			tenantRedactionTemplates(t, c)
		})
	}
}

// TestDeliveryGroupKeyOpaque (ALR-067, T16-019): a protected group label value never reaches the
// body through groupKey: it is the HMAC under the organisation's key, differs across
// organisations, and no plain SHA-256 of a guessed internal key equals it.
func TestDeliveryGroupKeyOpaque(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			other := e.newOrg(t)
			const internal = `{}:{customer_id="C-998877"}`
			rc := newReceiver(t, status(200))
			e.start(t, wopts{})
			bodies := map[core.OrgID][]byte{}
			for _, org := range []core.OrgID{e.org, other} {
				e.savePolicy(t, org, 0, `{"schemaVersion":1,"protectedKeys":["customer_id"]}`)
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, org, notifytest.ContactPoint{Retries: 0, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
				n := notifytest.Fixture(1)
				n.GroupKey = internal
				n.GroupLabels = map[string]string{"customer_id": "C-998877"}
				id, _ := notifytest.Enqueue(t, e.db, org, cp, notifytest.Job{Notification: n, MaxAttempts: 1})
				waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
				bodies[org] = e.job(t, id).body
			}
			if rc.count() != 1 || !bytes.Equal(rc.all()[0].body, bodies[e.org]) {
				t.Fatalf("%d requests; want the stored body sent once", rc.count())
			}
			for org, body := range bodies {
				assertAbsent(t, "stored", body, "C-998877")
				mac := hmac.New(sha256.New, e.orgKey(t, org))
				mac.Write([]byte(internal))
				gk := bodyGroupKey(t, body)
				if gk != hex.EncodeToString(mac.Sum(nil)) {
					t.Errorf("groupKey %s, want the HMAC under the organisation's key", gk)
				}
				guesses := []string{"C-998877"}
				for i := 0; i < 1000000; i += 997 {
					guesses = append(guesses, fmt.Sprintf("C-%06d", i))
				}
				for _, g := range guesses {
					h := sha256.Sum256([]byte(`{}:{customer_id="` + g + `"}`))
					if hex.EncodeToString(h[:]) == gk {
						t.Fatalf("groupKey is the plain SHA-256 of the guess %s", g)
					}
				}
			}
			assertAbsent(t, "sent", rc.all()[0].body, "C-998877")
			if bodyGroupKey(t, bodies[e.org]) == bodyGroupKey(t, bodies[other]) {
				t.Error("two organisations send the same groupKey for one internal key")
			}
		})
	}
}

// TestDeliveryPolicyLoadFailureBlocks (issue acceptance 2, T16-019): an unusable stored policy
// sends nothing, stores no body, fails the job and shows in the contact point's health.
func TestDeliveryPolicyLoadFailureBlocks(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			e.savePolicy(t, e.org, 0, tenantPolicy)
			storetest.OrgExec(t, e.tdb.AppURL, e.org, `UPDATE redaction_policies SET doc = '{"schemaVersion":99}', version = version + 1 WHERE org_id = $1`, uuid.UUID(e.org))
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			j := e.job(t, id)
			rows := e.rows(t, id)
			if rc.count() != 0 || len(j.body) != 0 || j.status != "failed" || j.lastErr != "redaction policy failed" {
				t.Errorf("%d requests, body %d bytes, job %+v; want nothing sent or stored and failed", rc.count(), len(j.body), j)
			}
			if len(rows) != 1 || rows[0].attempt != 0 || rows[0].status != "failed" || rows[0].class != "redaction" {
				t.Errorf("rows %+v, want one attempt-0 failed redaction row", rows)
			}
			if n := e.outcomes(t, cp, time.Now().Add(-time.Hour))["failed"]; n != 1 {
				t.Errorf("DeliveryOutcomeCounts[failed] = %d, want 1", n)
			}
			assertAbsent(t, "log", e.logs.Bytes(), `"schemaVersion":99`)
		})
	}
}

// TestDeliveryPolicyFreshAcrossReplicas (T16-019): a policy saved through another replica's
// service applies to the next render of a worker that cached the previous version.
func TestDeliveryPolicyFreshAcrossReplicas(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			e.savePolicy(t, e.org, 0, `{"schemaVersion":1,"protectedKeys":["customer_id"]}`)
			l, err := redact.NewLoader(redact.LoaderOptions{})
			if err != nil {
				t.Fatal(err)
			}
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			e.start(t, wopts{redaction: l})
			n := notifytest.Fixture(1)
			n.Alerts[0].Labels["tenant_ref"] = "T-42"
			id1, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			waitFor(t, 30*time.Second, "job 1 to finish", e.done(t, id1))
			if !bytes.Contains(e.job(t, id1).body, []byte("T-42")) {
				t.Fatal("job 1 (policy v1) masked tenant_ref")
			}
			e.savePolicy(t, e.org, 1, `{"schemaVersion":1,"protectedKeys":["customer_id","tenant_ref"]}`)
			n.Alerts[0].Fingerprint = "00000000000000f2"
			id2, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			waitFor(t, 30*time.Second, "job 2 to finish", e.done(t, id2))
			if b := e.job(t, id2).body; len(b) == 0 || bytes.Contains(b, []byte("T-42")) {
				t.Errorf("job 2's body %s, want it rendered under v2 without T-42", b)
			}
		})
	}
}

// TestDeliveryPolicyReadErrorRetries (issue acceptance 2, T16-019): while the policy cannot be
// read the job is retried, never sent, and keeps exactly one retrying redaction_unavailable row
// whose time each failure refreshes, so health counts it; once the read succeeds the job is
// delivered and the row is marked recovered.
func TestDeliveryPolicyReadErrorRetries(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			var calls atomic.Int64
			failing := loaderFunc(func(context.Context, core.OrgID, redact.Source) (redact.Policy, error) {
				calls.Add(1)
				return nil, errors.New("read")
			})
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			deferrals := func() []row {
				var out []row
				for _, r := range e.rows(t, id) {
					if r.attempt == 0 {
						out = append(out, r)
					}
				}
				return out
			}
			settled := func(want int64) func() bool {
				return func() bool {
					j := e.job(t, id)
					return calls.Load() >= want && !j.claimed && j.lastErr == "redaction policy unavailable"
				}
			}
			w := e.start(t, wopts{redaction: failing})
			waitFor(t, 30*time.Second, "two failed claims", settled(2))
			w.stop()
			j := e.job(t, id)
			d := deferrals()
			if rc.count() != 0 || j.status != "pending" || len(j.body) != 0 || len(d) != 1 || d[0].status != "retrying" || d[0].class != "redaction_unavailable" {
				t.Fatalf("%d requests, job %+v, deferral rows %+v; want none sent, pending, one retrying redaction_unavailable row", rc.count(), j, d)
			}
			if n := e.outcomes(t, cp, time.Now().Add(-time.Hour))["retrying"]; n != 1 {
				t.Errorf("retrying in the last hour = %d, want 1", n)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE notification_deliveries SET at = at - interval '2 hours' WHERE job_id = $1", id)
			if n := e.outcomes(t, cp, time.Now().Add(-time.Hour))["retrying"]; n != 0 {
				t.Errorf("retrying after back-dating = %d, want 0", n)
			}
			before := calls.Load()
			w = e.start(t, wopts{redaction: failing})
			waitFor(t, 30*time.Second, "a third failed claim", settled(before+1))
			w.stop()
			if d := deferrals(); len(d) != 1 || rc.count() != 0 {
				t.Errorf("deferral rows %+v, %d requests; want one row and none sent", d, rc.count())
			}
			if n := e.outcomes(t, cp, time.Now().Add(-time.Hour))["retrying"]; n != 1 {
				t.Errorf("retrying after a refresh = %d, want 1", n)
			}
			ok := loaderFunc(func(context.Context, core.OrgID, redact.Source) (redact.Policy, error) { return redact.Default(), nil })
			e.start(t, wopts{redaction: ok})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			if j := e.job(t, id); j.status != "delivered" || rc.count() != 1 {
				t.Errorf("job %+v, %d requests; want delivered once", j, rc.count())
			}
			if d := deferrals(); len(d) != 1 || d[0].status != "retrying" || d[0].err != "redaction policy recovered" {
				t.Errorf("deferral rows %+v, want one marked recovered", d)
			}
		})
	}
}

// tenantRedactionTemplates is TestDeliveryTenantRedaction's template part (#573, ALR-067
// acceptance 2): an address in a label, in an override's literal text and built across actions,
// and a phrase a rule masks written over two lines of a title, appear in neither the stored nor
// the sent body.
func tenantRedactionTemplates(t *testing.T, c storetest.Cluster) {
	t.Helper()
	t.Run("templates", func(t *testing.T) {
		e := newEnv(t, c)
		e.savePolicy(t, e.org, 0, `{"schemaVersion":1,"rules":[{"name":"private","match":"value","pattern":"private value"}]}`)
		n := notifytest.Fixture(1)
		n.CommonLabels["owner"] = "ops@example.test"
		n.Alerts[0].Labels["owner"] = "ops@example.test"
		id, rc := e.deliver(t, tplJSON("private\nvalue", `{{ .CommonLabels.owner }} ops@example.test ops{{ "@" }}example.test`), 0, n, wopts{}, "")
		stored := sentIsStored(t, e, id, rc)
		for _, b := range [][]byte{stored, rc.all()[0].body} {
			assertAbsent(t, "delivered", b, "ops@example.test", "private value")
		}
		if s := decodeBody(t, stored); s.Title != "[redacted-private]" || utf8.RuneCountInString(s.Title) > 250 {
			t.Errorf("title %q", s.Title)
		}
	})
}
