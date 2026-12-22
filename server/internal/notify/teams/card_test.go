package teams

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

const ruleURL = "https://dash.example.test/alerting/rules/high-latency"

var start = time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)

// schema compiles wire/schemas/teams-card-v1.schema.json.
func schema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "wire", "schemas", "teams-card-v1.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatalf("compile schema: %v", err)
	}
	return sch
}

// valid checks body against the contract and the size limit.
func valid(t *testing.T, sch *jsonschema.Schema, body []byte) {
	t.Helper()
	if len(body) > MaxBody {
		t.Errorf("the body has %d bytes, over %d", len(body), MaxBody)
	}
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("body is not JSON: %v", err)
	}
	if err := sch.Validate(v); err != nil {
		t.Errorf("body is not valid against teams-card-v1: %v", err)
	}
}

func alert(status, state, severity string) notify.Alert {
	labels := map[string]string{"alertname": "HighLatency"}
	if state != "" {
		labels["pulsus_state"] = state
	}
	if severity != "" {
		labels["severity"] = severity
	}
	a := notify.Alert{Status: status, Labels: labels, StartsAt: start, Fingerprint: "0000000000000001", GeneratorURL: ruleURL}
	if status == "resolved" {
		end := start.Add(30 * time.Minute)
		a.EndsAt = &end
	}
	return a
}

func rn(status, title, body string, alerts ...notify.Alert) *notify.RenderedNotification {
	return &notify.RenderedNotification{Notification: notify.Notification{V: 1, Status: status, Alerts: alerts,
		GroupLabels:  map[string]string{"alertname": "HighLatency"},
		CommonLabels: map[string]string{"alertname": "HighLatency", "severity": "SEV2", "cluster": "<b>eu</b> [x](https://example.test)", "pulsus_state": "firing", "alertstate": "firing", "pulsus_rule_uid": "r1"},
	}, Title: title, Body: body, GroupID: strings.Repeat("ab", 32)}
}

func renderCtx() *notify.DeliveryCtx {
	return &notify.DeliveryCtx{Receiver: "SRE chat", Settings: json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000aa"}}`),
		PublicURL: "https://dash.example.test", Version: "1.0.0"}
}

func render(t *testing.T, n *notify.RenderedNotification) notify.RenderResult {
	t.Helper()
	res, err := New(Options{}).Render(n, renderCtx(), redact.Default())
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	return res
}

// view is a card as a reader sees it: the header's style and lines, the body's lines, the buttons.
type view struct {
	style   string
	header  []string
	lines   []string
	buttons [][2]string
}

func read(t *testing.T, body []byte) view {
	t.Helper()
	type block struct {
		Style   string  `json:"style"`
		Items   []block `json:"items"`
		Inlines []struct {
			Text string `json:"text"`
		} `json:"inlines"`
	}
	var m struct {
		Attachments []struct {
			Content struct {
				Body    []block `json:"body"`
				Actions []struct {
					Title string `json:"title"`
					URL   string `json:"url"`
				} `json:"actions"`
			} `json:"content"`
		} `json:"attachments"`
	}
	if err := json.Unmarshal(body, &m); err != nil || len(m.Attachments) != 1 || len(m.Attachments[0].Content.Body) == 0 {
		t.Fatalf("not one card: %v %.200s", err, body)
	}
	line := func(b block) string {
		var s strings.Builder
		for _, r := range b.Inlines {
			s.WriteString(r.Text)
		}
		return s.String()
	}
	c := m.Attachments[0].Content
	v := view{style: c.Body[0].Style}
	for _, b := range c.Body[0].Items {
		v.header = append(v.header, line(b))
	}
	for _, b := range c.Body[1:] {
		v.lines = append(v.lines, line(b))
	}
	for _, a := range c.Actions {
		v.buttons = append(v.buttons, [2]string{a.Title, a.URL})
	}
	return v
}

// has reports whether one of lines is s.
func has(lines []string, s string) bool {
	for _, l := range lines {
		if l == s {
			return true
		}
	}
	return false
}

