package redact

import (
	"cmp"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// The masks.
const (
	MaskValue    = "[redacted]"
	MaskEmail    = "[redacted-email]"
	MaskSecret   = "[redacted-secret]"
	MaskCard     = "[redacted-card]"
	MaskIBAN     = "[redacted-iban]"
	MaskPhone    = "[redacted-phone]"
	MaskIP       = "[redacted-ip]"
	MaskOversize = "[redacted-oversize]"
)

// MaxValueBytes is the largest value Apply reads, and the largest output it writes.
const MaxValueBytes = 65536

// classMasks are the masks of the built-in span classes.
var classMasks = [...]string{classSecret: MaskSecret, classCard: MaskCard, classIBAN: MaskIBAN, classEmail: MaskEmail,
	classPhone: MaskPhone, classIP: MaskIP}

// applyHook, when set (tests), runs at the start of every Apply.
var applyHook func(key, value string)

// peakHook, when set (tests), receives the largest output length an Apply reached.
var peakHook func(n int)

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
// built-in or protected key, or a key a key rule matches (lower-cased), masks the whole value as
// [redacted]. Otherwise the detectors (secret, card, IBAN, e-mail, phone and ip when on) and the
// value rules all match the original value; their spans are merged where they overlap or touch,
// each merged span takes the mask of its first span (by start, then step and rule order), and
// the text between is kept. Past MaxValueBytes of output the value is [redacted-oversize]. A
// panic is ErrPolicy (counted, never logged with the value).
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
	spans := p.spans(value)
	if len(spans) == 0 {
		if peakHook != nil {
			peakHook(len(value))
		}
		return value, nil
	}
	return p.mask(value, spans), nil
}

// spans are every detector's and value rule's non-empty matches on v, sorted by start and
// priority.
func (p *compiled) spans(v string) []span {
	s := make([]span, 0, 8)
	s = secretSpans(s, v)
	s = cardSpans(s, v)
	s = ibanSpans(s, v)
	s = appendMatches(s, emailPattern, v, classEmail)
	if p.phone {
		s = appendMatches(s, phonePattern, v, classPhone)
	}
	if p.ip {
		s = ipSpans(s, v)
	}
	for i, r := range p.valueRules {
		s = appendMatches(s, r.re, v, classRule+i)
	}
	slices.SortFunc(s, func(a, b span) int {
		if c := cmp.Compare(a.start, b.start); c != 0 {
			return c
		}
		return cmp.Compare(a.priority, b.priority)
	})
	return s
}

func (p *compiled) maskOf(priority int) string {
	if priority >= classRule {
		return p.valueRules[priority-classRule].mask
	}
	return classMasks[priority]
}

// mask writes v with its merged spans masked, within the output budget.
func (p *compiled) mask(v string, spans []span) string {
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
	for i := 0; i < len(spans); {
		first := spans[i]
		end := first.end
		j := i + 1
		for j < len(spans) && spans[j].start <= end {
			end = max(end, spans[j].end)
			j++
		}
		// Spans are sorted by start, and pos is the end of the previous merged span, which no
		// later span starts before.
		if !emit(v[pos:first.start]) || !emit(p.maskOf(first.priority)) {
			return MaskOversize
		}
		pos, i = end, j
	}
	if !emit(v[pos:]) {
		return MaskOversize
	}
	return b.String()
}
