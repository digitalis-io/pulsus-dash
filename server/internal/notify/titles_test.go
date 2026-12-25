package notify_test

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/incidentio"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/jira"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/pagerduty"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/push"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/slack"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/teams"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The default titles (#776), from the payload to each kind's body: a title names what fires,
// whatever the group is by.

const titleBase = "https://dash.example.test"

var titleAt = time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)

// titled is a payload whose alerts are of the rules names, one each, a second apart; a name with
// the prefix "-" is resolved.
func titled(status string, group map[string]string, names ...string) *notify.Notification {
	n := &notify.Notification{V: 1, GroupKey: "r1|@default|{}", Status: status, RouteID: "default", Reason: "first", RoutePath: []string{"default"},
		GroupLabels: group, CommonLabels: map[string]string{"severity": "SEV3"}, CommonAnnotations: map[string]string{}}
	same := true
	for i, name := range names {
		name, resolved := strings.CutPrefix(name, "-")
		a := notify.Alert{Status: "firing", Labels: map[string]string{"severity": "SEV3", "pulsus_state": "firing", "pulsus_rule_uid": "r"},
			Annotations: map[string]string{}, StartsAt: titleAt.Add(time.Duration(i) * time.Second), Fingerprint: fmt.Sprintf("%016x", i+1),
			GeneratorURL: titleBase + "/alerting/rules/r"}
		if name != "" {
			a.Labels["alertname"] = name
		}
		if resolved || status == "resolved" {
			end := a.StartsAt.Add(time.Minute)
			a.Status, a.EndsAt = "resolved", &end
		}
		n.Alerts = append(n.Alerts, a)
		same = same && a.Labels["alertname"] == n.Alerts[0].Labels["alertname"]
	}
	if same && n.Alerts[0].Labels["alertname"] != "" {
		n.CommonLabels["alertname"] = n.Alerts[0].Labels["alertname"]
	}
	return n
}

// ref is a stored secret reference.
func ref(i int) string { return fmt.Sprintf(`{"ref":"01890000-0000-7000-8000-0000000000a%d"}`, i) }

// titleKind is a kind with its settings and how its title is read from a stored body.
type titleKind struct {
	kind, settings string
	nt             notify.Notifier
	title          func(t *testing.T, body []byte) string
}

func jsonAt(path ...any) func(*testing.T, []byte) string {
	return func(t *testing.T, body []byte) string {
		t.Helper()
		var v any
		if err := json.Unmarshal(body, &v); err != nil {
			t.Fatal(err)
		}
		for _, p := range path {
			switch k := p.(type) {
			case string:
				m, _ := v.(map[string]any)
				v = m[k]
			case int:
				l, _ := v.([]any)
				if k >= len(l) {
					t.Fatalf("no element %v of %v in %s", k, path, body)
				}
				v = l[k]
			}
		}
		s, ok := v.(string)
		if !ok {
			t.Fatalf("no text at %v in %s", path, body)
		}
		return s
	}
}

func titleKinds(t *testing.T) []titleKind {
	t.Helper()
	mail, err := email.New(email.Options{})
	if err != nil {
		t.Fatal(err)
	}
	return []titleKind{
		{"webhook", `{"url":` + ref(1) + `}`, webhook.New(webhook.Options{}), jsonAt("title")},
		{"slack", `{"url":` + ref(1) + `}`, slack.New(slack.Options{}), jsonAt("text")},
		{"teams", `{"url":` + ref(1) + `}`, teams.New(teams.Options{}),
			jsonAt("attachments", 0, "content", "body", 0, "items", 0, "inlines", 0, "text")},
		{"pagerduty", `{"routingKey":` + ref(1) + `}`, pagerduty.New(pagerduty.Options{}), jsonAt("payload", "summary")},
		{"incidentio", `{"url":"https://api.incident.io/v2/alert_events/http/01J8Z3K4M5","token":` + ref(1) + `}`, incidentio.New(incidentio.Options{}), jsonAt("title")},
		{"jira", `{"url":"https://your-site.example.test","email":"a@example.test","token":` + ref(1) + `,"project":"OPS","issueType":"Task","resolvedStatus":"Done"}`,
			jira.New(jira.Options{}), jsonAt("create", "fields", "summary")},
		{"email", `{"host":"smtp.example.test","from":"alerts@example.test","to":["ops@example.test"]}`, mail,
			func(t *testing.T, body []byte) string {
				t.Helper()
				v, err := email.View(body)
				if err != nil {
					t.Fatal(err)
				}
				if !strings.Contains(v.HTML, "<title>"+v.Subject+"</title>") || !strings.Contains(v.HTML, `">`+strings.TrimPrefix(v.Subject, "[TEST] ")+"</h2>") {
					t.Errorf("the HTML's title and heading are not the subject %q:\n%s", v.Subject, v.HTML)
				}
				return v.Subject
			}},
		{"push", `{"subscription":{"endpoint":` + ref(1) + `,"keys":{"p256dh":` + ref(2) + `,"auth":` + ref(3) + `}}}`,
			push.New(push.Options{PublicURL: titleBase}), func(t *testing.T, body []byte) string {
				t.Helper()
				e, err := push.DecodeEnvelope(body)
				if err != nil {
					t.Fatal(err)
				}
				title, _, ok := strings.Cut(e.Body, " "+titleBase)
				if !ok || utf8.RuneCountInString(e.Body) > 178 {
					t.Errorf("push %q: want at most 178 characters with a link", e.Body)
				}
				return title
			}},
	}
}