// TestTeamsCardGolden (contract:endpoints-v1, ALR-055, #755): the firing and resolved cards equal
// the recorded goldens and validate against the contract. Markdown and HTML in tenant values are
// carried as plain runs.
func TestTeamsCardGolden(t *testing.T) {
	sch := schema(t)
	firing := rn("firing", "● Firing (2): HighLatency · SEV2", "● Firing HighLatency: *p99* above [500 ms](x)\n  since 2026-12-03 12:00 UTC\n\na new paragraph\n",
		alert("firing", "firing", "SEV2"), alert("firing", "nodata", "SEV2"), alert("resolved", "firing", "SEV2"))
	firing.Incident = &notify.IncidentRef{ID: "INC-42"}
	for name, n := range map[string]*notify.RenderedNotification{
		"firing.json":   firing,
		"resolved.json": rn("resolved", "✓ Resolved: HighLatency", "✓ Resolved HighLatency", alert("resolved", "firing", "SEV2")),
	} {
		res := render(t, n)
		want, err := os.ReadFile(filepath.Join("testdata", name)) //nolint:gosec // the test's own golden file
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(res.Body, bytes.TrimSuffix(want, []byte("\n"))) {
			t.Errorf("%s:\n got %s\nwant %s", name, res.Body, want)
		}
		if res.Kept != len(n.Alerts) || res.Cut {
			t.Errorf("%s: kept %d cut %v, want all and no cut", name, res.Kept, res.Cut)
		}
		valid(t, sch, res.Body)
	}
}

// TestTeamsCardColour (#755): the header's style follows the state, then the most severe firing
// alert, and the state line says it in words.
func TestTeamsCardColour(t *testing.T) {
	cases := []struct {
		name, status, style, state string
		alerts                     []notify.Alert
	}{
		{"resolved", "resolved", "good", "Resolved · 1 resolved", []notify.Alert{alert("resolved", "firing", "SEV1")}},
		{"sev1", "firing", "attention", "Firing · 1 firing", []notify.Alert{alert("firing", "firing", "SEV1")}},
		{"critical", "firing", "attention", "Firing · 1 firing", []notify.Alert{alert("firing", "", "Critical")}},
		{"none", "firing", "attention", "Firing · 1 firing", []notify.Alert{alert("firing", "", "")}},
		{"unknown", "firing", "attention", "Firing · 1 firing", []notify.Alert{alert("firing", "", "purple")}},
		{"sev3", "firing", "warning", "Firing · 1 firing", []notify.Alert{alert("firing", "firing", "sev3")}},
		{"info", "firing", "accent", "Firing · 1 firing", []notify.Alert{alert("firing", "firing", "info")}},
		{"worst wins", "firing", "attention", "Firing · 2 firing", []notify.Alert{alert("firing", "firing", "SEV4"), alert("firing", "firing", "SEV2")}},
		{"a resolved alert does not count", "firing", "accent", "Firing · 1 firing, 1 resolved",
			[]notify.Alert{alert("resolved", "firing", "SEV1"), alert("firing", "firing", "SEV4")}},
		{"severity none is neutral", "firing", "emphasis", "Firing · 1 firing", []notify.Alert{alert("firing", "firing", "none")}},
		{"any severity over none", "firing", "accent", "Firing · 2 firing", []notify.Alert{alert("firing", "firing", "none"), alert("firing", "firing", "SEV4")}},
		{"firing without a firing alert", "firing", "attention", "Firing · 1 resolved", []notify.Alert{alert("resolved", "nodata", "SEV4")}},
		{"error", "firing", "warning", "Error · 2 firing", []notify.Alert{alert("firing", "nodata", "SEV1"), alert("firing", "error", "SEV1")}},
		{"nodata", "firing", "emphasis", "No data · 1 firing", []notify.Alert{alert("firing", "nodata", "SEV1")}},
	}
	sch := schema(t)
	for _, c := range cases {
		body := render(t, rn(c.status, "t", "x", c.alerts...)).Body
		valid(t, sch, body)
		v := read(t, body)
		if v.style != c.style || len(v.header) != 2 || v.header[1] != c.state {
			t.Errorf("%s: style %q header %q, want %q and %q", c.name, v.style, v.header, c.style, c.state)
		}
	}
	body := render(t, rn("firing", " \t ", "", alert("firing", "firing", ""))).Body
	valid(t, sch, body)
	if v := read(t, body); v.header[0] != "Alert notification" {
		t.Errorf("blank title: %q", v.header)
	}
}

