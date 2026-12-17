//go:build itest

package notify_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// pagerDutySchema compiles wire/schemas/pagerduty-events-v2.schema.json.
func pagerDutySchema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "wire", "schemas", "pagerduty-events-v2.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatal(err)
	}
	return sch
}

// storedOf is the stored body of an event as sent: the event without its leading routing_key.
func storedOf(t *testing.T, raw []byte, key string) []byte {
	t.Helper()
	prefix := []byte(`{"routing_key":"` + key + `",`)
	if !bytes.HasPrefix(raw, prefix) {
		t.Fatalf("event does not start with its routing key: %.60s", raw)
	}
	return append([]byte("{"), raw[len(prefix):]...)
}

// TestPagerDutyDelivery (itest:pagerduty-delivery, ALR-055, ALR-068, T16-014, #754) against a
// local Events API v2 stub: a firing notification, a repeat of it and its resolve are a trigger, a
// trigger and a resolve under one dedup key (the group's id), so the service holds exactly one
// incident and it ends resolved; each event validates against the contract and its attempt row's
// payload hash is the stored event's (without the key). A 429 is rate_limited then delivered; a
// 400 fails at once, one attempt. The routing keys are in no row, job or log.
func TestPagerDutyDelivery(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			sch := pagerDutySchema(t)
			stub := notifytest.PagerDutyEvents()
			svc := stub.NewRoute(t, nil)
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3,
				Hook: notifytest.Hook{Kind: "pagerduty", RoutingKey: svc.Key, PagerDuty: map[string]any{"severity": "auto"}}})
			w := e.start(t, wopts{})
			fire := notifytest.Fixture(2)
			fire.Alerts[0].Labels["severity"] = "SEV2"
			res := fire
			res.Status, res.Alerts = "resolved", append([]notify.Alert(nil), fire.Alerts...)
			for i := range res.Alerts {
				res.Alerts[i].Status = "resolved"
			}
			var ids []uuid.UUID
			for i, n := range []notify.Notification{fire, fire, res} {
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, IntegrationKind: "pagerduty"})
				waitFor(t, 30*time.Second, []string{"the trigger", "the repeat", "the resolve"}[i], e.done(t, id))
				ids = append(ids, id)
			}
			w.stop()
			evs := svc.Events()
			if len(evs) != 3 {
				t.Fatalf("%d events, want 3", len(evs))
			}
			for i, want := range []string{"trigger", "trigger", "resolve"} {
				ev := evs[i]
				if ev.Action != want || ev.Dedup != evs[0].Dedup || len(ev.Dedup) != 64 {
					t.Errorf("event %d: %s %s, want %s under one 64-hex dedup key", i, ev.Action, ev.Dedup, want)
				}
				v, err := jsonschema.UnmarshalJSON(bytes.NewReader(ev.Raw))
				if err != nil {
					t.Fatalf("event %d: %v", i, err)
				}
				if err := sch.Validate(v); err != nil {
					t.Errorf("event %d is not valid against pagerduty-events-v2: %v", i, err)
				}
				if ev.Header.Get("Content-Type") != "application/json" {
					t.Errorf("event %d content type %q", i, ev.Header.Get("Content-Type"))
				}
				sum := sha256.Sum256(storedOf(t, ev.Raw, svc.Key))
				rows := e.rows(t, ids[i])
				if len(rows) != 1 || rows[0].status != "delivered" || rows[0].code != "202" || rows[0].hash != hex.EncodeToString(sum[:]) {
					t.Errorf("event %d rows %+v, want delivered 202 with the stored event's hash", i, rows)
				}
			}
			if bytes.Contains(evs[0].Raw, []byte(`alertname=\"HighLatency\"`)) {
				t.Error("the dedup key or body carries the internal group key")
			}
			if inc := svc.Incidents(); len(inc) != 1 || !inc[0].Resolved || inc[0].Triggers != 2 {
				t.Errorf("incidents %+v, want exactly one, resolved, after two triggers", inc)
			}

			limited := stub.NewRoute(t, func(i int) (int, string) {
				if i == 0 {
					return http.StatusTooManyRequests, ""
				}
				return 0, ""
			})
			refused := stub.NewRoute(t, func(int) (int, string) { return http.StatusBadRequest, "" })
			jobs := map[string]uuid.UUID{}
			for name, r := range map[string]*notifytest.EventsRoute{"limited": limited, "refused": refused} {
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3,
					Hook: notifytest.Hook{Kind: "pagerduty", RoutingKey: r.Key}})
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: fire, IntegrationKind: "pagerduty", MaxAttempts: 4})
				jobs[name] = id
			}
			e.start(t, wopts{})
			for name, id := range jobs {
				waitFor(t, 30*time.Second, name, e.done(t, id))
			}
			if rows := e.rows(t, jobs["limited"]); len(rows) != 2 || rows[0].status != "rate_limited" || rows[0].code != "429" ||
				rows[1].status != "delivered" {
				t.Errorf("rate limited rows %+v, want rate_limited 429 then delivered", rows)
			}
			if inc := limited.Incidents(); len(inc) != 1 || inc[0].Resolved {
				t.Errorf("rate limited incidents %+v, want one open", inc)
			}
			rows := e.rows(t, jobs["refused"])
			if len(rows) != 1 || rows[0].status != "failed" || rows[0].code != "400" || rows[0].err != "send failed: receiver answered HTTP 400" {
				t.Errorf("refused rows %+v, want one failed 400", rows)
			}
			if n := len(refused.Events()); n != 1 {
				t.Errorf("refused: %d events, want 1 (permanent)", n)
			}
			for _, k := range []string{svc.Key, limited.Key, refused.Key} {
				secretstest.AssertAbsent(t, []byte(k), e.dump(t)...)
			}
		})
	}
}
