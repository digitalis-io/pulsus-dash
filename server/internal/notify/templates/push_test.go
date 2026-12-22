package templates

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/pushlink"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// sampleLink is the sample's firing alert's compact link, rendered at SampleAt (#630 §3.1).
const sampleLink = "https://dash.example.test/a/checkout-errors/00000000000000a1/hjamc.hjap9"

// wantCut is a part cut to n runes: its first ⌈(n−1)/2⌉ runes, "…", its last ⌊(n−1)/2⌋ runes.
func wantCut(s string, n int) string {
	r := []rune(s)
	if n >= len(r) {
		return s
	}
	head, tail := n/2, (n-1)/2
	return string(r[:head]) + "…" + string(r[len(r)-tail:])
}

// longestLink is the longest compact link a 40-rune base allows: uid 40 runes, the window at the
// codec's end (114 runes).
func longestLink(base string) string {
	return base + "/a/" + strings.Repeat("u", 40) + "/" + strings.Repeat("f", 16) + "/zzzzzz.zzzzzz"
}

// TestComposePushLongest (ALR-065, #630 issue test 1): the longest link, every part long and a
// test send is exactly 178 runes, each part at its minimum, the link intact.
func TestComposePushLongest(t *testing.T) {
	link := longestLink("https://" + strings.Repeat("x", 32))
	if n := utf8.RuneCountInString(link); n != 114 {
		t.Fatalf("link %d runes, want 114", n)
	}
	rca := RCA{Impact: strings.Repeat("I", 60), Origin: strings.Repeat("O", 60), Change: strings.Repeat("C", 60), Sentence: strings.Repeat("S", 60)}
	c, err := ComposePush(pushlink.PushLimit-pushlink.TestReserve, strings.Repeat("T", 200), rca, link)
	if err != nil {
		t.Fatal(err)
	}
	push, err := Finish(c, pushlink.PushLimit, false, true, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	want := "[TEST] TTTT…TTT · IIII…III · ⊕ OOOO…OOO · Δ CCCC…CCC · SSSS…SSS " + link
	if push != want {
		t.Errorf("push\n got %q\nwant %q", push, want)
	}
	if n := utf8.RuneCountInString(push); n != pushlink.PushLimit {
		t.Errorf("push %d runes, want %d", n, pushlink.PushLimit)
	}
}

// TestComposePushBound (#630 review r1 #3): one rune of base past MaxBase leaves no room for the
// minimum parts of a test send.
func TestComposePushBound(t *testing.T) {
	rca := RCA{Impact: strings.Repeat("I", 60), Origin: strings.Repeat("O", 60), Change: strings.Repeat("C", 60), Sentence: strings.Repeat("S", 60)}
	title := strings.Repeat("T", 200)
	limit := pushlink.PushLimit - pushlink.TestReserve
	if _, err := ComposePush(limit, title, rca, longestLink("https://"+strings.Repeat("x", 33))); !errors.Is(err, model.ErrPushLink) {
		t.Errorf("a 41-rune base: %v, want ErrPushLink", err)
	}
	if _, err := ComposePush(limit, title, rca, longestLink("https://"+strings.Repeat("x", 32))); err != nil {
		t.Errorf("a 40-rune base: %v", err)
	}
	if _, err := ComposePush(limit, title, rca, ""); !errors.Is(err, model.ErrPushLink) {
		t.Errorf("an empty link: %v, want ErrPushLink", err)
	}
}

// TestComposePushOrder (ALR-065 priority): spare runes go to origin, then change, then impact,
// sentence and title; a cut keeps the head and the tail.
func TestComposePushOrder(t *testing.T) {
	link := "https://l.test/" + strings.Repeat("k", 25)
	if utf8.RuneCountInString(link) != 40 {
		t.Fatal("link is not 40 runes")
	}
	rca := RCA{Impact: strings.Repeat("I", 20), Origin: strings.Repeat("O", 20), Change: strings.Repeat("C", 20), Sentence: strings.Repeat("S", 20)}
	got, err := ComposePush(115, strings.Repeat("T", 30), rca, link)
	if err != nil {
		t.Fatal(err)
	}
	want := "TTTT…TTT · IIII…III · ⊕ " + strings.Repeat("O", 20) + " · Δ CCCCCCC…CCCCCC · SSSS…SSS " + link
	if got != want {
		t.Errorf("push\n got %q\nwant %q", got, want)
	}
	if n := utf8.RuneCountInString(got); n != 115 {
		t.Errorf("push %d runes, want 115", n)
	}
}

// TestComposePushNoRCA (T16-027): without the card the title takes every rune the link leaves.
func TestComposePushNoRCA(t *testing.T) {
	title := strings.Repeat("ab", 100)
	got, err := ComposePush(pushlink.PushLimit, title, RCA{}, sampleLink)
	if err != nil {
		t.Fatal(err)
	}
	if want := wantCut(title, 105) + " " + sampleLink; got != want {
		t.Errorf("push\n got %q\nwant %q", got, want)
	}
	if n := utf8.RuneCountInString(got); n != pushlink.PushLimit {
		t.Errorf("push %d runes, want %d", n, pushlink.PushLimit)
	}
}

// TestComposePushShape (ALR-065, #630 review r1 #6): absent parts take no separator, line breaks
// and tabs become spaces, short parts are never cut.
func TestComposePushShape(t *testing.T) {
	link := "https://l.test/x"
	got, err := ComposePush(178, "", RCA{Impact: "impact", Origin: "o"}, link)
	if err != nil || got != "impact · ⊕ o "+link {
		t.Errorf("(a) empty title: %q %v", got, err)
	}
	got, err = ComposePush(178, "a\nb", RCA{Impact: " i\tj\r\n", Change: "c\rd", Sentence: "s\tt"}, link)
	if err != nil || got != "a b · i j · Δ c d · s t "+link {
		t.Errorf("(b) control characters: %q %v", got, err)
	}
	got, err = ComposePush(178, "", RCA{Sentence: "s"}, link)
	if err != nil || got != "s "+link {
		t.Errorf("(c) only the sentence: %q %v", got, err)
	}
	got, err = ComposePush(178, "title", RCA{Impact: "impact", Origin: "origin", Change: "change", Sentence: "sentence"}, link)
	if err != nil || got != "title · impact · ⊕ origin · Δ change · sentence "+link || strings.Contains(got, "…") {
		t.Errorf("(d) short parts: %q %v", got, err)
	}
}

// TestPushLinkChoice (T16-027, #630 review r1 #2, r4 #1): the first firing alert's link, else
// the first alert's; the rules page only for a test send and a meta notification; every other
// way the link cannot be built is ErrPushLink.
func TestPushLinkChoice(t *testing.T) {
	const base = SampleURL
	at := SampleAt.Add(20 * time.Second)
	firing := func(fp string) model.Alert {
		a := Sample().Alerts[0]
		a.Fingerprint = fp
		return a
	}
	end := SampleAt.Add(-10*time.Minute + 5*time.Second) // 00:20:05Z
	resolved := Sample().Alerts[2]
	resolved.EndsAt = &end

	// (a) the firing alert after a resolved one; to = ceil(At + 15 min) = 00:46.
	n := Sample()
	n.Alerts = []model.Alert{resolved, firing("00000000000000a1")}
	got, err := pushLinkFor(base, n, 2, at, false)
	if err != nil || got != base+"/a/checkout-errors/00000000000000a1/hjamc.hjapa" {
		t.Errorf("(a) %q %v", got, err)
	}
	// (b) all resolved: the first; to = ceil(EndsAt + 15 min) = 00:36.
	n.Alerts = []model.Alert{resolved, resolved}
	got, err = pushLinkFor(base, n, 2, at, false)
	if err != nil || got != base+"/a/checkout-errors/00000000000000c3/hjamc.hjap0" {
		t.Errorf("(b) %q %v", got, err)
	}
	// Only the first k alerts count.
	n.Alerts = []model.Alert{resolved, firing("00000000000000a1")}
	if got, err = pushLinkFor(base, n, 1, at, false); err != nil || !strings.Contains(got, "/00000000000000c3/") {
		t.Errorf("k = 1: %q %v", got, err)
	}
	// (c) a meta notification.
	meta := &model.Notification{V: 1, GroupKey: model.MetaGroupKey, Status: "firing",
		Alerts: []model.Alert{{Status: "firing", Labels: map[string]string{"alertname": "PipelineStalled"}, StartsAt: SampleAt, Fingerprint: "0000000000000001"}}}
	if got, err = pushLinkFor(base, meta, 1, at, false); err != nil || got != base+"/alerts/rules" {
		t.Errorf("(c) meta: %q %v", got, err)
	}
	// (c2) a test send (the payload of notify.TestNotification).
	test := &model.Notification{V: 1, GroupKey: "test:payments", Status: "firing", RouteID: "test", Reason: "test",
		Alerts: []model.Alert{{Status: "firing", Labels: map[string]string{"alertname": "TEST", "contact_point": "payments"}, StartsAt: SampleAt,
			Fingerprint: strings.Repeat("0", 16)}}}
	if got, err = pushLinkFor(base, test, 1, at, true); err != nil || got != base+"/alerts/rules" {
		t.Errorf("(c2) test: %q %v", got, err)
	}
	refused := map[string]func() (string, error){
		"(d) bad uid": func() (string, error) {
			n := Sample()
			n.Alerts[0].Labels["pulsus_rule_uid"] = "Bad_UID"
			return pushLinkFor(base, n, 3, at, false)
		},
		"(e) no rule uid": func() (string, error) {
			n := Sample()
			for i := range n.Alerts {
				delete(n.Alerts[i].Labels, "pulsus_rule_uid")
			}
			return pushLinkFor(base, n, 3, at, false)
		},
		"(e2) test payload, not a test job": func() (string, error) { return pushLinkFor(base, test, 1, at, false) },
		"(f) bad fingerprint": func() (string, error) {
			n := Sample()
			n.Alerts = n.Alerts[:1]
			n.Alerts[0].Fingerprint = "XYZ"
			return pushLinkFor(base, n, 3, at, false)
		},
		"(g) zero At":      func() (string, error) { return pushLinkFor(base, Sample(), 3, time.Time{}, false) },
		"(h) no alerts":    func() (string, error) { n := Sample(); n.Alerts = nil; return pushLinkFor(base, n, 0, at, false) },
		"(h) k = 0":        func() (string, error) { return pushLinkFor(base, Sample(), 0, at, false) },
		"nil notification": func() (string, error) { return pushLinkFor(base, nil, 0, at, false) },
	}
	for name, f := range refused {
		got, err := f()
		if !errors.Is(err, model.ErrPushLink) || got != "" {
			t.Errorf("%s: %q %v, want ErrPushLink and no link", name, got, err)
		}
	}
}

// renderPushOf renders Sample() as the worker would with PushBase and At, with impact as the RCA
// card's impact, under p.
func renderPushOf(t *testing.T, p redact.Policy, rca RCA, test bool) (model.RenderOutput, error) {
	t.Helper()
	d, err := buildData(Sample(), "Payments on-call", SampleURL, test, p)
	if err != nil {
		t.Fatal(err)
	}
	d.RCA = rca
	in := model.RenderInput{Kind: "webhook", N: Sample(), Receiver: "Payments on-call", ExternalURL: SampleURL, Test: test,
		PushBase: SampleURL, At: SampleAt}
	return New().renderData(context.Background(), in, d, p)
}

func policyMatching(t *testing.T, pattern string) redact.Policy {
	t.Helper()
	doc := redact.DefaultDoc()
	doc.Rules = []redact.Rule{{Name: "x", Match: "value", Pattern: pattern}}
	p, err := redact.Compile(doc)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// TestPushRedaction (T16-019, ALR-067, #630 review r1 #4): the parts are policy results; the link
// passes the policy unchanged or the render fails, never altered nor replaced.
func TestPushRedaction(t *testing.T) {
	// (a) the floor masks the e-mail address in the impact; the test marker and the link stay (a
	// test job links the rules page, §3.2; a notification its compact link).
	for test, link := range map[bool]string{true: SampleURL + pushlink.RulesPage, false: sampleLink} {
		out, err := renderPushOf(t, redact.Default(), RCA{Impact: "owner oncall@example.test failing"}, test)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(out.Push, "@example.test") || !strings.Contains(out.Push, "owner [redacted-") ||
			utf8.RuneCountInString(out.Push) > pushlink.PushLimit || strings.HasPrefix(out.Push, TestPrefix) != test ||
			!strings.HasSuffix(out.Push, " "+link) {
			t.Errorf("(a) test %v: push %q", test, out.Push)
		}
	}
	// (b), (c) a policy over the link's rule uid or host.
	for _, pat := range []string{"checkout-errors", `dash\.example\.test`} {
		out, err := renderPushOf(t, policyMatching(t, pat), rcaCard, false)
		if !errors.Is(err, model.ErrPushLinkRedacted) || out.Push != "" || strings.Contains(out.Push, "/alerts/rules") {
			t.Errorf("policy %q: %q %v, want ErrPushLinkRedacted", pat, out.Push, err)
		}
	}
	// (d) a match across a separator: the render fails, or the link is kept unchanged.
	out, err := renderPushOf(t, policyMatching(t, ` · ⊕`), rcaCard, false)
	switch {
	case errors.Is(err, model.ErrPushLinkRedacted):
	case err != nil:
		t.Errorf("(d) %v", err)
	case !strings.HasSuffix(out.Push, " "+sampleLink) || strings.Contains(out.Push, " · ⊕") ||
		utf8.RuneCountInString(out.Push) > pushlink.PushLimit:
		t.Errorf("(d) push %q", out.Push)
	}
	// No PushBase renders no push.
	d, _ := buildData(Sample(), "r", SampleURL, false, redact.Default())
	if out, err := New().renderData(context.Background(), model.RenderInput{Kind: "webhook", N: Sample()}, d, redact.Default()); err != nil || out.Push != "" {
		t.Errorf("no PushBase: %q %v", out.Push, err)
	}
	// A zero At with a PushBase fails.
	if _, err := New().renderData(context.Background(), model.RenderInput{Kind: "webhook", N: Sample(), PushBase: SampleURL}, d, redact.Default()); !errors.Is(err, model.ErrPushLink) {
		t.Errorf("zero At: %v, want ErrPushLink", err)
	}
}

// TestPushWithLibraryTitle (T16-027, #630 A, #628): the push composes from the title slot's
// output when the title calls a library template, within 178 runes, ending with the link.
func TestPushWithLibraryTitle(t *testing.T) {
	e := New()
	lib, err := e.Compile([]model.NamedTemplate{{Name: "t", Body: strings.Repeat("a", 300), Version: 1}})
	if err != nil {
		t.Fatal(err)
	}
	d, err := buildData(Sample(), "Payments on-call", SampleURL, false, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	in := model.RenderInput{Kind: "webhook", N: Sample(), Receiver: "Payments on-call", ExternalURL: SampleURL, PushBase: SampleURL, At: SampleAt,
		Overrides: model.TemplateOverrides{Title: ptr(`{{ template "t" . }}`)}, Library: lib}
	out, err := e.renderData(context.Background(), in, d, redact.Default())
	if err != nil || out.Fallback != "" {
		t.Fatalf("render: %v fallback %q", err, out.Fallback)
	}
	if n := utf8.RuneCountInString(out.Push); n > pushlink.PushLimit || !strings.HasSuffix(out.Push, " "+sampleLink) || !strings.HasPrefix(out.Push, "aaa") {
		t.Errorf("push %q (%d runes)", out.Push, n)
	}
}