// TestTeamsLabelsTruncated (#755 acceptance): at most ten labels, the group labels first, and the
// rest as a count; over-long keys and values end in "…"; a set too large in bytes shows fewer. The
// internal labels are neither shown nor counted.
func TestTeamsLabelsTruncated(t *testing.T) {
	sch := schema(t)
	n := rn("firing", "t", "x", alert("firing", "firing", ""))
	n.GroupLabels = map[string]string{"zone": "z1"}
	n.CommonLabels = map[string]string{"zone": "z1", "pulsus_state": "firing", "alertstate": "firing", "pulsus_rule_uid": "u", "pulsus_system": "meta", "pulsus_meta": "no_leader",
		"a00": strings.Repeat("v", 300), strings.Repeat("k", 100): "long key"}
	for i := 1; i < 20; i++ {
		n.CommonLabels[fmt.Sprintf("a%02d", i)] = strconv.Itoa(i)
	}
	res := render(t, n)
	valid(t, sch, res.Body)
	v := read(t, res.Body)
	if res.Cut {
		t.Error("truncated labels are reported as a cut text")
	}
	if len(v.lines) != 1+10+1 || v.lines[1] != "zone: z1" || v.lines[len(v.lines)-1] != "+ 12 more labels" {
		t.Errorf("lines %q, want the text, ten labels from the group's on, and + 12 more labels", v.lines)
	}
	if v.lines[2] != "a00: "+strings.Repeat("v", 255)+"…" {
		t.Errorf("long value: %q", v.lines[2])
	}
	n.CommonLabels = map[string]string{strings.Repeat("k", 100): "long key", "zone": "z1"}
	if v := read(t, render(t, n).Body); !has(v.lines, strings.Repeat("k", 63)+"…: long key") {
		t.Errorf("long key: %q", v.lines)
	}
	n.CommonLabels = map[string]string{}
	for i := range 12 {
		n.CommonLabels[fmt.Sprintf("b%02d", i)] = strings.Repeat("\x01", 256)
	}
	res = render(t, n)
	valid(t, sch, res.Body)
	v = read(t, res.Body)
	shown := len(v.lines) - 2
	if shown < 1 || shown >= 10 || v.lines[len(v.lines)-1] != fmt.Sprintf("+ %d more labels", 13-shown) {
		t.Errorf("%d labels shown, last line %q; want fewer than ten and the rest counted", shown, v.lines[len(v.lines)-1])
	}
}

// TestTeamsButtons (#755): a rule and a chart button per distinct rule, three rules at most (Teams
// shows six buttons); a URL that is not absolute http(s), too long, or changed by the policy has
// none.
func TestTeamsButtons(t *testing.T) {
	sch := schema(t)
	mk := func(name, u string) notify.Alert {
		a := alert("firing", "firing", "")
		a.Labels["alertname"], a.GeneratorURL = name, u
		return a
	}
	body := render(t, rn("firing", "t", "x", mk("A", ruleURL+"-a"), mk("A", ruleURL+"-a"), mk("none", ""), mk("relative", "/rules/x"), mk("script", "javascript:alert(1)"),
		mk("long", "https://dash.example.test/"+strings.Repeat("x", 2048)), mk("masked", "https://dash.example.test/?mail=ana@example.test"),
		mk(strings.Repeat("B", 80), ruleURL+"-b"), mk("C", ruleURL+"-c"), mk("D", ruleURL+"-d"))).Body
	valid(t, sch, body)
	v := read(t, body)
	var titles []string
	for _, b := range v.buttons {
		titles = append(titles, b[0])
	}
	want := []string{"Rule: A", "Chart: A", "Rule: " + strings.Repeat("B", 53) + "…", "Chart: " + strings.Repeat("B", 52) + "…", "Rule: C", "Chart: C"}
	if strings.Join(titles, "|") != strings.Join(want, "|") {
		t.Errorf("buttons %q, want %q", titles, want)
	}
	if len(v.buttons) == 6 && (v.buttons[0][1] != ruleURL+"-a" || !strings.HasPrefix(v.buttons[1][1], ruleURL+"-a?fp=0000000000000001&from=")) {
		t.Errorf("links %q", v.buttons[:2])
	}
	if v := read(t, render(t, rn("firing", "t", "x", mk("none", ""))).Body); len(v.buttons) != 0 {
		t.Errorf("buttons without a link: %q", v.buttons)
	}
}

