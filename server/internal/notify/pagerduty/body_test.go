package pagerduty

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// schema compiles wire/schemas/pagerduty-events-v2.schema.json.
func schema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "wire", "schemas", "pagerduty-events-v2.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatal(err)
	}
	return sch
}

// valid checks the event as sent (the stored body with the routing key) against the contract.
func valid(t *testing.T, sch *jsonschema.Schema, stored []byte) {
	t.Helper()
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(wire(stored, []byte(testKey))))
	if err != nil {
		t.Fatalf("event: %v", err)
	}
	if err := sch.Validate(v); err != nil {
		t.Errorf("event is not valid against pagerduty-events-v2: %v", err)
	}
}

var (
	groupA = strings.Repeat("ab", 32)
	groupB = strings.Repeat("cd", 32)
	start  = time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
)

func alert(status, sev string, at time.Time) notify.Alert {
	labels := map[string]string{"alertname": "HighLatency", "instance": "api-1:9100", "pulsus_rule_uid": "high-latency"}
	if sev != "" {
		labels["severity"] = sev
	}
	a := notify.Alert{Status: status, Labels: labels, Annotations: map[string]string{"summary": "p99 over 300 ms"}, StartsAt: at,
		GeneratorURL: "https://dash.example.test/alerting/rules/high-latency", Fingerprint: "0000000000000001", RuleID: uuid.Nil}
	if status == "resolved" {
		end := at.Add(10 * time.Minute)
		a.EndsAt = &end
	}
	return a
}

func rn(status, group string, alerts ...notify.Alert) *notify.RenderedNotification {
	common := map[string]string{"alertname": "HighLatency", "instance": "api-1:9100"}
	return &notify.RenderedNotification{Notification: notify.Notification{V: 1, GroupKey: "{}:{alertname=\"HighLatency\"}", Status: status,
		Reason: "first", CommonLabels: common, Alerts: alerts}, Title: "[FIRING:1] HighLatency", Body: "p99 over 300 ms on api-1", GroupID: strings.Repeat("ee", 32), IncidentKey: group}
}

func renderCtx(settings string) *notify.DeliveryCtx {
	if settings == "" {
		settings = `{"routingKey":` + refA + `}`
	}
	return &notify.DeliveryCtx{Receiver: "SRE on-call", Settings: json.RawMessage(settings), PublicURL: "https://dash.example.test", Version: "1.0.0"}
}

func render(t *testing.T, n *notify.RenderedNotification, dc *notify.DeliveryCtx) notify.RenderResult {
	t.Helper()
	res, err := New(Options{}).Render(n, dc, redact.Default())
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	return res
}

// event decodes a stored body.
type event struct {
	EventAction string `json:"event_action"`
	DedupKey    string `json:"dedup_key"`
	Payload     *struct {
		Summary       string         `json:"summary"`
		Source        string         `json:"source"`
		Severity      string         `json:"severity"`
		Timestamp     string         `json:"timestamp"`
		CustomDetails map[string]any `json:"custom_details"`
	} `json:"payload"`
	Links []struct{ Href, Text string } `json:"links"`
}

func decode(t *testing.T, b []byte) event {
	t.Helper()
	var e event
	if err := json.Unmarshal(b, &e); err != nil {
		t.Fatalf("body %q: %v", b, err)
	}
	return e
}

