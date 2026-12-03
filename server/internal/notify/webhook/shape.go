package webhook

import (
	"bytes"
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// The settings' exact structure (#600 review r1 and r2): member names match exactly (Go's decoder
// would accept a case variant and let it shadow the checked member), explicit types and nulls are
// checked (an optional member may be omitted, never null unless it says so), required members of
// a present object must exist, and arrays are capped. A failure is reported at the member's
// parent level and nothing below it is visited, so the work is bounded by the known structure.

type valueKind uint8

const (
	kString valueKind = iota
	kNumber
	kObject
	kArray
	kSecret // a secret slot: null, or an object of the secret forms' members
)

type shape struct {
	kind     valueKind
	nullable bool
	enum     []string // a string's allowed values (none: any)
	fields   map[string]*shape
	required []string
	elem     *shape
	max      int
	// inactive names the secret members of an object that its other members leave unused: present
	// at all (null included), they are refused, never stored.
	inactive func(m map[string]any) []string
}

// secretMembers are the members a secret slot's object may have (stored {"ref"}, written
// {"value"}, {"keep"} or an echoed status); secrets.Input decides which combinations are valid.
var secretMembers = map[string]bool{"ref": true, "value": true, "keep": true, "set": true, "last4": true, "rotated_at": true}

var (
	str    = &shape{kind: kString}
	secret = &shape{kind: kSecret}
	// settingsShape is §3.6.
	settingsShape = &shape{kind: kObject, fields: map[string]*shape{
		"url": secret, "method": {kind: kString, enum: []string{"POST", "PUT"}}, "maxAlerts": {kind: kNumber},
		"headers": {kind: kArray, max: maxHeaders, elem: &shape{kind: kObject, required: []string{"name"},
			fields:   map[string]*shape{"name": str, "value": str, "secretValue": secret},
			inactive: inactiveHeader}},
		"auth": {kind: kObject, required: []string{"kind"},
			fields:   map[string]*shape{"kind": {kind: kString, enum: []string{"none", "basic", "bearer"}}, "username": str, "password": secret, "token": secret},
			inactive: inactiveAuth},
		"signing": {kind: kObject, nullable: true, fields: map[string]*shape{"secret": secret, "header": str, "timestampHeader": str}},
		"tls":     {kind: kObject, nullable: true, fields: map[string]*shape{"caCertPem": str, "serverName": str}},
	}}
)

// inactiveAuth: password is used by basic only, token by bearer only.
func inactiveAuth(m map[string]any) []string {
	kind, _ := m["kind"].(string)
	var out []string
	if _, ok := m["password"]; ok && kind != "basic" {
		out = append(out, "password")
	}
	if _, ok := m["token"]; ok && kind != "bearer" {
		out = append(out, "token")
	}
	return out
}

// inactiveHeader: a header with a plain value has no secret value.
func inactiveHeader(m map[string]any) []string {
	_, value := m["value"]
	if _, secret := m["secretValue"]; value && secret {
		return []string{"secretValue"}
	}
	return nil
}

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

func (c *shapeChecker) check(sh *shape, v any, path []string) {
	if c.full() {
		return
	}
	if v == nil {
		if sh.nullable || sh.kind == kSecret {
			return
		}
		c.add(path, keyOf(path))
		return
	}
	switch sh.kind {
	case kString:
		s, ok := v.(string)
		if !ok || (len(sh.enum) > 0 && !slices.Contains(sh.enum, s)) {
			c.add(path, keyOf(path))
		}
	case kNumber:
		if _, ok := v.(json.Number); !ok {
			c.add(path, keyOf(path))
		}
	case kSecret:
		// A scalar is left to secrets.Input (secret.invalid_form); an object's members must be
		// exact secret-form names.
		if m, ok := v.(map[string]any); ok {
			for k := range m {
				if !secretMembers[k] {
					c.add(append(path[:len(path):len(path)], k), "contact.settings.unknown")
				}
			}
		}
	case kArray:
		arr, ok := v.([]any)
		switch {
		case !ok, sh.max > 0 && len(arr) > sh.max:
			c.add(path, keyOf(path))
		default:
			for i, x := range arr {
				c.check(sh.elem, x, append(path[:len(path):len(path)], strconv.Itoa(i)))
			}
		}
	case kObject:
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
				if f, known := sh.fields[k]; known {
					c.check(f, x, child)
				} else {
					c.add(child, "contact.settings.unknown")
				}
			}
			if sh.inactive != nil {
				for _, k := range sh.inactive(m) {
					c.add(append(path[:len(path):len(path)], k), "secret.inactive")
				}
			}
			for _, r := range sh.required {
				if _, ok := m[r]; !ok {
					c.add(append(path[:len(path):len(path)], r), keyOf(append(path[:len(path):len(path)], r)))
				}
			}
		}
	}
}

// CheckShape reports, before any secret slot is discovered, every member of raw that is not of
// the settings' exact structure (notify.ShapeChecker). It returns nil for well-formed settings.
func (n *Notifier) CheckShape(raw json.RawMessage) []notify.FieldError {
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
	c.check(settingsShape, v, nil)
	return c.out
}
