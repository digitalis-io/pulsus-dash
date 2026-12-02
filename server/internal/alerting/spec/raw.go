package spec

import (
	"bytes"
	"unicode/utf8"
)

// keyMalformed is the raw pass's only key (plan #524 §3.2): the text is not UTF-8 that JSON
// decoding would keep byte for byte.
const keyMalformed = "rule.text.malformed"

// checkRaw is the raw pass, on the bytes before any decoding: invalid UTF-8, a leading BOM, or a
// \uD800–\uDBFF escape not immediately followed by a \uDC00–\uDFFF escape (or a low escape not
// immediately preceded by a high one) inside a string literal is `"" rule.text.malformed`. So
// encoding/json never rewrites a string to U+FFFD. The TS mirror is checkRuleSpecText's escape
// scan, the same walk over UTF-16 code units (every byte it looks at is ASCII).
func checkRaw(raw []byte) []FieldError {
	if !utf8.Valid(raw) || bytes.HasPrefix(raw, []byte{0xef, 0xbb, 0xbf}) || !escapesPaired(raw) {
		return []FieldError{{Pointer: "", MessageKey: keyMalformed}}
	}
	return nil
}

// escapesPaired reports whether every surrogate escape inside a string literal of s is part of a
// \uHIGH\uLOW pair.
func escapesPaired(s []byte) bool {
	inString, pendingHigh := false, false
	for i := 0; i < len(s); {
		c := s[i]
		if !inString {
			if c == '"' {
				inString = true
			}
			i++
			continue
		}
		switch {
		case c == '"':
			if pendingHigh {
				return false
			}
			inString = false
			i++
		case c == '\\' && i+1 < len(s) && s[i+1] == 'u' && i+6 <= len(s) && isHex4(s[i+2:i+6]):
			v := hex4(s[i+2 : i+6])
			switch {
			case v >= 0xd800 && v <= 0xdbff:
				if pendingHigh {
					return false
				}
				pendingHigh = true
			case v >= 0xdc00 && v <= 0xdfff:
				if !pendingHigh {
					return false
				}
				pendingHigh = false
			default:
				if pendingHigh {
					return false
				}
			}
			i += 6
		case c == '\\':
			if pendingHigh {
				return false
			}
			i += 2
		default:
			if pendingHigh {
				return false
			}
			i++
		}
	}
	return !pendingHigh
}

func isHex4(b []byte) bool {
	for _, c := range b {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') && (c < 'A' || c > 'F') {
			return false
		}
	}
	return true
}

func hex4(b []byte) int {
	v := 0
	for _, c := range b {
		v <<= 4
		switch {
		case c >= '0' && c <= '9':
			v |= int(c - '0')
		case c >= 'a' && c <= 'f':
			v |= int(c-'a') + 10
		default:
			v |= int(c-'A') + 10
		}
	}
	return v
}