// TestPagerDutyBodyGolden (contract:endpoints-v1, ALR-055, #754): the trigger and resolve events
// equal the recorded goldens and, with the routing key added, validate against the contract.
func TestPagerDutyBodyGolden(t *testing.T) {
	sch := schema(t)
	for name, n := range map[string]*notify.RenderedNotification{
		"trigger": rn("firing", groupA, alert("firing", "SEV2", start), alert("firing", "SEV3", start.Add(time.Minute))),
		"resolve": rn("resolved", groupA, alert("resolved", "SEV2", start)),
	} {
		dc := renderCtx(`{"routingKey":` + refA + `,"customDetails":[{"key":"team","value":"sre"}]}`)
		res := render(t, n, dc)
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

// TestPagerDutyDedupKey (#754 acceptance): firing, a repeat and the resolve of one lineage carry
// the same dedup key, the worker's incident key (RenderedNotification.IncidentKey); another has
// another; the internal group key and its label values are nowhere in the body.
func TestPagerDutyDedupKey(t *testing.T) {
	fire := render(t, rn("firing", groupA, alert("firing", "SEV2", start)), renderCtx(""))
	more := render(t, rn("firing", groupA, alert("firing", "SEV2", start), alert("firing", "SEV1", start)), renderCtx(""))
	done := render(t, rn("resolved", groupA, alert("resolved", "SEV2", start)), renderCtx(""))
	other := render(t, rn("firing", groupB, alert("firing", "SEV2", start)), renderCtx(""))
	for i, c := range []struct {
		body   []byte
		action string
		key    string
	}{{fire.Body, "trigger", groupA}, {more.Body, "trigger", groupA}, {done.Body, "resolve", groupA}, {other.Body, "trigger", groupB}} {
		e := decode(t, c.body)
		if e.EventAction != c.action || e.DedupKey != c.key {
			t.Errorf("event %d: %s %s, want %s %s", i, e.EventAction, e.DedupKey, c.action, c.key)
		}
		if bytes.Contains(c.body, []byte(`alertname=\"HighLatency\"`)) || bytes.Contains(c.body, []byte("{}:")) {
			t.Errorf("event %d carries the internal group key: %s", i, c.body)
		}
	}
	if e := decode(t, done.Body); e.Payload != nil || len(e.Links) != 0 {
		t.Errorf("resolve carries more than its key: %s", done.Body)
	}
	if _, err := New(Options{}).Render(&notify.RenderedNotification{Notification: notify.Notification{Status: "firing"}}, renderCtx(""),
		redact.Default()); err == nil {
		t.Error("a notification without its incident key rendered")
	}
}

// TestPagerDutySeverity (#754): a fixed severity wins; auto maps the most severe firing alert's
// severity label (SEV1–SEV4 or PagerDuty's own words, any case), over all alerts only when none is
// firing, error without one, info for a test send.
func TestPagerDutySeverity(t *testing.T) {
	cases := []struct {
		setting string
		test    bool
		alerts  []notify.Alert
		want    string
	}{
		{"", false, []notify.Alert{alert("firing", "SEV1", start)}, "critical"},
		{"", false, []notify.Alert{alert("firing", "sev2", start)}, "error"},
		{"", false, []notify.Alert{alert("firing", "SEV3", start)}, "warning"},
		{"", false, []notify.Alert{alert("firing", "SEV4", start)}, "info"},
		{"", false, []notify.Alert{alert("firing", "Critical", start)}, "critical"},
		{"", false, []notify.Alert{alert("firing", "warning", start)}, "warning"},
		{"", false, []notify.Alert{alert("firing", "INFO", start)}, "info"},
		{"", false, []notify.Alert{alert("firing", "SEV4", start), alert("firing", "SEV2", start)}, "error"},
		{"", false, []notify.Alert{alert("firing", "SEV4", start), alert("resolved", "SEV1", start)}, "info"},
		{"", false, []notify.Alert{alert("firing", "", start)}, "error"},
		{"", false, []notify.Alert{alert("firing", "page", start)}, "error"},
		{"", true, []notify.Alert{alert("firing", "SEV1", start)}, "info"},
		{`"auto"`, false, []notify.Alert{alert("firing", "SEV3", start)}, "warning"},
		{`"critical"`, false, []notify.Alert{alert("firing", "SEV4", start)}, "critical"},
		{`"warning"`, true, []notify.Alert{alert("firing", "SEV1", start)}, "warning"},
	}
	for i, c := range cases {
		s := `{"routingKey":` + refA + `}`
		if c.setting != "" {
			s = `{"routingKey":` + refA + `,"severity":` + c.setting + `}`
		}
		dc := renderCtx(s)
		dc.Test = c.test
		e := decode(t, render(t, rn("firing", groupA, c.alerts...), dc).Body)
		if e.Payload == nil || e.Payload.Severity != c.want {
			t.Errorf("case %d: %+v, want severity %s", i, e.Payload, c.want)
		}
	}
}

// TestPagerDutySourceAndLinks (#754): the source is the first of the common labels instance, host,
// service and job, else the contact point's name; the links are each alert's rule and chart, at
// most five alerts, no duplicate; the timestamp is the earliest firing start.
func TestPagerDutySourceAndLinks(t *testing.T) {
	n := rn("firing", groupA, alert("firing", "SEV2", start.Add(time.Minute)), alert("firing", "SEV2", start))
	e := decode(t, render(t, n, renderCtx("")).Body)
	if e.Payload.Source != "api-1:9100" || e.Payload.Timestamp != "2026-12-03T12:00:00Z" {
		t.Errorf("source %q timestamp %q", e.Payload.Source, e.Payload.Timestamp)
	}
	if len(e.Links) != 3 || e.Links[0].Href != "https://dash.example.test/alerting/rules/high-latency" || e.Links[0].Text != "Rule: HighLatency" ||
		!strings.HasPrefix(e.Links[1].Href, "https://dash.example.test/alerting/rules/high-latency?fp=0000000000000001&from=") ||
		e.Links[1].Text != "Chart: HighLatency" {
		t.Errorf("links %+v, want the rule once and each alert's chart", e.Links)
	}
	n.CommonLabels = map[string]string{"service": "checkout", "job": "node"}
	if e := decode(t, render(t, n, renderCtx("")).Body); e.Payload.Source != "checkout" {
		t.Errorf("source %q, want checkout", e.Payload.Source)
	}
	n.CommonLabels = map[string]string{}
	if e := decode(t, render(t, n, renderCtx("")).Body); e.Payload.Source != "SRE on-call" {
		t.Errorf("source %q, want the contact point's name", e.Payload.Source)
	}
	var many []notify.Alert
	for i := range 8 {
		a := alert("firing", "SEV2", start)
		a.GeneratorURL += "-" + string(rune('a'+i))
		many = append(many, a)
	}
	if e := decode(t, render(t, rn("firing", groupA, many...), renderCtx("")).Body); len(e.Links) != 10 {
		t.Errorf("%d links, want 10 (five alerts)", len(e.Links))
	}
	noURL := alert("firing", "SEV2", start)
	noURL.GeneratorURL = ""
	if b := render(t, rn("firing", groupA, noURL), renderCtx("")).Body; bytes.Contains(b, []byte(`"links"`)) {
		t.Errorf("links without a generator URL: %s", b)
	}
}

// wrapPolicy wraps every value it is given in R(…), so the body shows which fields passed it.
type wrapPolicy struct{}

func (wrapPolicy) Apply(_, v string) (string, error) { return "R(" + v + ")", nil }

// TestPagerDutyFieldsClosed (T16-019): every leaf of the event is on exactly one closed list: the
// template engine's finished outputs (unchanged), tenant values (through the policy), or fixed
// values of this server (never through it); tenant keys pass it too. A new field fails until it is classified. The routing
// key is never in the body.
func TestPagerDutyFieldsClosed(t *testing.T) {
	rendered := map[string]bool{"payload.summary": true, "payload.custom_details.text": true}
	policed := map[string]bool{"payload.source": true, "payload.custom_details.labels.R(alertname)": true,
		"payload.custom_details.labels.R(instance)": true, "payload.custom_details.reason": true, "payload.custom_details.R(team)": true,
		"client_url": true, "links[].href": true, "links[].text": true}
	exempt := map[string]bool{"event_action": true, "dedup_key": true, "payload.severity": true, "payload.timestamp": true,
		"payload.custom_details.firing": true, "payload.custom_details.resolved": true, "payload.custom_details.incident": true, "client": true}
	n := rn("firing", groupA, alert("firing", "SEV2", start))
	n.Title, n.Body = "finished title", "finished text"
	n.Incident = &model.IncidentRef{ID: "INC-7"}
	res, err := New(Options{}).Render(n, renderCtx(`{"routingKey":`+refA+`,"customDetails":[{"key":"team","value":"sre"}]}`), wrapPolicy{})
	if err != nil {
		t.Fatal(err)
	}
	var b any
	if err := json.Unmarshal(res.Body, &b); err != nil {
		t.Fatalf("body %q: %v", res.Body, err)
	}
	seen := map[string]bool{}
	var walk func(path string, v any)
	walk = func(path string, v any) {
		switch x := v.(type) {
		case map[string]any:
			for k, c := range x {
				p := k
				if path != "" {
					p = path + "." + k
				}
				walk(p, c)
			}
		case []any:
			for _, c := range x {
				walk(path+"[]", c)
			}
		default:
			seen[path] = true
			s, _ := x.(string)
			switch {
			case rendered[path]:
				if s != "finished title" && s != "finished text" {
					t.Errorf("%s = %q, want the engine's output unchanged", path, s)
				}
			case policed[path] && path == "links[].text":
				// A fixed prefix, then the alertname through the policy under its key.
				if !strings.HasPrefix(s, "Rule: R(") && !strings.HasPrefix(s, "Chart: R(") {
					t.Errorf("link name %q, want the fixed prefix and the policy's output", s)
				}
			case policed[path]:
				if !strings.HasPrefix(s, "R(") {
					t.Errorf("tenant value %s did not pass the policy: %q", path, s)
				}
			case exempt[path]:
				if strings.HasPrefix(s, "R(") {
					t.Errorf("exempt %s passed the policy: %q", path, s)
				}
			default:
				t.Errorf("body field %s is on no closed list", path)
			}
		}
	}
	walk("", b)
	for _, l := range []map[string]bool{rendered, policed, exempt} {
		for k := range l {
			if !seen[k] {
				t.Errorf("classified field %s is not in the body", k)
			}
		}
	}
	if bytes.Contains(res.Body, []byte("routing_key")) || bytes.Contains(res.Body, []byte(testKey)) {
		t.Errorf("the stored body names the routing key: %s", res.Body)
	}
}

// TestPagerDutySizeCut (#754): an event over the limit cuts the text at a rune boundary with "…"
// (Cut), and fits; the summary keeps at most 1024 runes.
func TestPagerDutySizeCut(t *testing.T) {
	n := rn("firing", groupA, alert("firing", "SEV2", start))
	n.Body = strings.Repeat("é\x01", 200000)
	n.Title = strings.Repeat("t", 2000)
	res := render(t, n, renderCtx(""))
	if len(res.Body) > MaxEvent || !res.Cut {
		t.Fatalf("size %d cut %v, want at most %d and cut", len(res.Body), res.Cut, MaxEvent)
	}
	e := decode(t, res.Body)
	text, _ := e.Payload.CustomDetails["text"].(string)
	if !strings.HasSuffix(text, "…") || !utf8.ValidString(text) || !strings.HasPrefix(n.Body, strings.TrimSuffix(text, "…")) {
		t.Errorf("text cut %d bytes, want a prefix and …", len(text))
	}
	if utf8.RuneCountInString(e.Payload.Summary) > 1024 {
		t.Errorf("summary %d runes", utf8.RuneCountInString(e.Payload.Summary))
	}
	valid(t, schema(t), res.Body)
}

// TestPagerDutyDigestComposition (#754, T16-015): a digest's composition is refused, so its members
// are sent one per event under their own group's id (notify's packDigest).
func TestPagerDutyDigestComposition(t *testing.T) {
	n := rn("firing", groupA, alert("firing", "SEV2", start))
	n.Digest = &model.Digest{Cause: "rate_limit"}
	if _, err := New(Options{}).Render(n, renderCtx(""), redact.Default()); err == nil {
		t.Error("a digest composition rendered")
	}
}

// TestPagerDutyRedactsByLabelKey (#754, from the #755 review): label values are redacted under
// their own key, so a policy that protects alertname and instance covers the link names and the
// source; the severity is read from the label as the policy shows it. The original values are in
// neither the stored body nor the event as sent.
func TestPagerDutyRedactsByLabelKey(t *testing.T) {
	doc := redact.DefaultDoc()
	doc.ProtectedKeys = []string{"alertname", "instance", "severity"}
	p, err := redact.Compile(doc)
	if err != nil {
		t.Fatal(err)
	}
	n := rn("firing", groupA, alert("firing", "SEV1", start))
	n.Title, n.Body = "finished title", "finished text"
	res, err := New(Options{}).Render(n, renderCtx(""), p)
	if err != nil {
		t.Fatal(err)
	}
	sent := wire(res.Body, []byte(testKey))
	for _, plain := range []string{"HighLatency", "api-1:9100"} {
		if bytes.Contains(res.Body, []byte(plain)) || bytes.Contains(sent, []byte(plain)) {
			t.Errorf("%q is in the event: %s", plain, res.Body)
		}
	}
	e := decode(t, res.Body)
	if e.Payload.Severity != "error" {
		t.Errorf("severity %q from a protected label, want error (none readable)", e.Payload.Severity)
	}
	if len(e.Links) == 0 || !strings.HasPrefix(e.Links[0].Text, "Rule: ") {
		t.Errorf("links %+v, want the fixed prefix kept", e.Links)
	}
}
