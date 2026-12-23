package gotmpl

import "strings"

// Mode is how an action's value is escaped after the hook.
type Mode uint8

// The modes.
const (
	// ModeText writes values as they are.
	ModeText Mode = iota
	// ModeHTML escapes values with the html package's rules (& < > ' "); an HTML value is kept.
	ModeHTML
	// ModeMrkdwn escapes & < > as entities, for chat markup.
	ModeMrkdwn
	// ModeMarkdown puts a backslash before what could start markup or hide a link's target
	// (markdownEscape), for receivers that render Markdown.
	ModeMarkdown
	// ModeWiki escapes what could make a link, an image or a macro in Jira's text markup, or change one of
	// the template's own (wikiEscape).
	ModeWiki
)

// output is the result under construction: every write charges ⌈len/1024⌉ steps and the output
// budget before it is copied.
type output struct {
	c    *Call
	lim  int
	b    []byte
	lost bool // a second output that overflowed its own budget
}

func (o *output) WriteString(s string) (int, error) {
	if len(s) == 0 {
		return 0, nil
	}
	if err := o.c.Step((len(s) + 1023) / 1024); err != nil {
		return 0, err
	}
	if len(o.b)+len(s) > o.lim {
		return 0, o.c.fail(CodeOutput)
	}
	o.reserve(len(s))
	o.b = append(o.b, s...)
	return len(s), nil
}

func (o *output) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if err := o.c.Step((len(p) + 1023) / 1024); err != nil {
		return 0, err
	}
	if len(o.b)+len(p) > o.lim {
		return 0, o.c.fail(CodeOutput)
	}
	o.reserve(len(p))
	o.b = append(o.b, p...)
	return len(p), nil
}

// reserve grows the result by doubling, never past the output budget (append's large-slice
// growth of 1.25× would allocate about five times the result while it is built).
func (o *output) reserve(n int) {
	if cap(o.b)-len(o.b) >= n {
		return
	}
	want := min(max(2*cap(o.b), len(o.b)+n, 512), o.lim)
	nb := make([]byte, len(o.b), want)
	copy(nb, o.b)
	o.b = nb
}

// entity is the replacement of one byte in a mode, or "".
func entity(m Mode, b byte) string {
	switch m {
	case ModeHTML:
		switch b {
		case '&':
			return "&amp;"
		case '<':
			return "&lt;"
		case '>':
			return "&gt;"
		case '\'':
			return "&#39;"
		case '"':
			return "&#34;"
		}
	case ModeMrkdwn:
		switch b {
		case '&':
			return "&amp;"
		case '<':
			return "&lt;"
		case '>':
			return "&gt;"
		}
	}
	return ""
}

// escapeTo streams s into w under mode m: runs of plain bytes and entities, never a copy of the
// whole escaped value.
func escapeTo(w sink, m Mode, s string) error {
	if m == ModeText {
		_, err := w.WriteString(s)
		return err
	}
	switch m {
	case ModeMarkdown:
		return markdownEscapeTo(w, s)
	case ModeWiki:
		return wikiEscapeTo(w, s)
	}
	start := 0
	for i := 0; i < len(s); i++ {
		e := entity(m, s[i])
		if e == "" {
			continue
		}
		if start < i {
			if _, err := w.WriteString(s[start:i]); err != nil {
				return err
			}
		}
		if _, err := w.WriteString(e); err != nil {
			return err
		}
		start = i + 1
	}
	if start < len(s) {
		_, err := w.WriteString(s[start:])
		return err
	}
	return nil
}

// asciiAlnum reports whether b is an ASCII letter or digit.
func asciiAlnum(b byte) bool {
	return b >= '0' && b <= '9' || b >= 'A' && b <= 'Z' || b >= 'a' && b <= 'z'
}

// asciiPunct reports whether b is ASCII punctuation: what a backslash escapes in Markdown.
func asciiPunct(b byte) bool { return b > ' ' && b < 0x7F && !asciiAlnum(b) }

// markdownEscape is what replaces byte i of the value s in Markdown, or "" when it stays (#756). It
// changes only what could start or close a link, an image, a tag, code or emphasis, or undo such an
// escape: everything else reads the same whether the receiver honours a backslash escape or not. It
// looks at the value's own bytes only; at the end of the value, where another value may follow, < and
// \ are escaped. url is whether i is in a bare URL (urlEnd): there _ and * stay, since a backslash
// would become part of the address. The others hold there too, so no URL can hide where a link goes.
func markdownEscape(s string, i int, url bool) string {
	last := i == len(s)-1
	switch s[i] {
	case '\n', '\r', '\t':
		return " " // inside a line of the template, a value cannot start a new one
	case '[':
		return `\[`
	case ']':
		return `\]`
	case '*':
		if !url {
			return `\*`
		}
	case '`':
		return "\\`"
	case '<':
		if last || s[i+1] == '/' || s[i+1] == '!' || s[i+1] == '?' || asciiAlnum(s[i+1]) && s[i+1] > '9' {
			return `\<`
		}
	case '_':
		if !url && (last || i == 0 || !asciiAlnum(s[i-1]) || !asciiAlnum(s[i+1])) {
			return `\_`
		}
	case '\\':
		if last || asciiPunct(s[i+1]) {
			return `\\`
		}
	}
	return ""
}

