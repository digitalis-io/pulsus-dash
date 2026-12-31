package jira

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

var (
	key   = strings.Repeat("ab", 32)
	mark  = "pulsus-" + strings.Repeat("ab", 16)
	start = time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
)

func alert(status, sev string, isNew bool) notify.Alert {
	a := notify.Alert{Status: status, Labels: map[string]string{"alertname": "API errors", "severity": sev}, New: isNew,
		Annotations: map[string]string{"summary": "5xx over 2%"}, StartsAt: start,
		GeneratorURL: "https://dash.example.test/alerting/rules/api-errors", Fingerprint: "0000000000000001"}
	if status == "resolved" {
		end := start.Add(10 * time.Minute)
		a.EndsAt = &end
	}
	return a
}

func rn(status, reason string, alerts ...notify.Alert) *notify.RenderedNotification {
	return &notify.RenderedNotification{Notification: notify.Notification{V: 1, GroupKey: `{}:{alertname="API errors"}`, Status: status, Reason: reason,
		CommonLabels: map[string]string{"alertname": "API errors"}, Alerts: alerts},
		Title: "API errors + 1 more · SEV2", Body: "● Firing API errors: 5xx over 2%\n", IncidentKey: key}
}

func renderCtx(settings map[string]any) *notify.DeliveryCtx {
	return &notify.DeliveryCtx{Receiver: "SRE on-call", Settings: raw(settings), PublicURL: "https://dash.example.test", Version: "1.0.0"}
}

// stored is the stored body as the tests read it.
type stored struct {
	Mark, Comment        string
	Test, Resolved, News bool
	Create               struct {
		Fields map[string]json.RawMessage
	}
}

func (s stored) text(field string) string {
	var out string
	_ = json.Unmarshal(s.Create.Fields[field], &out)
	return out
}

func render(t *testing.T, n *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.RenderResult, stored) {
	t.Helper()
	res, err := New(Options{}).Render(n, dc, redact.Default())
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	var s stored
	if err := json.Unmarshal(res.Body, &s); err != nil {
		t.Fatalf("body %q: %v", res.Body, err)
	}
	return res, s
}

// TestJiraBodyGolden (contract:endpoints-v1, ALR-055, #757 §3.5): the stored body of each message: the
// first, one with a new alert, a repeat, the end, the end of a group that was routed elsewhere, and a test.
// The group's mark is the ticket's only label.
func TestJiraBodyGolden(t *testing.T) {
	resolved := rn("resolved", "all_resolved", alert("resolved", "SEV2", false))
	resolved.Body = "✓ Resolved API errors: 5xx over 2%\n"
	retired := rn("resolved", "retired")
	retired.Body, retired.CommonLabels = "", nil
	test := rn("firing", "test", alert("firing", "", false))
	test.Title, test.Body = "[TEST] TEST", "[TEST] ● Firing TEST: TEST notification\n"
	for name, n := range map[string]*notify.RenderedNotification{
		"firing":    rn("firing", "first", alert("firing", "SEV2", true), alert("firing", "SEV3", true)),
		"new_alert": rn("firing", "new_alerts", alert("firing", "SEV1", true), alert("firing", "SEV2", false), alert("resolved", "SEV2", false)),
		"repeat":    rn("firing", "repeat", alert("firing", "SEV2", false)), "resolved": resolved, "retired": retired, "test": test,
	} {
		dc := renderCtx(with(map[string]any{"extraFields": extra("customfield_10042", `{"value":"Platform"}`)}))
		dc.Test = name == "test"
		res, s := render(t, n, dc)
		if res.Kept != len(n.Alerts) || res.Cut {
			t.Errorf("%s: kept %d cut %v, want %d false", name, res.Kept, res.Cut, len(n.Alerts))
		}
		if l := string(s.Create.Fields["labels"]); s.Mark != mark || n.Status == "firing" && l != `["`+mark+`"]` {
			t.Errorf("%s: mark %q, labels %s; want %s and only it", name, s.Mark, l, mark)
		}
		p := filepath.Join("testdata", name+".json")
		if os.Getenv("UPDATE_GOLDEN") == "1" {
			if err := os.WriteFile(p, append(bytes.Clone(res.Body), '\n'), 0o600); err != nil {
				t.Fatal(err)
			}
			continue
		}
		want, err := os.ReadFile(p) // #nosec G304 -- a fixed test file
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(res.Body, bytes.TrimSuffix(want, []byte("\n"))) {
			t.Errorf("%s:\n%s\nwant\n%s", name, res.Body, want)
		}
	}
}