// numbered is a notification of n alerts whose text has one line of size runes per alert.
func numbered(n, size int) *notify.RenderedNotification {
	text := func(as []notify.Alert) string {
		var b strings.Builder
		for i := range as {
			b.WriteString(fmt.Sprintf("alert %d ", i) + strings.Repeat("x", size) + "\n")
		}
		return b.String()
	}
	as := make([]notify.Alert, n)
	for i := range as {
		as[i] = alert("firing", "firing", "SEV2")
	}
	r := rn("firing", fmt.Sprintf("Firing (%d)", n), text(as), as...)
	r.Rerender = func(kept []notify.Alert) (string, string, string, error) {
		return fmt.Sprintf("Firing (%d)", len(kept)), text(kept), "", nil
	}
	return r
}

// TestTeamsSizeLimit (#755 acceptance): a card never exceeds 24 000 bytes. A text that does not fit
// is rendered again over the longest prefix of the alerts that does, under the full title, and the
// rest are counted; the
// first alert is always carried, its text cut with "…" when it does not fit alone.
func TestTeamsSizeLimit(t *testing.T) {
	sch := schema(t)
	n := numbered(100, 1000)
	res := render(t, n)
	valid(t, sch, res.Body)
	v := read(t, res.Body)
	if res.Kept < 10 || res.Kept >= 24 || res.Cut {
		t.Fatalf("kept %d cut %v, want a prefix that fits, uncut", res.Kept, res.Cut)
	}
	if v.header[0] != "Firing (100)" || !strings.HasPrefix(v.header[1], "Firing · 100 firing") ||
		!has(v.lines, fmt.Sprintf("+ %d more alerts not shown", 100-res.Kept)) {
		t.Errorf("header %q, kept %d: want all 100 in the title and the state line, and the rest counted", v.header, res.Kept)
	}
	if !strings.HasPrefix(v.lines[res.Kept-1], fmt.Sprintf("alert %d ", res.Kept-1)) || strings.HasPrefix(v.lines[res.Kept], "alert ") {
		t.Errorf("the text does not hold exactly the %d kept alerts", res.Kept)
	}

	for _, r := range []string{"x", "é", "\"", "\x02", "<", "\u2028", "😀"} {
		one := numbered(1, 0)
		one.Body = strings.Repeat(r, 60000)
		one.Rerender = func([]notify.Alert) (string, string, string, error) { return one.Title, one.Body, "", nil }
		res := render(t, one)
		valid(t, sch, res.Body)
		v := read(t, res.Body)
		if res.Kept != 1 || !res.Cut || !strings.HasSuffix(v.lines[0], "…") || len(res.Body) < MaxBody-2000 {
			t.Errorf("%q: kept %d cut %v, %d bytes; want the first alert, its text cut near the limit", r, res.Kept, res.Cut, len(res.Body))
		}
	}

	// A digest's composition has no Rerender: it is cut and reported so, and the packer sends fewer.
	d := numbered(3, 10000)
	d.Rerender = nil
	if res := render(t, d); !res.Cut || res.Kept != 3 {
		t.Errorf("without Rerender: kept %d cut %v, want 3 and a cut", res.Kept, res.Cut)
	}

	// Every bounded part at its longest still leaves room.
	big := numbered(30, 3000)
	big.Title = strings.Repeat("\x01", 250)
	big.CommonLabels = map[string]string{}
	for i := range 40 {
		big.CommonLabels[fmt.Sprintf("l%02d", i)] = strings.Repeat("\x01", 400)
	}
	for i := range big.Alerts {
		big.Alerts[i].GeneratorURL = fmt.Sprintf("https://dash.example.test/%d/", i) + strings.Repeat("y", 1900)
	}
	valid(t, sch, render(t, big).Body)
}

