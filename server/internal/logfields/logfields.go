// Package logfields counts the fields of a sample of log lines, ranks them, and finds what differs
// between two samples (T07-033). It does no I/O; every number is about the lines it was given.
package logfields

import (
	"cmp"
	"math"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// Bounds of a tally and of what it answers.
const (
	maxKeys       = 1000 // fields counted
	MaxFields     = 200  // fields answered
	MaxValueBytes = 256  // a longer value is counted as one of the distinct ones, but not listed
	fewValues     = 50   // up to so many a field is one to choose from
	oftenShare    = 0.2  // of the lines have it: a field to show first
)

// Key is a field: the same name from two sources is two fields, since a query names them differently.
type Key struct {
	Name   string
	Source pulsusdb.FieldSource
}

type field struct {
	Key
	parsers []pulsusdb.FieldParser
	path    []string
	paths   bool // found at more than one place
	lines   int
	values  map[string]int
	// inPartial are those of values that partly read lines have; nil for none.
	inPartial map[string]int
}

// Tally is the counted fields of a sample. Once filled it is only read, so many may read it at once.
type Tally struct {
	Lines   int
	Partial int  // lines whose text has fields that weren't read
	More    bool // there were more than maxKeys fields; those counted are counted in all lines
	keys    map[Key]*field
}

// Add counts the fields of lines.
func (t *Tally) Add(lines []pulsusdb.SampleLine) {
	if t.keys == nil {
		t.keys = map[Key]*field{}
	}
	t.Lines += len(lines)
	for _, line := range lines {
		if line.Partial {
			t.Partial++
		}
		for _, x := range line.Fields {
			k := Key{x.Name, x.Source}
			f := t.keys[k]
			if f == nil {
				if len(t.keys) >= maxKeys {
					t.More = true
					continue
				}
				f = &field{Key: k, path: x.Path, values: map[string]int{}}
				t.keys[k] = f
			}
			if x.Parser != "" && !slices.Contains(f.parsers, x.Parser) {
				f.parsers = append(f.parsers, x.Parser)
				slices.Sort(f.parsers)
			}
			f.paths = f.paths || !slices.Equal(f.path, x.Path)
			f.lines++
			f.values[x.Value]++
			if line.Partial {
				if f.inPartial == nil {
					f.inPartial = map[string]int{}
				}
				f.inPartial[x.Value]++
			}
		}
	}
}

// Value is a value and the lines that have it.
type Value struct {
	Value string
	Lines int64
}

// Field is what the sample says about a field.
type Field struct {
	Key
	Parsers  []pulsusdb.FieldParser
	Path     []string // nil when it has none, or several
	Type     string   // string, int, float, boolean, duration or bytes
	Lines    int
	Distinct int
	Min, Max *float64 // of an int or float
	Values   []Value  // most lines first
}

// IDLike reports whether the field has so many values that few lines share one: nothing to choose from.
func (f Field) IDLike() bool { return f.Distinct > fewValues && 5*f.Distinct > f.Lines }

// compared is the lines with a value that count in a comparison: of a field in the text those that were
// read completely, since the others could have it unseen.
func (f *field) compared(v string) int {
	if f.Source != pulsusdb.SourceLine {
		return f.values[v]
	}
	return f.values[v] - f.inPartial[v]
}

func (f *field) comparedLines() int {
	n := f.lines
	if f.Source == pulsusdb.SourceLine {
		for _, p := range f.inPartial {
			n -= p
		}
	}
	return n
}

func (f *field) read(top int) Field {
	out := Field{Key: f.Key, Parsers: f.parsers, Lines: f.lines, Distinct: len(f.values), Type: typeOf(f.values)}
	if !f.paths {
		out.Path = f.path
	}
	if out.Type == "int" || out.Type == "float" {
		lo, hi := math.Inf(1), math.Inf(-1)
		for v := range f.values {
			n, _ := strconv.ParseFloat(v, 64) // finite, or it would be a string
			lo, hi = min(lo, n), max(hi, n)
		}
		out.Min, out.Max = &lo, &hi
	}
	out.Values = f.top(top)
	return out
}

func (f *field) top(n int) []Value {
	vs := make([]Value, 0, len(f.values))
	for v, lines := range f.values {
		if len(v) <= MaxValueBytes {
			vs = append(vs, Value{v, int64(lines)})
		}
	}
	SortValues(vs)
	return vs[:min(n, len(vs))]
}

// SortValues puts the most frequent first, and equal ones by the alphabet.
func SortValues(vs []Value) {
	slices.SortFunc(vs, func(a, b Value) int { return cmp.Or(cmp.Compare(b.Lines, a.Lines), cmp.Compare(a.Value, b.Value)) })
}

// Field is one field with its top values. Without a source it is the one of that name that most lines have.
func (t *Tally) Field(name string, source pulsusdb.FieldSource, top int) (Field, bool) {
	var best *field
	for k, f := range t.keys {
		if k.Name == name && (source == "" || k.Source == source) &&
			(best == nil || cmp.Or(cmp.Compare(f.lines, best.lines), cmp.Compare(best.Source, k.Source)) > 0) {
			best = f
		}
	}
	if best == nil {
		return Field{}, false
	}
	return best.read(top), true
}

// Level is the field that holds the level of the lines: of detected_level and level, from whatever
// source, the one with a known level in the most lines.
func (t *Tally) Level() (k Key, lines int, ok bool) {
	for _, source := range []pulsusdb.FieldSource{pulsusdb.SourceLabel, pulsusdb.SourceMetadata, pulsusdb.SourceQuery, pulsusdb.SourceLine} {
		for _, name := range []string{"detected_level", "level"} {
			f := t.keys[Key{name, source}]
			if f == nil {
				continue
			}
			known := 0
			for v, n := range f.values {
				if pulsusdb.LevelOf([]pulsusdb.Label{{Name: "level", Value: v}}) != pulsusdb.LevelUnknown {
					known += n
				}
			}
			if known > lines {
				k, lines = f.Key, known
			}
		}
	}
	return k, lines, lines > 0
}

// Fields are the fields, the most useful to narrow by first, each with its top values: the level; then
// those that many lines have and that have a few values, the fewest first; then ids and numbers; then
// the rare ones; last those with one value only. Of a field that isn't like an id all values are given.
func (t *Tally) Fields(top int) []Field {
	level, _, _ := t.Level()
	rank := func(f *field) int {
		n := len(f.values)
		switch {
		case f.Key == level:
			return 0
		case n < 2:
			return 4
		case float64(f.lines) < oftenShare*float64(t.Lines):
			return 3
		case n > fewValues || 2*n > f.lines:
			return 2
		}
		return 1
	}
	all := make([]*field, 0, len(t.keys))
	for _, f := range t.keys {
		all = append(all, f)
	}
	slices.SortFunc(all, func(a, b *field) int {
		return cmp.Or(cmp.Compare(rank(a), rank(b)), cmp.Compare(len(a.values), len(b.values)), cmp.Compare(b.lines, a.lines),
			cmp.Compare(a.Name, b.Name), cmp.Compare(a.Source, b.Source))
	})
	fields := make([]Field, len(all))
	for i, f := range all {
		if fields[i] = f.read(top); !fields[i].IDLike() {
			fields[i].Values = f.top(len(f.values))
		}
	}
	return fields
}

var (
	intText   = regexp.MustCompile(`^[+-]?[0-9]{1,18}$`)
	floatText = regexp.MustCompile(`^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]{1,3})?$`)
	bytesText = regexp.MustCompile(`^[0-9]+(\.[0-9]+)? ?([KMGTP]i?B|kB|B)$`)
)

// typeOf is the narrowest type that all values have.
func typeOf(values map[string]int) string {
	of := func(v string) string {
		switch {
		case intText.MatchString(v):
			return "int"
		case floatText.MatchString(v):
			// 1e999, or a short hash that happens to have only digits and an e, is no number that anything can hold.
			if n, err := strconv.ParseFloat(v, 64); err != nil || math.IsInf(n, 0) {
				return "string"
			}
			return "float"
		case v == "true" || v == "false":
			return "boolean"
		case bytesText.MatchString(v):
			return "bytes"
		}
		if _, err := time.ParseDuration(v); err == nil {
			return "duration"
		}
		return "string"
	}
	all := ""
	for v := range values {
		switch t := of(v); {
		case all == "" || all == t:
			all = t
		case all == "int" && t == "float" || all == "float" && t == "int":
			all = "float"
		default:
			return "string"
		}
	}
	return cmp.Or(all, "string")
}

// What two samples must show before a difference is called one. Hundreds of values are compared, and
// lines come in clusters, so the usual two standard errors would find something in any noise.
const (
	MinLines        = 30   // on both sides
	minSupport      = 10   // lines with the value, on the side that has more
	minChange       = 0.05 // of the share
	minErrors       = 4.0  // standard errors of the difference of two shares
	perField        = 3
	MaxDifferences  = 20
	coveredByValues = 0.8
)

// Difference is a value (nil: the field itself) whose share of the lines differs.
type Difference struct {
	Field      Field // without values
	Value      *string
	Sel, Ref   int     // lines with it; of a field in the text, only lines that were read completely count
	SelS, RefS float64 // their share
}

func (d Difference) change() float64 { return math.Abs(d.SelS - d.RefS) }

// Compare ranks what differs between a selection and its reference, the largest change of share first.
// enough is false when a side has too few lines to say anything. A field that one side left uncounted
// for want of room isn't compared, and fields in the text only if inText: enough lines were read completely.
func Compare(sel, ref *Tally) (ds []Difference, enough, inText bool) {
	if sel.Lines < MinLines || ref.Lines < MinLines {
		return nil, false, false
	}
	inText = sel.Lines-sel.Partial >= MinLines && ref.Lines-ref.Partial >= MinLines
	keys := map[Key]bool{}
	for k := range sel.keys {
		keys[k] = true
	}
	for k := range ref.keys {
		keys[k] = true
	}
	differs := func(a, b, of1, of2 int) (Difference, bool) {
		n1, n2 := float64(of1), float64(of2)
		d := Difference{Sel: a, Ref: b, SelS: float64(a) / n1, RefS: float64(b) / n2}
		pooled := float64(a+b) / (n1 + n2)
		se := math.Sqrt(pooled * (1 - pooled) * (1/n1 + 1/n2))
		return d, max(a, b) >= minSupport && d.change() >= minChange && d.change() >= minErrors*se
	}
	none := &field{}
	order := func(a, b Difference) int {
		return cmp.Or(cmp.Compare(b.change(), a.change()), cmp.Compare(a.Field.Name, b.Field.Name), cmp.Compare(a.Field.Source, b.Field.Source),
			cmp.Compare(text(a.Value), text(b.Value)))
	}
	for k := range keys {
		s, r := sel.keys[k], ref.keys[k]
		if s == nil && sel.More || r == nil && ref.More {
			continue
		}
		s, r = cmp.Or(s, none), cmp.Or(r, none)
		of1, of2 := sel.Lines, ref.Lines
		if k.Source == pulsusdb.SourceLine {
			if !inText {
				continue
			}
			of1, of2 = of1-sel.Partial, of2-ref.Partial
		}
		var found []Difference
		seen := func(v string) {
			if d, ok := differs(s.compared(v), r.compared(v), of1, of2); ok && len(v) <= MaxValueBytes {
				d.Value = &v
				found = append(found, d)
			}
		}
		for v := range s.values {
			seen(v)
		}
		for v := range r.values {
			if _, both := s.values[v]; !both {
				seen(v)
			}
		}
		slices.SortFunc(found, order)
		// That the field came or went is news of its own only if no value of it says so already.
		if d, ok := differs(s.comparedLines(), r.comparedLines(), of1, of2); ok && (len(found) == 0 || found[0].change() < coveredByValues*d.change()) {
			found = append([]Difference{d}, found...)
		}
		about := s
		if s.lines < r.lines {
			about = r
		}
		for _, d := range found[:min(perField, len(found))] {
			d.Field = about.read(0)
			ds = append(ds, d)
		}
	}
	slices.SortFunc(ds, order)
	return ds[:min(MaxDifferences, len(ds))], true, inText
}

func text(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
