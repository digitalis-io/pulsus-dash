package incidentio

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// schema compiles wire/schemas/incidentio-alert-event-v2.schema.json.
func schema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "wire", "schemas", "incidentio-alert-event-v2.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatal(err)
	}
	return sch
}

func valid(t *testing.T, sch *jsonschema.Schema, body []byte) {
	t.Helper()
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("event: %v", err)
	}
	if err := sch.Validate(v); err != nil {
		t.Errorf("event is not valid against incidentio-alert-event-v2: %v", err)
	}
}

var (
	key   = strings.Repeat("ab", 32)
	start = time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
)

func alert(status, sev string, at time.Time) notify.Alert {
	a := notify.Alert{Status: status, Labels: map[string]string{"alertname": "API errors", "team": "payments", "pulsus_rule_uid": "api-errors"},
		Annotations: map[string]string{"summary": "5xx over 2%"}, StartsAt: at,
		GeneratorURL: "https://dash.example.test/alerting/rules/api-errors", Fingerprint: "0000000000000001"}
	if sev != "" {
		a.Labels["severity"] = sev
	}
	if status == "resolved" {
		end := at.Add(10 * time.Minute)
		a.EndsAt = &end
	}
	return a
}

func rn(status string, alerts ...notify.Alert) *notify.RenderedNotification {
	return &notify.RenderedNotification{Notification: notify.Notification{V: 1, GroupKey: `{}:{alertname="API errors"}`, Status: status,
		Reason: "first", CommonLabels: map[string]string{"alertname": "API errors", "team": "payments"}, Alerts: alerts},
		Title: "● Firing (2): API errors · SEV2", Body: "● Firing API errors: 5xx over 2%\n", IncidentKey: key}
}

func renderCtx() *notify.DeliveryCtx {
	return &notify.DeliveryCtx{Receiver: "SRE on-call", Settings: json.RawMessage(settings(goodURL, refA)), PublicURL: "https://dash.example.test", Version: "1.0.0"}
}

func render(t *testing.T, n *notify.RenderedNotification) notify.RenderResult {
	t.Helper()
	res, err := New(Options{}).Render(n, renderCtx(), redact.Default())
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	return res
}

type event struct {
	Title       string  `json:"title"`
	Status      string  `json:"status"`
	Key         string  `json:"deduplication_key"`
	Description *string `json:"description"`
	SourceURL   *string `json:"source_url"`
	Metadata    struct {
		Severity string            `json:"severity"`
		Firing   int               `json:"firing"`
		Resolved int               `json:"resolved"`
		Incident *string           `json:"incident"`
		Labels   map[string]string `json:"labels"`
	} `json:"metadata"`
}

func decode(t *testing.T, b []byte) event {
	t.Helper()
	var e event
	if err := json.Unmarshal(b, &e); err != nil {
		t.Fatalf("body %q: %v", b, err)
	}
	return e
}