// stateWords are the state that every kind's default title starts with but a ticket's (#757).
var stateWords = regexp.MustCompile(`^(\[TEST\] )?(?:● Firing \(\d+\)|✓ Resolved)(: )?`)

// titleOf is the default title that k has where the others have title.
func (k titleKind) titleOf(title string) string {
	m := stateWords.FindStringSubmatchIndex(title)
	if k.kind != "jira" || m == nil {
		return title
	}
	test, rest := "", title[m[1]:]
	if m[2] >= 0 {
		test = title[m[2]:m[3]]
	}
	if m[4] < 0 {
		rest = "Alert" + rest // without a name
	}
	return test + rest
}

// bodyOf renders n as the worker does (the engine, then the notifier) and returns the engine's
// output and the stored body; over are the contact point's stored overrides, if any.
func bodyOf(t *testing.T, k titleKind, n *notify.Notification, p redact.Policy, test bool, over ...model.TemplateOverrides) (model.RenderOutput, []byte) {
	t.Helper()
	dc := &notify.DeliveryCtx{Ctx: context.Background(), Settings: json.RawMessage(k.settings), Receiver: "cp", PublicURL: titleBase, Test: test}
	sel := *n
	if s, ok := k.nt.(notify.AlertSelector); ok {
		sel.Alerts, _ = s.SelectAlerts(n, dc)
	}
	sel.Alerts = notify.LeadFirst(k.nt, n.GroupKey, sel.Alerts)
	in := model.RenderInput{Kind: k.kind, N: &sel, Receiver: "cp", ExternalURL: titleBase, Test: test}
	if len(over) > 0 {
		in.Overrides = over[0]
	}
	if k.kind == "push" {
		in.PushBase, in.At = titleBase, titleAt.Add(time.Hour)
	}
	s, err := templates.New().Session(in, p)
	if err != nil {
		t.Fatal(err)
	}
	out, err := s.Render(context.Background(), len(sel.Alerts))
	if err != nil {
		t.Fatal(err)
	}
	res, err := k.nt.Render(&notify.RenderedNotification{Notification: sel, Title: out.Title, Body: out.Text, HTML: out.HTML, Push: out.Push,
		GroupID: strings.Repeat("ab", 32), IncidentKey: strings.Repeat("cd", 32),
		Rerender: func(kept []notify.Alert) (string, string, string, error) {
			o, err := s.Render(context.Background(), len(kept))
			return o.Title, o.Text, o.Fallback, err
		}}, dc, p)
	if err != nil {
		t.Fatalf("%s: %v", k.kind, err)
	}
	return out, res.Body
}

// TestDefaultTitlesNameTheRule (#776): for every kind, a group by alert name, by incident, by
// another label and of several rules has a rule's name in its title, firing and resolved.
func TestDefaultTitlesNameTheRule(t *testing.T) {
	for _, k := range titleKinds(t) {
		for _, c := range []struct {
			name  string
			n     *notify.Notification
			title string
		}{
			{"by alert name", titled("firing", map[string]string{"alertname": "High latency"}, "High latency", "High latency"),
				"● Firing (2): High latency · SEV3"},
			{"by incident", titled("firing", map[string]string{}, "High latency"), "● Firing (1): High latency · SEV3"},
			{"by another label", titled("firing", map[string]string{"cluster": "a"}, "High latency"), "● Firing (1): High latency · SEV3"},
			{"several rules", titled("firing", map[string]string{}, "High latency", "Disk full", "Pod restarts", "Disk full"),
				"● Firing (4): High latency + 2 more · SEV3"},
			{"some resolved", titled("firing", map[string]string{}, "-High latency", "Disk full", "Pod restarts"),
				"● Firing (2): Disk full + 1 more · SEV3"},
			{"resolved", titled("resolved", map[string]string{}, "High latency"), "✓ Resolved: High latency · SEV3"},
			{"several resolved", titled("resolved", map[string]string{"cluster": "a"}, "High latency", "Disk full"),
				"✓ Resolved: High latency + 1 more · SEV3"},
		} {
			_, body := bodyOf(t, k, c.n, redact.Default(), false)
			if (k.kind == "pagerduty" || k.kind == "jira") && c.n.Status == "resolved" {
				continue // a resolve event has no text, a ticket's end only a comment
			}
			if got, want := k.title(t, body), k.titleOf(c.title); got != want {
				t.Errorf("%s, %s: title %q, want %q", k.kind, c.name, got, want)
			}
		}
	}
}

