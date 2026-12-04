package form

import (
	"bytes"
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// The settings' exact structure (#600 review r1 and r2, moved from the webhook for #574): member names match exactly (Go's decoder
// would accept a case variant and let it shadow the checked member), explicit types and nulls are
// checked (an optional member may be omitted, never null unless it says so), required members of
// a present object must exist, and arrays are capped. A failure is reported at the member's
// parent level and nothing below it is visited, so the work is bounded by the known structure.

// ValueKind is the JSON type a Shape requires.
type ValueKind uint8

const (
	KString ValueKind = iota
	KNumber
	KObject
	KArray
	KSecret // a secret slot: null, or an object of the secret forms' members
)

// Shape is one member's required structure.
type Shape struct {
	Kind     ValueKind
	Nullable bool
	Enum     []string // a string's allowed values (none: any)
	Fields   map[string]*Shape
	Required []string
	Elem     *Shape
	Max      int
	// inactive names the secret members of an object that its other members leave unused: present
	// at all (null included), they are refused, never stored.
	Inactive func(m map[string]any) []string
}

// secretMembers are the members a secret slot's object may have (stored {"ref"}, written
// {"value"}, {"keep"} or an echoed status); secrets.Input decides which combinations are valid.
var secretMembers = map[string]bool{"ref": true, "value": true, "keep": true, "set": true, "last4": true, "rotated_at": true}

// maxShapeIssues bounds the failures CheckShape reports; maxShapePointer bounds a pointer's bytes.
const (
	maxShapeIssues  = 100
	maxShapePointer = 512
)

// shapeChecker collects failures with bounded pointers.
type shapeChecker struct{ out []notify.FieldError }

func (c *shapeChecker) full() bool { return len(c.out) >= maxShapeIssues }

// pointer joins path (reference tokens, escaped while appending) and stops at maxShapePointer
// bytes, so a long key is never copied whole.
func pointer(path []string) string {
	var b []byte
	for _, t := range path {
		if len(b) >= maxShapePointer {
			break
		}
		b = append(b, '/')
		for i := 0; i < len(t) && len(b) < maxShapePointer; i++ {
			switch t[i] {
			case '~':
				b = append(b, '~', '0')
			case '/':
				b = append(b, '~', '1')
			default:
				b = append(b, t[i])
			}
		}
	}
	if len(b) > maxShapePointer {
		b = b[:maxShapePointer]
	}
	return string(b)
}

// keyOf is the message key of a known member path: contact.<names without indices>.invalid.
func keyOf(path []string) string {
	var parts []string
	for _, p := range path {
		if _, err := strconv.Atoi(p); err != nil {
			parts = append(parts, p)
		}
	}
	if len(parts) == 0 {
		return "contact.settings.invalid"
	}
	return "contact." + strings.Join(parts, ".") + ".invalid"
}

func (c *shapeChecker) add(path []string, key string) {
	if !c.full() {
		c.out = append(c.out, notify.FieldError{Pointer: pointer(path), MessageKey: key})
	}
}

// secretShaped reports whether an object is one of the secret forms.
func secretShaped(m map[string]any) bool {
	if len(m) == 0 {
		return false
	}
	for k := range m {
		if !secretMembers[k] {
			return false
		}
	}
	_, value := m["value"]
	_, keep := m["keep"]
	_, ref := m["ref"]
	_, set := m["set"]
	return value || keep || ref || set
}

func (c *shapeChecker) check(sh *Shape, v any, path []string) {
	if c.full() {
		return
	}
	if v == nil {
		if sh.Nullable || sh.Kind == KSecret {
			return
		}
		c.add(path, keyOf(path))
		return
	}
	switch sh.Kind {
	case KString:
		s, ok := v.(string)
		if !ok || (len(sh.Enum) > 0 && !slices.Contains(sh.Enum, s)) {
			c.add(path, keyOf(path))
		}
	case KNumber:
		if _, ok := v.(json.Number); !ok {
			c.add(path, keyOf(path))
		}

	case KSecret:
		// A scalar is left to secrets.Input (secret.invalid_form); an object's members must be
		// exact secret-form names.
		if m, ok := v.(map[string]any); ok {
			for k := range m {
				if !secretMembers[k] {
					c.add(append(path[:len(path):len(path)], k), "contact.settings.unknown")
				}
			}
		}
	case KArray:
		arr, ok := v.([]any)
		switch {
		case !ok, sh.Max > 0 && len(arr) > sh.Max:
			c.add(path, keyOf(path))
		default:
			for i, x := range arr {
				c.check(sh.Elem, x, append(path[:len(path):len(path)], strconv.Itoa(i)))
			}
		}
	case KObject:
		m, ok := v.(map[string]any)
		switch {
		case !ok:
			c.add(path, keyOf(path))
		case secretShaped(m):
			// A secret form where no secret belongs: never stored.
			c.add(path, "secret.inactive")
		default:
			for k, x := range m {
				child := append(path[:len(path):len(path)], k)
				if f, known := sh.Fields[k]; known {
					c.check(f, x, child)
				} else {
					c.add(child, "contact.settings.unknown")
				}
			}
			if sh.Inactive != nil {
				for _, k := range sh.Inactive(m) {
					c.add(append(path[:len(path):len(path)], k), "secret.inactive")
				}
			}
			for _, r := range sh.Required {
				if _, ok := m[r]; !ok {
					c.add(append(path[:len(path):len(path)], r), keyOf(append(path[:len(path):len(path)], r)))
				}
			}
		}
	}
}

// CheckShape reports, before any secret slot is discovered, every member of raw that is not of
// the structure sh (notify.ShapeChecker). It returns nil for well-formed settings.
func CheckShape(raw json.RawMessage, sh *Shape) []notify.FieldError {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return []notify.FieldError{{Pointer: "", MessageKey: "contact.settings.invalid"}}
	}
	if _, ok := v.(map[string]any); !ok {
		return []notify.FieldError{{Pointer: "", MessageKey: "contact.settings.invalid"}}
	}
	c := &shapeChecker{}
	c.check(sh, v, nil)
	return c.out
}
