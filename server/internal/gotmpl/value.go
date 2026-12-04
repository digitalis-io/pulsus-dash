package gotmpl

import (
	"errors"
	"sort"
	"time"
)

// The values an execution handles: string, bool, int, int64, float64, time.Time, HTML, []string,
// []any, map[string]any, map[string]string, nil, and the data model's Fields, List and Map.

// Fields is a value with named fields and methods (the data model). TmplField answers
// ErrNoField for a name it does not have; it allocates only through c.
type Fields interface {
	TmplField(c *Call, name string, args []any) (any, error)
}

// Struct is a Fields value that prints and encodes as a struct: its Go field names, in order.
type Struct interface {
	Fields
	TmplFields() []string
}

// List is an ordered collection.
type List interface {
	Len() int
	At(i int) any
}

// Map is a collection keyed by strings; Keys are sorted. Get answers the element type's zero
// value for a missing key (missingkey=zero).
type Map interface {
	Keys() []string
	Get(k string) (any, bool)
}

// Lener is a Map that knows its size without listing its keys.
type Lener interface{ Len() int }

// Slicer is a List that can be sliced into its own type: items i to j, capacity k − i. Cap is
// its capacity (a model collection starts with cap = len).
type Slicer interface {
	Slice(i, j, k int) any
	Cap() int
}

// Comparable is a model value of a comparable Go type: TmplEqual compares it with another value
// field by field, as == does (false for a value of another type). A model value that is not
// Comparable cannot be compared.
type Comparable interface{ TmplEqual(other any) bool }

// Pointer marks a model value the standard executor sees as a pointer (the root data, passed
// as a pointer): it compares by identity and is a different kind from a struct. Struct-valued
// fields reached through adapter pointers keep their struct kind.
type Pointer interface{ TmplPointer() }

// Sizer is a value that knows its DeepSize.
type Sizer interface{ DeepSize() int }

// HTML is text that is not escaped in HTML mode (safeHtml).
type HTML string

// str is the text (a conversion between string types: no allocation).
func (h HTML) str() string { return string(h) }

// seq is a list built by an execution (list, append): its DeepSize is computed once, so a shared
// nested list never costs a walk to size.
type seq struct {
	items []any
	size  int
}

func (s *seq) Len() int      { return len(s.items) }
func (s *seq) At(i int) any  { return s.items[i] }
func (s *seq) DeepSize() int { return s.size }
func (s *seq) Cap() int      { return cap(s.items) }
func (s *seq) Slice(i, j, k int) any {
	return &seq{items: s.items[i:j:k], size: s.size}
}

// The DeepSize headers.
const (
	headerSize = 16
	entrySize  = 16
)

// DeepSize is the bytes a copy of v holds: a header (16, or the value's own), string bytes, and
// 16 + len(k) + the element's size per map entry. A Sizer answers for itself.
func DeepSize(v any) int {
	switch v := v.(type) {
	case nil:
		return headerSize
	case Sizer:
		return v.DeepSize()
	case string:
		return headerSize + len(v)
	case HTML:
		return headerSize + len(v)
	case []string:
		n := headerSize
		for _, s := range v {
			n += headerSize + len(s)
		}
		return n
	case []any:
		n := headerSize
		for _, x := range v {
			n += DeepSize(x)
		}
		return n
	case map[string]string:
		n := headerSize
		for k, x := range v {
			n += entrySize + len(k) + len(x)
		}
		return n
	case map[string]any:
		n := headerSize
		for k, x := range v {
			n += entrySize + len(k) + DeepSize(x)
		}
		return n
	}
	return headerSize
}

// errExec is a failure without a budget class: the executor reports it as exec.
var errExec = errors.New("gotmpl: execution failed")

// errNarrow is a printf operand outside the narrowed forms (a verb that does not fit its
// operand, a missing or extra operand): forbidden, where the standard formatter would print a
// %!verb marker.
var errNarrow error = &budgetError{code: CodeForbidden}

// kind is a comparison class.
type kind int

const (
	invalidKind kind = iota
	boolKind
	intKind
	floatKind
	stringKind
)

func basicKind(v any) kind {
	switch v.(type) {
	case bool:
		return boolKind
	case int, int64:
		return intKind
	case float64:
		return floatKind
	case string, HTML:
		return stringKind
	}
	return invalidKind
}

func asInt(v any) int64 {
	switch v := v.(type) {
	case int:
		return int64(v)
	case int64:
		return v
	}
	return 0
}

func asString(v any) string {
	switch v := v.(type) {
	case string:
		return v
	case HTML:
		return v.str()
	}
	return ""
}

// length is the size of a collection or a string; ok is false for anything else.
func length(v any) (int, bool) {
	switch v := v.(type) {
	case string:
		return len(v), true
	case HTML:
		return len(v), true
	case []string:
		return len(v), true
	case []any:
		return len(v), true
	case map[string]any:
		return len(v), true
	case map[string]string:
		return len(v), true
	case List:
		return v.Len(), true
	case Lener:
		return v.Len(), true
	}
	return 0, false
}

