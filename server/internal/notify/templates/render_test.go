package templates

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

func ptr(s string) *string { return &s }

// sampleWith is Sample() with extra common and per-alert labels.
func sampleWith(labels map[string]string) *model.Notification {
	n := Sample()
	for k, v := range labels {
		n.CommonLabels[k] = v
		for i := range n.Alerts {
			n.Alerts[i].Labels[k] = v
		}
	}
	return n
}

// TestRenderRedactionLayers (T16-019): under the floor, values masked in the data stay masked
// through functions and methods, a value built across actions and a template literal are masked
// in the finished output.
func TestRenderRedactionLayers(t *testing.T) {
	e := New()
	n := sampleWith(map[string]string{"contact": "ops@example.test", "password": "hunter2-x"})
	for _, src := range []string{
		`{{ toUpper .CommonLabels.contact }} {{ toLower .CommonLabels.password }}`,
		`{{ range .CommonLabels.SortedPairs }}{{ .Name }}={{ .Value }} {{ end }}`,
		`{{ index .CommonLabels "password" }} {{ .CommonLabels.Values }} {{ toJson .Alerts }}`,
		`ops{{ "@" }}example{{ ".test" }}`,
		`{{ "user" }}{{ "}}@{{" }}{{ "domain" }} ops@example.test`,
	} {
		for _, kind := range []string{"webhook", "slack", "email"} {
			out, err := e.Render(context.Background(), model.RenderInput{Kind: kind, N: n, Receiver: "r", ExternalURL: SampleURL,
				Overrides: model.TemplateOverrides{Title: ptr(src), Text: ptr(src)}}, redact.Default())
			if err != nil {
				t.Fatalf("%s: %v", src, err)
			}
			if !strings.Contains(out.Title+out.Text, "[redacted") {
				t.Errorf("%s (%s): nothing rendered masked: %q %q", src, kind, out.Title, out.Text)
			}
			for _, o := range []string{out.Title, out.Text, out.HTML} {
				for _, leak := range []string{"ops@example.test", "hunter2-x", "HUNTER2-X", "OPS@EXAMPLE.TEST"} {
					if strings.Contains(o, leak) {
						t.Errorf("%s (%s): %q leaks %q", src, kind, o, leak)
					}
				}
			}
		}
	}
}

// failPolicy fails on one value and records every value it saw.
type failPolicy struct {
	mu   sync.Mutex
	fail string
	seen []string
}

func (p *failPolicy) Apply(_, v string) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.seen = append(p.seen, v)
	if v == p.fail {
		return "", errors.New("policy failed")
	}
	return v, nil
}

// TestRenderFailClosed (T16-019): a policy failure on an input, on an action's value or on the
// finished title fails the render with ErrPolicy, no output and no fallback.
func TestRenderFailClosed(t *testing.T) {
	e := New()
	cases := []struct {
		name, fail string
		n          *model.Notification
		o          model.TemplateOverrides
	}{
		{"input", "in-fail", sampleWith(map[string]string{"x": "in-fail"}), model.TemplateOverrides{}},
		{"action", "act-fail", Sample(), model.TemplateOverrides{Text: ptr(`{{ printf "%s-%s" "act" "fail" }}`)}},
		{"final", "boom title", Sample(), model.TemplateOverrides{Title: ptr(`boom {{ "title" }}`)}},
	}
	for _, tc := range cases {
		p := &failPolicy{fail: tc.fail}
		out, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: tc.n, Receiver: "r", Overrides: tc.o}, p)
		if !errors.Is(err, redact.ErrPolicy) {
			t.Errorf("%s: error %v, want ErrPolicy", tc.name, err)
		}
		if out != (model.RenderOutput{}) {
			t.Errorf("%s: output %+v, want none (no fallback either)", tc.name, out)
		}
		found := false
		for _, v := range p.seen {
			found = found || v == tc.fail
		}
		if !found {
			t.Errorf("%s: the policy never saw %q", tc.name, tc.fail)
		}
	}
}

