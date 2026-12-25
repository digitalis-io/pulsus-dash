package notify_test

import (
	"bytes"
	"encoding/json"
	"flag"
	"html"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/dispatch"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/watchdog"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/push"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// messageLinks is wire/fixtures/alert-message-links/links.json (#795): the links of every kind's
// rendered messages. internal/gateway follows the push's through its route, and the client's
// src/app/alertLinks.test.tsx follows every one to a page.
const messageLinks = "../../../wire/fixtures/alert-message-links/links.json"

var updateLinks = flag.Bool("update-links", false, "rewrite wire/fixtures/alert-message-links/links.json")

// linkRow is one rendered message and the links it carries, as paths of the public URL, in order and
// once each.
type linkRow struct {
	Kind    string   `json:"kind"`
	Message string   `json:"message"`
	Links   []string `json:"links"`
}

var linkPattern = regexp.MustCompile(regexp.QuoteMeta(titleBase) + `([^\s"'<>|]*)`)

// textsOf is every text of a kind's stored body that a receiver shows or follows.
func textsOf(t *testing.T, kind string, body []byte) []string {
	t.Helper()
	switch kind {
	case "email":
		v, err := email.View(body)
		if err != nil {
			t.Fatal(err)
		}
		return []string{v.Text, v.HTML}
	case "push":
		e, err := push.DecodeEnvelope(body)
		if err != nil {
			t.Fatal(err)
		}
		return []string{e.Body, e.URL}
	}
	var v any
	if err := json.Unmarshal(body, &v); err != nil {
		t.Fatal(err)
	}
	var out []string
	var walk func(any)
	walk = func(v any) {
		switch x := v.(type) {
		case string:
			out = append(out, x)
		case []any:
			for _, e := range x {
				walk(e)
			}
		case map[string]any:
			keys := make([]string, 0, len(x))
			for k := range x {
				keys = append(keys, k)
			}
			slices.Sort(keys)
			for _, k := range keys {
				walk(x[k])
			}
		}
	}
	walk(v)
	return out
}

func linksOf(t *testing.T, kind string, body []byte) []string {
	t.Helper()
	out := []string{}
	for _, s := range textsOf(t, kind, body) {
		for _, m := range linkPattern.FindAllStringSubmatch(html.UnescapeString(s), -1) {
			if !slices.Contains(out, m[1]) {
				out = append(out, m[1])
			}
		}
	}
	return out
}

// digestBody is the body of a digest of ns, each member's texts rendered as the worker does.
func digestBody(t *testing.T, k titleKind, ns ...notify.Notification) []byte {
	t.Helper()
	ms := make([]notify.MemberRender, 0, len(ns))
	for i := range ns {
		out, _ := bodyOf(t, k, &ns[i], redact.Default(), false)
		ms = append(ms, notify.MemberRender{N: ns[i], Title: out.Title, Text: out.Text, HTML: out.HTML})
	}
	p, body, _, _, err := notify.PackDigest(k.nt, json.RawMessage(k.settings), digestOf(ms), ms)
	if err != nil || p != len(ms) {
		t.Fatalf("%s: a digest of %d of %d members: %v", k.kind, p, len(ms), err)
	}
	return body
}

// TestAlertMessageLinks (#795): the links of the message every kind really sends (the dispatcher's
// and the watchdog's payloads through the worker's render, with an override and as a digest too) are those of links.json, which the
// client's test follows to the app's pages.
func TestAlertMessageLinks(t *testing.T) {
	start := titleAt.Add(-2 * time.Hour)
	firing := dispatch.PreviewNotification(dispatch.PreviewAlert{RuleID: uuid.MustParse("01940000-0000-7000-8000-00000000c0de"),
		RuleUID: "checkout-errors", Title: "Checkout error rate", Severity: "critical",
		Series: map[string]string{"service": "checkout"}, Labels: map[string]string{"service": "checkout"}, Start: start}, nil, titleBase)
	resolved := firing
	resolved.Status = "resolved"
	resolved.Alerts = slices.Clone(firing.Alerts)
	end := start.Add(30 * time.Minute)
	resolved.Alerts[0].Status, resolved.Alerts[0].EndsAt = "resolved", &end
	meta := watchdog.BuildNotification(watchdog.LanePlan{Send: true, Reason: "first", Status: "firing", Members: []watchdog.Member{
		{Key: watchdog.Key{Kind: core.PipelineRuleNotEvaluating, Subject: "checkout-errors"}, Status: "firing", Since: start,
			Detail: map[string]string{"ruleUid": "checkout-errors"}}}}, []byte("thread"), "dash.example.test")
	// An override that builds its links itself: a rule link with its own times, and the rule list.
	text := "{{ range .Alerts }}{{ .GeneratorURL }}?from={{ .StartsAt.UnixMilli }}&to=now {{ end }}{{ .ExternalURL }}/alerts/rules"
	test := notify.TestNotification("cp", "On call", titleAt)

	var rows []linkRow
	for _, k := range titleKinds(t) {
		for _, m := range []struct {
			name string
			n    notify.Notification
		}{{"firing", firing}, {"resolved", resolved}, {"test", test}, {"watchdog", meta}} {
			_, body := bodyOf(t, k, &m.n, redact.Default(), m.name == "test")
			rows = append(rows, linkRow{Kind: k.kind, Message: m.name, Links: linksOf(t, k.kind, body)})
		}
		if k.kind != "push" { // composed, without the text
			_, body := bodyOf(t, k, &firing, redact.Default(), false, model.TemplateOverrides{Text: &text})
			rows = append(rows, linkRow{Kind: k.kind, Message: "override", Links: linksOf(t, k.kind, body)})
		}
		// PagerDuty, incident.io, Jira and push send a digest's members one by one: the rows above.
		if k.kind != "pagerduty" && k.kind != "incidentio" && k.kind != "jira" && k.kind != "push" {
			rows = append(rows, linkRow{Kind: k.kind, Message: "digest", Links: linksOf(t, k.kind, digestBody(t, k, firing, resolved))})
		}
	}
	var got bytes.Buffer
	enc := json.NewEncoder(&got)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(map[string]any{"base": titleBase, "rule": map[string]string{"uid": "checkout-errors", "title": "Checkout error rate"},
		"messages": rows}); err != nil {
		t.Fatal(err)
	}
	if *updateLinks {
		if err := os.WriteFile(messageLinks, got.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(messageLinks)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got.Bytes(), want) {
		t.Errorf("the messages' links changed: the app must take the new ones and the old ones (client/src/app/alertLinks.ts), "+
			"then run with -update-links\n%s", got.String())
	}
	for _, r := range rows {
		if r.Message == "firing" && !slices.ContainsFunc(r.Links, func(l string) bool { return strings.Contains(l, "checkout-errors") }) {
			t.Errorf("%s: no link to the rule in a firing message: %v", r.Kind, r.Links)
		}
	}
}
