package logs

import (
	"strings"
	"unicode/utf8"
)

// The caps of a template (T26-043).
const (
	templateLineBytes  = 1024 // bytes of a line read
	templateTokens     = 64   // tokens of a line read
	templateTokenBytes = 64   // a longer core or value becomes the mark
	minFragmentBytes   = 3
)

// Mark is the variable part of a template.
const Mark = "<_>"

// isTemplateSpace is the white space that separates tokens: ASCII space, tab, LF, VT, FF and CR.
func isTemplateSpace(c byte) bool {
	return c == ' ' || (c >= '\t' && c <= '\r')
}

// isTemplateSpaceRune is isTemplateSpace for a rune.
func isTemplateSpaceRune(r rune) bool { return r >= 0 && r < utf8.RuneSelf && isTemplateSpace(byte(r)) }

// isOpen and isClose are the wrapper characters a token keeps: its leading run of ( [ { < " '
// and its trailing run of ) ] } > " ' , ; : .
func isOpen(c byte) bool {
	switch c {
	case '(', '[', '{', '<', '"', '\'':
		return true
	}
	return false
}

func isClose(c byte) bool {
	switch c {
	case ')', ']', '}', '>', '"', '\'', ',', ';', ':', '.':
		return true
	}
	return false
}

// cutAt is s cut to at most n bytes, at a code point.
func cutAt(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// classify is a core or value: the mark when it has an ASCII digit or is over 64 bytes, else
// itself.
func classify(s string) string {
	if len(s) > templateTokenBytes {
		return Mark
	}
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			return Mark
		}
	}
	return s
}

// appendToken appends the template of one token (a run without white space).
func appendToken(b *strings.Builder, tok string) {
	i := 0
	for i < len(tok) && isOpen(tok[i]) {
		i++
	}
	j := len(tok)
	for j > i && isClose(tok[j-1]) {
		j--
	}
	b.WriteString(tok[:i])
	core := tok[i:j]
	if k := strings.IndexAny(core, "=:"); k > 0 {
		b.WriteString(core[:k+1])
		b.WriteString(classify(core[k+1:]))
	} else {
		b.WriteString(classify(core))
	}
	b.WriteString(tok[j:])
}

// TemplateOf is the template of a log line by PulsusDB's documented token classes (T26-043).
// The line's first 1 024 bytes (cut at a code point) are split on runs of white space into at
// most 64 tokens. A token keeps its leading run of ( [ { < " ' and its trailing run of
// ) ] } > " ' , ; : . Of the core between them, a key=value or key:value (at the core's first =
// or :, the key non-empty) keeps the key and separator and classifies the value, else the whole
// core is classified: it becomes <_> when it has an ASCII digit or is over 64 bytes. Tokens are
// joined by one space and the result is cut at 512 bytes, at a code point. The cases are in the
// shared fixture wire/fixtures/json/log-templates.json.
func TemplateOf(line string) string {
	line = cutAt(line, templateLineBytes)
	var b strings.Builder
	b.Grow(len(line))
	n := 0
	for i := 0; i < len(line) && n < templateTokens; {
		if isTemplateSpace(line[i]) {
			i++
			continue
		}
		j := i
		for j < len(line) && !isTemplateSpace(line[j]) {
			j++
		}
		if n > 0 {
			b.WriteByte(' ')
		}
		appendToken(&b, line[i:j])
		n++
		i = j
	}
	return cutAt(b.String(), MaxTemplateBytes)
}

// FragmentOf is a template's fragment (T26-043): its longest literal run between <_> marks (the
// first of equal length), trimmed of white space, when it is at least 3 bytes.
func FragmentOf(template string) (string, bool) {
	best := ""
	for part := range strings.SplitSeq(template, Mark) {
		part = strings.TrimFunc(part, isTemplateSpaceRune)
		if len(part) > len(best) {
			best = part
		}
	}
	if len(best) < minFragmentBytes {
		return "", false
	}
	return best, true
}