// maskPolicy replaces substrings, in order: an engine-only policy for the finishing tests.
type maskPolicy [][2]string

func (m maskPolicy) Apply(_, v string) (string, error) {
	for _, r := range m {
		v = strings.ReplaceAll(v, r[0], r[1])
	}
	return v, nil
}

// TestRenderFinishOrder (§3.5, T16-019, T16-028): normalise, fit, mark, redact, replace an
// over-long result, keep the marker; fail closed where the limit cannot hold.
func TestRenderFinishOrder(t *testing.T) {
	e := New()
	z300 := strings.Repeat("Z", 300)
	cases := []struct {
		name   string
		p      redact.Policy
		title  string
		text   string
		want   string
		wantFn func(string) bool
		err    error
	}{
		{name: "a", p: maskPolicy{{"private value", "[x]"}}, title: "private\nvalue", want: "[TEST] [x]"},
		{name: "b", p: maskPolicy{{"qqq", z300}}, title: "qqq", want: "[TEST] [redacted-oversize]"},
		{name: "c", p: maskPolicy{{"qqq", z300}, {"oversize", "[o]"}}, title: "qqq", want: "[TEST] [redacted-[o]]"},
		{name: "d", p: maskPolicy{{"qqq", z300}, {"redacted", z300}}, title: "qqq", err: redact.ErrPolicy},
		{name: "e", p: maskPolicy{{"TEST", "[t]"}}, title: "hi", want: "[TEST] [[t]] hi"},
		{name: "f", p: redact.Default(), title: "t", text: `{{ range 1024 }}{{ printf "%100s" "" }}{{ end }}`},
		{name: "g", p: maskPolicy{{"TEST", "[t]"}}, title: strings.Repeat("y", 240), err: model.ErrTestMarker},
	}
	for _, tc := range cases {
		o := model.TemplateOverrides{Title: ptr(tc.title)}
		if tc.text != "" {
			o.Text = ptr(tc.text)
		}
		out, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: Sample(), Receiver: "r", Test: true, Overrides: o}, tc.p)
		switch {
		case tc.err != nil:
			if !errors.Is(err, tc.err) || out != (model.RenderOutput{}) {
				t.Errorf("%s: %+v, %v; want %v and no output", tc.name, out, err, tc.err)
			}
		case err != nil:
			t.Errorf("%s: %v", tc.name, err)
		case tc.name == "f":
			if out.Text != "[TEST] "+redact.MaskOversize {
				t.Errorf("f: text %.40q, want [TEST] %s", out.Text, redact.MaskOversize)
			}
		default:
			if out.Title != tc.want {
				t.Errorf("%s: title %q, want %q", tc.name, out.Title, tc.want)
			}
			if !strings.HasPrefix(out.Text, TestPrefix) {
				t.Errorf("%s: text %.30q lacks the marker", tc.name, out.Text)
			}
		}
	}
}

// TestRenderOverrideFallback (T16-020, acceptance 3): an override over its budget renders the
// default with the override's code.
func TestRenderOverrideFallback(t *testing.T) {
	e := New()
	in := model.RenderInput{Kind: "webhook", N: Sample(), Receiver: "r", ExternalURL: SampleURL,
		Overrides: model.TemplateOverrides{Title: ptr("{{ .CommonLabels.team }} down"), Text: ptr("{{ range 1000000000 }}x{{ end }}")}}
	out, err := e.Render(context.Background(), in, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	def, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: Sample(), Receiver: "r", ExternalURL: SampleURL}, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	if out.Fallback != "steps" || out.Text != def.Text || out.Title != "payments down" {
		t.Errorf("got %+v, want fallback steps, the default text and the override title", out)
	}
}

