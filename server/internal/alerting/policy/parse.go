package policy

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// The parser reads the tree member by member so that it can refuse what encoding/json accepts: a
// member name in another case, a repeated member, a null and a value of the wrong type are all
// policy.schema.invalid at their pointer (§3.1).

// member is one member of a JSON object, in document order.
type member struct {
	name string
	raw  json.RawMessage
}

func escapePointer(s string) string {
	return strings.NewReplacer("~", "~0", "/", "~1").Replace(s)
}

func schemaErr(ptr string) []FieldError { return []FieldError{{Pointer: ptr, Code: CodeSchema}} }

// members reads raw as one JSON object; nil and false for anything else (null included) or a
// repeated member.
func members(raw json.RawMessage) ([]member, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.Token()
	if err != nil || tok != json.Delim('{') {
		return nil, false
	}
	var out []member
	seen := map[string]bool{}
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return nil, false
		}
		name, ok := tok.(string)
		if !ok || seen[name] {
			return nil, false
		}
		seen[name] = true
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return nil, false
		}
		out = append(out, member{name: name, raw: v})
	}
	if tok, err := dec.Token(); err != nil || tok != json.Delim('}') {
		return nil, false
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, false
	}
	return out, true
}

// elements reads raw as one JSON array.
func elements(raw json.RawMessage) ([]json.RawMessage, bool) {
	if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("[")) {
		return nil, false
	}
	var out []json.RawMessage
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, false
	}
	return out, true
}

func str(raw json.RawMessage) (string, bool) {
	if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte(`"`)) {
		return "", false
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", false
	}
	return s, true
}

// text is str for a member stored as is (a name, a receiver, a groupBy label, a duration): a NUL,
// which jsonb cannot hold, is refused like a wrong type.
func text(raw json.RawMessage) (string, bool) {
	s, ok := str(raw)
	if !ok || strings.IndexByte(s, 0) >= 0 {
		return "", false
	}
	return s, true
}

func boolean(raw json.RawMessage) (bool, bool) {
	switch string(bytes.TrimSpace(raw)) {
	case "true":
		return true, true
	case "false":
		return false, true
	}
	return false, false
}

// ParseTree reads a tree strictly (§3.1): an unknown or case-variant member, a repeated member, a
// null or a wrong type is policy.schema.invalid at its pointer; matchers or continue on the root
// are policy.root.invalid. A route's id is read-only and ignored. The limits and values are
// Validate's. The errors are sorted by pointer.
func ParseTree(raw []byte) (Tree, []FieldError) {
	ms, ok := members(raw)
	if !ok {
		return Tree{}, schemaErr("")
	}
	t := Tree{Routes: []Route{}}
	var errs []FieldError
	for _, m := range ms {
		p := "/" + escapePointer(m.name)
		switch m.name {
		case "matchers", "continue":
			errs = append(errs, FieldError{Pointer: p, Code: CodeRoot})
		case "receiver":
			s, ok := text(m.raw)
			if !ok {
				errs = append(errs, schemaErr(p)...)
				continue
			}
			t.Receiver = &s
		case "routes":
			rs, fe := parseRoutes(m.raw, p, 1)
			errs = append(errs, fe...)
			t.Routes = rs
		case "inhibitRules":
			ir, fe := parseInhibitRules(m.raw, p)
			errs = append(errs, fe...)
			t.InhibitRules = ir
		default:
			if fe := parseSetting(&t.Settings, m, p); fe != nil {
				errs = append(errs, fe...)
			}
		}
	}
	if errs != nil {
		sortFields(errs)
		return Tree{}, errs
	}
	return t, nil
}

// parseSetting reads one inheritable setting; an unknown member is policy.schema.invalid.
func parseSetting(s *Settings, m member, p string) []FieldError {
	switch m.name {
	case "groupBy":
		es, ok := elements(m.raw)
		if !ok {
			return schemaErr(p)
		}
		gb := make([]string, 0, len(es))
		for i, e := range es {
			v, ok := text(e)
			if !ok {
				return schemaErr(p + "/" + strconv.Itoa(i))
			}
			gb = append(gb, v)
		}
		s.GroupBy = &gb
	case "ownerOfOrigin":
		b, ok := boolean(m.raw)
		if !ok {
			return schemaErr(p)
		}
		s.OwnerOfOrigin = &b
	case "groupWait", "groupInterval", "repeatInterval":
		v, ok := text(m.raw)
		if !ok {
			return schemaErr(p)
		}
		switch m.name {
		case "groupWait":
			s.GroupWait = &v
		case "groupInterval":
			s.GroupInterval = &v
		default:
			s.RepeatInterval = &v
		}
	default:
		return schemaErr(p)
	}
	return nil
}

// parseRoutes reads a routes array at depth (1 for the root's children). Past MaxDepth the
// children are not read: the depth limit is reported at the first route past it.
func parseRoutes(raw json.RawMessage, p string, depth int) ([]Route, []FieldError) {
	es, ok := elements(raw)
	if !ok {
		return []Route{}, schemaErr(p)
	}
	out := make([]Route, 0, len(es))
	var errs []FieldError
	for i, e := range es {
		rp := p + "/" + strconv.Itoa(i)
		if depth > MaxDepth {
			return out, []FieldError{{Pointer: rp, Code: CodeDepth}}
		}
		r, fe := parseRoute(e, rp, depth)
		errs = append(errs, fe...)
		out = append(out, r)
	}
	return out, errs
}