// TestTeamsRerenderErrors (#755): an error of a re-render, a failing policy and a cancelled context
// fail the render.
func TestTeamsRerenderErrors(t *testing.T) {
	boom := errors.New("boom")
	n := numbered(100, 1000)
	n.Rerender = func([]notify.Alert) (string, string, string, error) { return "", "", "", boom }
	if _, err := New(Options{}).Render(n, renderCtx(), redact.Default()); !errors.Is(err, boom) {
		t.Errorf("re-render error: %v", err)
	}
	if _, err := New(Options{}).Render(rn("firing", "t", "x", alert("firing", "", "")), renderCtx(), failPolicy{}); !errors.Is(err, redact.ErrPolicy) {
		t.Errorf("policy error: %v, want redact.ErrPolicy", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	dc := renderCtx()
	dc.Ctx = ctx
	if _, err := New(Options{}).Render(rn("firing", "t", "x", alert("firing", "", "")), dc, redact.Default()); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled context: %v", err)
	}
}

// TestTeamsProtectedLabels (T16-019, #755 code review r1 #1): a value whose label key the
// organisation protects is nowhere in the body: not in the labels, not in a button, and a protected
// severity gives no hint through the colour.
func TestTeamsProtectedLabels(t *testing.T) {
	d := redact.DefaultDoc()
	d.ProtectedKeys = []string{"alertname", "severity"}
	p, err := redact.Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	a := alert("firing", "firing", "SEV4")
	a.Labels["alertname"] = "AcmeCorpOutage"
	n := rn("firing", "t", "x", a)
	n.GroupLabels = map[string]string{"alertname": "AcmeCorpOutage"}
	n.CommonLabels = map[string]string{"alertname": "AcmeCorpOutage", "severity": "SEV4"}
	res, err := New(Options{}).Render(n, renderCtx(), p)
	if err != nil {
		t.Fatal(err)
	}
	valid(t, schema(t), res.Body)
	for _, s := range []string{"AcmeCorp", "SEV4"} {
		if bytes.Contains(res.Body, []byte(s)) {
			t.Errorf("the body contains the protected %q: %s", s, res.Body)
		}
	}
	if v := read(t, res.Body); len(v.buttons) != 2 || v.style != "attention" {
		t.Errorf("buttons %q, style %q; want both buttons under masked names and the style of an unknown severity", v.buttons, v.style)
	}
}

type failPolicy struct{}

func (failPolicy) Apply(string, string) (string, error) { return "", errors.New("policy") }

// wrapPolicy wraps every value it is given in R(…), so the card shows which fields passed it.
type wrapPolicy struct{}

func (wrapPolicy) Apply(_, v string) (string, error) { return "R(" + v + ")", nil }

// TestTeamsFieldsClosed (T16-019): the title and the text are the template engine's finished
// outputs, unchanged; labels, rule names and the incident pass the policy; everything else is a
// fixed value of this server. The settings hold only the secret URL, which is never in the body.
func TestTeamsFieldsClosed(t *testing.T) {
	n := rn("firing", "finished title", "finished text", alert("firing", "firing", ""))
	n.CommonLabels = map[string]string{"team": "sre"}
	n.Incident = &notify.IncidentRef{ID: "INC-1"}
	res, err := New(Options{}).Render(n, renderCtx(), wrapPolicy{})
	if err != nil {
		t.Fatal(err)
	}
	v := read(t, res.Body)
	if v.header[0] != "finished title" || v.header[1] != "Firing · 1 firing · R(INC-1)" || v.lines[0] != "finished text" {
		t.Errorf("header %q, text %q", v.header, v.lines)
	}
	for _, l := range v.lines[1:] {
		if !strings.Contains(l, "R(") {
			t.Errorf("label line %q did not pass the policy", l)
		}
	}
	if len(v.buttons) != 0 {
		t.Errorf("a URL the policy changed has a button: %q", v.buttons)
	}
	if bytes.Contains(res.Body, []byte("01890000")) {
		t.Error("the body holds the secret's reference")
	}
}
