//go:build itest

package notify_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// teamsCard is the part of a posted card the itests read.
type teamsCard struct {
	Attachments []struct {
		Content struct {
			Body []struct {
				Style   string `json:"style"`
				Inlines []struct {
					Text string `json:"text"`
				} `json:"inlines"`
			} `json:"body"`
			Actions []struct {
				URL string `json:"url"`
			} `json:"actions"`
		} `json:"content"`
	} `json:"attachments"`
}

// readTeamsCard validates a posted body against teams-card-v1 and decodes it.
func readTeamsCard(t *testing.T, body []byte) teamsCard {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "wire", "schemas", "teams-card-v1.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatal(err)
	}
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("body: %v", err)
	}
	if err := sch.Validate(v); err != nil {
		t.Errorf("the posted body is not valid against teams-card-v1: %v", err)
	}
	var c teamsCard
	if err := json.Unmarshal(body, &c); err != nil || len(c.Attachments) != 1 || len(c.Attachments[0].Content.Body) < 2 {
		t.Fatalf("not one card (%v): %.300s", err, body)
	}
	return c
}

// TestTeamsDelivery (itest:teams-delivery, ALR-055, ALR-068, T16-014, #755): against a local stub of
// a Workflows webhook, a firing and then a resolved notification post a red and then a green card
// valid against the contract, delivered on 202, with the payload hash of the bytes sent and the
// over-long label set cut with a count; a 429 with Retry-After: 2 is rate_limited and resent no
// earlier than 2 s later, byte-identical; a 502 is retried; a 400 and a 401 fail after one attempt.
// The URLs, their signatures and the receiver's text are in no row, job or log.
func TestTeamsDelivery(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			sig := func(name string) string { return "sigSENTINEL" + name + "9b7Q" }
			answer := func(codes ...int) func(int, http.ResponseWriter, *http.Request) {
				return func(i int, w http.ResponseWriter, _ *http.Request) {
					code := codes[min(i, len(codes)-1)]
					if code == http.StatusTooManyRequests {
						w.Header().Set("Retry-After", "2")
					}
					w.WriteHeader(code)
					if code >= 400 {
						_, _ = w.Write([]byte(`{"error":{"code":"RECEIVERTEXT"}}`))
					}
				}
			}
			seed := func(name string, rc *receiver) uuid.UUID {
				return notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3,
					Hook: notifytest.Hook{Kind: "teams", URL: rc.URL + "/workflows/" + name + "/invoke?api-version=1&sig=" + sig(name)}})
			}
			receivers := map[string]*receiver{"ok": newReceiver(t, answer(202)), "limited": newReceiver(t, answer(429, 202)), "flaky": newReceiver(t, answer(502, 202)),
				"badRequest": newReceiver(t, answer(400)), "revoked": newReceiver(t, answer(401))}

			w := e.start(t, wopts{})
			fire := notifytest.Fixture(2)
			fire.CommonLabels = map[string]string{"alertname": "HighLatency", "severity": "SEV1"}
			for i := range 20 {
				fire.CommonLabels["team_label_"+strconv.Itoa(i)] = "v"
			}
			for i := range fire.Alerts {
				fire.Alerts[i].Labels["severity"] = "SEV1"
			}
			res := fire
			res.Status, res.Alerts = "resolved", append([]notify.Alert(nil), fire.Alerts...)
			end := res.Alerts[0].StartsAt.Add(time.Hour)
			for i := range res.Alerts {
				res.Alerts[i].Status, res.Alerts[i].EndsAt = "resolved", &end
			}
			cp := seed("ok", receivers["ok"])
			ids := make([]uuid.UUID, 0, 2)
			for i, n := range []notify.Notification{fire, res} {
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, IntegrationKind: "teams"})
				waitFor(t, 30*time.Second, "job "+strconv.Itoa(i), e.done(t, id))
				ids = append(ids, id)
			}
			reqs := receivers["ok"].all()
			if len(reqs) != 2 {
				t.Fatalf("%d posts, want 2", len(reqs))
			}
			for i, want := range []string{"attention", "good"} {
				body := readTeamsCard(t, reqs[i].body).Attachments[0].Content
				last := body.Body[len(body.Body)-1]
				if body.Body[0].Style != want || len(body.Actions) != 2 || len(last.Inlines) != 1 || last.Inlines[0].Text != "+ 12 more labels" {
					t.Errorf("post %d: style %q, %d buttons, last line %+v", i, body.Body[0].Style, len(body.Actions), last)
				}
				if reqs[i].header.Get("Content-Type") != "application/json" || !strings.HasSuffix(reqs[i].path, sig("ok")) {
					t.Errorf("post %d: content type %q, or the path lacks the signature", i, reqs[i].header.Get("Content-Type"))
				}
				rows := e.rows(t, ids[i])
				sum := sha256.Sum256(reqs[i].body)
				if len(rows) != 1 || rows[0].status != "delivered" || rows[0].code != "202" || rows[0].hash != hex.EncodeToString(sum[:]) {
					t.Errorf("post %d rows %+v, want delivered 202 with the hash of the sent bytes", i, rows)
				}
			}
			w.stop()

			jobs := map[string]uuid.UUID{}
			for _, name := range []string{"limited", "flaky", "badRequest", "revoked"} {
				jobs[name], _ = notifytest.Enqueue(t, e.db, e.org, seed(name, receivers[name]), notifytest.Job{Notification: fire, IntegrationKind: "teams", MaxAttempts: 4})
			}
			e.start(t, wopts{})
			for name, id := range jobs {
				waitFor(t, 30*time.Second, name, e.done(t, id))
			}
			if r := receivers["limited"].all(); len(r) != 2 || r[1].at.Sub(r[0].at) < 2*time.Second || !bytes.Equal(r[0].body, r[1].body) {
				t.Errorf("rate limited: %d posts, want 2 identical ones at least 2 s apart", len(r))
			}
			for name, want := range map[string][]string{"limited": {"rate_limited 429", "delivered 202"}, "flaky": {"retrying 502", "delivered 202"},
				"badRequest": {"failed 400"}, "revoked": {"failed 401"}} {
				var got []string
				for _, r := range e.rows(t, jobs[name]) {
					got = append(got, r.status+" "+r.code)
				}
				if strings.Join(got, ",") != strings.Join(want, ",") || receivers[name].count() != len(want) {
					t.Errorf("%s: attempts %q and %d posts, want %q", name, got, receivers[name].count(), want)
				}
			}
			if rows := e.rows(t, jobs["badRequest"]); len(rows) != 1 || rows[0].err != "send failed: receiver answered HTTP 400" {
				t.Errorf("bad request rows %+v", rows)
			}
			for name, rc := range receivers {
				secretstest.AssertAbsent(t, []byte(sig(name)), e.dump(t)...)
				secretstest.AssertAbsent(t, []byte(strings.TrimPrefix(rc.URL, "http://")+"/workflows/"), e.dump(t)...)
			}
			secretstest.AssertAbsent(t, []byte("RECEIVERTEXT"), e.dump(t)...)
		})
	}
}
