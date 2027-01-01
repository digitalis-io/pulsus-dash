package redact

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The masks.
const (
	MaskValue    = "[redacted]"
	MaskEmail    = core.MaskedEmail
	MaskSecret   = "[redacted-secret]"
	MaskCard     = "[redacted-card]"
	MaskIBAN     = "[redacted-iban]"
	MaskPhone    = "[redacted-phone]"
	MaskIP       = "[redacted-ip]"
	MaskOversize = "[redacted-oversize]"
)

// maskText is a mask of any policy: MaskValue, or one with the name of a detector or a rule.
var maskText = regexp.MustCompile(`\[redacted(-[a-z0-9-]+)?\]`)

// HasMask is whether text holds a mask, of this policy or another: then it is what was shown in place of a value, and not the value.
func HasMask(text string) bool { return maskText.MatchString(text) }

// MaxValueBytes is the largest value Apply reads, and the largest output it writes.
const MaxValueBytes = 65536

// classMasks are the masks of the built-in span classes.
var classMasks = [...]string{classSecret: MaskSecret, classCard: MaskCard, classIBAN: MaskIBAN, classEmail: MaskEmail,
	classPhone: MaskPhone, classIP: MaskIP}

// applyHook, when set (tests), runs at the start of every Apply.
var applyHook func(key, value string)

// peakHook, when set (tests), receives the largest output length an Apply reached.
var peakHook func(n int)

// retainHook, when set (tests), receives the bytes Apply holds for its union and for one
// pattern's matches.
var retainHook func(n int)

// valueRule is a compiled match: value rule and its mask.
type valueRule struct {
	re   *regexp.Regexp
	mask string
}

// compiled is an immutable policy: the floor plus one document.
type compiled struct {
	keys       map[string]struct{} // lower-cased: built-in and protected
	keyRules   []*regexp.Regexp
	phone, ip  bool
	valueRules []valueRule
}

// Compile validates d and builds its policy over the built-in floor. A failure wraps ErrPolicy
// (and the *ValidationError).
func Compile(d Doc) (Policy, error) {
	if err := d.Validate(); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrPolicy, err)
	}
	p := &compiled{keys: make(map[string]struct{}, len(builtinKeys)+len(d.ProtectedKeys)), phone: d.Detectors.Phone, ip: d.Detectors.IP}
	for _, k := range builtinKeys {
		p.keys[k] = struct{}{}
	}
	for _, k := range d.ProtectedKeys {
		p.keys[strings.ToLower(k)] = struct{}{}
	}
	for _, r := range d.Rules {
		re, err := regexp.Compile(r.Pattern)
		if err != nil {
			// Validate compiled it already.
			return nil, fmt.Errorf("%w: rule %s", ErrPolicy, r.Name)
		}
		if r.Match == matchKey {
			p.keyRules = append(p.keyRules, re)
		} else {
			p.valueRules = append(p.valueRules, valueRule{re: re, mask: "[redacted-" + r.Name + "]"})
		}
	}
	return p, nil
}

// defaultPolicy is the floor with DefaultDoc, compiled once.
var defaultPolicy = mustDefault()

func mustDefault() Policy {
	p, err := Compile(DefaultDoc())
	if err != nil {
		// The built-in document is a constant: a failure is a programming error.
		panic(err)
	}
	return p
}

// Default is the built-in floor with DefaultDoc (T16-019, T18-024): the policy of an
// organisation without a row.
func Default() Policy { return defaultPolicy }

// Apply masks value (plan #604 §3.5). A value over MaxValueBytes is [redacted-oversize]. A
// built-in or protected key, or a key a key rule matches (lower-cased; a zero-width match such
// as \b counts, so the whole value is masked), masks the whole value as [redacted]. Otherwise the
// detectors (secret, card, IBAN, e-mail, phone and ip when on) and the value rules all match the
// original value; their spans are merged where they overlap or touch, each merged span takes the
// mask of its first span (by start, then step and rule order), and the text between is kept. An
// empty value-rule match masks nothing. Past MaxValueBytes of output the value is
// [redacted-oversize]. A panic is ErrPolicy (counted, never logged with the value).
//
// Memory is bounded by the value's length, whatever the number of rules and matches: spans go
// into a union of one end and one class per start byte as they are found, and the matches of
// one pattern are released before the next.
func (p *compiled) Apply(key, value string) (out string, err error) {
	defer func() {
		if r := recover(); r != nil {
			failures.WithLabelValues("apply").Inc()
			out, err = "", ErrPolicy
		}
	}()
	if applyHook != nil {
		applyHook(key, value)
	}
	if len(value) > MaxValueBytes {
		return MaskOversize, nil
	}
	lk := strings.ToLower(key)
	if _, ok := p.keys[lk]; ok {
		return MaskValue, nil
	}
	for _, re := range p.keyRules {
		if re.MatchString(lk) {
			return MaskValue, nil
		}
	}
	u := &union{}
	p.spans(u, value)
	if u.end == nil {
		if peakHook != nil {
			peakHook(len(value))
		}
		return value, nil
	}
	return p.mask(value, u), nil
}

