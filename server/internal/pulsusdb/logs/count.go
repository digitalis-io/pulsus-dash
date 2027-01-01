package logs

import (
	"regexp"
	"slices"
	"strings"
)

// Which LogQL texts count log lines (T27-002): the twin of the client's data/logCount.ts over its scanner (editor/lang/logql/lexer.ts), token by
// token. Both read wire/fixtures/logql/line-counts.json. Nothing here decides whether a text is valid.

// The token kinds that decide; every other one is tokOther.
type tokKind uint8

const (
	tokOther tokKind = iota
	tokIdent
	tokNumber
	tokOpen  // (
	tokClose // )
	tokCompare
	tokArith
	tokError // what LogQL has no use for, and a string that isn't closed
)

type token struct {
	kind tokKind
	text string
}

var (
	durationWord = regexp.MustCompile(`^([0-9]+(\.[0-9]+)?(ns|us|µs|ms|s|m|h|d|w|y))+$`)
	bytesWord    = regexp.MustCompile(`^[0-9]+(\.[0-9]+)?([kKmMgGtTpPeE][iI]?)?[bB]$`)

	// countRange are the range functions that count log lines, or their bytes.
	countRange = []string{"count_over_time", "rate", "bytes_over_time", "bytes_rate"}
	// passThrough are the vector functions through which a count stays one.
	passThrough = []string{"sum", "avg", "min", "max", "count", "stddev", "stdvar", "topk", "bottomk", "sort", "sort_desc", "label_replace", "vector"}
	// grouping open a list of labels, not a call.
	grouping = []string{"by", "without", "on", "ignoring", "group_left", "group_right"}
)

