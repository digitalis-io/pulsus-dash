package templates

import (
	"context"
	"html"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// rcaCard is the RCA card of the RCA goldens.
var rcaCard = RCA{Sentence: "Checkout errors rose after deploy 4512 of payments-api.", Impact: "2.1% of checkouts failing in eu-west",
	Origin: "payments-api pod checkout-7f9", Change: "deploy 4512 (config: retry budget 0)", Confidence: "high", Evidence: []string{}}

// The sample's pushes (#630 §3.2): with the RCA card every part and the link in 178 runes; without
// it, the title and the link (117 runes).
const (
	pushRCA   = "● Fi…cal · 2.1%…est · ⊕ payments-api pod checkout-7f9 · Δ deploy 4512 (config: retry budget 0) · Chec…pi. " + sampleLink
	pushNoRCA = "● Firing (2): Checkout error rate · critical " + sampleLink
)

// renderKind renders Sample() for kind, with or without the card, and its SMS preview.
func renderKind(t *testing.T, e *Engine, kind string, rca bool) (model.RenderOutput, string) {
	t.Helper()
	p := redact.Default()
	d, err := buildData(Sample(), "Payments on-call", SampleURL, false, p)
	if err != nil {
		t.Fatal(err)
	}
	if rca {
		d.RCA = rcaCard
	}
	out, err := e.renderData(context.Background(), model.RenderInput{Kind: kind, N: Sample(), PushBase: SampleURL, At: SampleAt}, d, p)
	if err != nil {
		t.Fatal(err)
	}
	sms, _, err := e.exec(context.Background(), slot{def: "pulsus.text", mode: gotmpl.ModeText, limit: SMSLimit}, d, p)
	if err != nil {
		t.Fatal(err)
	}
	if sms, err = Finish(sms, SMSLimit, false, false, p); err != nil {
		t.Fatal(err)
	}
	return out, sms
}

// TestDefaultsGolden (golden:default-templates-rca, T16-027, ALR-065, ALR-005): the default
// title, text, Slack text, email HTML, SMS and push (#630) of the sample, with and without the RCA
// card.
func TestDefaultsGolden(t *testing.T) {
	e := New()
	link := "https://dash.example.test/alerting/rules/checkout-errors?fp=00000000000000a1&from=1767222000000&to=now"
	for _, kind := range []string{"webhook", "slack", "email"} {
		for _, rca := range []bool{false, true} {
			out, sms := renderKind(t, e, kind, rca)
			name := kind
			if rca {
				name += "-rca"
			}
			got := "-- title --\n" + out.Title + "\n-- text --\n" + out.Text + "\n-- html --\n" + out.HTML + "\n-- sms --\n" + sms + "\n-- push --\n" + out.Push + "\n"
			path := filepath.Join("testdata", "defaults", name+".golden")
			if *update {
				if err := os.WriteFile(path, []byte(got), 0o600); err != nil {
					t.Fatal(err)
				}
				continue
			}
			want, err := os.ReadFile(path) //nolint:gosec // the test's own golden
			if err != nil {
				t.Fatal(err)
			}
			if got != string(want) {
				t.Errorf("%s:\n got %s\nwant %s", name, got, want)
			}
			if out.Title != "● Firing (2): Checkout error rate · critical" {
				t.Errorf("%s: title %q (the count is .FiringCount)", name, out.Title)
			}
			if n := utf8.RuneCountInString(sms); n > SMSLimit {
				t.Errorf("%s: SMS %d runes", name, n)
			}
			for _, g := range []string{"● Firing", "⊘ NoData", "✓ Resolved"} {
				if !strings.Contains(out.Text, g) {
					t.Errorf("%s: text lacks %s", name, g)
				}
			}
			wantPush := pushNoRCA
			if rca {
				wantPush = pushRCA
			}
			if out.Push != wantPush || utf8.RuneCountInString(out.Push) != map[bool]int{false: 117, true: 178}[rca] {
				t.Errorf("%s: push\n got %q\nwant %q", name, out.Push, wantPush)
			}
			if !rca {
				continue
			}
			bodies := map[string]string{"text": out.Text}
			if kind == "email" {
				bodies["html"] = html.UnescapeString(out.HTML)
			}
			if kind == "slack" {
				bodies["text"] = strings.ReplaceAll(out.Text, "&amp;", "&")
			}
			for which, b := range bodies {
				for _, want := range []string{rcaCard.Sentence, rcaCard.Impact, "⊕ Origin", rcaCard.Origin, rcaCard.Change, link} {
					if !strings.Contains(b, want) {
						t.Errorf("%s %s lacks %q", name, which, want)
					}
				}
			}
		}
	}
}

// TestDefaultsBounded (T16-020): a notification of 1000 alerts with 4 KiB summaries shows ten
// alerts and the count of the rest.
func TestDefaultsBounded(t *testing.T) {
	n := Sample()
	base := n.Alerts[0]
	n.Alerts = nil
	for i := range 1000 {
		a := base
		a.Labels = map[string]string{"alertname": "Checkout error rate", "i": strconv.Itoa(i)}
		a.Annotations = map[string]string{"summary": strings.Repeat("s", 4<<10)}
		a.StartsAt = base.StartsAt.Add(time.Duration(i) * time.Second)
		a.Fingerprint = strconv.FormatInt(int64(i), 16)
		n.Alerts = append(n.Alerts, a)
	}
	out, err := New().Render(context.Background(), model.RenderInput{Kind: "webhook", N: n, Receiver: "r", ExternalURL: SampleURL}, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	if c := strings.Count(out.Text, "● Firing Checkout error rate"); c != 10 {
		t.Errorf("%d alert blocks, want 10", c)
	}
	if !strings.HasSuffix(out.Text, "… and 990 more\n") {
		t.Errorf("text does not end with the remainder: %q", out.Text[max(0, len(out.Text)-60):])
	}
}

// TestDefaultsLargeGroup (#573 review r1 #5): the defaults stop after the tenth alert, so a group
// far larger than the step budget allows to visit renders, with the remainder counted.
func TestDefaultsLargeGroup(t *testing.T) {
	n := Sample()
	base := n.Alerts[0]
	n.Alerts = nil
	for i := range 40000 {
		a := base
		a.Labels = map[string]string{"alertname": "x"}
		a.Annotations = map[string]string{}
		a.Fingerprint = strconv.FormatInt(int64(i), 16)
		n.Alerts = append(n.Alerts, a)
	}
	for _, kind := range []string{"webhook", "slack", "email"} {
		out, err := New().Render(context.Background(), model.RenderInput{Kind: kind, N: n, Receiver: "r"}, redact.Default())
		if err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		if !strings.Contains(out.Text+out.HTML, "… and 39990 more") {
			t.Errorf("%s: no remainder count", kind)
		}
	}
}

// TestTeamsDefaultText (#755, T16-027): the Teams text is the plain default without its link lines
// (the card has buttons), with and without the RCA card, and the preview renders the kind.
func TestTeamsDefaultText(t *testing.T) {
	e := New()
	for _, rca := range []bool{false, true} {
		plain, _ := renderKind(t, e, "webhook", rca)
		out, _ := renderKind(t, e, "teams", rca)
		var want []string
		for _, l := range strings.Split(plain.Text, "\n") {
			if !strings.HasPrefix(strings.TrimSpace(l), "https://") {
				want = append(want, l)
			}
		}
		if out.Text != strings.Join(want, "\n") || strings.Contains(out.Text, "https://") || out.Title != plain.Title {
			t.Errorf("rca %v:\n got %q\nwant %q", rca, out.Text, strings.Join(want, "\n"))
		}
	}
	res, err := e.Preview(context.Background(), "teams", model.TemplateOverrides{}, nil, redact.Default())
	if err != nil || !res.OK || strings.Contains(res.Outputs.Text, "https://") || !slices.Contains(PreviewKinds, "teams") {
		t.Errorf("preview: %+v, %v", res, err)
	}
}
