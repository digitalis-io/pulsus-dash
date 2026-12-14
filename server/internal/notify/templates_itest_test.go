//go:build itest

package notify_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The template delivery itests (itest:template-delivery, #573 §5): overrides, the fallback flag,
// frozen bodies, the test marker, the alert cap, the 4 MiB limit and checked replacements.

// sentBody is the decoded parts of a body the tests read.
type sentBody struct {
	Title           string            `json:"title"`
	Message         string            `json:"message"`
	TruncatedAlerts int               `json:"truncatedAlerts"`
	Alerts          []json.RawMessage `json:"alerts"`
}

func decodeBody(t *testing.T, b []byte) sentBody {
	t.Helper()
	var s sentBody
	if err := json.Unmarshal(b, &s); err != nil {
		t.Fatalf("body: %v", err)
	}
	return s
}

// fallbacks is the job's template_fallback and its rows', "NULL" when unset.
func (e *env) fallbacks(t *testing.T, job uuid.UUID) (string, []string) {
	t.Helper()
	j := storetest.QueryString(t, e.tdb.SuperURL, "SELECT coalesce(template_fallback, 'NULL') FROM delivery_jobs WHERE id = $1", job)
	var rows []string
	for _, r := range storetest.QueryRows(t, e.tdb.SuperURL,
		"SELECT coalesce(template_fallback, 'NULL') FROM notification_deliveries WHERE job_id = $1 ORDER BY attempt", job) {
		rows = append(rows, r[0])
	}
	return j, rows
}

// deliver seeds a contact point with templates (raw stored JSON, "" none) and maxAlerts, enqueues
// n, runs a worker until the job ends and returns the job id and the receiver.
func (e *env) deliver(t *testing.T, tpl string, maxAlerts int, n notify.Notification, o wopts, kind string) (uuid.UUID, *receiver) {
	t.Helper()
	rc := newReceiver(t, status(200))
	cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 0, Templates: tpl,
		Hook: notifytest.Hook{URL: rc.URL + "/hook", MaxAlerts: maxAlerts}})
	id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, Kind: kind, MaxAttempts: 1})
	start := time.Now()
	defer func() { t.Logf("delivered in %v", time.Since(start)) }()
	e.start(t, o)
	// Large notifications redact megabytes twice (the data, the body): slow under -race.
	waitFor(t, 3*time.Minute, "the job to finish", e.done(t, id))
	return id, rc
}

// sentIsStored asserts one request whose body is the stored body, and returns it.
func sentIsStored(t *testing.T, e *env, id uuid.UUID, rc *receiver) []byte {
	t.Helper()
	j := e.job(t, id)
	stored := j.body
	if rc.count() != 1 || !bytes.Equal(rc.all()[0].body, stored) {
		t.Fatalf("%d requests; want one with the stored body (%d bytes; job %s %q)", rc.count(), len(stored), j.status, j.lastErr)
	}
	return stored
}

func tplJSON(title, text string) string {
	m := map[string]string{}
	if title != "" {
		m["title"] = title
	}
	if text != "" {
		m["text"] = text
	}
	b, _ := json.Marshal(m)
	return string(b)
}

// TestDeliveryTemplateOverride (itest:template-delivery, ALR-064): the contact point's title
// renders into the stored body, which is what is sent.
func TestDeliveryTemplateOverride(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			n := notifytest.Fixture(2)
			n.CommonLabels["team"] = "payments"
			id, rc := e.deliver(t, tplJSON("{{ .CommonLabels.team }} down", ""), 0, n, wopts{}, "")
			b := decodeBody(t, sentIsStored(t, e, id, rc))
			if b.Title != "payments down" || !strings.Contains(b.Message, "● Firing HighLatency") {
				t.Errorf("title %q message %q", b.Title, b.Message)
			}
			if j, rows := e.fallbacks(t, id); j != "NULL" || len(rows) != 1 || rows[0] != "NULL" {
				t.Errorf("fallback job %s rows %v, want NULL", j, rows)
			}
		})
	}
}