// TestDefaultTitleRule (#776): the name is over the rules that fire (all of them when none does), the
// earliest start first, ties by name, whatever the order of the alerts; a cut to fewer alerts
// changes the count of the title, never its name.
func TestDefaultTitleRule(t *testing.T) {
	e := templates.New()
	title := func(n *notify.Notification) string {
		t.Helper()
		out, err := e.Render(context.Background(), model.RenderInput{Kind: "slack", N: n, Receiver: "cp"}, redact.Default())
		if err != nil {
			t.Fatal(err)
		}
		return out.Title
	}
	tie := titled("firing", nil, "B", "A")
	tie.Alerts[1].StartsAt = tie.Alerts[0].StartsAt
	for _, c := range []struct {
		name string
		n    *notify.Notification
		want string
	}{
		{"the earliest leads", titled("firing", nil, "C", "A", "B"), "● Firing (3): C + 2 more · SEV3"},
		{"a tie goes by name", tie, "● Firing (2): A + 1 more · SEV3"},
		{"firing and resolved under one name", titled("firing", nil, "-A", "A"), "● Firing (1): A · SEV3"},
		{"blank names are not counted", titled("firing", nil, "", " ", "A"), "● Firing (3): A · SEV3"},
		{"a blank name that fires is not covered by a resolved one", titled("firing", nil, "-A", " "), "● Firing (1) · SEV3"},
		{"the group's alert name is first", titled("firing", map[string]string{"alertname": "Old"}, "New"), "● Firing (1): Old · SEV3"},
		{"a blank group name is not", titled("firing", map[string]string{"alertname": " "}, "New"), "● Firing (1): New · SEV3"},
		{"firing without a firing alert", titled("firing", nil, "-A", "-B"), "● Firing (0): A + 1 more · SEV3"},
	} {
		if got := title(c.n); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
		slices.Reverse(c.n.Alerts)
		if got := title(c.n); got != c.want {
			t.Errorf("%s, reversed: %q, want %q", c.name, got, c.want)
		}
	}
	s, err := e.Session(model.RenderInput{Kind: "slack", N: titled("firing", nil, "A", "B"), Receiver: "cp"}, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	for k := range 3 {
		out, err := s.Render(context.Background(), k)
		if want := fmt.Sprintf("● Firing (%d): A + 1 more · SEV3", k); err != nil || out.Title != want {
			t.Errorf("over %d alerts: title %q, %v; want %q", k, out.Title, err, want)
		}
	}
}

// TestDefaultTitlesLongNames (#776): names far over every limit keep the count, the severity and
// the test marker, within each kind's limit.
func TestDefaultTitlesLongNames(t *testing.T) {
	long := strings.Repeat("é", 600)
	for _, k := range titleKinds(t) {
		for _, test := range []bool{false, true} {
			out, body := bodyOf(t, k, titled("firing", map[string]string{}, long, "B", "C"), redact.Default(), test)
			got := k.title(t, body)
			want := "● Firing (3): " + strings.Repeat("é", 199) + "… + 2 more · SEV3"
			if test {
				want = "[TEST] " + want
			}
			want = k.titleOf(want)
			if out.Title != want {
				t.Errorf("%s: title %q, want %q", k.kind, out.Title, want)
			}
			if k.kind == "push" {
				if !strings.HasSuffix(got, "é… + 2 more · SEV3") {
					t.Errorf("push %q does not keep the title's tail", got)
				}
				continue
			}
			if got != want {
				t.Errorf("%s: body title %q, want %q", k.kind, got, want)
			}
		}
	}
}

// TestDefaultTitlesRedacted (#776, T16-019): the name passes the policy under the key alertname, as
// the label does, in the title and in .Incident.Title; names that mask alike still count.
func TestDefaultTitlesRedacted(t *testing.T) {
	doc := redact.DefaultDoc()
	doc.ProtectedKeys = []string{"alertname"}
	p, err := redact.Compile(doc)
	if err != nil {
		t.Fatal(err)
	}
	masked, err := p.Apply("alertname", "Payroll")
	if err != nil || strings.Contains(masked, "Payroll") {
		t.Fatalf("the policy leaves %q, %v", masked, err)
	}
	for _, k := range titleKinds(t) {
		_, body := bodyOf(t, k, titled("firing", map[string]string{}, "Payroll", "Payouts"), p, false)
		if got, want := k.title(t, body), k.titleOf("● Firing (2): "+masked+" + 1 more · SEV3"); got != want {
			t.Errorf("%s: title %q, want %q", k.kind, got, want)
		}
		if strings.Contains(string(body), "Payroll") || strings.Contains(string(body), "Payouts") {
			t.Errorf("%s: a protected name is in the body: %s", k.kind, body)
		}
	}
	n := titled("firing", map[string]string{}, "Payroll")
	n.Incident = &model.IncidentRef{ID: "INC-7"}
	src := "{{ .Incident.ID }} {{ .Incident.Title }}"
	out, err := templates.New().Render(context.Background(), model.RenderInput{Kind: "webhook", N: n, Receiver: "cp",
		Overrides: model.TemplateOverrides{Title: &src}}, p)
	if err != nil || out.Title != "INC-7 "+masked {
		t.Errorf("incident title %q, %v; want %q", out.Title, err, "INC-7 "+masked)
	}
}

// TestDefaultTextsNoBlankName (#776): without any alert name no default text has an empty place:
// the title leaves the name out, and an alert's line, button and link say alert. A name of only
// spaces is none.
func TestDefaultTextsNoBlankName(t *testing.T) {
	for _, name := range []string{"", " ", " \t"} {
		noBlankName(t, name)
	}
	n := titled("resolved", map[string]string{"alertname": "From the group"}, "")
	out, err := templates.New().Render(context.Background(), model.RenderInput{Kind: "webhook", N: n, Receiver: "cp"}, redact.Default())
	if err != nil || out.Title != "✓ Resolved: From the group · SEV3" {
		t.Errorf("title %q, %v; want the group's alert name", out.Title, err)
	}
}

func noBlankName(t *testing.T, name string) {
	t.Helper()
	for _, k := range titleKinds(t) {
		out, body := bodyOf(t, k, titled("firing", map[string]string{}, name), redact.Default(), false)
		if (k.kind == "teams" || k.kind == "pagerduty") && (!strings.Contains(string(body), `"Rule: alert"`) || !strings.Contains(string(body), `"Chart: alert"`)) {
			t.Errorf("%s, name %q: a button or link has no word for the name: %s", k.kind, name, body)
		}
		if out.Title != k.titleOf("● Firing (1) · SEV3") {
			t.Errorf("%s: title %q", k.kind, out.Title)
		}
		if !strings.Contains(strings.ReplaceAll(out.Text, "*", ""), "● Firing alert\n") {
			t.Errorf("%s: text %q, want the word alert for the name", k.kind, out.Text)
		}
		if k.kind == "email" && !strings.Contains(out.HTML, "<strong>alert</strong>") {
			t.Errorf("email HTML has no word for the name: %s", out.HTML)
		}
	}
}

// TestOverridesKeepGroupAlertname (#776): .GroupLabels.alertname means what it did, and .AlertName
// is the default title's name.
func TestOverridesKeepGroupAlertname(t *testing.T) {
	src := "[{{ .GroupLabels.alertname }}] [{{ .AlertName }}]"
	for _, c := range []struct {
		group map[string]string
		want  string
	}{{map[string]string{"alertname": "A"}, "[A] [A]"}, {map[string]string{"cluster": "x"}, "[] [A]"}} {
		out, err := templates.New().Render(context.Background(), model.RenderInput{Kind: "webhook", N: titled("firing", c.group, "A"), Receiver: "cp",
			Overrides: model.TemplateOverrides{Title: &src}}, redact.Default())
		if err != nil || out.Fallback != "" || out.Title != c.want {
			t.Errorf("group %v: title %q (fallback %q), %v; want %q", c.group, out.Title, out.Fallback, err, c.want)
		}
	}
}

// TestDigestMembersNamed (#776, T16-015): each member of a digest is headed by its own title, named
// from its own payload.
func TestDigestMembersNamed(t *testing.T) {
	e := templates.New()
	var ms []notify.MemberRender
	for _, n := range []*notify.Notification{titled("firing", map[string]string{}, "A", "B"), titled("resolved", map[string]string{}, "C")} {
		out, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: n, Receiver: "cp"}, redact.Default())
		if err != nil {
			t.Fatal(err)
		}
		ms = append(ms, notify.MemberRender{N: *n, Title: out.Title, Text: out.Text})
	}
	_, text, _ := notify.ComposeDigest("webhook", digestOf(ms), ms)
	for _, want := range []string{"[1/2] ● Firing (2): A + 1 more · SEV3\n", "[2/2] ✓ Resolved: C · SEV3\n"} {
		if !strings.Contains(text, want) {
			t.Errorf("the digest lacks %q:\n%s", want, text)
		}
	}
}