// truth is the template truth of v: the zero of its type is false, collections and strings are
// true when not empty, structs always.
func truth(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case int:
		return x != 0
	case int64:
		return x != 0
	case float64:
		return x != 0
	case time.Time:
		return true
	}
	if n, ok := length(v); ok {
		return n > 0
	}
	return true
}

// eq is a == b || a == c || ….
func eq(a any, bs []any) (bool, error) {
	if len(bs) == 0 {
		return false, errExec
	}
	k1 := basicKind(a)
	for _, b := range bs {
		k2 := basicKind(b)
		t := false
		switch {
		case k1 != k2:
			if a != nil && b != nil {
				return false, errExec
			}
		case k1 == boolKind:
			t = a.(bool) == b.(bool)
		case k1 == intKind:
			t = asInt(a) == asInt(b)
		case k1 == floatKind:
			t = a.(float64) == b.(float64)
		case k1 == stringKind:
			t = asString(a) == asString(b)
		default:
			switch {
			case a == nil || b == nil:
				t = a == nil && b == nil
			default:
				// The standard executor's == on two non-basic values: operands of different
				// kinds (a collection and a struct) cannot be compared; then an error when the
				// second is not comparable, else equal only for the same type and fields.
				ka := valueKind(a)
				if ka != valueKind(b) {
					return false, errExec
				}
				if ka == pointerKind {
					t = a == b // pointers compare by identity
					break
				}
				_, bTime := b.(time.Time)
				_, bComp := b.(Comparable)
				if !bTime && !bComp {
					return false, errExec
				}
				switch x := a.(type) {
				case time.Time:
					tb, ok := b.(time.Time)
					t = ok && x == tb //nolint:staticcheck // the standard executor compares the values, not the instants
				case Comparable:
					t = x.TmplEqual(b)
				}
			}
		}
		if t {
			return true, nil
		}
	}
	return false, nil
}

// The kinds of non-basic values, as reflect sees the model's types.
const (
	sliceKind = iota + 1
	mapKind
	structKind
	pointerKind
)

// valueKind is a non-basic value's kind: a pointer (the root data), a map (a label set
// included), a list, or a struct.
func valueKind(v any) int {
	if _, ok := v.(Pointer); ok {
		return pointerKind
	}
	if isMap(v) {
		return mapKind
	}
	if _, ok := listLen(v); ok {
		return sliceKind
	}
	return structKind
}

// lt is a < b over the basic kinds.
func lt(a, b any) (bool, error) {
	k1, k2 := basicKind(a), basicKind(b)
	if k1 == invalidKind || k2 == invalidKind || k1 != k2 {
		return false, errExec
	}
	switch k1 {
	case intKind:
		return asInt(a) < asInt(b), nil
	case floatKind:
		return a.(float64) < b.(float64), nil
	case stringKind:
		return asString(a) < asString(b), nil
	}
	return false, errExec
}

// mapKeys is the sorted keys of a map value, charged before they are listed.
func mapKeys(c *Call, v any) ([]string, bool, error) {
	switch m := v.(type) {
	case map[string]any:
		ks, err := c.Strings(len(m))
		if err != nil {
			return nil, true, err
		}
		for k := range m {
			ks = append(ks, k)
		}
		sort.Strings(ks)
		return ks, true, nil
	case map[string]string:
		ks, err := c.Strings(len(m))
		if err != nil {
			return nil, true, err
		}
		for k := range m {
			ks = append(ks, k)
		}
		sort.Strings(ks)
		return ks, true, nil
	case Map:
		if l, ok := m.(Lener); ok {
			if err := c.Alloc(16 * l.Len()); err != nil {
				return nil, true, err
			}
			return m.Keys(), true, nil
		}
		ks := m.Keys()
		return ks, true, c.Alloc(16 * len(ks))
	}
	return nil, false, nil
}

// mapGet reads one key of a map value.
func mapGet(v any, k string) (any, bool) {
	switch m := v.(type) {
	case map[string]any:
		x, ok := m[k]
		return x, ok
	case map[string]string:
		x, ok := m[k]
		return x, ok
	case Map:
		return m.Get(k)
	}
	return nil, false
}

func isMap(v any) bool {
	switch v.(type) {
	case map[string]any, map[string]string, Map:
		return true
	}
	return false
}

// listAt reads one element of a list value; ok is false for a value that is not a list.
func listLen(v any) (int, bool) {
	switch l := v.(type) {
	case []string:
		return len(l), true
	case []any:
		return len(l), true
	case List:
		return l.Len(), true
	}
	return 0, false
}

func listAt(v any, i int) any {
	switch l := v.(type) {
	case []string:
		return l[i]
	case []any:
		return l[i]
	case List:
		return l.At(i)
	}
	return nil
}
