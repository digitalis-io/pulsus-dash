package policy

import (
	"errors"
	"regexp"
	"regexp/syntax"
	"slices"
	"strconv"
	"strings"
	"time"
)

// The message codes of a refused tree (§3.1).
const (
	CodeSize          = "policy.limits.size"
	CodeRoutes        = "policy.limits.routes"
	CodeDepth         = "policy.limits.depth"
	CodeMatchers      = "policy.limits.matchers"
	CodeMatcherName   = "policy.matcher.name"
	CodeMatcherValue  = "policy.matcher.value"
	CodeRegex         = "policy.matcher.regex"
	CodeTooComplex    = "policy.matcher.too_complex"
	CodeRegexTotal    = "policy.limits.regex_total"
	CodeGroupBy       = "policy.group_by.invalid"
	CodeDuration      = "policy.duration.invalid"
	CodeDurationRange = "policy.duration.range"
	CodeRoot          = "policy.root.invalid"
	CodeReceiver      = "policy.receiver.unknown"
	CodeSchema        = "policy.schema.invalid"
	// CodeOwnerNeedsIncident: an effective ownerOfOrigin without the effective groupBy
	// ["@incident"] (#703).
	CodeOwnerNeedsIncident = "policy.owner_of_origin.needs_incident"
	// The inhibition rules' codes (#635 §3.1): more than MaxInhibitRules, an invalid, repeated or
	// too long equal list, a name over MaxNameRunes runes.
	CodeInhibitLimit = "policy.limits.inhibit"
	CodeInhibitEqual = "policy.inhibit.equal"
	CodeInhibitName  = "policy.inhibit.name"
)

// The limits of a tree (§3.1).
const (
	MaxBodyBytes      = 1 << 20
	MaxRoutes         = 500
	MaxDepth          = 12
	MaxMatchers       = 32
	MaxValueBytes     = 1024
	MaxRegexBytes     = 512
	MaxRegexInst      = 2000
	MaxRegexInstTotal = 100000
	MaxGroupBy        = 32
	MaxNameRunes      = 64
	// minGroupInterval is the floor of groupInterval (ADR-0077, R4-3).
	minGroupInterval = time.Second
)