// late is numbered with the last alert the first to start.
func late(n int) *notify.Notification {
	m := numbered(n)
	m.Alerts[n-1].StartsAt = titleAt.Add(-time.Minute)
	return m
}

// numbered is n firing alerts of as many rules (Rule A, Rule B, …; r1, r2, …) in the order they
// started.
func numbered(n int) *notify.Notification {
	names := make([]string, 0, n)
	for i := range n {
		names = append(names, fmt.Sprintf("Rule %c", 'A'+i))
	}
	m := titled("firing", map[string]string{}, names...)
	for i := range m.Alerts {
		uid := fmt.Sprintf("r%d", i+1)
		m.Alerts[i].Labels["pulsus_rule_uid"], m.Alerts[i].GeneratorURL = uid, titleBase+"/alerting/rules/"+uid
	}
	return m
}

// TestLeadAlertFirst (#776): the alert a title is named after is the one a push opens and the first
// one Slack, Teams, email and PagerDuty show, though the payload lists it after more alerts than they
// show; the others keep their order, and the webhook's alerts stay in its own order.
func TestLeadAlertFirst(t *testing.T) {
	for _, k := range titleKinds(t) {
		n := late(12)
		out, body := bodyOf(t, k, n, redact.Default(), false)
		if want := k.titleOf("● Firing (12): Rule L + 11 more · SEV3"); out.Title != want {
			t.Errorf("%s: title %q, want %q", k.kind, out.Title, want)
		}
		if n.Alerts[0].Labels["alertname"] != "Rule A" {
			t.Errorf("%s: the payload itself was reordered", k.kind)
		}
		switch k.kind {
		case "push":
			if !strings.Contains(out.Push, titleBase+"/a/r12/") {
				t.Errorf("push %q does not open the alert it names", out.Push)
			}
		case "pagerduty":
			for i, want := range []string{"Rule: Rule L", "Chart: Rule L", "Rule: Rule A", "Chart: Rule A"} {
				if got := jsonAt("links", i, "text")(t, body); got != want {
					t.Errorf("pagerduty link %d %q, want %q", i, got, want)
				}
			}
		case "incidentio":
			if got := jsonAt("source_url")(t, body); !strings.HasPrefix(got, titleBase+"/alerting/rules/r12?fp=") {
				t.Errorf("incidentio opens %q, not the alert the title names", got)
			}
		case "teams":
			for i, want := range []string{"Rule: Rule L", "Chart: Rule L", "Rule: Rule A", "Chart: Rule A"} {
				if got := jsonAt("attachments", 0, "content", "actions", i, "title")(t, body); got != want {
					t.Errorf("teams button %d %q, want %q", i, got, want)
				}
			}
		case "webhook":
			// Its own order: by start, so the lead is first here too; a tie goes by fingerprint.
			tie := titled("firing", map[string]string{}, "B", "A")
			tie.Alerts[1].StartsAt = tie.Alerts[0].StartsAt
			_, body := bodyOf(t, k, tie, redact.Default(), false)
			if got := jsonAt("alerts", 0, "labels", "alertname")(t, body); got != "B" {
				t.Errorf("webhook alert 0 is %q, want B, the lower fingerprint", got)
			}
		}
		if k.kind != "webhook" && !strings.HasPrefix(strings.ReplaceAll(out.Text, "*", ""), "● Firing Rule L\n") {
			t.Errorf("%s: the text does not start with the alert the title names: %.80q", k.kind, out.Text)
		}
	}
	// The same start: the name, then the fingerprint decide, whatever the payload's order.
	e := templates.New()
	for _, reverse := range []bool{false, true} {
		n := titled("firing", map[string]string{}, "B", "A", "A")
		for i := range n.Alerts {
			n.Alerts[i].StartsAt = titleAt
		}
		if reverse {
			slices.Reverse(n.Alerts)
		}
		out, err := e.Render(context.Background(), model.RenderInput{Kind: "push", N: n, Receiver: "cp", PushBase: titleBase, At: titleAt.Add(time.Hour)},
			redact.Default())
		if err != nil || !strings.HasPrefix(out.Push, "● Firing (3): A + 1 more · SEV3 "+titleBase+"/a/r/0000000000000002/") {
			t.Errorf("push %q, %v; want A's first fingerprint", out.Push, err)
		}
	}
}