// TestRenderDeterministic (ADR-0074): the same input renders the same bytes, concurrently too.
func TestRenderDeterministic(t *testing.T) {
	e := New()
	in := model.RenderInput{Kind: "email", N: Sample(), Receiver: "r", ExternalURL: SampleURL,
		Overrides: model.TemplateOverrides{Text: ptr(`{{ range $k, $v := .CommonLabels }}{{ $k }}={{ $v }} {{ end }}{{ toJson .GroupLabels }}{{ tz "Asia/Tokyo" (index .Alerts 0).StartsAt }}`)}}
	first, err := e.Render(context.Background(), in, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	if first.Title == "" || first.Text == "" || first.HTML == "" {
		t.Fatalf("empty render %+v", first)
	}
	var wg sync.WaitGroup
	errs := make(chan string, 8)
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 200 / 8 {
				out, err := e.Render(context.Background(), in, redact.Default())
				if err != nil || out != first {
					errs <- "differs"
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Error(e)
	}
}

// TestRenderIncident (#694 §3.5): .Incident.ID is the payload's incident number and .Incident.Title
// the routed alerts' common alertname; without an incident both are empty.
func TestRenderIncident(t *testing.T) {
	e := New()
	src := `{{ .Incident.ID }}/{{ .Incident.Title }}`
	for _, c := range []struct {
		inc  *model.IncidentRef
		want string
	}{{&model.IncidentRef{ID: "INC-42"}, "INC-42/Checkout"}, {nil, "/"}} {
		n := sampleWith(map[string]string{"alertname": "Checkout"})
		n.Incident = c.inc
		out, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: n, Receiver: "r", ExternalURL: SampleURL,
			Overrides: model.TemplateOverrides{Title: ptr(src)}}, redact.Default())
		if err != nil {
			t.Fatal(err)
		}
		if out.Title != c.want {
			t.Errorf("incident %v: title %q, want %q", c.inc, out.Title, c.want)
		}
	}
}

// TestTemplateNewFields (#783): .NewCount and an alert's .New are open to an override, and the save
// check takes them.
func TestTemplateNewFields(t *testing.T) {
	n := Sample()
	n.Alerts[1].New = true
	o := model.TemplateOverrides{Text: ptr(`{{ .NewCount }}{{ range .Alerts }}{{ .New }}{{ end }}`)}
	e := New()
	out, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: n, Receiver: "r", Overrides: o}, redact.Default())
	if err != nil || out.Fallback != "" || out.Text != "1falsetruefalse" {
		t.Errorf("text %q (fallback %q), %v; want 1falsetruefalse", out.Text, out.Fallback, err)
	}
	if issues := e.Validate([]string{"webhook", "slack", "email", "teams"}, o, nil); len(issues) != 0 {
		t.Errorf("the save check refuses it: %+v", issues)
	}
}

