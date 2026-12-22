package gotmpl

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
	if m == ModeMarkdown {
		return markdownEscapeTo(w, s)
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
// escape: everything else, bare URLs too, reads the same whether the receiver honours a backslash
// escape or not. prev and next are the value's own bytes; at the end of the value, where another
// value may follow, < and \ are escaped.
func markdownEscape(s string, i int) string {
	last := i == len(s)-1
	switch b := s[i]; b {
	case '\n', '\r', '\t':
		return " " // a value cannot start a block
	case '[':
		return `\[`
	case ']':
		return `\]`
	case '*':
		return `\*`
	case '`':
		return "\\`"
	case '<':
		if last || s[i+1] == '/' || s[i+1] == '!' || s[i+1] == '?' || asciiAlnum(s[i+1]) && s[i+1] > '9' {
			return `\<`
		}
	case '_':
		if last || i == 0 || !asciiAlnum(s[i-1]) || !asciiAlnum(s[i+1]) {
			return `\_`
		}
	case '\\':
		if last || asciiPunct(s[i+1]) {
			return `\\`
		}
	}
	return ""
}

// markdownEscapeTo streams s with markdownEscape's replacements.
func markdownEscapeTo(w sink, s string) error {
	start := 0
	for i := 0; i < len(s); i++ {
		e := markdownEscape(s, i)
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