// firstShown is the name of the first alert k's message shows: PagerDuty's first link and Teams' first
// button as well as the text's first line.
func firstShown(t *testing.T, k titleKind, out model.RenderOutput, body []byte) string {
	t.Helper()
	line, _, _ := strings.Cut(strings.ReplaceAll(out.Text, "*", ""), "\n")
	name := strings.TrimPrefix(strings.TrimPrefix(line, "● Firing "), "✓ Resolved ")
	path := map[string][]any{"pagerduty": {"links", 0, "text"}, "teams": {"attachments", 0, "content", "actions", 0, "title"}}[k.kind]
	if path != nil {
		if got := jsonAt(path...)(t, body); got != "Rule: "+name {
			t.Errorf("%s: the first link is %q, the text's first alert %q", k.kind, got, name)
		}
	}
	return name
}

// TestHeldAlertDoesNotLead (#776): a paused rule's alert, carried as firing, neither names the message
// nor comes first nor is what a push opens while another alert fires, though it started first; it does
// when nothing else fires.
func TestHeldAlertDoesNotLead(t *testing.T) {
	held := func(names ...string) *notify.Notification {
		n := titled("firing", map[string]string{}, names...)
		for i := range n.Alerts {
			uid := fmt.Sprintf("r%d", i+1)
			n.Alerts[i].Labels["pulsus_rule_uid"], n.Alerts[i].GeneratorURL = uid, titleBase+"/alerting/rules/"+uid
		}
		rule := uuid.New()
		n.Alerts[0].HeldRuleID, n.Alerts[0].RuleID = &rule, uuid.UUID{}
		return n
	}
	for _, k := range titleKinds(t) {
		for _, c := range []struct {
			name               string
			n                  *notify.Notification
			title, first, link string
		}{
			{"another rule fires", held("Paused", "Newer", "New"), "● Firing (3): Newer + 2 more · SEV3", "Newer", "/a/r2/"},
			{"only the held one fires", held("Paused", "-Gone"), "● Firing (1): Paused · SEV3", "Paused", "/a/r1/"},
			{"the other has no name", held("Paused", ""), "● Firing (2) · SEV3", "alert", "/a/r2/"},
		} {
			out, body := bodyOf(t, k, c.n, redact.Default(), false)
			if want := k.titleOf(c.title); out.Title != want {
				t.Errorf("%s, %s: title %q, want %q", k.kind, c.name, out.Title, want)
			}
			if k.kind == "push" && !strings.Contains(out.Push, titleBase+c.link) {
				t.Errorf("%s: push %q, want a link to %s", c.name, out.Push, c.link)
			}
			if k.kind == "webhook" {
				continue // its own order
			}
			if got := firstShown(t, k, out, body); got != c.first {
				t.Errorf("%s, %s: %q is first, want %q", k.kind, c.name, got, c.first)
			}
		}
	}
}

