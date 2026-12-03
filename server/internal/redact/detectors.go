package redact

import (
	"math"
	"net/netip"
	"regexp"
	"strings"
)

// The built-in detectors of the floor (T18-024, plan #604 §3.5 steps 3 to 8). Each finds spans on
// the original value; Apply merges them.

// emailPattern matches an e-mail address anywhere in a value (#572's pattern).
var emailPattern = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)

// builtinKeys are the (lower-cased) label and annotation names whose whole value is masked (#572).
var builtinKeys = []string{"password", "passwd", "secret", "token", "api_key", "apikey", "authorization", "cookie", "session",
	"private_key", "ssn", "credit_card", "card_number"}

// BuiltinKeys returns the floor's protected keys (a copy).
func BuiltinKeys() []string { return append([]string(nil), builtinKeys...) }

// BuiltinDetectors are the floor's detectors, which no document can turn off.
func BuiltinDetectors() []string { return []string{"secret", "card", "iban", "email"} }

var (
	// secretPatterns are token shapes masked whole: AWS access key ids, GitHub tokens, Slack
	// tokens, JWTs and PEM private keys.
	secretPatterns = []*regexp.Regexp{
		regexp.MustCompile(`AKIA[0-9A-Z]{16}`),
		regexp.MustCompile(`gh[pousr]_[A-Za-z0-9]{36,255}`),
		regexp.MustCompile(`xox[bpas]-[A-Za-z0-9-]{10,}`),
		regexp.MustCompile(`eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`),
		regexp.MustCompile(`(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----`),
	}
	// secretAssign is a secret-named assignment; its value (group 2) is masked when its entropy
	// is at least minEntropy bits per character.
	secretAssign = regexp.MustCompile(`(?i)\b(key|token|secret|password|passwd|pwd|bearer|authorization)["']?\s*[:= ]\s*["']?([A-Za-z0-9+/_.~=-]{12,})`)
	cardPattern  = regexp.MustCompile(`\b(?:\d[ -]?){12,18}\d\b`)
	ibanPattern  = regexp.MustCompile(`\b[A-Z]{2}[0-9]{2}(?: ?[A-Z0-9]){11,30}\b`)
	phonePattern = regexp.MustCompile(`\+[1-9](?:[ .()-]?[0-9]){7,14}\b`)
	ipv4Pattern  = regexp.MustCompile(`[0-9.]{7,15}`)
	ipv6Pattern  = regexp.MustCompile(`[0-9A-Fa-f:]{2,39}`)
)

// minEntropy is the Shannon entropy (bits per character) above which an assigned value is a secret.
const minEntropy = 3.0

// The span classes, in step order (§3.5).
const (
	classSecret = iota
	classCard
	classIBAN
	classEmail
	classPhone
	classIP
	classRule // + rule index
)

// span is a masked range of the original value; priority is its class (step, then rule index):
// it orders spans at one start and names the mask.
type span struct {
	start, end int
	priority   int
}

// appendMatches appends re's matches in v; an empty match (a tenant pattern such as \b, which
// Validate's empty-string check cannot see) masks nothing and is skipped.
func appendMatches(out []span, re *regexp.Regexp, v string, class int) []span {
	for _, m := range re.FindAllStringIndex(v, -1) {
		if m[1] > m[0] {
			out = append(out, span{start: m[0], end: m[1], priority: class})
		}
	}
	return out
}

// secretSpans finds step 3's spans.
func secretSpans(out []span, v string) []span {
	for _, re := range secretPatterns {
		out = appendMatches(out, re, v, classSecret)
	}
	for _, m := range secretAssign.FindAllStringSubmatchIndex(v, -1) {
		if entropy(v[m[4]:m[5]]) >= minEntropy {
			out = append(out, span{start: m[4], end: m[5], priority: classSecret})
		}
	}
	return out
}

// entropy is the Shannon entropy of s in bits per byte.
func entropy(s string) float64 {
	var counts [256]int
	for i := 0; i < len(s); i++ {
		counts[s[i]]++
	}
	n := float64(len(s))
	h := 0.0
	for _, c := range counts {
		if c > 0 {
			p := float64(c) / n
			h -= p * math.Log2(p)
		}
	}
	return h
}

// cardSpans finds step 4's spans: 13 to 19 digits with a card IIN prefix and a valid Luhn sum.
func cardSpans(out []span, v string) []span {
	for _, m := range cardPattern.FindAllStringIndex(v, -1) {
		digits := strings.Map(func(r rune) rune {
			if r >= '0' && r <= '9' {
				return r
			}
			return -1
		}, v[m[0]:m[1]])
		if len(digits) >= 13 && len(digits) <= 19 && cardPrefix(digits) && luhn(digits) {
			out = append(out, span{start: m[0], end: m[1], priority: classCard})
		}
	}
	return out
}

func cardPrefix(d string) bool {
	switch {
	case d[0] == '4':
		return true
	case d[0] == '5' && d[1] >= '1' && d[1] <= '5':
		return true
	case d[0] == '2' && d[1] >= '2' && d[1] <= '7':
		return true
	case d[0] == '3' && (d[1] == '4' || d[1] == '7'):
		return true
	}
	return strings.HasPrefix(d, "6011") || strings.HasPrefix(d, "65")
}

func luhn(d string) bool {
	sum := 0
	for i := 0; i < len(d); i++ {
		n := int(d[len(d)-1-i] - '0')
		if i%2 == 1 {
			n *= 2
			if n > 9 {
				n -= 9
			}
		}
		sum += n
	}
	return sum%10 == 0
}

// ibanSpans finds step 5's spans: 15 to 34 characters (spaces removed) whose ISO 13616 check
// (mod 97) is 1.
func ibanSpans(out []span, v string) []span {
	for _, m := range ibanPattern.FindAllStringIndex(v, -1) {
		s := strings.ReplaceAll(v[m[0]:m[1]], " ", "")
		if len(s) >= 15 && len(s) <= 34 && ibanValid(s) {
			out = append(out, span{start: m[0], end: m[1], priority: classIBAN})
		}
	}
	return out
}

func ibanValid(s string) bool {
	r := s[4:] + s[:4]
	rem := 0
	for i := 0; i < len(r); i++ {
		c := r[i]
		switch {
		case c >= '0' && c <= '9':
			rem = (rem*10 + int(c-'0')) % 97
		case c >= 'A' && c <= 'Z':
			rem = (rem*100 + int(c-'A') + 10) % 97
		default:
			return false
		}
	}
	return rem == 1
}

// ipSpans finds step 8's spans: candidates netip.ParseAddr accepts.
func ipSpans(out []span, v string) []span {
	for _, re := range []*regexp.Regexp{ipv4Pattern, ipv6Pattern} {
		for _, m := range re.FindAllStringIndex(v, -1) {
			if _, err := netip.ParseAddr(v[m[0]:m[1]]); err == nil {
				out = append(out, span{start: m[0], end: m[1], priority: classIP})
			}
		}
	}
	return out
}
