//go:build itest

package notify_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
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

// slackSchema compiles wire/schemas/slack-webhook-v1.schema.json.
func slackSchema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "wire", "schemas", "slack-webhook-v1.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatal(err)
	}
	return sch
}

// slackColour validates a posted body and returns its attachment colour.
func slackColour(t *testing.T, sch *jsonschema.Schema, body []byte) string {
	t.Helper()
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("body: %v", err)
	}
	if err := sch.Validate(v); err != nil {
		t.Errorf("the posted body is not valid against slack-webhook-v1: %v", err)
	}
	var b struct {
		Attachments []struct {
			Color string `json:"color"`
		} `json:"attachments"`
	}
	if err := json.Unmarshal(body, &b); err != nil || len(b.Attachments) != 1 {
		t.Fatalf("attachments: %v", err)
	}
	return b.Attachments[0].Color
}

// TestSlackDelivery (itest:slack-delivery, ALR-055, ALR-068, T16-014): a firing and then a
// resolved notification post red and then green bodies valid against the contract, delivered,
// with the payload hash of the bytes sent; a 429 with Retry-After: 2 is rate_limited and resent no
// earlier than 2 s later; a 404 channel_not_found fails with the token; a 400 whose body is not a
// token fails as other, and the receiver's text is nowhere in rows or logs.
func TestSlackDelivery(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			sch := slackSchema(t)
			answer := func(code int, retryAfter, body string) func(int, http.ResponseWriter, *http.Request) {
				return func(_ int, w http.ResponseWriter, _ *http.Request) {
					if retryAfter != "" {
						w.Header().Set("Retry-After", retryAfter)
					}
					w.WriteHeader(code)
					_, _ = w.Write([]byte(body))
				}
			}
			ok := newReceiver(t, answer(200, "", "ok"))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3,
				Hook: notifytest.Hook{Kind: "slack", URL: ok.URL + "/services/T000/B000/x"}})
			w := e.start(t, wopts{})
			fire := notifytest.Fixture(1)
			id1, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: fire, IntegrationKind: "slack"})
			waitFor(t, 30*time.Second, "the firing job", e.done(t, id1))
			res := fire
			res.Status, res.Alerts = "resolved", append([]notify.Alert(nil), fire.Alerts...)
			res.Alerts[0].Status = "resolved"
			id2, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: res, IntegrationKind: "slack"})
			waitFor(t, 30*time.Second, "the resolved job", e.done(t, id2))
			reqs := ok.all()
			if len(reqs) != 2 {
				t.Fatalf("%d posts, want 2", len(reqs))
			}
			for i, want := range []string{"#D0342C", "#2EB67D"} {
				if got := slackColour(t, sch, reqs[i].body); got != want {
					t.Errorf("post %d colour %s, want %s", i, got, want)
				}
				if reqs[i].header.Get("Content-Type") != "application/json" || reqs[i].header.Get("Idempotency-Key") == "" {
					t.Errorf("post %d headers %v", i, reqs[i].header)
				}
				rows := e.rows(t, []uuid.UUID{id1, id2}[i])
				sum := sha256.Sum256(reqs[i].body)
				if len(rows) != 1 || rows[0].status != "delivered" || rows[0].hash != hex.EncodeToString(sum[:]) {
					t.Errorf("post %d rows %+v, want delivered with the hash of the sent bytes", i, rows)
				}
			}
			w.stop()

			limited := newReceiver(t, func(i int, rw http.ResponseWriter, r *http.Request) {
				if i == 0 {
					answer(429, "2", "rate_limited")(i, rw, r)
					return
				}
				answer(200, "", "ok")(i, rw, r)
			})
			notFound := newReceiver(t, answer(404, "", "channel_not_found"))
			sentinel := newReceiver(t, answer(400, "", "SENTINEL-9b"))
			jobs := map[string]uuid.UUID{}
			for name, rc := range map[string]*receiver{"limited": limited, "notFound": notFound, "sentinel": sentinel} {
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3,
					Hook: notifytest.Hook{Kind: "slack", URL: rc.URL + "/services/T000/B000/" + name}})
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: fire, IntegrationKind: "slack", MaxAttempts: 4})
				jobs[name] = id
			}
			e.start(t, wopts{})
			for name, id := range jobs {
				waitFor(t, 30*time.Second, name, e.done(t, id))
			}
			if r := limited.all(); len(r) != 2 || r[1].at.Sub(r[0].at) < 2*time.Second {
				t.Errorf("rate limited: %d posts, want 2 at least 2 s apart", len(r))
			}
			if rows := e.rows(t, jobs["limited"]); len(rows) != 2 || rows[0].status != "rate_limited" || rows[1].status != "delivered" {
				t.Errorf("rate limited rows %+v", rows)
			}
			rows := e.rows(t, jobs["notFound"])
			if len(rows) != 1 || rows[0].status != "failed" || rows[0].code != "404" || rows[0].err != "send failed: receiver answered HTTP 404 (channel_not_found)" {
				t.Errorf("channel_not_found rows %+v", rows)
			}
			rows = e.rows(t, jobs["sentinel"])
			if len(rows) != 1 || rows[0].status != "failed" || rows[0].err != "send failed: receiver answered HTTP 400 (other)" {
				t.Errorf("unknown body rows %+v", rows)
			}
			secretstest.AssertAbsent(t, []byte("SENTINEL-9b"), e.dump(t)...)
		})
	}
}
