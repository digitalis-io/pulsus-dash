package notify_test

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/slack"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
)

var digestFrom = time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)

// member is a notification of one firing alert of rule r with the given title and text.
func member(i int, title, text string) notify.MemberRender {
	n := notify.Notification{V: 1, GroupKey: fmt.Sprintf("g%d", i), Status: "firing", RouteID: "default", Reason: "first",
		RoutePath: []string{"default"}, GroupLabels: map[string]string{}, CommonLabels: map[string]string{}, CommonAnnotations: map[string]string{},
		Alerts: []notify.Alert{{Status: "firing", Labels: map[string]string{"alertname": "A", "i": fmt.Sprint(i)}, Annotations: map[string]string{},
			StartsAt: digestFrom, Fingerprint: fmt.Sprintf("%016x", i), RuleID: uuid.New()}}}
	return notify.MemberRender{N: n, Title: title, Text: text}
}

func digestOf(ms []notify.MemberRender) *model.Digest {
	d := &model.Digest{Cause: "rate_limit", From: digestFrom, To: digestFrom.Add(30 * time.Second)}
	for i, m := range ms {
		d.Members = append(d.Members, m.N)
		d.Keys = append(d.Keys, fmt.Sprintf("%064x", i+1))
	}
	return d
}

var hookSettings = json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000a1"}}`)

// TestPackDigest (T16-015, lossless): 100 webhook members of 8 192-byte texts pack 31 to a send
// (the 256 KiB message limit), each intact and numbered, within 8 notifier renders.
func TestPackDigest(t *testing.T) {
	text := strings.Repeat("x", 8192)
	var ms []notify.MemberRender
	for i := range 100 {
		ms = append(ms, member(i+1, fmt.Sprintf("Member %d", i+1), text))
	}
	p, body, single, renders, err := notify.PackDigest(webhook.New(webhook.Options{}), hookSettings, digestOf(ms), ms)
	if err != nil {
		t.Fatal(err)
	}
	if p != 31 || single || renders > 8 {
		t.Fatalf("p %d single %v renders %d, want 31, false, at most 8", p, single, renders)
	}
	var b struct {
		Title, Message  string
		Alerts          []any
		TruncatedAlerts int
	}
	if err := json.Unmarshal(body, &b); err != nil {
		t.Fatal(err)
	}
	if b.Title != "Digest: 31 notifications" || len(b.Alerts) != 31 || b.TruncatedAlerts != 0 {
		t.Errorf("title %q alerts %d truncated %d, want Digest: 31 notifications, 31, 0", b.Title, len(b.Alerts), b.TruncatedAlerts)
	}
	for i := 1; i <= 31; i++ {
		if !strings.Contains(b.Message, fmt.Sprintf("[%d/31] Member %d\n%s", i, i, text)) {
			t.Errorf("member %d is not intact in the message", i)
		}
	}
	if len(b.Message) > 256<<10 {
		t.Errorf("message %d bytes, over 256 KiB", len(b.Message))
	}
}

// TestPackSlackCut: three Slack members of four 2 999-rune lines pack two to a send (ten
// sections); a lone member of twelve such lines only fits cut, so it is sent alone as its single
// send would be.
func TestPackSlackCut(t *testing.T) {
	line := strings.Repeat("a", 2999)
	four := strings.Join([]string{line, line, line, line}, "\n")
	var ms []notify.MemberRender
	for i := range 3 {
		ms = append(ms, member(i+1, fmt.Sprintf("M%d", i+1), four))
	}
	sl := slack.New(slack.Options{})
	p, _, single, _, err := notify.PackDigest(sl, hookSettings, digestOf(ms), ms)
	if err != nil {
		t.Fatal(err)
	}
	if p != 2 || single {
		t.Fatalf("p %d single %v, want 2 and false", p, single)
	}
	twelve := strings.Repeat(line+"\n", 11) + line
	big := []notify.MemberRender{member(1, "Big", twelve), member(2, "M2", "small")}
	p, body, single, _, err := notify.PackDigest(sl, hookSettings, digestOf(big), big)
	if err != nil {
		t.Fatal(err)
	}
	if p != 1 || !single {
		t.Fatalf("p %d single %v, want 1 and true", p, single)
	}
	var b struct {
		Text        string
		Attachments []struct{ Blocks []any }
	}
	if err := json.Unmarshal(body, &b); err != nil {
		t.Fatal(err)
	}
	if b.Text != "Big" || len(b.Attachments) != 1 || len(b.Attachments[0].Blocks) > 10 {
		t.Errorf("single send text %q, %d sections, want Big and at most 10", b.Text, len(b.Attachments[0].Blocks))
	}
}

// TestComposeDigest (format): the composed title, text and HTML of a two-member digest equal the
// goldens; Slack escapes &, < and > in the member headings.
func TestComposeDigest(t *testing.T) {
	ms := []notify.MemberRender{member(1, "a<b", "Text A"), member(2, "Title B", "Text B")}
	ms[0].HTML, ms[1].HTML = "<p>A</p>", "<p>B</p>"
	d := digestOf(ms)
	for _, kind := range []string{webhook.Kind, slack.Kind, email.Kind} {
		title, text, html := notify.ComposeDigest(kind, d, ms)
		got := strings.TrimRight(title+"\n---\n"+text+"\n---\n"+html, "\n") + "\n"
		path := filepath.Join("testdata", "digest", kind+".golden")
		want, err := os.ReadFile(path) //nolint:gosec // the test's own golden
		if err != nil {
			t.Fatal(err)
		}
		if got != string(want) {
			t.Errorf("%s composition:\n%s\nwant:\n%s", kind, got, want)
		}
	}
	if _, text, _ := notify.ComposeDigest(slack.Kind, d, ms); !strings.Contains(text, "*[1/2] a&lt;b*") {
		t.Errorf("slack heading not escaped: %q", text)
	}
	d.Cause = "schedule"
	if _, text, _ := notify.ComposeDigest(webhook.Kind, d, ms[:1]); !strings.HasPrefix(text,
		"1 notification collected for this digest, 2026-12-08 12:00:00 to 2026-12-08 12:00:30 UTC.") {
		t.Errorf("schedule intro: %q", text)
	}
}
