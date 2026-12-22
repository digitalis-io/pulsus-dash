package gotmpl_test

import (
	"errors"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
)

// TestMarkdownMode (#756): a value cannot start or close a link, an image, a tag, code or emphasis,
// or undo an escape, and everything else of it stays as it is; the template's own markup is kept.
func TestMarkdownMode(t *testing.T) {
	for in, want := range map[string]string{
		"":                       "",
		"node_cpu_seconds_total": "node_cpu_seconds_total",
		`C:\data`:                `C:\data`,
		"p99 < 300 ms":           "p99 < 300 ms",
		"a<3, <=5, <-":           "a<3, <=5, <-",
		"https://dash.example.test/alerting/rules/r?fp=0a&from=1&to=now": "https://dash.example.test/alerting/rules/r?fp=0a&from=1&to=now",
		"2026-12-22 12:00 UTC": "2026-12-22 12:00 UTC",
		"/var on db-1.example is 91.5% full (#3) ~x~ | a+b=c! é": "/var on db-1.example is 91.5% full (#3) ~x~ | a+b=c! é",
		"[x](https://a.test)": `\[x\](https://a.test)`,
		"![i](u)":             `!\[i\](u)`,
		"<https://a.test>":    `\<https://a.test>`,
		"<b>":                 `\<b>`,
		"</b><!-- --><?x?>":   `\</b>\<!-- -->\<?x?>`,
		"*b*":                 `\*b\*`,
		"2 * 3":               `2 \* 3`,
		"__init__":            `\_\_init\_\_`,
		"_x_":                 `\_x\_`,
		"a__b":                `a\_\_b`,
		"é_b":                 `é\_b`,
		"/_search":            `/\_search`,
		"`":                   "\\`",
		`\[x](u)`:             `\\\[x\](u)`,
		`\`:                   `\\`,
		`a\\`:                 `a\\\\`,
		`C:\_x`:               `C:\\\_x`,
		"a\nb\r\nc\td":        "a b  c d",
		"x\\\ny":              `x\ y`,
		"<":                   `\<`,
		"a <":                 `a \<`,
		"<\n":                 "< ",
	} {
		got, err := run(t, "{{ . }}", in, gotmpl.Options{Mode: gotmpl.ModeMarkdown})
		if err != nil || got != want {
			t.Errorf("%q = %q, %v; want %q", in, got, err, want)
		}
	}
	// Two values side by side do not join into a tag, emphasis or an escape.
	for _, c := range [][3]string{{"<", "b>", `\<b>`}, {"<", "https://a.test>", `\<https://a.test>`}, {`\`, "[x](u)", `\\\[x\](u)`}, {"a_", "_b", `a\_\_b`}, {"!", "[i](u)", `!\[i\](u)`}} {
		got, err := run(t, "{{ .a }}{{ .b }}", map[string]any{"a": c[0], "b": c[1]}, gotmpl.Options{Mode: gotmpl.ModeMarkdown})
		if err != nil || got != c[2] {
			t.Errorf("%q beside %q = %q, %v; want %q", c[0], c[1], got, err, c[2])
		}
	}
	got, err := run(t, "**{{ . }}** _[a](b)_\n- {{ . }}", "*", gotmpl.Options{Mode: gotmpl.ModeMarkdown})
	if err != nil || got != "**\\*** _[a](b)_\n- \\*" {
		t.Errorf("the template's own markup changed: %q, %v", got, err)
	}
	// The escape counts against the output budget.
	lim := gotmpl.DefaultLimits
	lim.Output = 5
	var ge *gotmpl.Error
	if _, err := run(t, "{{ . }}", "***", gotmpl.Options{Mode: gotmpl.ModeMarkdown, Limits: lim}); !errors.As(err, &ge) || ge.Code != gotmpl.CodeOutput {
		t.Errorf("an output over its budget: %v, want %s", err, gotmpl.CodeOutput)
	}
}