// TestJiraFields (#757 §3.4, §3.5): an extra value that parses as JSON is sent as JSON, any other as text;
// the severity gives the priority unless it is set to none; the summary is one line of at most 255
// characters, the description and a comment at most 30,000, with their fixed end.
func TestJiraFields(t *testing.T) {
	for v, want := range map[string]string{`{"value":"x"}`: `{"value":"x"}`, "5": "5", `"5"`: `"5"`, "x": `"x"`, "2026-12-23": `"2026-12-23"`, `[{"name":"a"}]`: `[{"name":"a"}]`,
		`{"value":`: `"{\"value\":"`, "5 6": `"5 6"`} {
		_, s := render(t, rn("firing", "first", alert("firing", "SEV2", true)), renderCtx(with(map[string]any{"extraFields": extra("customfield_1", v)})))
		if got := string(s.Create.Fields["customfield_1"]); got != want {
			t.Errorf("extra value %s is sent as %s, want %s", v, got, want)
		}
	}
	for sev, want := range map[string]string{"SEV1": "Highest", "error": "High", "warning": "Medium", "SEV4": "Low", "": "High"} {
		_, s := render(t, rn("firing", "first", alert("firing", sev, true)), renderCtx(with(nil)))
		if got := string(s.Create.Fields["priority"]); got != `{"name":"`+want+`"}` {
			t.Errorf("severity %q: priority %s, want %s", sev, got, want)
		}
	}
	_, s := render(t, rn("firing", "first", alert("firing", "SEV1", true)), renderCtx(with(map[string]any{"priority": "none"})))
	if p, ok := s.Create.Fields["priority"]; ok {
		t.Errorf("priority %s, want none", p)
	}
	n := rn("firing", "first", alert("firing", "SEV1", true))
	n.Title, n.Body = strings.Repeat("é", 300), strings.Repeat("é", 128<<10)
	res, s := render(t, n, renderCtx(with(nil)))
	if sum := s.text("summary"); utf8.RuneCountInString(sum) != 255 || !strings.HasSuffix(sum, "é…") {
		t.Errorf("summary of %d characters, want 255 ending in …", utf8.RuneCountInString(sum))
	}
	d := s.text("description")
	if utf8.RuneCountInString(d) != 30000 || !strings.Contains(d, "é…\n\nOpened by an alert.") || !res.Cut {
		t.Errorf("description of %d characters, cut %v; want 30000 with its fixed end", utf8.RuneCountInString(d), res.Cut)
	}
	if utf8.RuneCountInString(s.Comment) != 30000 || !strings.HasPrefix(s.Comment, "New alert in this group. 1 firing now.\n\né") {
		t.Errorf("comment of %d characters, want 30000", utf8.RuneCountInString(s.Comment))
	}
	n = rn("firing", "first", alert("firing", "SEV1", true))
	n.Title = " a\r\nb\tc "
	if _, s = render(t, n, renderCtx(with(nil))); s.text("summary") != "a b c" {
		t.Errorf("summary %q, want one line", s.text("summary"))
	}
	n.Title = "  "
	if _, s = render(t, n, renderCtx(with(nil))); s.text("summary") != "Alert" {
		t.Errorf("summary %q of an empty title, want Alert", s.text("summary"))
	}
	noKey, digest := rn("firing", "first", alert("firing", "SEV2", true)), rn("firing", "first", alert("firing", "SEV2", true))
	noKey.IncidentKey, digest.Digest = "", &model.Digest{Cause: "rate_limit"}
	for name, n := range map[string]*notify.RenderedNotification{"no incident key": noKey, "a digest": digest} {
		if _, err := New(Options{}).Render(n, renderCtx(with(nil)), redact.Default()); err == nil {
			t.Errorf("%s rendered", name)
		}
	}
}