// TestMetaKeepsOrder (#776): a pipeline watchdog notification lists its findings as the watchdog
// ordered them (the undelivered first), so more findings than a list shows never hide a new one behind
// an older, delivered one.
func TestMetaKeepsOrder(t *testing.T) {
	for _, k := range titleKinds(t) {
		n := late(11)
		n.GroupKey, n.GroupLabels = notify.MetaGroupKey, map[string]string{"alertname": "PipelineHealth"}
		for i := range n.Alerts {
			n.Alerts[i].Annotations["summary"] = fmt.Sprintf("finding %d.", i+1)
			n.Alerts[i].Labels["alertname"] = "PipelineHealth"
		}
		out, _ := bodyOf(t, k, n, redact.Default(), false)
		if out.Title != k.titleOf("● Firing (11): PipelineHealth · SEV3") {
			t.Errorf("%s: title %q", k.kind, out.Title)
		}
		if k.kind == "webhook" {
			continue // covered by its SelectAlerts tests
		}
		at := -1
		for i := 1; i <= 10; i++ {
			j := strings.Index(out.Text, fmt.Sprintf("finding %d.", i))
			if j <= at {
				t.Errorf("%s: finding %d is missing or out of order: %q", k.kind, i, out.Text)
			}
			at = j
		}
		if strings.Contains(out.Text, "finding 11.") || !strings.Contains(out.Text, "… and 1 more") {
			t.Errorf("%s: the delivered finding is listed, or the rest not counted", k.kind)
		}
	}
}

// TestWebhookCutKeepsNewAlerts (#776): when maxAlerts cuts the list, a paused rule's alert goes after
// the others that fire, so it never takes the place of a new one; uncut, the webhook's order is by
// status, start and fingerprint, held or not.
func TestWebhookCutKeepsNewAlerts(t *testing.T) {
	n := titled("firing", map[string]string{}, "-Gone", "Paused", "Newer", "New")
	rule := uuid.New()
	n.Alerts[1].HeldRuleID, n.Alerts[1].RuleID = &rule, uuid.UUID{}
	slices.Reverse(n.Alerts)
	for _, c := range []struct {
		limit        int
		names, title string
	}{
		{0, "Paused,Newer,New,Gone", "● Firing (3): Newer + 2 more · SEV3"},
		{4, "Paused,Newer,New,Gone", "● Firing (3): Newer + 2 more · SEV3"},
		{3, "Newer,New,Paused", "● Firing (3): Newer + 2 more · SEV3"},
		{2, "Newer,New", "● Firing (2): Newer + 1 more · SEV3"},
		{1, "Newer", "● Firing (1): Newer · SEV3"},
	} {
		k := titleKind{kind: "webhook", settings: fmt.Sprintf(`{"url":%s,"maxAlerts":%d}`, ref(1), c.limit), nt: webhook.New(webhook.Options{})}
		out, body := bodyOf(t, k, n, redact.Default(), false)
		var b struct {
			Alerts []struct{ Labels map[string]string }
		}
		if err := json.Unmarshal(body, &b); err != nil {
			t.Fatal(err)
		}
		names := make([]string, 0, len(b.Alerts))
		for _, a := range b.Alerts {
			names = append(names, a.Labels["alertname"])
		}
		if got := strings.Join(names, ","); got != c.names || out.Title != c.title {
			t.Errorf("maxAlerts %d: %s under %q, want %s under %q", c.limit, got, out.Title, c.names, c.title)
		}
	}
}

