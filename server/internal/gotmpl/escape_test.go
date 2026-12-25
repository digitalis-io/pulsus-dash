package gotmpl_test

import (
	"errors"
	"regexp"
	"strings"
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

// markdownCases runs each value alone and compares its text in the Markdown mode.
func markdownCases(t *testing.T, cases [][2]string) {
	t.Helper()
	for _, c := range cases {
		got, err := run(t, "{{ . }}", c[0], gotmpl.Options{Mode: gotmpl.ModeMarkdown})
		if err != nil || got != c[1] {
			t.Errorf("%q = %q, %v; want %q", c[0], got, err, c[1])
		}
	}
}

// TestMarkdownURL (#756 code review r1 #1): a bare URL keeps its _ and *, so that it still opens where
// bare URLs become links; it ends at white space, <, > or a quote. Every other escape holds inside it,
// so a value cannot use a URL to hide where a link goes.
func TestMarkdownURL(t *testing.T) {
	markdownCases(t, [][2]string{
		{"https://w.test/_search", "https://w.test/_search"},
		{"https://w.test/wiki/Foo_(bar)", "https://w.test/wiki/Foo_(bar)"},
		{"https://w.test/app?_g=(x:*)&_a=_", "https://w.test/app?_g=(x:*)&_a=_"},
		{"see HTTP://w.test/_a *now* _x_", `see HTTP://w.test/_a \*now\* \_x\_`},
		{"(https://w.test/_a)", "(https://w.test/_a)"},
		{"https://w.test/_a\n_b", `https://w.test/_a \_b`},
		{"https://w.test/_a<_b", `https://w.test/_a<\_b`},
		{"https://w.test/_a>_b", `https://w.test/_a>\_b`},
		{`"https://w.test/_a"_b`, `"https://w.test/_a"\_b`},
		{"'https://w.test/_a'_b", `'https://w.test/_a'\_b`},
		{"http:/_x https:_y ftp://_z", `http:/\_x https:\_y ftp://\_z`},
		{"[https://w.test](https://a.test)", `\[https://w.test\](https://a.test)`},
		{"https://w.test/[ok](https://a.test)", `https://w.test/\[ok\](https://a.test)`},
		{`https://w.test/\[ok](https://a.test)`, `https://w.test/\\\[ok\](https://a.test)`},
		{"https://w.test/<https://a.test>", `https://w.test/\<https://a.test>`},
		{"https://w.test/![i](https://a.test)", `https://w.test/!\[i\](https://a.test)`},
		{"https://w.test/`x`", "https://w.test/\\`x\\`"},
		{`https://w.test/\_a\`, `https://w.test/\\_a\\`},
	})
}

// TestMarkdownValueStart (#756 code review r1 #3): a # or a ~~~ fence that starts a value, after any
// white space, is escaped: the template may put the value first on a line.
func TestMarkdownValueStart(t *testing.T) {
	markdownCases(t, [][2]string{
		{"# of failed logins", `\# of failed logins`},
		{"## x", `\## x`},
		{" \n# x", `  \# x`},
		{"~~~ disk full", `\~~~ disk full`},
		{"~~~~", `\~~~~`},
		{"~~", `\~~`},
		{"~5 min", "~5 min"},
		{"~~old~~ new", "~~old~~ new"},
		{"a # b ~~~ c", "a # b ~~~ c"},
	})
	got, err := run(t, "{{ .a }}{{ .b }}", map[string]any{"a": "~", "b": "~~ x"}, gotmpl.Options{Mode: gotmpl.ModeMarkdown})
	if err != nil || got != `\~~~ x` {
		t.Errorf("a fence from two values = %q, %v", got, err)
	}
}

// TestWikiMode (#757 §3.5): in Jira's text markup no value makes a link, an image or a macro, and nothing
// else changes: names, paths, sentences and bare addresses read as they are. The template's own markup stays.
func TestWikiMode(t *testing.T) {
	for _, c := range [][2]string{
		{"", ""}, {"node_cpu_seconds_total", "node_cpu_seconds_total"}, {`C:\data`, `C:\data`}, {"p99 < 300 ms", "p99 < 300 ms"},
		{"https://dash.example.test/alerting/rules/r?fp=0a&from=1&to=now", "https://dash.example.test/alerting/rules/r?fp=0a&from=1&to=now"},
		{"[x|https://a.test]", `\[x&#124;https://a.test&#93;`}, {"{html}", `\{html}`}, {"!u!", `\!u\!`}, {`\[x]`, `&#92;\[x&#93;`}, {`\`, `&#92;`}, {`a\\`, `a&#92;&#92;`},
		{`\{code}`, `&#92;\{code}`}, {"a\nb\r\nc\td", "a b  c d"}, {"see https://a.test/x!y! now!", `see https://a.test/x%21y\! now\!`}, {"a|b", "a&#124;b"}, {"disk [db]", `disk \[db&#93;`},
		{"https://a.test/[x|https://b.test]{html}", `https://a.test/%5Bx%7Chttps://b.test%5D%7Bhtml}`}, {`https://a.test/\[x]`, `https://a.test/%5C%5Bx%5D`},
		{"https://a.test/(!https://evil.test/p.png!)", `https://a.test/(%21https://evil.test/p.png\!)`},
		{"[~admin]", `\[~admin&#93;`}, {"[^file.txt]", `\[^file.txt&#93;`},
	} {
		got, err := run(t, "{{ . }}", c[0], gotmpl.Options{Mode: gotmpl.ModeWiki})
		if err != nil || got != c[1] {
			t.Errorf("%q = %q, %v; want %q", c[0], got, err, c[1])
		}
	}
	// Two values side by side do not undo an escape.
	got, err := run(t, "{{ .a }}{{ .b }}", map[string]any{"a": `\`, "b": "{html}"}, gotmpl.Options{Mode: gotmpl.ModeWiki})
	if err != nil || got != `&#92;\{html}` {
		t.Errorf(`\ beside {html} = %q, %v`, got, err)
	}
	if got, err = run(t, "{code}{{ . }}{code} [a|https://a.test]", "x{y", gotmpl.Options{Mode: gotmpl.ModeWiki}); err != nil || got != `{code}x\{y{code} [a|https://a.test]` {
		t.Errorf("the template's own markup changed: %q, %v", got, err)
	}
	// Punctuation after an address is no part of it (code review r2 #13).
	for v, want := range map[string]string{
		"See https://wiki.test/runbook!": `See https://wiki.test/runbook\!`, "[https://wiki.test/runbook]": `\[https://wiki.test/runbook&#93;`,
		"https://wiki.test/runbook|": "https://wiki.test/runbook&#124;", "(see https://wiki.test/a!b!).": `(see https://wiki.test/a%21b\!).`,
		"https://wiki.test/a]b": "https://wiki.test/a%5Db",
		// A ] whose [ is in the address belongs to it (code review r3 #16): a PromQL link keeps its query.
		"https://prom.test/graph?g0.expr=rate(http_requests_total[5m])":          "https://prom.test/graph?g0.expr=rate(http_requests_total%5B5m%5D)",
		"https://prom.test/graph?g0.expr=rate(http_requests_total[5m])&g0.tab=0": "https://prom.test/graph?g0.expr=rate(http_requests_total%5B5m%5D)&g0.tab=0",
		"[https://prom.test/graph?g0.expr=up[5m]]":                               `\[https://prom.test/graph?g0.expr=up%5B5m%5D&#93;`,
		"https://wiki.test/a]b[c]].":                                             "https://wiki.test/a%5Db%5Bc%5D&#93;.",
		// An IPv6 host has brackets of its own: it cannot be told from a link's, and is documented.
		"http://[2001:db8::1]:9090/graph": "http://%5B2001:db8::1%5D:9090/graph",
	} {
		if got, err := run(t, "{{ . }}", v, gotmpl.Options{Mode: gotmpl.ModeWiki}); err != nil || got != want {
			t.Errorf("%q = %q, %v; want %q", v, got, err, want)
		}
	}
	// Hostile and ordinary values inside a link of the template: none leaves a byte that Jira reads as markup.
	raw := regexp.MustCompile(`(^|[^\\])[\[{!]|[\]|]`)
	for _, v := range []string{
		"disk full|https://evil.test]", "x|https://evil.test|tip]", "https://evil.test|x]", "https://evil.test]", "a]b|c", "[a|https://evil.test]",
		"[[a]|https://evil.test]", `a\]|https://evil.test]`, `a\`, "%5D%7Chttps://evil.test]", "&#93;&#124;https://evil.test]", "[~admin]", "{html}<b>{html}",
		"!https://evil.test/p.png!", "https://a.test/!https://evil.test/p.png!", "ftp://evil.test/x|y]", "mailto:a@evil.test|b]", `https://a.test/\]|z]`,
		"db[1]", `{job="api"}`, "a || b", "cpu high | https://wiki.test/r | team a", "See https://wiki.test/runbook!", "[https://wiki.test/runbook]", `C:\data`, "p99 < 300 ms",
		"https://prom.test/graph?g0.expr=rate(x[5m])", "https://a.test/[x]|https://evil.test]", "https://a.test/[[x]]]",
	} {
		got, err := run(t, "[{{ . }}|https://dash.example.test/r]", v, gotmpl.Options{Mode: gotmpl.ModeWiki})
		label, ok := strings.CutSuffix(strings.TrimPrefix(got, "["), "|https://dash.example.test/r]")
		if err != nil || !ok || raw.MatchString(label) || strings.HasSuffix(label, `\`) {
			t.Errorf("%q in a link = %q, %v", v, got, err)
		}
	}
	// A template that writes a link around a value keeps its target (#757 code review r1 #1).
	for v, want := range map[string]string{
		"disk full|https://evil.test]": "[disk full&#124;https://evil.test&#93;|https://dash.example.test/r]",
		"disk full|now":                "[disk full&#124;now|https://dash.example.test/r]",
		"https://evil.test|x":          "[https://evil.test%7Cx|https://dash.example.test/r]",
	} {
		if got, err := run(t, "[{{ . }}|https://dash.example.test/r]", v, gotmpl.Options{Mode: gotmpl.ModeWiki}); err != nil || got != want {
			t.Errorf("%q in a link = %q, %v; want %q", v, got, err, want)
		}
	}
	lim := gotmpl.DefaultLimits
	lim.Output = 5
	var ge *gotmpl.Error
	if _, err := run(t, "{{ . }}", "{{{", gotmpl.Options{Mode: gotmpl.ModeWiki, Limits: lim}); !errors.As(err, &ge) || ge.Code != gotmpl.CodeOutput {
		t.Errorf("an output over its budget: %v, want %s", err, gotmpl.CodeOutput)
	}
}
