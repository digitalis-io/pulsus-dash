package logs

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"unicode/utf8"
)

// templateFixture is wire/fixtures/json/log-templates.json (fixture P of T26 §10).
type templateFixture struct {
	Cases []struct {
		Name       string `json:"name"`
		Line       string `json:"line"`
		LineRepeat *struct {
			Text  string `json:"text"`
			Count int    `json:"count"`
		} `json:"line_repeat"`
		Template string  `json:"template"`
		Fragment *string `json:"fragment"`
	} `json:"cases"`
	Fragments []struct {
		Template string  `json:"template"`
		Fragment *string `json:"fragment"`
	} `json:"fragments"`
}

// unit:log-templates (Go half, T26-043): TemplateOf and FragmentOf over the shared fixture.
func TestLogTemplates(t *testing.T) {
	b, err := os.ReadFile("../../../../wire/fixtures/json/log-templates.json")
	if err != nil {
		t.Fatal(err)
	}
	var f templateFixture
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) == 0 || len(f.Fragments) == 0 {
		t.Fatal("empty fixture")
	}
	frag := func(t *testing.T, what, tpl string, want *string) {
		t.Helper()
		got, ok := FragmentOf(tpl)
		switch {
		case want == nil && ok:
			t.Errorf("%s: FragmentOf(%q) = %q, want none", what, tpl, got)
		case want != nil && (!ok || got != *want):
			t.Errorf("%s: FragmentOf(%q) = %q, %v, want %q", what, tpl, got, ok, *want)
		}
	}
	for _, c := range f.Cases {
		line := c.Line
		if c.LineRepeat != nil {
			line = strings.Repeat(c.LineRepeat.Text, c.LineRepeat.Count)
		}
		got := TemplateOf(line)
		if got != c.Template {
			t.Errorf("%s: TemplateOf = %q, want %q", c.Name, got, c.Template)
		}
		if len(got) > MaxTemplateBytes {
			t.Errorf("%s: template of %d bytes", c.Name, len(got))
		}
		frag(t, c.Name, c.Template, c.Fragment)
	}
	for _, c := range f.Fragments {
		frag(t, "fragments", c.Template, c.Fragment)
	}
}

// The caps of T26-043 beyond the fixture: 500 tokens give 64 marks; the 512-byte cut ends on a
// code point.
func TestTemplateCaps(t *testing.T) {
	line := strings.Repeat("é1 ", 500) // 2 000 bytes, 500 tokens
	got := TemplateOf(line)
	if want := strings.TrimSuffix(strings.Repeat("<_> ", 64), " "); got != want {
		t.Errorf("TemplateOf = %q, want 64 marks", got)
	}
	// Tokens of 19 bytes: the 512-byte cut falls inside an é of the 26th, so 511 bytes remain.
	tok := "x" + strings.Repeat("é", 9)
	got = TemplateOf(strings.Repeat(tok+" ", 200))
	if want := strings.Repeat(tok+" ", 25) + "x" + strings.Repeat("é", 5); got != want || !utf8.ValidString(got) {
		t.Errorf("TemplateOf: %d bytes %q, want %d", len(got), got, len(want))
	}
}