// TestIncidentioBodyGolden (contract:endpoints-v1, ALR-055, #756): a firing event, the resolve of a
// group and the resolve of a retired lineage (no alerts) equal the recorded goldens and validate
// against the contract.
func TestIncidentioBodyGolden(t *testing.T) {
	sch := schema(t)
	fire := rn("firing", alert("firing", "SEV2", start), alert("firing", "SEV3", start.Add(time.Minute)))
	fire.Incident = &model.IncidentRef{ID: "INC-42"}
	done := rn("resolved", alert("resolved", "SEV2", start))
	done.Title, done.Body = "✓ Resolved: API errors · SEV2", "✓ Resolved API errors: 5xx over 2%\n"
	retired := rn("resolved")
	retired.Title, retired.Body, retired.CommonLabels = "✓ Resolved", "", nil
	for name, n := range map[string]*notify.RenderedNotification{"firing": fire, "resolved": done, "retired": retired} {
		res := render(t, n)
		valid(t, sch, res.Body)
		if res.Kept != len(n.Alerts) || res.Cut {
			t.Errorf("%s: kept %d cut %v, want %d false", name, res.Kept, res.Cut, len(n.Alerts))
		}
		p := filepath.Join("testdata", name+".json")
		if os.Getenv("UPDATE_GOLDEN") == "1" {
			if err := os.WriteFile(p, append(append([]byte(nil), res.Body...), '\n'), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		want, err := os.ReadFile(p) //nolint:gosec // the test's own golden file
		if err != nil {
			t.Fatal(err)
		}
		if got := string(res.Body) + "\n"; got != string(want) {
			t.Errorf("%s body\n got %s\nwant %s", name, got, want)
		}
	}
}

// TestIncidentioFields (#756): a blank title gets words, a long one is cut at 250 characters; the
// status is the notification's, whatever its alerts are; source_url is the first alert's that has a
// rule link; a severity is the worst of the firing alerts; a missing key and a digest do not render.
func TestIncidentioFields(t *testing.T) {
	n := rn("firing", alert("resolved", "SEV2", start))
	n.Title = " \n"
	if e := decode(t, render(t, n).Body); e.Title != "Alert notification" || e.Status != "firing" || e.Metadata.Firing != 0 || e.Metadata.Resolved != 1 {
		t.Errorf("event %+v, want firing with the title Alert notification, 0 firing, 1 resolved", e)
	}
	n = rn("firing", alert("firing", "SEV4", start), alert("firing", "SEV1", start), alert("firing", "", start))
	n.Title = strings.Repeat("é", 300)
	n.Alerts[0].GeneratorURL = ""
	e := decode(t, render(t, n).Body)
	if utf8.RuneCountInString(e.Title) != 250 || !strings.HasSuffix(e.Title, "é…") {
		t.Errorf("title of %d characters, want 250 ending in …", utf8.RuneCountInString(e.Title))
	}
	if e.SourceURL == nil || !strings.HasPrefix(*e.SourceURL, "https://dash.example.test/alerting/rules/api-errors?fp=0000000000000001&from=") {
		t.Errorf("source_url %v, want the second alert's chart", e.SourceURL)
	}
	if e.Metadata.Severity != "critical" || e.Metadata.Firing != 3 || e.Metadata.Incident != nil || e.Key != key {
		t.Errorf("event %+v, want critical, 3 firing, no incident, the incident key", e)
	}
	n = rn("firing", alert("firing", "", start))
	n.Alerts[0].GeneratorURL, n.Body, n.CommonLabels = "", "", nil
	e = decode(t, render(t, n).Body)
	if e.SourceURL != nil || e.Description != nil || e.Metadata.Labels == nil || e.Metadata.Severity != "error" {
		t.Errorf("event %+v, want no source_url and no description, labels an object, severity error", e)
	}
	dc := renderCtx()
	dc.Test = true
	res, err := New(Options{}).Render(rn("firing", alert("firing", "SEV1", start)), dc, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	if e := decode(t, res.Body); e.Metadata.Severity != "info" {
		t.Errorf("severity of a test %q, want info", e.Metadata.Severity)
	}
	noKey := rn("firing", alert("firing", "SEV2", start))
	noKey.IncidentKey = ""
	digest := rn("firing", alert("firing", "SEV2", start))
	digest.Digest = &model.Digest{Cause: "rate_limit"}
	for name, n := range map[string]*notify.RenderedNotification{"no incident key": noKey, "a digest": digest} {
		if _, err := New(Options{}).Render(n, renderCtx(), redact.Default()); err == nil {
			t.Errorf("%s rendered", name)
		}
	}
}

type failing struct{ on string }

func (p failing) Apply(k, v string) (string, error) {
	if k == p.on || v == p.on {
		return "", errors.New("policy failed")
	}
	return v, nil
}

// TestIncidentioRedaction (T16-019): labels and the severity pass the policy under their own keys,
// the link with none; the engine's finished title and text do not pass it again; a policy that fails
// on any of them fails the render.
func TestIncidentioRedaction(t *testing.T) {
	doc := redact.DefaultDoc()
	doc.ProtectedKeys = []string{"alertname", "severity", "team"}
	p, err := redact.Compile(doc)
	if err != nil {
		t.Fatal(err)
	}
	n := rn("firing", alert("firing", "SEV1", start))
	n.CommonLabels["severity"] = "SEV1"
	n.Title, n.Body = "finished title", "finished text"
	res, err := New(Options{}).Render(n, renderCtx(), p)
	if err != nil {
		t.Fatal(err)
	}
	for _, plain := range []string{"API errors", "payments", "SEV1"} {
		if bytes.Contains(res.Body, []byte(plain)) {
			t.Errorf("%q is in the event: %s", plain, res.Body)
		}
	}
	e := decode(t, res.Body)
	if e.Metadata.Severity != "error" || e.Title != "finished title" || e.Description == nil || *e.Description != "finished text" {
		t.Errorf("event %+v, want severity error (none readable) and the engine's texts", e)
	}
	link := "https://dash.example.test/alerting/rules/api-errors?fp=0000000000000001&from=1797937200000&to=now"
	for _, on := range []string{"severity", "team", link} {
		if _, err := New(Options{}).Render(rn("firing", alert("firing", "SEV1", start)), renderCtx(), failing{on}); !errors.Is(err, redact.ErrPolicy) {
			t.Errorf("a policy failing on %q: %v, want ErrPolicy", on, err)
		}
	}
}

// masking replaces one string wherever it is in a value.
type masking struct{ what string }

func (p masking) Apply(_, v string) (string, error) {
	return strings.ReplaceAll(v, p.what, "[redacted]"), nil
}

// TestIncidentioMaskedLink (#756 code review r1 #4): a link that the policy changed opens nothing, so
// source_url is left out; the rest of the event is sent.
func TestIncidentioMaskedLink(t *testing.T) {
	n := rn("firing", alert("firing", "SEV2", start))
	res, err := New(Options{}).Render(n, renderCtx(), masking{"dash.example.test"})
	if err != nil {
		t.Fatal(err)
	}
	valid(t, schema(t), res.Body)
	if e := decode(t, res.Body); e.SourceURL != nil || e.Title == "" || e.Metadata.Firing != 1 {
		t.Errorf("event %s, want no source_url", res.Body)
	}
	if res, err = New(Options{}).Render(n, renderCtx(), masking{"elsewhere"}); err != nil || decode(t, res.Body).SourceURL == nil {
		t.Errorf("event %s (%v), want source_url when the policy leaves it", res.Body, err)
	}
}

// TestIncidentioSizeCut (#756): an event over 64,000 bytes cuts the description at a character
// with … (Cut); one that does not fit without it fails.
func TestIncidentioSizeCut(t *testing.T) {
	n := rn("firing", alert("firing", "SEV2", start))
	n.Body = strings.Repeat("é\x01", 256<<10/3)
	res := render(t, n)
	if len(res.Body) > 64000 || len(res.Body) < 63900 || !res.Cut {
		t.Fatalf("size %d cut %v, want just under 64000 and cut", len(res.Body), res.Cut)
	}
	valid(t, schema(t), res.Body)
	e := decode(t, res.Body)
	if e.Description == nil || !strings.HasSuffix(*e.Description, "…") || !utf8.ValidString(*e.Description) ||
		!strings.HasPrefix(n.Body, strings.TrimSuffix(*e.Description, "…")) {
		t.Error("the description is not a prefix of the text with …")
	}
	for i := range 700 {
		n.CommonLabels[fmt.Sprintf("label_%03d", i)] = strings.Repeat("x y ", 25)
	}
	if _, err := New(Options{}).Render(n, renderCtx(), redact.Default()); err == nil {
		t.Error("70 KB of labels rendered")
	}
}