// TestDeliveryTemplateFallbackFlag (T16-020, acceptance 3): a stored override over its budget
// delivers the default text, flagged steps on the job and its rows.
func TestDeliveryTemplateFallbackFlag(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			id, rc := e.deliver(t, tplJSON("", "{{ range 1000000000 }}x{{ end }}"), 0, notifytest.Fixture(1), wopts{}, "")
			b := decodeBody(t, sentIsStored(t, e, id, rc))
			if !strings.HasPrefix(b.Message, "● Firing HighLatency: p99 latency above 500 ms\n  since ") {
				t.Errorf("message %q, want the default", b.Message)
			}
			if j, rows := e.fallbacks(t, id); j != "steps" || len(rows) != 1 || rows[0] != "steps" {
				t.Errorf("fallback job %s rows %v, want steps", j, rows)
			}
			if !bytes.Contains(e.logs.Bytes(), []byte(`"msg":"alerting_template_fallback"`)) ||
				bytes.Contains(e.logs.Bytes(), []byte("1000000000")) {
				t.Error("the fallback is not logged by code alone")
			}
		})
	}
}

// bodyFrozenTemplates is TestDeliveryBodyFrozen's template part (ADR-0074, #573): after a 500
// the templates change, and the retry still sends the stored bytes.
func bodyFrozenTemplates(t *testing.T, c storetest.Cluster) {
	t.Helper()
	t.Run("templates", func(t *testing.T) {
		e := newEnv(t, c)
		rc := newReceiver(t, codes(500, 200))
		cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 2, Templates: tplJSON("first {{ .Status }}", ""),
			Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
		id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
		changed := false
		e.start(t, wopts{finalised: func(*notify.HookInfo, int64) {
			if !changed {
				changed = true
				storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET templates = '{"title":"second"}' WHERE id = $1`, cp)
			}
		}})
		waitFor(t, 60*time.Second, "the job to finish", e.done(t, id))
		stored := e.job(t, id).body
		all := rc.all()
		if len(all) != 2 || !bytes.Equal(all[0].body, stored) || !bytes.Equal(all[1].body, stored) {
			t.Fatalf("%d sends; want two of the stored body", len(all))
		}
		if decodeBody(t, stored).Title != "first firing" {
			t.Errorf("title %q, want the first render", decodeBody(t, stored).Title)
		}
	})
}

// TestDeliveryPreMigrationBody (ADR-0074 §4): a pending job whose body a schema-14 binary stored
// (no title or message) is sent as is, never rendered again.
func TestDeliveryPreMigrationBody(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 0, Templates: tplJSON("never", ""),
				Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			pre := []byte(`{"version":"4","status":"firing","alerts":[]}`)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET body = $2, body_hash = sha256($2) WHERE id = $1", id, pre)
			e.start(t, wopts{})
			waitFor(t, 60*time.Second, "the job to finish", e.done(t, id))
			if rc.count() != 1 || !bytes.Equal(rc.all()[0].body, pre) || !bytes.Equal(e.job(t, id).body, pre) {
				t.Errorf("sent %d; want the pre-14 body as stored", rc.count())
			}
		})
	}
}

// TestTestJobMarked (T16-028): a test send's stored and sent title and message start "[TEST] ",
// plainly, under a rule that masks TEST, and when the text is masked whole by the floor.
func TestTestJobMarked(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			for _, tc := range []struct {
				name, policy, tpl string
			}{
				{"plain", "", ""},
				{"rule", `{"schemaVersion":1,"rules":[{"name":"t","match":"value","pattern":"TEST"}]}`, ""},
				{"floor", "", tplJSON("", `{{ range 1024 }}{{ printf "%100s" "" }}{{ end }}`)},
			} {
				e := newEnv(t, c)
				if tc.policy != "" {
					e.savePolicy(t, e.org, 0, tc.policy)
				}
				n := notify.TestNotification("cp", "Payments on-call", time.Now())
				id, rc := e.deliver(t, tc.tpl, 0, n, wopts{}, "test")
				b := decodeBody(t, sentIsStored(t, e, id, rc))
				if !strings.HasPrefix(b.Title, "[TEST] ") || !strings.HasPrefix(b.Message, "[TEST] ") {
					t.Errorf("%s: title %q message %.60q, want both marked", tc.name, b.Title, b.Message)
				}
				if tc.name == "floor" && b.Message != "[TEST] "+redact.MaskOversize {
					t.Errorf("floor: message %.60q", b.Message)
				}
			}
		})
	}
}

// TestDeliveryAlertsCapped (T16-019): maxAlerts selects before the templates render, so a
// dropped alert's values never reach the message.
func TestDeliveryAlertsCapped(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			n := notifytest.Fixture(2)
			n.Alerts[1].Annotations["summary"] = "ONLY-IN-SECOND"
			id, rc := e.deliver(t, "", 1, n, wopts{}, "")
			stored := sentIsStored(t, e, id, rc)
			b := decodeBody(t, stored)
			if len(b.Alerts) != 1 || b.TruncatedAlerts != 1 || bytes.Contains(stored, []byte("ONLY-IN-SECOND")) {
				t.Errorf("%d alerts, truncated %d; the second alert's summary present: %v", len(b.Alerts), b.TruncatedAlerts,
					bytes.Contains(stored, []byte("ONLY-IN-SECOND")))
			}
		})
	}
}

// bigFixture is n alerts each carrying size bytes in two annotations (each under 64 KiB).
func bigFixture(n, size int) notify.Notification {
	f := notifytest.Fixture(n)
	for i := range f.Alerts {
		f.Alerts[i].Annotations["pad1"] = strings.Repeat("a", size/2)
		f.Alerts[i].Annotations["pad2"] = strings.Repeat("b", size-size/2)
	}
	return f
}

// wireAlert mirrors the webhook's alert encoding (field order), to size alerts exactly.
type wireAlert struct {
	Status       string            `json:"status"`
	Labels       map[string]string `json:"labels"`
	Annotations  map[string]string `json:"annotations"`
	StartsAt     string            `json:"startsAt"`
	EndsAt       string            `json:"endsAt"`
	GeneratorURL string            `json:"generatorURL"`
	Fingerprint  string            `json:"fingerprint"`
}

func encodedSize(t *testing.T, a notify.Alert) int {
	t.Helper()
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(wireAlert{Status: a.Status, Labels: a.Labels, Annotations: a.Annotations, StartsAt: a.StartsAt.UTC().Format(time.RFC3339Nano),
		EndsAt: "0001-01-01T00:00:00Z", GeneratorURL: a.GeneratorURL, Fingerprint: a.Fingerprint}); err != nil {
		t.Fatal(err)
	}
	return b.Len() - 1
}

// TestDeliveryWebhookSize (T16-019, T16-020): the 4 MiB limit.
func TestDeliveryWebhookSize(t *testing.T) {
	const maxBody = 4 << 20
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			// (a) about 3 MiB: every alert is sent.
			id, rc := e.deliver(t, "", 0, bigFixture(30, 100<<10), wopts{}, "")
			if b := decodeBody(t, sentIsStored(t, e, id, rc)); len(b.Alerts) != 30 || b.TruncatedAlerts != 0 {
				t.Errorf("a: %d alerts, truncated %d", len(b.Alerts), b.TruncatedAlerts)
			}
			// (b) about 5 MiB: a prefix that fits, and the message counts what it shows.
			e = newEnv(t, c)
			id, rc = e.deliver(t, "", 0, bigFixture(50, 100<<10), wopts{}, "")
			stored := sentIsStored(t, e, id, rc)
			b := decodeBody(t, stored)
			kept := len(b.Alerts)
			if len(stored) > maxBody || kept == 0 || kept >= 50 || b.TruncatedAlerts != 50-kept ||
				!strings.HasSuffix(b.Message, fmt.Sprintf("… and %d more\n", kept-10)) {
				t.Errorf("b: %d bytes, %d alerts, truncated %d, message tail %q", len(stored), kept, b.TruncatedAlerts,
					b.Message[max(0, len(b.Message)-30):])
			}
			// (c) 1100 alerts of W bytes and a message that grows by W per alert dropped: the excess
			// stays about 5 KB, so rounds 1–7 never fit (each drops two alerts, the message stays
			// under the floor's 64 KiB value limit); round 8 takes the bound prefix, and the message
			// for it is over the output budget, so it falls back (output).
			const w = 3816
			n := notifytest.Fixture(1100)
			for i := range n.Alerts {
				n.Alerts[i].Labels["instance"] = fmt.Sprintf("i-%04d", i)
				n.Alerts[i].Annotations["pad"] = ""
				n.Alerts[i].Annotations["pad"] = strings.Repeat("p", w-encodedSize(t, n.Alerts[i]))
				if s := encodedSize(t, n.Alerts[i]); s != w {
					t.Fatalf("alert %d encodes to %d bytes, want %d", i, s, w)
				}
			}
			e = newEnv(t, c)
			id, rc = e.deliver(t, tplJSON("", `{{ range $i := sub 1100 (len .Alerts) }}{{ printf "%3816s" "" }}{{ end }}`), 0, n, wopts{}, "")
			stored = sentIsStored(t, e, id, rc)
			b = decodeBody(t, stored)
			k := len(b.Alerts)
			env := len(stored) - (k*w + max(k-1, 0)) - len(b.Message) - len(b.Title) - len(strconv.Itoa(1100-k)) + len("1100")
			bound := (maxBody - 6000 - 1572864 - env + 1) / (w + 1)
			if b.TruncatedAlerts != 1100-k || k != bound {
				t.Errorf("c: %d alerts (bound %d), truncated %d", k, bound, b.TruncatedAlerts)
			}
			if j, _ := e.fallbacks(t, id); j != "output" {
				t.Errorf("c: fallback %s, want output", j)
			}
			// (d) the fallback is that of the render the body encodes.
			for _, tc := range []struct{ src, want string }{
				{`{{ (index .Alerts 39).Labels.alertname }}`, "exec"},
				{`{{ if gt (len .Alerts) 40 }}{{ index .Alerts 999 }}{{ end }}ok`, "NULL"},
			} {
				e = newEnv(t, c)
				id, rc = e.deliver(t, tplJSON("", tc.src), 0, bigFixture(50, 110<<10), wopts{}, "")
				b = decodeBody(t, sentIsStored(t, e, id, rc))
				j, rows := e.fallbacks(t, id)
				if len(b.Alerts) >= 40 || j != tc.want || len(rows) != 1 || rows[0] != tc.want {
					t.Errorf("d %s: %d alerts, fallback job %s rows %v, want %s", tc.src, len(b.Alerts), j, rows, tc.want)
				}
				if (tc.want == "NULL") != (b.Message == "ok") {
					t.Errorf("d %s: message %.40q does not match the fallback", tc.src, b.Message)
				}
			}
		})
	}
}

// name40 is a 40-character rule name: masks of "[redacted-<name>]" are 51 characters.
func name40(c byte) string { return string(c) + strings.Repeat("x", 39) }

// TestDeliveryReplacementChecked (T16-019): an over-long redacted title is replaced by the
// redacted "[redacted-oversize]".
func TestDeliveryReplacementChecked(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			e.savePolicy(t, e.org, 0, fmt.Sprintf(`{"schemaVersion":1,"rules":[{"name":%q,"match":"value","pattern":"q"},`+
				`{"name":"ov","match":"value","pattern":"oversize"}]}`, name40('q')))
			id, rc := e.deliver(t, tplJSON("q q q q q q", ""), 0, notifytest.Fixture(1), wopts{}, "")
			if b := decodeBody(t, sentIsStored(t, e, id, rc)); b.Title != "[redacted-[redacted-ov]]" {
				t.Errorf("title %q", b.Title)
			}
		})
	}
}

// failingLoader is the default policy that fails on one value.
type failingLoader struct{ fail string }

type failingPolicy struct{ fail string }

func (p failingPolicy) Apply(k, v string) (string, error) {
	if v == p.fail {
		return "", errors.New("policy failed")
	}
	return redact.Default().Apply(k, v)
}

func (l failingLoader) PolicyFor(context.Context, core.OrgID, redact.Source) (redact.Policy, error) {
	return failingPolicy(l), nil
}

// TestDeliveryFinalPassFails (T16-019): when the replacement is still too long, or the final
// pass fails, the job fails closed: nothing stored or sent.
func TestDeliveryFinalPassFails(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			for _, tc := range []struct {
				name, policy, title string
				o                   wopts
			}{
				{"replacement", fmt.Sprintf(`{"schemaVersion":1,"rules":[{"name":%q,"match":"value","pattern":"[deor]"}]}`, name40('r')), "r r r r r r", wopts{}},
				{"final", "", `boom {{ "title" }}`, wopts{redaction: failingLoader{fail: "boom title"}}},
			} {
				e := newEnv(t, c)
				if tc.policy != "" {
					e.savePolicy(t, e.org, 0, tc.policy)
				}
				id, rc := e.deliver(t, tplJSON(tc.title, ""), 0, notifytest.Fixture(1), tc.o, "")
				j := e.job(t, id)
				if j.status != "failed" || j.lastErr != "redaction policy failed" || len(j.body) != 0 || rc.count() != 0 {
					t.Errorf("%s: job %s %q, body %d bytes, %d requests", tc.name, j.status, j.lastErr, len(j.body), rc.count())
				}
			}
		})
	}
}

// TestEmailTitleInjection (T16-019, #574): a title override that renders CR LF and a header is one
// Subject line: no Bcc header, and the envelope is the settings' addresses only.
func TestEmailTitleInjection(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{})
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Hook: emailHook(srv, "none", nil),
				Templates: `{"title":"{{ \"a\\r\\nBcc: x@example.test\" }}"}`})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), IntegrationKind: "email", MaxAttempts: 1})
			e.start(t, wopts{})
			waitFor(t, 60*time.Second, "the email job", e.done(t, id))
			if j := e.job(t, id); j.status != "delivered" {
				t.Fatalf("job %s %q", j.status, j.lastErr)
			}
			sess := srv.Sessions()
			if len(sess) != 1 || len(sess[0].Data) != 1 {
				t.Fatalf("%d sessions", len(sess))
			}
			subjects, bcc := 0, 0
			head, _, _ := bytes.Cut(sess[0].Data[0], []byte("\r\n\r\n"))
			for _, l := range strings.Split(string(head), "\r\n") {
				switch {
				case strings.HasPrefix(strings.ToLower(l), "subject:"):
					subjects++
				case strings.HasPrefix(strings.ToLower(l), "bcc:"):
					bcc++
				}
			}
			if subjects != 1 || bcc != 0 {
				t.Errorf("%d Subject and %d Bcc headers, want 1 and 0", subjects, bcc)
			}
			var env []string
			for _, l := range sess[0].Commands() {
				if strings.HasPrefix(l, "RCPT") || strings.HasPrefix(l, "MAIL") {
					env = append(env, l)
				}
			}
			if strings.Join(env, "|") != "MAIL FROM:<alerts@example.test>|RCPT TO:<ops@example.test>" {
				t.Errorf("envelope %v", env)
			}
		})
	}
}

// TestWorkerOversizeUnchanged (#709 review r2 #7): a body over 4 MiB after the webhook's fitting
// (the worker's renderTooLarge, which the preview reports as too_large) ends the job exactly as
// a failed render always has: failed with "notification could not be rendered", no body, no
// attempt row, nothing sent.
func TestWorkerOversizeUnchanged(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			over, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 1})
			renderPads.Store(over, 4<<20+1)
			t.Cleanup(func() { renderPads.Delete(over) })
			e.start(t, wopts{})
			waitFor(t, 2*time.Minute, "the job to end", e.done(t, over))
			j := e.job(t, over)
			if j.status != "failed" || j.lastErr != "notification could not be rendered" || len(j.body) != 0 || len(e.rows(t, over)) != 0 {
				t.Errorf("job: %s %q body %d rows %d", j.status, j.lastErr, len(j.body), len(e.rows(t, over)))
			}
			if rc.count() != 0 {
				t.Errorf("%d sends", rc.count())
			}
		})
	}
}
