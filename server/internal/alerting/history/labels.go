package history

import (
	"encoding/json"
	"unicode/utf8"
)

// decodeLabels decodes a stored JSON object of strings (labels or annotations) exactly as
// json.Unmarshal into a map[string]string does; any failure is errBadLabels. The common case,
// PostgreSQL's jsonb text of an object of plain strings, is parsed directly (#670 §3.3): valid
// UTF-8, `{}` or `{"k": "v", …}` with only JSON whitespace between the tokens, no backslash or
// control byte inside a string and no repeated key. Anything else goes to json.Unmarshal.
func decodeLabels(raw []byte) (map[string]string, error) {
	if m, ok := plainLabels(raw); ok {
		return m, nil
	}
	m := map[string]string{}
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, errBadLabels
	}
	return m, nil
}

// plainLabels parses raw on the fast path; false sends it to json.Unmarshal.
func plainLabels(raw []byte) (map[string]string, bool) {
	if !utf8.Valid(raw) {
		return nil, false
	}
	i := skipSpace(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return nil, false
	}
	i = skipSpace(raw, i+1)
	m := map[string]string{}
	if i < len(raw) && raw[i] == '}' {
		return m, skipSpace(raw, i+1) == len(raw)
	}
	for {
		k, j, ok := plainString(raw, i)
		if !ok {
			return nil, false
		}
		i = skipSpace(raw, j)
		if i >= len(raw) || raw[i] != ':' {
			return nil, false
		}
		v, j, ok := plainString(raw, skipSpace(raw, i+1))
		if !ok {
			return nil, false
		}
		if _, dup := m[k]; dup {
			return nil, false
		}
		m[k] = v
		i = skipSpace(raw, j)
		switch {
		case i >= len(raw):
			return nil, false
		case raw[i] == ',':
			i = skipSpace(raw, i+1)
		case raw[i] == '}':
			return m, skipSpace(raw, i+1) == len(raw)
		default:
			return nil, false
		}
	}
}

// skipSpace skips JSON whitespace (space, tab, CR, LF) from i.
func skipSpace(raw []byte, i int) int {
	for i < len(raw) && (raw[i] == ' ' || raw[i] == '\t' || raw[i] == '\r' || raw[i] == '\n') {
		i++
	}
	return i
}

// plainString reads the string at i with no escape and no control byte; it returns the text and
// the index after its closing quote.
func plainString(raw []byte, i int) (string, int, bool) {
	if i >= len(raw) || raw[i] != '"' {
		return "", 0, false
	}
	for j := i + 1; j < len(raw); j++ {
		switch c := raw[j]; {
		case c == '"':
			return string(raw[i+1 : j]), j + 1, true
		case c == '\\' || c < 0x20:
			return "", 0, false
		}
	}
	return "", 0, false
}
