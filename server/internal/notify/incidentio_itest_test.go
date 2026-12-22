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

// incidentioSchema compiles wire/schemas/incidentio-alert-event-v2.schema.json.
func incidentioSchema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "wire", "schemas", "incidentio-alert-event-v2.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatal(err)
	}
	return sch
}

// TestIncidentioDelivery (itest:incidentio-delivery, ALR-055, ALR-068, T16-014, #756) against a local
// stand-in for the HTTP alert sources: a firing notification, a repeat of it and its resolve are
// firing, firing and resolved under one key, so the source holds exactly one alert and it ends
// resolved; each event is the stored body and valid against the contract. A 429 is rate_limited and a
// 409 retrying, each then delivered; a wrong token fails at once, one attempt. The tokens are in no
// row, job or log.
func TestIncidentioDelivery(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			sch := incidentioSchema(t)
			stub := notifytest.IncidentSources()
			point := func(s *notifytest.IncidentSource, token string) uuid.UUID {
				return notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3,
					Hook: notifytest.Hook{Kind: "incidentio", URL: s.SettingsURL(), Token: token}})
			}
			src := stub.NewSource(t, nil)
			cp := point(src, src.Token)
			w := e.start(t, wopts{})
			fire := notifytest.Fixture(2)
			res := fire
			res.Status, res.Alerts = "resolved", append([]notify.Alert(nil), fire.Alerts...)
			for i := range res.Alerts {
				res.Alerts[i].Status = "resolved"
			}
			var ids []uuid.UUID
			for i, n := range []notify.Notification{fire, fire, res} {
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, IntegrationKind: "incidentio"})
				waitFor(t, 30*time.Second, []string{"the firing event", "the repeat", "the resolve"}[i], e.done(t, id))
				ids = append(ids, id)
			}
			w.stop()
			evs := src.Events()
			if len(evs) != 3 {
				t.Fatalf("%d events, want 3", len(evs))
			}
			for i, want := range []string{"firing", "firing", "resolved"} {
				ev := evs[i]
				if ev.Action != want || ev.Dedup != evs[0].Dedup || len(ev.Dedup) != 64 {
					t.Errorf("event %d: %s %s, want %s under one 64-hex key", i, ev.Action, ev.Dedup, want)
				}
				v, err := jsonschema.UnmarshalJSON(bytes.NewReader(ev.Raw))
				if err != nil {
					t.Fatalf("event %d: %v", i, err)
				}
				if err := sch.Validate(v); err != nil {
					t.Errorf("event %d is not valid against incidentio-alert-event-v2: %v", i, err)
				}
				sum := sha256.Sum256(ev.Raw)
				rows := e.rows(t, ids[i])
				if len(rows) != 1 || rows[0].status != "delivered" || rows[0].code != "202" || rows[0].hash != hex.EncodeToString(sum[:]) {
					t.Errorf("event %d rows %+v, want delivered 202 with the event's hash", i, rows)
				}
			}
			if a := src.Alerts(); len(a) != 1 || !a[0].Resolved || a[0].Triggers != 2 {
				t.Errorf("alerts %+v, want exactly one, resolved, after two firing events", a)
			}

			once := func(code int) func(int) (int, string) {
				return func(i int) (int, string) {
					if i == 0 {
						return code, ""
					}
					return 0, ""
				}
			}
			limited, conflict, wrong := stub.NewSource(t, once(http.StatusTooManyRequests)), stub.NewSource(t, once(http.StatusConflict)), stub.NewSource(t, nil)
			const badToken = "not-the-token-0123456789"
			jobs := map[string]uuid.UUID{}
			for name, cp := range map[string]uuid.UUID{"limited": point(limited, limited.Token), "conflict": point(conflict, conflict.Token),
				"wrong": point(wrong, badToken)} {
				jobs[name], _ = notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: fire, IntegrationKind: "incidentio", MaxAttempts: 4})
			}
			e.start(t, wopts{})
			for name, id := range jobs {
				waitFor(t, 30*time.Second, name, e.done(t, id))
			}
			for name, want := range map[string][2]string{"limited": {"rate_limited", "429"}, "conflict": {"retrying", "409"}} {
				if rows := e.rows(t, jobs[name]); len(rows) != 2 || rows[0].status != want[0] || rows[0].code != want[1] || rows[1].status != "delivered" {
					t.Errorf("%s rows %+v, want %s %s then delivered", name, rows, want[0], want[1])
				}
			}
			for name, s := range map[string]*notifytest.IncidentSource{"limited": limited, "conflict": conflict} {
				if a := s.Alerts(); len(a) != 1 || a[0].Resolved {
					t.Errorf("%s alerts %+v, want one open", name, a)
				}
			}
			rows := e.rows(t, jobs["wrong"])
			if len(rows) != 1 || rows[0].status != "failed" || rows[0].code != "401" || rows[0].err != "send failed: receiver answered HTTP 401" || wrong.Refused() != 1 {
				t.Errorf("wrong token: rows %+v, %d requests; want one failed 401", rows, wrong.Refused())
			}
			for _, k := range []string{src.Token, limited.Token, conflict.Token, badToken} {
				secretstest.AssertAbsent(t, []byte(k), e.dump(t)...)
			}
		})
	}
}