var labelName = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,127}$`)

// sortFields orders field errors by pointer, numeric segments as numbers.
func sortFields(fs []FieldError) {
	slices.SortStableFunc(fs, func(a, b FieldError) int {
		as, bs := strings.Split(a.Pointer, "/"), strings.Split(b.Pointer, "/")
		for i := 0; i < len(as) && i < len(bs); i++ {
			if as[i] == bs[i] {
				continue
			}
			an, aerr := strconv.Atoi(as[i])
			bn, berr := strconv.Atoi(bs[i])
			if aerr == nil && berr == nil {
				return an - bn
			}
			return strings.Compare(as[i], bs[i])
		}
		return len(as) - len(bs)
	})
}

// regexInst is the instruction count of a regex (RE2 syntax, simplified), or an error.
func compiledInst(v string) (int, error) {
	p, err := syntax.Parse(v, syntax.Perl)
	if err != nil {
		return 0, err
	}
	prog, err := syntax.Compile(p.Simplify())
	if err != nil {
		return 0, err
	}
	if _, err := regexp.Compile("^(?:" + v + ")$"); err != nil {
		return 0, err
	}
	return len(prog.Inst), nil
}

// validator walks a tree once.
type validator struct {
	errs   []FieldError
	routes int
	insts  int
	live   func(string) bool
}

func (v *validator) add(p, code string) { v.errs = append(v.errs, FieldError{Pointer: p, Code: code}) }

// Validate checks the tree's limits, matchers, groupBy and durations (§3.1, ADR-0077), that an
// effective ownerOfOrigin comes with the effective groupBy ["@incident"] (#703), and with live
// non-nil that every receiver names a live contact point. The errors are sorted by pointer; nil
// when the tree is valid.
func Validate(t Tree, live func(uid string) bool) []FieldError {
	v := &validator{live: live}
	v.receiver(t.Receiver, "")
	iv, rep := v.settings(t.Settings, "", DefaultTiming.GroupInterval, DefaultTiming.RepeatInterval, true)
	eff := v.owner(effective{}, t.Settings, "")
	v.routesAt(t.Routes, "", 1, iv, rep, eff)
	if v.routes > MaxRoutes {
		v.add("", CodeRoutes)
	}
	if v.insts > MaxRegexInstTotal {
		v.add("", CodeRegexTotal)
	}
	if v.errs == nil {
		return nil
	}
	sortFields(v.errs)
	return v.errs
}

func (v *validator) receiver(r *string, p string) {
	if r != nil && v.live != nil && !v.live(*r) {
		v.add(p+"/receiver", CodeReceiver)
	}
}

// settings checks a node's groupBy and durations and returns its effective interval and repeat.
func (v *validator) settings(s Settings, p string, iv, rep time.Duration, root bool) (time.Duration, time.Duration) {
	if s.GroupBy != nil {
		gb := *s.GroupBy
		ok := len(gb) <= MaxGroupBy
		seen := map[string]bool{}
		for _, n := range gb {
			if n == AllLabels || n == IncidentGroup {
				ok = ok && len(gb) == 1
				continue
			}
			ok = ok && labelName.MatchString(n) && !seen[n]
			seen[n] = true
		}
		if !ok {
			v.add(p+"/groupBy", CodeGroupBy)
		}
	}
	dur := func(s *string, name string) (time.Duration, bool) {
		if s == nil {
			return 0, false
		}
		d, err := ParseDuration(*s)
		switch {
		case errors.Is(err, ErrDurationRange):
			v.add(p+"/"+name, CodeDurationRange)
			return 0, false
		case err != nil:
			v.add(p+"/"+name, CodeDuration)
			return 0, false
		}
		return d, true
	}
	dur(s.GroupWait, "groupWait")
	i, iSet := dur(s.GroupInterval, "groupInterval")
	r, rSet := dur(s.RepeatInterval, "repeatInterval")
	if iSet {
		if i < minGroupInterval {
			v.add(p+"/groupInterval", CodeDurationRange)
			iSet = false
		} else {
			iv = i
		}
	}
	if rSet {
		rep = r
	}
	if (iSet || rSet || root) && rep < iv {
		if rSet {
			v.add(p+"/repeatInterval", CodeDurationRange)
		} else {
			v.add(p+"/groupInterval", CodeDurationRange)
		}
	}
	return iv, rep
}

// effective is a node's effective groupBy ["@incident"] and ownerOfOrigin (the root's defaults:
// groupBy [alertname], ownerOfOrigin false).
type effective struct{ incident, owner bool }

// owner applies a node's settings over its parent's effective ones and checks that an effective
// ownerOfOrigin groups by incident.
func (v *validator) owner(parent effective, s Settings, p string) effective {
	e := parent
	if s.GroupBy != nil {
		e.incident = len(*s.GroupBy) == 1 && (*s.GroupBy)[0] == IncidentGroup
	}
	if s.OwnerOfOrigin != nil {
		e.owner = *s.OwnerOfOrigin
	}
	if e.owner && !e.incident {
		v.add(p+"/ownerOfOrigin", CodeOwnerNeedsIncident)
	}
	return e
}

func (v *validator) routesAt(rs []Route, p string, depth int, iv, rep time.Duration, parent effective) {
	for i := range rs {
		r := &rs[i]
		rp := p + "/routes/" + strconv.Itoa(i)
		v.routes++
		if depth > MaxDepth {
			v.add(rp, CodeDepth)
			return
		}
		v.matchers(r.Matchers, rp)
		v.receiver(r.Receiver, rp)
		civ, crep := v.settings(r.Settings, rp, iv, rep, false)
		v.routesAt(r.Routes, rp, depth+1, civ, crep, v.owner(parent, r.Settings, rp))
	}
}

func (v *validator) matchers(ms []Matcher, p string) {
	if len(ms) > MaxMatchers {
		v.add(p+"/matchers", CodeMatchers)
		return
	}
	for i, m := range ms {
		mp := p + "/matchers/" + strconv.Itoa(i)
		if !labelName.MatchString(m.Name) {
			v.add(mp+"/name", CodeMatcherName)
		}
		if strings.IndexByte(m.Value, 0) >= 0 {
			v.add(mp+"/value", CodeMatcherValue)
			continue
		}
		if m.Op == "=~" || m.Op == "!~" {
			if len(m.Value) > MaxRegexBytes {
				v.add(mp+"/value", CodeRegex)
				continue
			}
			n, err := compiledInst(m.Value)
			switch {
			case err != nil:
				v.add(mp+"/value", CodeRegex)
			case n > MaxRegexInst:
				v.add(mp+"/value", CodeTooComplex)
			default:
				v.insts += n
			}
			continue
		}
		if len(m.Value) > MaxValueBytes {
			v.add(mp+"/value", CodeMatcherValue)
		}
	}
}