// TestJiraAfterMute (ADR-0098): the comment at the end of a silence says that the alert still fires, unless a new alert is told with it.
func TestJiraAfterMute(t *testing.T) {
	at := time.Now()
	again := func(sev string) notify.Alert { a := alert("firing", sev, true); a.UnmutedAt = &at; return a }
	known := alert("firing", "SEV3", false)
	known.UnmutedAt = &at
	for name, c := range map[string]struct {
		alerts []notify.Alert
		failed bool
		want   string
	}{
		"after a silence":              {[]notify.Alert{again("SEV2"), alert("firing", "SEV3", false)}, false, "Still firing after a silence. 2 firing now in this group."},
		"a new alert too":              {[]notify.Alert{again("SEV2"), alert("firing", "SEV3", true)}, false, "New alert in this group. 2 firing now."},
		"a new alert, one told before": {[]notify.Alert{alert("firing", "SEV2", true), known}, false, "New alert in this group. 2 firing now."},
		"the history isn't known":      {[]notify.Alert{again("SEV2")}, true, "1 firing now in this group."},
	} {
		n := rn("firing", "unmuted", c.alerts...)
		for i := range n.Alerts {
			n.Alerts[i].Key = strings.Repeat("ab", 24)
		}
		n.MarksFailed = c.failed
		if _, s := render(t, n, renderCtx(with(nil))); !strings.HasPrefix(s.Comment, c.want) || !s.News {
			t.Errorf("%s: news %v, comment %q, want %q", name, s.News, s.Comment, c.want)
		}
	}
}

// TestJiraNews (#757 code review r1 #2, #3): a change of state is no news and has no comment; when the history
// could not be read, the message is news and says only what fires.
func TestJiraNews(t *testing.T) {
	for name, c := range map[string]struct {
		failed  bool
		news    bool
		comment string
	}{"a change of state": {false, false, ""}, "the history was not read": {true, true, "2 firing now in this group.\n\n"}} {
		n := rn("firing", "new_alerts", alert("firing", "SEV2", false), alert("firing", "SEV2", false))
		for i := range n.Alerts {
			n.Alerts[i].Key = strings.Repeat("ab", 24)
		}
		n.MarksFailed = c.failed
		_, s := render(t, n, renderCtx(with(nil)))
		if s.News != c.news || !strings.HasPrefix(s.Comment, c.comment) || c.comment == "" && s.Comment != "" {
			t.Errorf("%s: news %v, comment %q", name, s.News, s.Comment)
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

// TestJiraRedaction (T16-019, ALR-067): through the template engine and the body, a protected name, severity
// and annotation are nowhere in it, not even as the priority; a policy that fails fails the render.
func TestJiraRedaction(t *testing.T) {
	doc := redact.DefaultDoc()
	doc.ProtectedKeys = []string{"alertname", "severity", "summary"}
	p, err := redact.Compile(doc)
	if err != nil {
		t.Fatal(err)
	}
	n := rn("firing", "first", alert("firing", "SEV1", true))
	n.CommonLabels = maps.Clone(n.Alerts[0].Labels)
	out, err := templates.New().Render(context.Background(), model.RenderInput{Kind: Kind, N: &n.Notification, Receiver: "r", ExternalURL: "https://dash.example.test"}, p)
	if err != nil {
		t.Fatal(err)
	}
	n.Title, n.Body = out.Title, out.Text
	res, err := New(Options{}).Render(n, renderCtx(with(nil)), p)
	if err != nil {
		t.Fatal(err)
	}
	for _, plain := range []string{"API errors", "SEV1", "Highest", "5xx"} {
		if bytes.Contains(res.Body, []byte(plain)) {
			t.Errorf("%q is in the body: %s", plain, res.Body)
		}
	}
	if !bytes.Contains(res.Body, []byte(`"priority":{"name":"High"}`)) {
		t.Errorf("body %s, want the priority of an unknown severity", res.Body)
	}
	if _, err := New(Options{}).Render(n, renderCtx(with(nil)), failing{"severity"}); !errors.Is(err, redact.ErrPolicy) {
		t.Errorf("a failing policy: %v, want ErrPolicy", err)
	}
}
