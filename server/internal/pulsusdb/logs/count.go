package logs

import (
	"regexp"
	"slices"
	"strings"
)

// Which LogQL texts count log lines (T27-002): the twin of the client's data/logCount.ts over its scanner (editor/lang/logql/lexer.ts), token by
// token. Both read wire/fixtures/logql/counts.json. Nothing here decides whether a text is valid.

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

func isLogCount(toks []token) bool { return false }

// ZeroWithoutLines: see below.
func ZeroWithoutLines(text string) bool { return false }