// TestMarkdownText (#756): the incident.io text is Markdown. An ordinary alert, its dates and its
// chart link read as they are, and so does an override's own markup; a value's markup does not
// render, and a protected value is redacted. The title is plain text.
func TestMarkdownText(t *testing.T) {
	start := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	n := &model.Notification{V: 1, Status: "firing", CommonLabels: map[string]string{"alertname": "disk-full"}, Alerts: []model.Alert{{Status: "firing",
		Labels: map[string]string{"alertname": "disk-full"}, Annotations: map[string]string{"summary": "/var on db-1.example is 91.5% full"},
		StartsAt: start, GeneratorURL: "https://dash.example.test/alerting/rules/disk-full", Fingerprint: "00000000000000a1"}}}
	render := func(n *model.Notification, o model.TemplateOverrides) model.RenderOutput {
		t.Helper()
		out, err := New().Render(context.Background(), model.RenderInput{Kind: "incidentio", N: n, Receiver: "r", ExternalURL: SampleURL, Overrides: o}, redact.Default())
		if err != nil || out.Fallback != "" {
			t.Fatalf("Render: %v (fallback %q)", err, out.Fallback)
		}
		return out
	}
	want := "● Firing disk-full: /var on db-1.example is 91.5% full\n  since 2026-12-22 12:00 UTC\n" +
		"  https://dash.example.test/alerting/rules/disk-full?fp=00000000000000a1&from=1797937200000&to=now\n"
	if out := render(n, model.TemplateOverrides{}); out.Text != want {
		t.Errorf("text\n%q, want\n%q", out.Text, want)
	}
	n.Alerts[0].Annotations["summary"] = "[here](https://a.test)\n# <b>*now*</b>"
	n.Alerts[0].Labels["alertname"], n.CommonLabels["alertname"] = "[x](u)", "[x](u)"
	out := render(n, model.TemplateOverrides{})
	if !strings.Contains(out.Text, `● Firing \[x\](u): \[here\](https://a.test) # \<b>\*now\*\</b>`+"\n") {
		t.Errorf("text %q, want the summary's markup escaped on one line", out.Text)
	}
	if !strings.Contains(out.Title, "[x](u)") {
		t.Errorf("title %q, want it as plain text", out.Title)
	}
	n.CommonLabels["password"] = "hunter2-x"
	out = render(n, model.TemplateOverrides{Text: ptr(`**{{ .CommonLabels.alertname }}** [rule](https://dash.example.test) {{ .CommonLabels.password }}`)})
	if !strings.HasPrefix(out.Text, `**\[x\](u)** [rule](https://dash.example.test) `) || !strings.Contains(out.Text, "redacted") || strings.Contains(out.Text, "hunter2") {
		t.Errorf("override text %q", out.Text)
	}
}

// TestTicketTitle (#757 §3.5): a Jira ticket's default title names what fires and has no state, which would
// soon be wrong; a test's has its marker. Its text is Jira's markup. An override still has its own words.
func TestTicketTitle(t *testing.T) {
	render := func(n *model.Notification, test bool, o model.TemplateOverrides) model.RenderOutput {
		t.Helper()
		out, err := New().Render(context.Background(), model.RenderInput{Kind: "jira", N: n, Receiver: "r", ExternalURL: SampleURL, Test: test, Overrides: o}, redact.Default())
		if err != nil || out.Fallback != "" {
			t.Fatalf("Render: %v (fallback %q)", err, out.Fallback)
		}
		return out
	}
	alert := func(name string) model.Alert {
		return model.Alert{Status: "firing", Labels: map[string]string{"alertname": name, "severity": "SEV2"}, Annotations: map[string]string{"summary": "see [x|https://a.test]"},
			StartsAt: time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC), Fingerprint: "00000000000000a1", GeneratorURL: SampleURL + "/alerting/rules/api"}
	}
	n := &model.Notification{V: 1, Status: "firing", Reason: "first", CommonLabels: map[string]string{"severity": "SEV2"}, Alerts: []model.Alert{alert("API errors"), alert("Disk full")}}
	out := render(n, false, model.TemplateOverrides{})
	if out.Title != "API errors + 1 more · SEV2" {
		t.Errorf("title %q, want API errors + 1 more · SEV2", out.Title)
	}
	if !strings.Contains(out.Text, `see \[x&#124;https://a.test&#93;`) || !strings.Contains(out.Text, "\n  "+SampleURL+"/alerting/rules/api?fp=00000000000000a1&from=") {
		t.Errorf("text %q, want the value escaped and the chart's link as it is", out.Text)
	}
	if out = render(n, true, model.TemplateOverrides{}); out.Title != TestPrefix+"API errors + 1 more · SEV2" {
		t.Errorf("a test's title %q", out.Title)
	}
	bare := &model.Notification{V: 1, Status: "firing", CommonLabels: map[string]string{}, Alerts: []model.Alert{}}
	if out = render(bare, false, model.TemplateOverrides{}); out.Title != "Alert" {
		t.Errorf("title without a name %q, want Alert", out.Title)
	}
	if out = render(n, false, model.TemplateOverrides{Title: ptr("{{ .Status }}!")}); out.Title != "firing!" {
		t.Errorf("an override's title %q", out.Title)
	}
}