func parseRoute(raw json.RawMessage, p string, depth int) (Route, []FieldError) {
	r := Route{Matchers: []Matcher{}, Routes: []Route{}}
	ms, ok := members(raw)
	if !ok {
		return r, schemaErr(p)
	}
	var errs []FieldError
	for _, m := range ms {
		mp := p + "/" + escapePointer(m.name)
		switch m.name {
		case "id":
			if _, ok := text(m.raw); !ok {
				errs = append(errs, schemaErr(mp)...)
			}
		case "name":
			s, ok := text(m.raw)
			if !ok || utf8.RuneCountInString(s) > MaxNameRunes {
				errs = append(errs, schemaErr(mp)...)
				continue
			}
			r.Name = s
		case "continue":
			b, ok := boolean(m.raw)
			if !ok {
				errs = append(errs, schemaErr(mp)...)
				continue
			}
			r.Continue = b
		case "receiver":
			s, ok := text(m.raw)
			if !ok {
				errs = append(errs, schemaErr(mp)...)
				continue
			}
			r.Receiver = &s
		case "matchers":
			mt, fe := parseMatchers(m.raw, mp)
			errs = append(errs, fe...)
			r.Matchers = mt
		case "routes":
			rs, fe := parseRoutes(m.raw, mp, depth+1)
			errs = append(errs, fe...)
			r.Routes = rs
		default:
			errs = append(errs, parseSetting(&r.Settings, m, mp)...)
		}
	}
	return r, errs
}

var matcherOps = []string{"=", "!=", "=~", "!~"}

func parseMatchers(raw json.RawMessage, p string) ([]Matcher, []FieldError) {
	es, ok := elements(raw)
	if !ok {
		return []Matcher{}, schemaErr(p)
	}
	out := make([]Matcher, 0, len(es))
	var errs []FieldError
	for i, e := range es {
		mp := p + "/" + strconv.Itoa(i)
		ms, ok := members(e)
		if !ok {
			errs = append(errs, schemaErr(mp)...)
			continue
		}
		var m Matcher
		seen := 0
		for _, x := range ms {
			xp := mp + "/" + escapePointer(x.name)
			s, ok := str(x.raw)
			switch {
			case !ok || (x.name != "name" && x.name != "op" && x.name != "value"):
				errs = append(errs, schemaErr(xp)...)
				continue
			case x.name == "name":
				m.Name = s
			case x.name == "op":
				if !slices.Contains(matcherOps, s) {
					errs = append(errs, schemaErr(xp)...)
					continue
				}
				m.Op = s
			default:
				m.Value = s
			}
			seen++
		}
		if seen != 3 && len(errs) == 0 {
			errs = append(errs, schemaErr(mp)...)
		}
		out = append(out, m)
	}
	return out, errs
}

// parseInhibitRules reads the inhibitRules array (#635 §3.1): each rule an object of id
// (read-only, ignored), name, sourceMatchers, targetMatchers and equal; a null, an unknown or
// repeated member or a wrong type is policy.schema.invalid at its pointer. The name's length and
// the limits are Validate's.
func parseInhibitRules(raw json.RawMessage, p string) ([]InhibitRule, []FieldError) {
	es, ok := elements(raw)
	if !ok {
		return nil, schemaErr(p)
	}
	out := make([]InhibitRule, 0, len(es))
	var errs []FieldError
	for i, e := range es {
		rp := p + "/" + strconv.Itoa(i)
		r := InhibitRule{SourceMatchers: []Matcher{}, TargetMatchers: []Matcher{}, Equal: []string{}}
		ms, ok := members(e)
		if !ok {
			errs = append(errs, schemaErr(rp)...)
			out = append(out, r)
			continue
		}
		for _, m := range ms {
			mp := rp + "/" + escapePointer(m.name)
			switch m.name {
			case "id":
				if _, ok := text(m.raw); !ok {
					errs = append(errs, schemaErr(mp)...)
				}
			case "name":
				s, ok := text(m.raw)
				if !ok {
					errs = append(errs, schemaErr(mp)...)
					continue
				}
				r.Name = s
			case "sourceMatchers", "targetMatchers":
				mt, fe := parseMatchers(m.raw, mp)
				errs = append(errs, fe...)
				if m.name == "sourceMatchers" {
					r.SourceMatchers = mt
				} else {
					r.TargetMatchers = mt
				}
			case "equal":
				vs, ok := elements(m.raw)
				if !ok {
					errs = append(errs, schemaErr(mp)...)
					continue
				}
				eq := make([]string, 0, len(vs))
				for j, v := range vs {
					s, ok := text(v)
					if !ok {
						errs = append(errs, schemaErr(mp+"/"+strconv.Itoa(j))...)
						continue
					}
					eq = append(eq, s)
				}
				r.Equal = eq
			default:
				errs = append(errs, schemaErr(mp)...)
			}
		}
		out = append(out, r)
	}
	return out, errs
}