func isDigit(c rune) bool  { return c >= '0' && c <= '9' }
func isLetter(c rune) bool { return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' }
func isWord(c rune) bool   { return isLetter(c) || isDigit(c) || c == '_' }

// lexLogQL cuts text into its tokens, without the spaces.
func lexLogQL(text string) []token {
	s := []rune(text)
	at := func(i int) rune {
		if i < len(s) {
			return s[i]
		}
		return 0
	}
	var out []token
	for i := 0; i < len(s); {
		c, kind, j := s[i], tokOther, i+1
		switch {
		case strings.ContainsRune(" \t\r\n", c):
			i++
			continue
		case c == '"':
			closed := false
			if j, closed = quotedEnd(s, i); !closed {
				kind = tokError
			}
		case c == '`':
			if n := slices.Index(s[i+1:], '`'); n >= 0 {
				j = i + n + 2
			} else {
				kind, j = tokError, len(s)
			}
		case c == '|':
			if d := at(i + 1); d == '=' || d == '~' || d == '>' {
				j++
			}
		case c == '!':
			if d := at(i + 1); d == '>' || d == '=' || d == '~' {
				j++
			} else {
				kind = tokError
			}
		case c == '=':
			switch at(i + 1) {
			case '~':
				j++
			case '=':
				kind, j = tokCompare, j+1
			}
		case c == '<' || c == '>':
			if kind = tokCompare; at(i+1) == '=' {
				j++
			}
		case c == '(':
			kind = tokOpen
		case c == ')':
			kind = tokClose
		case strings.ContainsRune("{}[],", c):
		case strings.ContainsRune("+-*/%^", c):
			kind = tokArith
		case isDigit(c):
			kind, j = numeric(s, i)
		case isWord(c):
			for kind = tokIdent; isWord(at(j)); j++ {
			}
		default:
			kind = tokError
		}
		out = append(out, token{kind, string(s[i:j])})
		i = j
	}
	return out
}

// quotedEnd is the end of the double-quoted string at i, and whether it is closed: else it ends with its line or the text.
func quotedEnd(s []rune, i int) (int, bool) {
	for j := i + 1; j < len(s); {
		switch {
		case s[j] == '"':
			return j + 1, true
		case s[j] == '\n':
			return j, false
		case s[j] == '\\' && (j+1 >= len(s) || s[j+1] != '\n'):
			j += 2
		default:
			j++
		}
	}
	return len(s), false
}

// numeric is the number at i, with the unit that follows it: a duration, a size, or an error.
func numeric(s []rune, i int) (tokKind, int) {
	j := i
	digits := func() {
		for j < len(s) && isDigit(s[j]) {
			j++
		}
	}
	if digits(); j+1 < len(s) && s[j] == '.' && isDigit(s[j+1]) {
		j++
		digits()
	}
	if j >= len(s) || !isLetter(s[j]) && s[j] != 'µ' {
		return tokNumber, j
	}
	for j < len(s) && (isLetter(s[j]) || isDigit(s[j]) || s[j] == 'µ' || s[j] == '.') {
		j++
	}
	if w := string(s[i:j]); durationWord.MatchString(w) || bytesWord.MatchString(w) {
		return tokOther, j
	}
	return tokError, j
}

// walkCount calls each with every token outside the parentheses of a range function that counts lines (the range function itself included), and with
// the ones before and after it. It ends early when each says so, and reports whether it did not.
func walkCount(toks []token, each func(prev, tok, next token) bool) bool {
	depth, body := 0, -1
	for i, tok := range toks {
		switch tok.kind {
		case tokOpen:
			depth++
		case tokClose:
			if depth--; depth == body {
				body = -1
			}
		}
		if body >= 0 {
			continue // the selector and the pipeline choose the lines
		}
		var prev, next token
		if i > 0 {
			prev = toks[i-1]
		}
		if i+1 < len(toks) {
			next = toks[i+1]
		}
		if !each(prev, tok, next) {
			return false
		}
		if tok.kind == tokIdent && next.kind == tokOpen && slices.Contains(countRange, tok.text) {
			body = depth
		}
	}
	return true
}

// isLogCount is whether the values of a LogQL text count log lines: a range function that counts, and around it only functions that keep a count one
// and arithmetic with a number.
func isLogCount(toks []token) bool {
	if slices.ContainsFunc(toks, func(t token) bool { return t.kind == tokIdent && t.text == "unwrap" }) {
		return false
	}
	counted := false
	return walkCount(toks, func(prev, tok, next token) bool {
		switch tok.kind {
		case tokCompare:
			return false
		case tokArith:
			return prev.kind == tokNumber || next.kind == tokNumber
		case tokIdent:
			switch {
			case tok.text == "and" || tok.text == "unless":
				return false
			case next.kind != tokOpen || slices.Contains(grouping, tok.text):
				return true
			case slices.Contains(countRange, tok.text):
				counted = true
				return true
			}
			return slices.Contains(passThrough, tok.text)
		}
		return true
	}) && counted
}

// ZeroWithoutLines is whether a series of a count of log lines that has no sample is certainly 0 (T16-003): what an alert that fired is judged by, where
// a wrong 0 would close its incident. Stricter than isLogCount, by which charts draw: no topk or bottomk, whose series can go though their lines go on;
// no arithmetic but "* number", "number *" and "/ number", since without lines 100 - count is 100; and nothing that can't be read.
func ZeroWithoutLines(text string) bool {
	toks := lexLogQL(text)
	depth := 0
	for _, t := range toks {
		switch t.kind {
		case tokError:
			return false
		case tokOpen:
			depth++
		case tokClose:
			depth--
		}
	}
	return depth == 0 && isLogCount(toks) && walkCount(toks, func(prev, tok, next token) bool {
		switch {
		case tok.kind == tokIdent && next.kind == tokOpen:
			return tok.text != "topk" && tok.text != "bottomk"
		case tok.kind == tokArith:
			return tok.text == "*" && (prev.kind == tokNumber || next.kind == tokNumber) || tok.text == "/" && next.kind == tokNumber
		}
		return true
	})
}