// union is the merged spans of one value: for each start byte, the furthest end of a span
// starting there (0: none) and the lowest class among them. 5 bytes per byte of the value.
type union struct {
	end   []int32
	class []uint8
}

func (u *union) adder(n int) adder {
	return func(s, e, class int) {
		if e <= s {
			return
		}
		if u.end == nil {
			u.end, u.class = make([]int32, n), make([]uint8, n)
			if retainHook != nil {
				retainHook(5 * n)
			}
		}
		// Classes are below 256: six detector classes and at most maxRules rules.
		c := uint8(class) // #nosec G115 -- class < classRule + maxRules
		if u.end[s] == 0 {
			u.end[s], u.class[s] = int32(e), c // #nosec G115 -- e ≤ MaxValueBytes
			return
		}
		u.end[s] = max(u.end[s], int32(e)) // #nosec G115 -- e ≤ MaxValueBytes
		u.class[s] = min(u.class[s], c)
	}
}

// spans adds every detector's and value rule's non-empty matches on v to u. A detector runs only
// when v meets a necessary condition of its pattern (#670 §3.1), so skipping it changes nothing:
// the secret assignment needs one of its keywords (any non-ASCII value runs it, as the
// case-insensitive match folds U+212A to k and U+017F to s), a card cardMin digits, an IBAN two
// letters, two digits and ibanMin of both, an e-mail an '@', a phone a '+' and 8 digits. The
// literal-prefixed secret shapes, ip and the value rules always run.
func (p *compiled) spans(u *union, v string) {
	add := u.adder(len(v))
	f := scan(v)
	all := noPrefilter
	for _, re := range secretPatterns {
		addMatches(add, re, v, classSecret)
	}
	if all || !f.ascii || hasSecretKeyword(v) {
		secretAssignSpans(add, v)
	}
	if all || f.digits >= cardMin {
		cardSpans(add, v)
	}
	if all || (f.upper >= 2 && f.digits >= 2 && f.upper+f.digits >= ibanMin) {
		ibanSpans(add, v)
	}
	if all || f.at {
		addMatches(add, emailPattern, v, classEmail)
	}
	if p.phone && (all || (f.plus && f.digits >= 8)) {
		addMatches(add, phonePattern, v, classPhone)
	}
	if p.ip {
		ipSpans(add, v)
	}
	for i, r := range p.valueRules {
		addMatches(add, r.re, v, classRule+i)
	}
}

// facts are the byte classes of a value, counted once (ASCII only).
type facts struct {
	digits, upper int  // '0'–'9', 'A'–'Z'
	at, plus      bool // '@', '+'
	ascii         bool // no byte ≥ 0x80
}

// noPrefilter is a test seam: true runs every detector (the reference).
var noPrefilter bool

// scan counts v's byte classes in one pass.
func scan(v string) facts {
	f := facts{ascii: true}
	for i := 0; i < len(v); i++ {
		switch c := v[i]; {
		case c >= '0' && c <= '9':
			f.digits++
		case c >= 'A' && c <= 'Z':
			f.upper++
		case c == '@':
			f.at = true
		case c == '+':
			f.plus = true
		case c >= 0x80:
			f.ascii = false
		}
	}
	return f
}

// secretKeywords are secretAssign's keywords, lower-case.
var secretKeywords = []string{"key", "token", "secret", "password", "passwd", "pwd", "bearer", "authorization"}

// hasSecretKeyword reports whether an ASCII value holds one of secretAssign's keywords, in any case.
func hasSecretKeyword(v string) bool {
	lv := strings.ToLower(v)
	for _, k := range secretKeywords {
		if strings.Contains(lv, k) {
			return true
		}
	}
	return false
}

func (p *compiled) maskOf(class uint8) string {
	if int(class) >= classRule {
		return p.valueRules[int(class)-classRule].mask
	}
	return classMasks[class]
}

// mask writes v with its merged spans masked, within the output budget: a run of spans that
// overlap or touch is one mask, the mask of the run's first start (its lowest class there).
func (p *compiled) mask(v string, u *union) string {
	var b strings.Builder
	peak := 0
	defer func() {
		if peakHook != nil {
			peakHook(peak)
		}
	}()
	emit := func(piece string) bool {
		if b.Len()+len(piece) > MaxValueBytes {
			return false
		}
		b.WriteString(piece)
		peak = b.Len()
		return true
	}
	pos := 0
	for i := 0; i < len(v); {
		if u.end[i] == 0 {
			i++
			continue
		}
		start, end := i, int(u.end[i])
		// Spans starting inside the run or at its end (touching) extend it.
		for j := i + 1; j <= end && j < len(v); j++ {
			if u.end[j] > 0 {
				end = max(end, int(u.end[j]))
			}
		}
		if !emit(v[pos:start]) || !emit(p.maskOf(u.class[start])) {
			return MaskOversize
		}
		pos, i = end, end
	}
	if !emit(v[pos:]) {
		return MaskOversize
	}
	return b.String()
}