// TestOverrideDefinesPulsusName (#776): the defaults add no template name, so a stored override that
// defines one of its own called pulsus.name still renders and still passes the check at its next save.
func TestOverrideDefinesPulsusName(t *testing.T) {
	src := `{{ define "pulsus.name" }}<{{ .Labels.alertname }}>{{ end }}{{ range .Alerts }}{{ template "pulsus.name" . }}{{ end }}`
	o := model.TemplateOverrides{Text: &src}
	e := templates.New()
	out, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: titled("firing", nil, "A", "B"), Receiver: "cp", Overrides: o}, redact.Default())
	if err != nil || out.Fallback != "" || out.Text != "<A><B>" {
		t.Errorf("text %q (fallback %q), %v; want the override's", out.Text, out.Fallback, err)
	}
	if issues := e.Validate([]string{"webhook", "slack", "email", "teams"}, o, nil); len(issues) != 0 {
		t.Errorf("the save check refuses it: %+v", issues)
	}
}

// newAt marks the alerts of n at the indexes is as new (#783).
func newAt(n *notify.Notification, is ...int) *notify.Notification {
	for _, i := range is {
		n.Alerts[i].New = true
	}
	return n
}

// mixed is a known alert of Disk full and a later, new one of API errors.
func mixed() *notify.Notification {
	return newAt(titled("firing", map[string]string{}, "Disk full", "API errors"), 1)
}

// TestTitleNewAlert (#783): when a rule joins a group that already fires, every kind's title names it,
// PagerDuty's summary too, and says that it is new.
func TestTitleNewAlert(t *testing.T) {
	for _, k := range titleKinds(t) {
		_, body := bodyOf(t, k, mixed(), redact.Default(), false)
		if got, want := k.title(t, body), k.titleOf("● Firing (2): API errors (new) + 1 more · SEV3"); got != want {
			t.Errorf("%s: title %q, want %q", k.kind, got, want)
		}
	}
}

// TestNewAlertFirst (#783): of twelve alerts the last two are new: the push opens the first of them;
// Slack, Teams, email and PagerDuty list both before the others, marked, though a list shows ten; the
// webhook keeps its order and marks both.
func TestNewAlertFirst(t *testing.T) {
	want := []string{"Rule K", "Rule L", "Rule A", "Rule B", "Rule C", "Rule D", "Rule E", "Rule F", "Rule G", "Rule H"}
	for _, k := range titleKinds(t) {
		out, body := bodyOf(t, k, newAt(numbered(12), 10, 11), redact.Default(), false)
		if want := k.titleOf("● Firing (12): Rule K (new) + 11 more · SEV3"); out.Title != want {
			t.Errorf("%s: title %q, want %q", k.kind, out.Title, want)
		}
		if k.kind == "webhook" {
			var b struct {
				Alerts []struct {
					Labels map[string]string
					New    bool
				}
			}
			if err := json.Unmarshal(body, &b); err != nil {
				t.Fatal(err)
			}
			for i, a := range b.Alerts {
				if name := fmt.Sprintf("Rule %c", 'A'+i); a.Labels["alertname"] != name || a.New != (i >= 10) {
					t.Errorf("webhook alert %d is %q, new %v; want %q, %v", i, a.Labels["alertname"], a.New, name, i >= 10)
				}
			}
			if n := strings.Count(string(body), `"new":`); n != 2 {
				t.Errorf("%d members new in the webhook's body, want 2", n)
			}
			continue
		}
		var got []string
		marks := 0
		for _, l := range strings.Split(strings.ReplaceAll(out.Text, "*", ""), "\n") {
			line, isNew := strings.CutPrefix(l, "New · ")
			name, ok := strings.CutPrefix(line, "● Firing ")
			if !ok {
				continue
			}
			got = append(got, name)
			if isNew {
				marks++
				if len(got) > 2 {
					t.Errorf("%s: line %d is marked: %q", k.kind, len(got), l)
				}
			}
		}
		if !slices.Equal(got, want) || marks != 2 {
			t.Errorf("%s: lists %q with %d marks, want %q with 2", k.kind, got, marks, want)
		}
		links := []string{"Rule: Rule K", "Chart: Rule K", "Rule: Rule L", "Chart: Rule L", "Rule: Rule A", "Chart: Rule A"}
		switch k.kind {
		case "push":
			if !strings.Contains(out.Push, titleBase+"/a/r11/") {
				t.Errorf("push %q does not open the new alert", out.Push)
			}
		case "slack":
			if n := strings.Count(out.Text, "*New* · ● Firing *Rule "); n != 2 {
				t.Errorf("slack: %d bold marks, want 2: %s", n, out.Text)
			}
		case "email":
			if n := strings.Count(out.HTML, `">New · ● Firing</td>`); n != 2 || strings.Index(out.HTML, "Rule K") > strings.Index(out.HTML, "Rule A") {
				t.Errorf("email: %d marks in the table, want 2, the new ones first: %s", n, out.HTML)
			}
		case "pagerduty":
			for i, want := range links {
				if got := jsonAt("links", i, "text")(t, body); got != want {
					t.Errorf("pagerduty link %d %q, want %q", i, got, want)
				}
			}
		case "teams":
			for i, want := range links[:4] {
				if got := jsonAt("attachments", 0, "content", "actions", i, "title")(t, body); got != want {
					t.Errorf("teams button %d %q, want %q", i, got, want)
				}
			}
		}
	}
}