// urlEnd is the end of the bare URL that starts at s[i] (http:// or https://, any case): the next
// white space, <, > or quote; i when none starts there.
func urlEnd(s string, i int) int {
	n := len("https://")
	if len(s)-i < n || !strings.EqualFold(s[i:i+n], "https://") {
		if n--; len(s)-i < n || !strings.EqualFold(s[i:i+n], "http://") {
			return i
		}
	}
	if end := strings.IndexAny(s[i:], " \t\n\r<>\"'"); end >= 0 {
		return i + end
	}
	return len(s)
}

// blockStart is the index of the first byte of s after white space when it could start a heading (#)
// or a code fence (~~~, or fewer that another value may complete), else -1: the template may put the
// value first on a line. A fence would hide its own words and take in the text after it. What else can
// start a block (a list, a quote, a rule) stays: it ends with its line and changes only the look.
func blockStart(s string) int {
	rest := strings.TrimLeft(s, " \t\n\r")
	tildes := len(rest) - len(strings.TrimLeft(rest, "~"))
	if strings.HasPrefix(rest, "#") || tildes >= 3 || tildes > 0 && tildes == len(rest) {
		return len(s) - len(rest)
	}
	return -1
}

// markdownEscapeTo streams s with markdownEscape's replacements and a \ at its blockStart.
func markdownEscapeTo(w sink, s string) error {
	start, url, block := 0, 0, blockStart(s)
	for i := 0; i < len(s); i++ {
		if i >= url && (s[i] == 'h' || s[i] == 'H') {
			url = urlEnd(s, i)
		}
		e, next := markdownEscape(s, i, i < url), i+1
		if i == block {
			e, next = `\`, i // the byte itself stays
		}
		if e == "" {
			continue
		}
		if start < i {
			if _, err := w.WriteString(s[start:i]); err != nil {
				return err
			}
		}
		if _, err := w.WriteString(e); err != nil {
			return err
		}
		start = next
	}
	if start < len(s) {
		_, err := w.WriteString(s[start:])
		return err
	}
	return nil
}

// wikiEscape is what replaces byte i of the value s in Jira's text markup, or "" when it stays (#757): what
// could start, split or end a link, an attachment, a mention, an image or a macro, the template's own
// included ([label|url]: a value in the label must not bring a target of its own). ] and | become entities,
// so that no parser finds them; a backslash that would undo an escape, or be one itself, does too. At the end
// of the value another value may follow. url is whether i is in a bare URL (wikiURLEnd): there each is
// percent-encoded, which leads to the same place. Emphasis and lists stay: they change only the look, and
// names such as node_cpu_total are not emphasis.
func wikiEscape(s string, i int, url bool) string {
	pick := func(text, inURL string) string {
		if url {
			return inURL
		}
		return text
	}
	switch s[i] {
	case '\n', '\r', '\t':
		return " " // inside a line of the template, a value cannot start a new one
	case '{':
		return pick(`\{`, "%7B")
	case '[':
		return pick(`\[`, "%5B")
	case ']':
		return pick("&#93;", "%5D")
	case '|':
		return pick("&#124;", "%7C")
	case '!':
		return pick(`\!`, "%21")
	case '\\':
		if i == len(s)-1 || asciiPunct(s[i+1]) {
			return pick("&#92;", "%5C")
		}
	}
	return ""
}

// EscapeWiki is s as ModeWiki writes a value, for a caller that adds one to a finished text.
func EscapeWiki(s string) string {
	var b strings.Builder
	_ = wikiEscapeTo(&b, s) // a Builder never fails
	return b.String()
}

// wikiURLEnd is urlEnd without the punctuation that ends a sentence or a bracket around the address: a !, ] or |
// there is text, and percent-encoded it would lead to another page. A ] whose [ is in the address belongs to it,
// as in a PromQL link's rate(x[5m]).
func wikiURLEnd(s string, i int) int {
	end, open := i, 0
	for j := range urlEnd(s, i) - i {
		switch s[i+j] {
		case '!', '|', '.', ',', ';', ':', ')', '}':
			continue
		case '[':
			open++
		case ']':
			if open == 0 {
				continue
			}
			open--
		}
		end = i + j + 1
	}
	return end
}

// wikiEscapeTo streams s with wikiEscape's replacements.
func wikiEscapeTo(w sink, s string) error {
	start, url := 0, 0
	for i := 0; i < len(s); i++ {
		if i >= url && (s[i] == 'h' || s[i] == 'H') {
			url = wikiURLEnd(s, i)
		}
		e := wikiEscape(s, i, i < url)
		if e == "" {
			continue
		}
		if start < i {
			if _, err := w.WriteString(s[start:i]); err != nil {
				return err
			}
		}
		if _, err := w.WriteString(e); err != nil {
			return err
		}
		start = i + 1
	}
	if start < len(s) {
		_, err := w.WriteString(s[start:])
		return err
	}
	return nil
}

// htmlEscapeTo streams s as text/template's html function does (" ' & < > and NUL).
func htmlEscapeTo(w sink, s string) error {
	start := 0
	for i := 0; i < len(s); i++ {
		var e string
		switch s[i] {
		case 0:
			e = "\uFFFD"
		case '"':
			e = "&#34;"
		case '\'':
			e = "&#39;"
		case '&':
			e = "&amp;"
		case '<':
			e = "&lt;"
		case '>':
			e = "&gt;"
		default:
			continue
		}
		if start < i {
			if _, err := w.WriteString(s[start:i]); err != nil {
				return err
			}
		}
		if _, err := w.WriteString(e); err != nil {
			return err
		}
		start = i + 1
	}
	if start < len(s) {
		_, err := w.WriteString(s[start:])
		return err
	}
	return nil
}
