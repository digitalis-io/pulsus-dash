//go:build itest

package notify_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// logLines returns the captured JSON log lines whose msg is msg.
func (e *env) logLines(t *testing.T, msg string) []map[string]any {
	t.Helper()
	var out []map[string]any
	sc := bufio.NewScanner(bytes.NewReader(e.logs.Bytes()))
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for sc.Scan() {
		var m map[string]any
		if json.Unmarshal(sc.Bytes(), &m) == nil && m["msg"] == msg {
			out = append(out, m)
		}
	}
	return out
}

// TestDeliveryEgressRefusalReason (#615 acceptance): a webhook whose host resolves to a denied
// address (the fixed deny list, then a cluster CIDR) fails permanently; the attempt row records
// the refusal reason, one structured log line carries the organisation, the contact point and
// integration uids and the reason, the contact point's health names the reason, and neither the
// rows nor the logs hold the URL, its host or the resolved address.
func TestDeliveryEgressRefusalReason(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			const pathSecret = "path-secret-0123456789"
			e.eg = egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
				ClusterCIDRs: []netip.Prefix{netip.MustParsePrefix("198.18.0.0/15")}},
				egress.Options{Resolver: fakeResolver{
					"private-hook.example.test": {netip.MustParseAddr("10.77.66.55")},
					"cluster-hook.example.test": {netip.MustParseAddr("198.18.7.9")},
				}})
			e.start(t, wopts{})
			cases := []struct{ host, addr, reason string }{
				{"private-hook.example.test", "10.77.66.55", "denied_cidr"},
				{"cluster-hook.example.test", "198.18.7.9", "cluster_cidr"},
			}
			for _, tc := range cases {
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3, Hook: notifytest.Hook{
					URL: "http://" + tc.host + ":8080/hook/" + pathSecret}})
				cpUID := storetest.QueryString(t, e.tdb.SuperURL, "SELECT uid FROM contact_points WHERE id = $1", cp)
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 4})
				waitFor(t, 30*time.Second, tc.reason+": the job to finish", e.done(t, id))
				rows := e.rows(t, id)
				if len(rows) != 1 || rows[0].status != "failed" || rows[0].class != "internal" || rows[0].reason != tc.reason ||
					rows[0].err != "send failed: egress policy refused the receiver" {
					t.Errorf("%s: rows %+v, want one failed internal row with reason %s", tc.reason, rows, tc.reason)
				}
				var found bool
				for _, l := range e.logLines(t, "alerting_delivery_refused") {
					if l["contact_point"] != cpUID {
						continue
					}
					found = true
					if l["org"] != e.org.String() || l["integration"] != "hook" || l["reason"] != tc.reason || l["job"] != id.String() ||
						l["level"] != "WARN" {
						t.Errorf("%s: log line %v", tc.reason, l)
					}
				}
				if !found {
					t.Errorf("%s: no alerting_delivery_refused line for %s in\n%s", tc.reason, cpUID, string(e.logs.Bytes()))
				}
				var h core.ContactPointHealth
				err := e.db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					var err error
					h, err = tx.ContactPointHealth(ctx, cp, time.Now().Add(-core.DeliveryHealthWindow))
					return err
				})
				if err != nil || string(h.Reason) != tc.reason || h.ReasonAt == nil || h.Outcomes.Sends["failed"].N != 1 {
					t.Errorf("%s: health %+v, %v; want reason %s with one failure", tc.reason, h, err, tc.reason)
				}
				for i, hay := range e.dump(t) {
					for _, s := range []string{tc.host, tc.addr, pathSecret, "/hook/", ":8080"} {
						if bytes.Contains(hay, []byte(s)) {
							t.Errorf("%s: haystack %d contains %q", tc.reason, i, s)
						}
					}
				}
			}
		})
	}
}

// TestContactPointHealthReasonClears (#615): the health reason is the newest finished row's, so a
// delivery after a refusal clears it; a contact point with no rows has none.
func TestContactPointHealthReasonClears(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			ok := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 0, Hook: notifytest.Hook{URL: ok.URL + "/hook"}})
			health := func() core.ContactPointHealth {
				var h core.ContactPointHealth
				if err := e.db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					var err error
					h, err = tx.ContactPointHealth(ctx, cp, time.Now().Add(-core.DeliveryHealthWindow))
					return err
				}); err != nil {
					t.Fatal(err)
				}
				return h
			}
			if h := health(); h.Reason != "" || len(h.Outcomes.Sends) != 0 {
				t.Fatalf("no rows: health %+v, want empty", h)
			}
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path,
				contact_point_id, attempt, status, reason, error_class, fencing)
				VALUES ($1, 13, now() - interval '1 minute', $2, '\x00', 'default', '{default}', $3, 1, 'failed', 'scheme', 'internal', 1)`,
				uuid.UUID(e.org), uuid.New(), cp)
			if h := health(); h.Reason != core.RefusalScheme {
				t.Fatalf("after a refusal: health %+v, want scheme", h)
			}
			e.start(t, wopts{})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			waitFor(t, 30*time.Second, "the delivery", e.done(t, id))
			if h := health(); h.Reason != "" || h.Outcomes.Sends["delivered"].N != 1 || h.Outcomes.Sends["failed"].N != 1 {
				t.Fatalf("after a delivery: health %+v, want no reason, one delivered and one failed", h)
			}
			if strings.Contains(string(e.logs.Bytes()), "alerting_delivery_refused") {
				t.Error("a delivered job logged a refusal")
			}
		})
	}
}
