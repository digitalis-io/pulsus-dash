package redact

import (
	"math"
	"net/netip"
	"regexp"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The built-in detectors of the floor (T18-024, plan #604 §3.5 steps 3 to 8). Each adds its
// spans on the original value to the value's union; Apply then writes the merged masks.

// emailPattern matches an e-mail address anywhere in a value.
var emailPattern = regexp.MustCompile(core.EmailPattern)

// builtinKeys are the (lower-cased) label and annotation names whose whole value is masked (#572).
var builtinKeys = []string{"password", "passwd", "secret", "token", "api_key", "apikey", "authorization", "cookie", "session",
	"private_key", "ssn", "credit_card", "card_number"}

// BuiltinKeys returns the floor's protected keys (a copy).
func BuiltinKeys() []string { return append([]string(nil), builtinKeys...) }

// BuiltinDetectors are the floor's detectors, which no document can turn off.
func BuiltinDetectors() []string { return []string{"secret", "card", "iban", "email"} }

var (
	// secretPatterns are token shapes masked whole: AWS access key ids, GitHub tokens, Slack
	// tokens, our own access tokens (#60), JWTs and PEM private keys.
	secretPatterns = []*regexp.Regexp{
		regexp.MustCompile(`AKIA[0-9A-Z]{16}`),
		regexp.MustCompile(`gh[pousr]_[A-Za-z0-9]{36,255}`),
		regexp.MustCompile(`xox[bpas]-[A-Za-z0-9-]{10,}`),
		regexp.MustCompile(`pulsus_(?:sa|pat)_[0-9A-Za-z]{49}`),
		regexp.MustCompile(`eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`),
		regexp.MustCompile(`(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----`),
	}
	// secretAssign is a secret-named assignment; its value (group 2) is masked when its entropy
	// is at least minEntropy bits per character.
	secretAssign = regexp.MustCompile(`(?i)\b(key|token|secret|password|passwd|pwd|bearer|authorization)["']?\s*[:= ]\s*["']?([A-Za-z0-9+/_.~=-]{12,})`)
	// digitRun is a maximal run of digits with single space or dash separators: the card
	// detector looks for cards inside it.
	digitRun = regexp.MustCompile(`[0-9](?:[ -]?[0-9])*`)
	// alnumRun is a maximal run of upper-case letters and digits with single spaces: the IBAN
	// detector looks for IBANs inside it.
	alnumRun     = regexp.MustCompile(`[A-Z0-9](?: ?[A-Z0-9])*`)
	phonePattern = regexp.MustCompile(`\+[1-9](?:[ .()-]?[0-9]){7,14}\b`)
	ipv4Pattern  = regexp.MustCompile(`[0-9.]{7,16}`)
	ipv6Pattern  = regexp.MustCompile(`[0-9A-Fa-f:.]{2,}`)
)

// minEntropy is the Shannon entropy (bits per character) above which an assigned value is a secret.
const minEntropy = 3.0

// The span classes, in step order (§3.5); a value rule's class is classRule + its index.
const (
	classSecret = iota
	classCard
	classIBAN
	classEmail
	classPhone
	classIP
	classRule
)

// adder records one span [start, end) of class on the value's union.
type adder func(start, end, class int)

// addMatches adds re's matches in v. An empty match (a value rule such as \b, which Validate's
// empty-string check cannot see) masks nothing and is skipped. The matches of one pattern are
// held only while they are added (at most one per byte of the value).
func addMatches(add adder, re *regexp.Regexp, v string, class int) {
	ms := re.FindAllStringIndex(v, -1)
	if retainHook != nil {
		retainHook(len(ms) * matchBytes)
	}
	for _, m := range ms {
		add(m[0], m[1], class)
	}
}

// matchBytes is the size of one match FindAllStringIndex returns (a slice header and two ints),
// for the retention test hook.
const matchBytes = 24 + 16

// secretAssignSpans adds step 3's secret assignments (the token shapes are secretPatterns).
func secretAssignSpans(add adder, v string) {
	for _, m := range secretAssign.FindAllStringSubmatchIndex(v, -1) {
		if entropy(v[m[4]:m[5]]) >= minEntropy {
			add(m[4], m[5], classSecret)
		}
	}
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

// The card and IBAN length limits.
const (
	cardMin, cardMax = 13, 19
	ibanMin, ibanMax = 15, 34
)

// cardSpans adds step 4's spans. Inside each run of digits (single space or dash separators)
// a card starts at a digit group's start and ends at any digit: the longest candidate of 13 to
// 19 digits with a card IIN prefix and a valid Luhn sum from each group start is masked. Every
// group start is tried, also one inside an earlier valid candidate, and overlapping spans merge in
// the union, so a card followed or preceded by other numbers ("4111 1111 1111 1111 22",
// "4 4111111111111111") is always covered whole, and the numbers outside it are kept.
func cardSpans(add adder, v string) {
	for _, r := range digitRun.FindAllStringIndex(v, -1) {
		var digits [cardMax]byte
		var ends [cardMax]int
		for s := r[0]; s < r[1]; s++ {
			if s > r[0] && v[s-1] >= '0' && v[s-1] <= '9' {
				continue // not a group start
			}
			if v[s] < '0' || v[s] > '9' {
				continue
			}
			n := 0
			for i := s; i < r[1] && n < cardMax; i++ {
				if c := v[i]; c >= '0' && c <= '9' {
					digits[n], ends[n] = c, i+1
					n++
				}
			}
			for k := n; k >= cardMin; k-- {
				d := string(digits[:k])
				if cardPrefix(d) && luhn(d) {
					add(s, ends[k-1], classCard)
					break
				}
			}
		}
	}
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

// ibanSpans adds step 5's spans. Inside each run of upper-case letters and digits (single
// spaces) an IBAN starts at a group start with two letters and two digits and ends at any
// character: the longest candidate of 15 to 34 characters (spaces removed) whose ISO 13616 check
// (mod 97) is 1 from each group start is masked. Every group start is tried, also one inside an
// earlier valid candidate, and overlapping spans merge, so an IBAN next to a word or a number
// ("GB82 WEST 1234 5698 7654 32 REF", "AB25 GB82WEST12345698765432") is covered whole.
func ibanSpans(add adder, v string) {
	for _, r := range alnumRun.FindAllStringIndex(v, -1) {
		var chars [ibanMax]byte
		var ends [ibanMax]int
		for s := r[0]; s+4 <= r[1]; s++ {
			if s > r[0] && v[s-1] != ' ' {
				continue // not a group start
			}
			if !isUpper(v[s]) || !isUpper(v[s+1]) || !isDigit(v[s+2]) || !isDigit(v[s+3]) {
				continue
			}
			n := 0
			for i := s; i < r[1] && n < ibanMax; i++ {
				if v[i] != ' ' {
					chars[n], ends[n] = v[i], i+1
					n++
				}
			}
			for k := n; k >= ibanMin; k-- {
				if ibanValid(string(chars[:k])) {
					add(s, ends[k-1], classIBAN)
					break
				}
			}
		}
	}
}

func isUpper(c byte) bool { return c >= 'A' && c <= 'Z' }
func isDigit(c byte) bool { return c >= '0' && c <= '9' }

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

// maxAddrText is the longest address text netip.ParseAddr accepts without a zone (an IPv4-mapped
// IPv6 address written in full).
const maxAddrText = 45

// ipSpans adds step 8's spans. A candidate is a run of address characters with a leading period
// and a trailing period or single colon trimmed ("host 10.0.0.1."). Inside it, an address may
// start at the candidate's start, right after a colon, or at a "::", and end at the candidate's
// end or just before a period or colon. The address that ends last (the earliest valid start for
// that end, at most maxAddrText long) is masked; the search then repeats on the text before it.
// So a field name and its colon before an address ("host:2001:db8::1",
// "node:2001:db8:0:0:0:0:0:1", "host:::1", "a:::ffff:10.0.0.1") and a port after it
// ("192.0.2.1.443", "2001:db8::1.443", "10.0.0.1:8080") never hide it, a leading "::" stays part
// of it, and the text around it is kept. Each address found costs at most maxAddrText parses
// per end tried, so a long run stays near linear.
func ipSpans(add adder, v string) {
	for _, re := range []*regexp.Regexp{ipv4Pattern, ipv6Pattern} {
		for _, m := range re.FindAllStringIndex(v, -1) {
			s, e := m[0], m[1]
			for s < e && v[s] == '.' {
				s++
			}
			for {
				for e > s && (v[e-1] == '.' || (v[e-1] == ':' && (e-s < 2 || v[e-2] != ':'))) {
					e--
				}
				i, j := lastAddr(v, s, e)
				if j < 0 {
					break
				}
				add(i, j, classIP)
				e = i
			}
		}
	}
}

// lastAddr finds, in v[s:e], the valid address with the latest end (the candidate's end, or just
// before a period or colon) and, for that end, the earliest start (s, right after a colon, or a
// "::"); j < 0 when there is none.
func lastAddr(v string, s, e int) (int, int) {
	for j := e; j > s; j-- {
		if j != e && v[j] != '.' && v[j] != ':' {
			continue
		}
		for i := max(s, j-maxAddrText); i < j; i++ {
			if i != s && v[i-1] != ':' && (v[i] != ':' || i+1 >= j || v[i+1] != ':') {
				continue
			}
			if _, err := netip.ParseAddr(v[i:j]); err == nil {
				return i, j
			}
		}
	}
	return -1, -1
}
