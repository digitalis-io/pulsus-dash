package spec

import (
	"cmp"
	"math"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// FieldConfig is a panel's field configuration (board spec v31, the field-config version, #421;
// from v36, the table-fields version, a table's too, and from v39, the
// tile-fields version, a gauge's, bullet's, bar gauge's, bar chart's and pie's; T28 §6, T28-001):
// defaults for every field, then overrides in list order. Which kind takes which property is fieldKindProps.
type FieldConfig struct {
	Defaults  *FieldDefaults  `json:"defaults,omitempty"`
	Overrides []FieldOverride `json:"overrides,omitempty"`
}

// FieldDefaults are the panel's field defaults (T28-003): decimals, min and max (line only) and
// the no-value text.
type FieldDefaults struct {
	Decimals *float64 `json:"decimals,omitempty"`
	Min      *float64 `json:"min,omitempty"`
	Max      *float64 `json:"max,omitempty"`
	NoValue  *string  `json:"noValue,omitempty"`
	// Colour is every tile's of a stat (board spec v42, the field-colour version, T28-004) and every bar's of a
	// bar gauge (v45, the colour-by-value version).
	Colour *FieldColour `json:"colour,omitempty"`
	// Mappings say what a value shows (board spec v43, T28-005).
	Mappings []FieldMapping `json:"mappings,omitzero"`
}

// FieldColour is a colour of its own for a series, a tile, a bar or a slice (board spec v42, the
// field-colour version, #888, T28-004): Mode fixed and one of the eight series tokens, never a
// state's colour and never a hex value (VL-002, VL-003); or on a bar gauge Mode value without a token, its value's
// colour on its scale (board spec v45, the colour-by-value version, #422, T30-002).
type FieldColour struct {
	Mode  string  `json:"mode"`
	Token *string `json:"token,omitempty"`
}

// FieldOverride sets Set on the fields Match selects (T28-001).
type FieldOverride struct {
	Match FieldMatcher `json:"match"`
	Set   FieldProps   `json:"set"`
}

// FieldMatcher selects fields (T28-002): by name, regex (Pattern), type or query (Ref); exactly
// the member of its By.
type FieldMatcher struct {
	By      string  `json:"by"`
	Name    *string `json:"name,omitempty"`
	Pattern *string `json:"pattern,omitempty"`
	Type    *string `json:"type,omitempty"`
	Ref     *string `json:"ref,omitempty"`
}

// FieldProps are an override's properties (T28-003, T28-006, T27-006).
type FieldProps struct {
	Unit          *PanelUnit `json:"unit,omitempty"`
	Decimals      *float64   `json:"decimals,omitempty"`
	Min           *float64   `json:"min,omitempty"`
	Max           *float64   `json:"max,omitempty"`
	NoValue       *string    `json:"noValue,omitempty"`
	DisplayName   *string    `json:"displayName,omitempty"`
	AxisPlacement *string    `json:"axisPlacement,omitempty"`
	// Style is a line series' own style (board spec v34, #565): the keys of lineStyleShape.
	Style *Options `json:"style,omitempty"`
	// Colour is the field's own (board spec v42, T28-004).
	Colour *FieldColour `json:"colour,omitempty"`
	// Mappings replace the ones before them whole (board spec v43, T28-005); an empty list is stored, and
	// means none.
	Mappings []FieldMapping `json:"mappings,omitzero"`
	// Thresholds judge the field in place of the panel's, whole, in its own unit (board spec v44, #422, T28-003).
	Thresholds *Thresholds `json:"thresholds,omitempty"`
}

// FieldMapping says what one of a field's values shows (board spec v43, the field-mappings version, #423,
// VIZ-141, T28-005): a text in place of the number, a colour, or both. The first one of a list that matches
// a value is taken whole.
type FieldMapping struct {
	Match  FieldMatch     `json:"match"`
	Text   *string        `json:"text,omitempty"`
	Colour *MappingColour `json:"colour,omitempty"`
}

// FieldMatch is what a FieldMapping matches, exactly the members of its Kind: value (Value), range (Gt or
// Gte, Lt or Lte, at least one), text (Text, an empty one for an empty cell) or regex (Pattern, the portable
// subset on the whole text).
type FieldMatch struct {
	Kind    string   `json:"kind"`
	Value   *float64 `json:"value,omitempty"`
	Gt      *float64 `json:"gt,omitempty"`
	Gte     *float64 `json:"gte,omitempty"`
	Lt      *float64 `json:"lt,omitempty"`
	Lte     *float64 `json:"lte,omitempty"`
	Text    *string  `json:"text,omitempty"`
	Pattern *string  `json:"pattern,omitempty"`
}

// The field rules (board spec v31, #421, T28 §6, T28-008; the client's boards/fields.ts
// checkFields): at most 32 overrides, each setting 1 to 24 properties; names and display names of
// 1 to 256 code points; a no-value text of at most 64; decimals an integer 0 to 10; min and max
// with |v| <= 1e15 and min < max in one object.
const (
	maxFieldOverrides   = 32
	maxFieldProps       = 24
	maxFieldNameRunes   = 256
	maxNoValueRunes     = 64
	maxFieldPatternRune = 200
	maxFieldRepeat      = 16
	fieldLimit          = 1e15
)

var (
	fieldMatchers   = []string{"name", "regex", "type", "query"}
	fieldTypes      = []string{"number", "string", "time", "boolean"}
	fieldRefs       = []string{"A", "B", "C", "D"}
	fieldPlacements = []string{"left", "right", "hidden"}
	fieldColourMode = []string{"fixed"}
	barColourMode   = []string{"fixed", "value"}
	seriesTokens    = []string{"series-1", "series-2", "series-3", "series-4", "series-5", "series-6", "series-7", "series-8"}
	// calmTokens are the ones a stat's tile may take: the ground of the others reads as a warning
	// or a failure (T22-023; the client's CALM_TOKENS).
	calmTokens = []string{"series-1", "series-3", "series-4", "series-5", "series-7"}
	// calmIndices are calmTokens as a mapping's colour names them.
	calmIndices = []float64{0, 2, 3, 4, 6}
	tileProps   = kindProps{defaults: []string{"decimals", "noValue", "mappings"},
		set: []string{"unit", "decimals", "min", "max", "noValue", "displayName", "mappings", "thresholds"}}
	categoryProps = kindProps{defaults: []string{"decimals", "noValue", "mappings"},
		set: []string{"decimals", "noValue", "displayName", "colour", "mappings"}}
	// fieldKindProps are the kinds that take vis.fields, and the properties each takes in its
	// defaults and in an override's set (the client's boards/fields.ts FIELD_KIND_PROPS). A stat's
	// min and max live in its options (T28-003), as a gauge's, a bullet's and a bar gauge's do (v39);
	// a table's fields are its columns (v36); the bars of a bar chart and the slices of a pie share
	// one unit and one scale (v39). A colour of its own (v42) is for a line's series, a stat's tiles and a bar
	// gauge's bars, all of them too (v45), and other bars and slices; a gauge, a bullet and a table are coloured by state. Every one of them takes
	// value mappings (v43), as it does decimals and a no-value text. Thresholds of its own (v44) are for a tile, a bar
	// of a bar gauge and a table's column: a line's are lines across one axis, and bars and slices share one unit;
	// those of every field are the panel's. Any other property is an unknown key at its place,
	// as vis.fields is on any other kind (T28 §6 says why).
	fieldKindProps = map[string]kindProps{
		"line": {defaults: []string{"decimals", "min", "max", "noValue", "mappings"},
			set: []string{"unit", "decimals", "min", "max", "noValue", "displayName", "axisPlacement", "style", "colour", "mappings"}},
		"stat": {defaults: []string{"decimals", "noValue", "colour", "mappings"},
			set: append(slices.Clone(tileProps.set), "colour")},
		"gauge":    tileProps,
		"bullet":   tileProps,
		"bargauge": {defaults: append(slices.Clone(tileProps.defaults), "colour"), set: append(slices.Clone(tileProps.set), "colour")},
		"barchart": categoryProps,
		"pie":      categoryProps,
		"table": {defaults: []string{"decimals", "noValue", "mappings"},
			set: []string{"unit", "decimals", "noValue", "displayName", "mappings", "thresholds"}},
	}
	// dateUnitIDs are the units of a number that is a time (board spec v36): milliseconds and
	// seconds since 1970. Only a table's override takes one; elsewhere they are unknown units.
	dateUnitIDs   = []string{"dateTime", "dateTimeSeconds"}
	columnUnitIDs = slices.Concat(unitIDs, dateUnitIDs)
	// regexEscapes are the characters a backslash may escape outside a class (R3); classEscapes
	// inside one (no \D or \W, and -).
	regexEscapes = "dDwWtfv^$\\.*+?()[]{}|/"
	classEscapes = "dwtfv^$\\.*+?()[]{}|/-"
)

// kindProps are the field properties one kind takes.
type kindProps struct{ defaults, set []string }

// lineTerminator reports U+000A, U+000D, U+2028 or U+2029 (a raw one is refused, R4; a name's is
// read as a space).
func lineTerminator(r rune) bool { return r == '\n' || r == '\r' || r == '\u2028' || r == '\u2029' }

// repeatLength is the length of {n}, {n,} or {n,m} at r[i] with n <= m <= 16 and no leading zero,
// or 0 (R5).
func repeatLength(r []rune, i int) int {
	j := i + 1
	num := func() (int, bool) {
		from := j
		for j < len(r) && r[j] >= '0' && r[j] <= '9' {
			j++
		}
		n := j - from
		if n == 0 || n > 3 || (n > 1 && r[from] == '0') {
			return 0, false
		}
		v, _ := strconv.Atoi(string(r[from:j]))
		return v, true
	}
	n, ok := num()
	if !ok || n > maxFieldRepeat {
		return 0
	}
	if j < len(r) && r[j] == ',' {
		j++
		if j < len(r) && r[j] != '}' {
			m, ok := num()
			if !ok || m > maxFieldRepeat || m < n {
				return 0
			}
		}
	}
	if j < len(r) && r[j] == '}' {
		return j + 1 - i
	}
	return 0
}

// classEnd is the index after the class starting at r[i] ('['), or -1 when R3 or R4 refuses it;
// an unclosed class ends the pattern (the compile refuses it, R7).
func classEnd(r []rune, i int) int {
	j := i + 1
	if j < len(r) && r[j] == '^' {
		j++
	}
	if j < len(r) && r[j] == ']' {
		return -1
	}
	for ; j < len(r); j++ {
		c := r[j]
		switch {
		case lineTerminator(c) || c == '[':
			return -1
		case c == '\\':
			if j+1 >= len(r) || !strings.ContainsRune(classEscapes, r[j+1]) {
				return -1
			}
			j++
		case c == ']':
			return j + 1
		case (c == '&' || c == '-' || c == '~') && j+1 < len(r) && r[j+1] == c:
			return -1
		}
	}
	return len(r)
}

// portableSyntax reports whether R1 to R6 accept p (T28-002): 1 to 200 code points; no (?
// other than (?:; only the subset's escapes; no raw line terminator, no class starting [] or
// [^], no [, &&, -- or ~~ in a class; every { a repeat {n}, {n,} or {n,m} with n <= m <= 16, no
// unescaped } or ] outside a class; no quantifier on a group that holds one.
func portableSyntax(p string) bool {
	r := []rune(p)
	if len(r) == 0 || len(r) > maxFieldPatternRune {
		return false
	}
	var groups []bool // per open group: whether it holds a quantifier
	quantifiedGroup := false
	for i := 0; i < len(r); {
		c := r[i]
		if lineTerminator(c) {
			return false
		}
		closed := false
		switch c {
		case '\\':
			if i+1 >= len(r) || !strings.ContainsRune(regexEscapes, r[i+1]) {
				return false
			}
			i += 2
		case '[':
			end := classEnd(r, i)
			if end < 0 {
				return false
			}
			i = end
		case ']', '}':
			return false
		case '(':
			if i+1 < len(r) && r[i+1] == '?' {
				if i+2 >= len(r) || r[i+2] != ':' {
					return false
				}
				i += 3
			} else {
				i++
			}
			groups = append(groups, false)
		case ')':
			if n := len(groups); n > 0 {
				q := groups[n-1]
				groups = groups[:n-1]
				if q && len(groups) > 0 {
					groups[len(groups)-1] = true
				}
				quantifiedGroup = q
				closed = true
			}
			i++
		case '*', '+', '?', '{':
			n := 1
			if c == '{' {
				n = repeatLength(r, i)
			}
			if n == 0 || quantifiedGroup {
				return false
			}
			if len(groups) > 0 {
				groups[len(groups)-1] = true
			}
			i += n
			if i < len(r) && r[i] == '?' {
				i++
			}
		default:
			i++
		}
		if !closed {
			quantifiedGroup = false
		}
	}
	return true
}

// portableRegexIssue reports whether the portable rules refuse p (T28-002; the client's
// vis/fields.ts portableRegexIssue): R1 to R6 (portableSyntax), then R7, Go's compile of the full
// match ^(?:p)$. The subset compiles alike in Go, the browser's Pike VM and Rust's regex.
func portableRegexIssue(p string) bool {
	if !portableSyntax(p) {
		return true
	}
	_, err := regexp.Compile("^(?:" + p + ")$")
	return err != nil
}

// fieldDecimalsValid reports a decimals member valid: an integer 0 to 10.
func fieldDecimalsValid(d float64) bool { return d == math.Trunc(d) && d >= 0 && d <= 10 }

// fieldBounds checks min and max of one object at pointer: each |v| <= 1e15, and min < max (else
// max is invalid).
func (v *validator) fieldBounds(pointer string, lo, hi *float64) {
	ok := func(p *float64) bool { return p == nil || math.Abs(*p) <= fieldLimit }
	if !ok(lo) {
		v.add(pointer+"/min", "board.fields.min.invalid")
	}
	switch {
	case !ok(hi):
		v.add(pointer+"/max", "board.fields.max.invalid")
	case lo != nil && hi != nil && ok(lo) && !(*lo < *hi):
		v.add(pointer+"/max", "board.fields.max.invalid")
	}
}

func runesWithin(key string, lo, hi int) func(string) string {
	return func(s string) string {
		if n := utf8.RuneCountInString(s); n < lo || n > hi {
			return key
		}
		return ""
	}
}

// fieldConfig checks a panel's field configuration (board spec v31, #421, T28 §6), after its axes:
// only the kinds of fieldKindProps take one (else an unknown key at fields); the defaults, then the
// override count and each override's matcher and properties in member order. A property the kind
// doesn't take is an unknown key.
func (v *validator) fieldConfig(pointer, kind string, f FieldConfig) {
	takes, ok := fieldKindProps[kind]
	if !ok {
		v.add(pointer, keyUnknownKey)
		return
	}
	if d := f.Defaults; d != nil {
		dp := pointer + "/defaults"
		if d.Decimals != nil && !fieldDecimalsValid(*d.Decimals) {
			v.add(dp+"/decimals", "board.fields.decimals.invalid")
		}
		v.fieldLimits(dp, takes.defaults, d.Min, d.Max)
		if d.NoValue != nil {
			v.str(dp+"/noValue", *d.NoValue, runesWithin("board.fields.noValue.invalid", 0, maxNoValueRunes))
		}
		v.fieldColour(dp+"/colour", kind, takes.defaults, d.Colour)
		v.fieldMappings(dp+"/mappings", d.Mappings)
	}
	if len(f.Overrides) > maxFieldOverrides {
		v.add(pointer+"/overrides", "board.fields.overrides.count")
	}
	for i, o := range f.Overrides {
		op := pointer + "/overrides/" + strconv.Itoa(i)
		v.fieldMatcher(op+"/match", o.Match)
		v.fieldProps(op+"/set", o.Set, kind, takes.set)
	}
}

// fieldColour checks a colour of its own where the kind takes one, else it is an unknown key: mode
// fixed and a series token, of a stat one of calmTokens, or on a bar gauge mode value, which has none. Only fixed needs a token, so that a later mode
// without one is refused for its mode alone, by which a client knows a newer board (T11-016).
func (v *validator) fieldColour(pointer, kind string, takes []string, c *FieldColour) {
	if c == nil {
		return
	}
	if !slices.Contains(takes, "colour") {
		v.add(pointer, keyUnknownKey)
		return
	}
	tokens := seriesTokens
	if kind == "stat" {
		tokens = calmTokens
	}
	modes := fieldColourMode
	if kind == "bargauge" {
		modes = barColourMode
	}
	const bad = "board.fields.colour.invalid"
	v.str(pointer+"/mode", c.Mode, oneOf(modes, bad))
	switch {
	case c.Mode == "value" && kind == "bargauge":
		if c.Token != nil {
			v.add(pointer+"/token", keyUnknownKey)
		}
	case c.Token != nil:
		v.str(pointer+"/token", *c.Token, oneOf(tokens, bad))
	case c.Mode == "fixed":
		v.add(pointer+"/token", keyRequired)
	}
}

// fieldMappings checks a list of value mappings (board spec v43, T28-005; the client's mappings): at most 32,
// and of each the first of its members at fault, in the order match, text, colour.
func (v *validator) fieldMappings(pointer string, ms []FieldMapping) {
	const bad = "board.fields.mappings.invalid"
	if len(ms) > maxMappings {
		v.add(pointer, "board.fields.mappings.count")
		return
	}
	for i, m := range ms {
		p := pointer + "/" + strconv.Itoa(i)
		switch {
		case !fieldMatchValid(m.Match):
			v.add(p+"/match", bad)
		case hasNUL(m.Match.Text), hasNUL(m.Match.Pattern):
			v.add(p+"/match", "board.string.nul")
		case m.Text != nil && (strings.TrimSpace(*m.Text) == "" || utf8.RuneCountInString(*m.Text) > maxMappingTextRunes):
			v.add(p+"/text", bad)
		case hasNUL(m.Text):
			v.add(p+"/text", "board.string.nul")
		case m.Text == nil && m.Colour == nil, m.Colour != nil && !mappedColourValid(*m.Colour):
			v.add(p+"/colour", bad)
		}
	}
}

// fieldMatchValid reports a match valid: a listed kind with its own members only; numbers with |v| <= 1e15; a
// range of at least one bound, one for each side, the low one under the high one; a text of at most 256 code
// points; a pattern of the portable subset.
func fieldMatchValid(m FieldMatch) bool {
	for _, n := range []*float64{m.Value, m.Gt, m.Gte, m.Lt, m.Lte} {
		if n != nil && math.Abs(*n) > fieldLimit {
			return false
		}
	}
	bounds := m.Gt != nil || m.Gte != nil || m.Lt != nil || m.Lte != nil
	value, text, pattern := m.Value != nil, m.Text != nil, m.Pattern != nil
	switch m.Kind {
	case "value":
		return value && !bounds && !text && !pattern
	case "range":
		if !bounds || value || text || pattern || (m.Gt != nil && m.Gte != nil) || (m.Lt != nil && m.Lte != nil) {
			return false
		}
		lo, hi := cmp.Or(m.Gt, m.Gte), cmp.Or(m.Lt, m.Lte)
		return lo == nil || hi == nil || *lo < *hi
	case "text":
		return text && !value && !bounds && !pattern && utf8.RuneCountInString(*m.Text) <= maxFieldNameRunes
	case "regex":
		return pattern && !value && !bounds && !text && !portableRegexIssue(*m.Pattern)
	}
	return false
}

// mappedColourValid reports a mapping's colour valid: a health state, or the index of a series colour that no
// one reads as a warning or a failure (calmTokens, T22-023), on every kind.
func mappedColourValid(c MappingColour) bool {
	switch c.Role {
	case "state":
		return c.State != nil && c.Index == nil && slices.Contains(healthStates, *c.State)
	case "series":
		return c.Index != nil && c.State == nil && slices.Contains(calmIndices, *c.Index)
	}
	return false
}

// fieldLimits checks min and max where the kind takes them (fieldBounds); else each is an unknown key.
func (v *validator) fieldLimits(pointer string, takes []string, lo, hi *float64) {
	if slices.Contains(takes, "min") {
		v.fieldBounds(pointer, lo, hi)
		return
	}
	if lo != nil {
		v.add(pointer+"/min", keyUnknownKey)
	}
	if hi != nil {
		v.add(pointer+"/max", keyUnknownKey)
	}
}

// fieldMatcher checks an override's matcher (T28-002): a listed by, exactly its member, and the
// member's value.
func (v *validator) fieldMatcher(mp string, m FieldMatcher) {
	const bad = "board.fields.match.invalid"
	if !slices.Contains(fieldMatchers, m.By) {
		v.str(mp+"/by", m.By, oneOf(fieldMatchers, bad))
		return
	}
	members := []struct {
		name, by string
		value    *string
	}{{"name", "name", m.Name}, {"pattern", "regex", m.Pattern}, {"type", "type", m.Type}, {"ref", "query", m.Ref}}
	var own *string
	ownName := ""
	for _, x := range members {
		switch {
		case x.by == m.By:
			own, ownName = x.value, x.name
		case x.value != nil:
			v.add(mp+"/"+x.name, keyUnknownKey)
		}
	}
	if own == nil {
		v.add(mp, bad)
		return
	}
	p := mp + "/" + ownName
	switch m.By {
	case "name":
		v.str(p, *own, runesWithin(bad, 1, maxFieldNameRunes))
	case "regex":
		v.str(p, *own, func(s string) string {
			if portableRegexIssue(s) {
				return "board.fields.regex.invalid"
			}
			return ""
		})
	case "type":
		v.str(p, *own, oneOf(fieldTypes, bad))
	case "query":
		v.str(p, *own, oneOf(fieldRefs, bad))
	}
}

// fieldProps checks an override's properties (T28-003, T28-006, T27-006) in member order: 1 to 24
// of them; the unit, where the kind takes one, by vis.unit's rules (a table's may be a date,
// dateUnitIDs); decimals, min and max; the no-value text; the display name; the axis placement and the style (a line's only), which sets at least one key, each by its
// vis.options rule: a key that needs another needs it in the same style; then the colour (fieldColour)
// the value mappings (fieldMappings) and the thresholds, by a panel's rules (thresholds).
func (v *validator) fieldProps(sp string, s FieldProps, kind string, takes []string) {
	n := 0
	for _, set := range []bool{s.Unit != nil, s.Decimals != nil, s.Min != nil, s.Max != nil, s.NoValue != nil,
		s.DisplayName != nil, s.AxisPlacement != nil, s.Style != nil, s.Colour != nil, s.Mappings != nil,
		s.Thresholds != nil} {
		if set {
			n++
		}
	}
	if n == 0 || n > maxFieldProps {
		v.add(sp, "board.fields.set.count")
	}
	if s.Unit != nil {
		switch {
		case !slices.Contains(takes, "unit"):
			v.add(sp+"/unit", keyUnknownKey)
		case kind == "table":
			v.unitOf(sp+"/unit", *s.Unit, columnUnitIDs)
		default:
			v.unitOf(sp+"/unit", *s.Unit, unitIDs)
		}
	}
	if s.Decimals != nil && !fieldDecimalsValid(*s.Decimals) {
		v.add(sp+"/decimals", "board.fields.decimals.invalid")
	}
	v.fieldLimits(sp, takes, s.Min, s.Max)
	if s.NoValue != nil {
		v.str(sp+"/noValue", *s.NoValue, runesWithin("board.fields.noValue.invalid", 0, maxNoValueRunes))
	}
	if s.DisplayName != nil {
		v.str(sp+"/displayName", *s.DisplayName, runesWithin("board.fields.displayName.invalid", 1, maxFieldNameRunes))
	}
	if s.AxisPlacement != nil {
		if !slices.Contains(takes, "axisPlacement") {
			v.add(sp+"/axisPlacement", keyUnknownKey)
		} else {
			v.str(sp+"/axisPlacement", *s.AxisPlacement, oneOf(fieldPlacements, "board.fields.axisPlacement.invalid"))
		}
	}
	if s.Style != nil {
		switch {
		case !slices.Contains(takes, "style"):
			v.add(sp+"/style", keyUnknownKey)
		case reflect.ValueOf(*s.Style).IsZero():
			v.add(sp+"/style", "board.fields.style.invalid")
		default:
			v.lineStyleRules(sp+"/style", *s.Style)
		}
	}
	v.fieldColour(sp+"/colour", kind, takes, s.Colour)
	v.fieldMappings(sp+"/mappings", s.Mappings)
	switch {
	case s.Thresholds == nil:
	case !slices.Contains(takes, "thresholds"):
		v.add(sp+"/thresholds", keyUnknownKey)
	default:
		v.thresholds(sp+"/thresholds", kind, *s.Thresholds)
	}
}

// hasNUL reports U+0000 in s, which jsonb rejects.
func hasNUL(s *string) bool { return s != nil && strings.ContainsRune(*s, 0) }
