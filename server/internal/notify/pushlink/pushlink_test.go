package pushlink

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// The sample notification's first alert (templates.Sample): rule checkout-errors, fingerprint
// 00000000000000a1, firing from 2026-01-01T00:00Z; rendered at templates.SampleAt (00:30Z).
const (
	sampleUID = "checkout-errors"
	sampleFP  = "00000000000000a1"
)

var (
	sampleStart = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	sampleAt    = time.Date(2026, 1, 1, 0, 30, 0, 0, time.UTC)
)

// TestPushLinkCodec (T16-027, #630 §3.1): the sample alert's link, firing at SampleAt and resolved
// at 00:30Z, is the same fixed window; Parse round-trips Path; Location carries the window in ms.
func TestPushLinkCodec(t *testing.T) {
	end := sampleAt
	for name, ends := range map[string]*time.Time{"firing": nil, "resolved": &end} {
		l, ok := ForAlert(sampleUID, sampleFP, sampleStart, ends, sampleAt)
		if !ok {
			t.Fatalf("%s: ForAlert refused the sample alert", name)
		}
		if l.From != 29453700 || l.To != 29453805 {
			t.Errorf("%s: window %d.%d, want 29453700.29453805", name, l.From, l.To)
		}
		p := l.Path()
		if p != "/a/checkout-errors/00000000000000a1/hjamc.hjap9" {
			t.Errorf("%s: Path %q", name, p)
		}
		if !strings.HasSuffix(p, "/00000000000000a1/hjamc.hjap9") {
			t.Errorf("%s: Path %q lacks the fixed window", name, p)
		}
		parts := strings.Split(strings.TrimPrefix(p, "/a/"), "/")
		if len(parts) != 3 {
			t.Fatalf("%s: Path %q has %d segments", name, p, len(parts))
		}
		back, ok := Parse(parts[0], parts[1], parts[2])
		if !ok || back != l {
			t.Errorf("%s: Parse(Path()) = %+v %v, want %+v", name, back, ok, l)
		}
		loc := l.Location()
		want := "../../../alerting/rules/checkout-errors?fp=00000000000000a1&from=1767222000000&to=1767228300000"
		if loc != want {
			t.Errorf("%s: Location %q, want %q", name, loc, want)
		}
		// The exact ends: start − 1 h and end + 15 min, each within a minute.
		if d := sampleStart.Add(-time.Hour).UnixMilli() - l.From*60000; d < 0 || d >= 60000 {
			t.Errorf("%s: from is %d ms from start − 1 h", name, d)
		}
		if d := l.To*60000 - sampleAt.Add(15*time.Minute).UnixMilli(); d < 0 || d >= 60000 {
			t.Errorf("%s: to is %d ms from end + 15 min", name, d)
		}
	}
	// A render time off the minute rounds to up, the start down.
	l, ok := ForAlert(sampleUID, sampleFP, sampleStart.Add(59*time.Second), nil, sampleAt.Add(time.Second))
	if !ok || l.From != 29453700 || l.To != 29453806 {
		t.Errorf("off-minute window %+v %v, want 29453700.29453806", l, ok)
	}
}

// TestPushLinkParseRefuses (#630 issue: validated values): Parse accepts only Path's own output.
func TestPushLinkParseRefuses(t *testing.T) {
	if _, ok := Parse(sampleUID, sampleFP, "hjamc.hjap9"); !ok {
		t.Fatal("the sample link is refused")
	}
	cases := []struct{ uid, fp, win, why string }{
		{"A", sampleFP, "hjamc.hjap9", "uppercase uid"},
		{strings.Repeat("u", 41), sampleFP, "hjamc.hjap9", "41-rune uid"},
		{"a/b", sampleFP, "hjamc.hjap9", "uid with a slash"},
		{"", sampleFP, "hjamc.hjap9", "empty uid"},
		{sampleUID, strings.Repeat("a", 15), "hjamc.hjap9", "15-rune fp"},
		{sampleUID, strings.Repeat("a", 17), "hjamc.hjap9", "17-rune fp"},
		{sampleUID, "00000000000000A1", "hjamc.hjap9", "uppercase fp"},
		{sampleUID, sampleFP, "hjamc", "no dot"},
		{sampleUID, sampleFP, "0hjamc.hjap9", "leading zero"},
		{sampleUID, sampleFP, "hjamc.", "empty to"},
		{sampleUID, sampleFP, ".hjap9", "empty from"},
		{sampleUID, sampleFP, "1000000.1000001", "7 digits"},
		{sampleUID, sampleFP, "hjap9.hjamc", "to < from"},
		{sampleUID, sampleFP, "1000000.1000000", "7 digits, equal"},
		{sampleUID, sampleFP, "HJAMC.HJAP9", "uppercase window"},
		{sampleUID, sampleFP, "hjamc.hjap9.x", "two dots"},
	}
	for _, c := range cases {
		if l, ok := Parse(c.uid, c.fp, c.win); ok {
			t.Errorf("%s: Parse(%q, %q, %q) = %+v, want refused", c.why, c.uid, c.fp, c.win, l)
		}
	}
}

// TestPushLinkBudget (#630 review r1 #3): the longest suffix is MaxSuffix runes, MaxBase is 40,
// a window past the codec's range is refused, and CheckBase bounds the base.
func TestPushLinkBudget(t *testing.T) {
	l := Link{RuleUID: strings.Repeat("u", 40), FP: strings.Repeat("f", 16), From: maxMinute, To: maxMinute}
	if n := len(l.Path()); n != MaxSuffix {
		t.Errorf("longest Path is %d runes, want %d", n, MaxSuffix)
	}
	if !strings.HasSuffix(l.Path(), "/zzzzzz.zzzzzz") {
		t.Errorf("longest Path %q", l.Path())
	}
	if MaxBase != 40 || MaxSuffix != 74 || MinParts != 56 {
		t.Errorf("MaxBase %d, MaxSuffix %d, MinParts %d; want 40, 74, 56", MaxBase, MaxSuffix, MinParts)
	}
	past := time.Unix((maxMinute+1)*60, 0).UTC()
	if l, ok := ForAlert(sampleUID, sampleFP, sampleStart, nil, past); ok {
		t.Errorf("a window past the codec's range: %+v", l)
	}
	if _, ok := ForAlert(sampleUID, sampleFP, sampleStart, nil, time.Time{}); ok {
		t.Error("a zero render time gave a link")
	}
	if _, ok := ForAlert("Bad_UID", sampleFP, sampleStart, nil, sampleAt); ok {
		t.Error("a bad uid gave a link")
	}
	if _, ok := ForAlert(sampleUID, "XYZ", sampleStart, nil, sampleAt); ok {
		t.Error("a bad fingerprint gave a link")
	}
	if err := CheckBase("https://" + strings.Repeat("x", 32)); err != nil {
		t.Errorf("a 40-rune base: %v", err)
	}
	if err := CheckBase(""); err != nil {
		t.Errorf("an empty base: %v", err)
	}
	if err := CheckBase("https://" + strings.Repeat("x", 33)); !errors.Is(err, ErrBaseTooLong) {
		t.Errorf("a 41-rune base: %v, want ErrBaseTooLong", err)
	}
	if err := CheckBase("https://" + strings.Repeat("é", 32)); err != nil {
		t.Errorf("a 40-rune (multi-byte) base: %v", err)
	}
}