// TestNewTitleCases (#783, §4.2): when the title says (new), whom it names, which lines have the mark
// and which alert a push opens.
func TestNewTitleCases(t *testing.T) {
	long := strings.Repeat("é", 600)
	held := mixed()
	rule := uuid.New()
	held.Alerts[0].HeldRuleID, held.Alerts[0].RuleID = &rule, uuid.UUID{}
	for _, c := range []struct {
		name  string
		n     *notify.Notification
		title string
		marks int
		opens string // the fingerprint of the alert the push opens
	}{
		{"all new", newAt(titled("firing", map[string]string{}, "Disk full", "API errors"), 0, 1), "● Firing (2): Disk full + 1 more · SEV3", 0, "1"},
		{"none new", titled("firing", map[string]string{}, "Disk full", "API errors"), "● Firing (2): Disk full + 1 more · SEV3", 0, "1"},
		{"a new instance of a known rule", newAt(titled("firing", map[string]string{}, "Disk full", "Disk full"), 1), "● Firing (2): Disk full · SEV3", 1, "2"},
		{"a group by alertname", newAt(titled("firing", map[string]string{"alertname": "Disk full"}, "Disk full", "Disk full"), 1),
			"● Firing (2): Disk full · SEV3", 1, "2"},
		{"a renamed rule in a group by alertname", newAt(titled("firing", map[string]string{"alertname": "Disk full"}, "Disk full", "Volume full"), 1),
			"● Firing (2): Disk full · SEV3", 1, "2"},
		{"two new of three", newAt(titled("firing", map[string]string{}, "Disk full", "API errors", "Pod restarts"), 1, 2),
			"● Firing (3): API errors (new) + 2 more · SEV3", 2, "2"},
		{"a held one and a new one", held, "● Firing (2): API errors (new) + 1 more · SEV3", 1, "2"},
		{"a new one beside a resolved one", newAt(titled("firing", map[string]string{}, "-Disk full", "API errors"), 1),
			"● Firing (1): API errors · SEV3", 0, "2"},
		{"a new one without a name", newAt(titled("firing", map[string]string{}, "Disk full", ""), 1), "● Firing (2): Disk full · SEV3", 1, "1"},
		{"a long name", newAt(titled("firing", map[string]string{}, "Disk full", long), 1),
			"● Firing (2): " + strings.Repeat("é", 199) + "… (new) + 1 more · SEV3", 1, "2"},
	} {
		for _, k := range titleKinds(t) {
			out, _ := bodyOf(t, k, c.n, redact.Default(), false)
			if out.Title != k.titleOf(c.title) || utf8.RuneCountInString(out.Title) > 250 {
				t.Errorf("%s, %s: title %q, want %q", c.name, k.kind, out.Title, k.titleOf(c.title))
			}
			if got := strings.Count(strings.ReplaceAll(out.Text, "*", ""), "New · "); got != c.marks {
				t.Errorf("%s, %s: %d lines are marked, want %d: %s", c.name, k.kind, got, c.marks, out.Text)
			}
			if k.kind == "push" && !strings.Contains(out.Push, fmt.Sprintf("/a/r/%016s/", c.opens)) {
				t.Errorf("%s: push %q, want a link to alert %s", c.name, out.Push, c.opens)
			}
		}
	}
}

// TestNewNameRedacted (#783, T16-019): the name is masked first, then marked.
func TestNewNameRedacted(t *testing.T) {
	doc := redact.DefaultDoc()
	doc.ProtectedKeys = []string{"alertname"}
	p, err := redact.Compile(doc)
	if err != nil {
		t.Fatal(err)
	}
	masked, err := p.Apply("alertname", "Payouts")
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range titleKinds(t) {
		_, body := bodyOf(t, k, newAt(titled("firing", map[string]string{}, "Payroll", "Payouts"), 1), p, false)
		if got, want := k.title(t, body), k.titleOf("● Firing (2): "+masked+" (new) + 1 more · SEV3"); got != want {
			t.Errorf("%s: title %q, want %q", k.kind, got, want)
		}
		if strings.Contains(string(body), "Payouts") {
			t.Errorf("%s: a protected name is in the body: %s", k.kind, body)
		}
	}
}
