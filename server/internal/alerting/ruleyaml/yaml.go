// Package ruleyaml is the canonical YAML of alert rules (#672, ALR-103, T11 §4.9): one
// `kind: AlertRule` document per rule, its spec the head spec in canonical JSON written as YAML
// by a fixed, hand-written encoder. The TS twin is client/src/alerts/ruleYaml.ts; both are held
// to wire/fixtures/alert-rule-yaml/cases.json (unit:rule-yaml-canonical).
//
// The encoding (T11 §4.9 "Canonical YAML encoding"): "---", then apiVersion, kind, metadata (uid,
// folder) and spec, in that order; every line ends in "\n" with no trailing space. Mapping keys are
// sorted by UTF-16 code units at every depth (RFC 8785). A member is "key: scalar", "key: {}" or
// "key: []" when empty, else "key:" then its block indented 2 more; sequence items sit at their
// key's indent + 2 as "- ", a mapping item's first member on the dash line, a sequence item's
// child on the next line. Strings are always double-quoted (escapes below), numbers are the
// canonical JSON text verbatim, booleans true and false; null is refused.
package ruleyaml

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"
)

// APIVersion is the apiVersion of every document.
const APIVersion = "dash.pulsus.io/v1"

// Doc is one rule: its uid, its folder uid and its spec as canonical JSON (rulespec.Canonical).
type Doc struct {
	UID, Folder string
	Spec        []byte
}

// ErrNull is a spec holding a JSON null: a YAML reader would not read it back as the spec.
var ErrNull = errors.New("ruleyaml: null in the spec")

// ErrNotObject is a spec that is not a JSON object.
var ErrNotObject = errors.New("ruleyaml: the spec is not a JSON object")

// plainKey is a key written without quotes (unless reserved).
var plainKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// reserved are the keys a YAML 1.1 reader could take for a boolean or null: always quoted.
var reserved = []string{"y", "n", "yes", "no", "on", "off", "true", "false", "null"}

// Document encodes one document, "---\n" first. A spec holding a null, or that is not a JSON
// object, is an error.
func Document(d Doc) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(d.Spec))
	dec.UseNumber()
	var spec any
	if err := dec.Decode(&spec); err != nil {
		return nil, fmt.Errorf("ruleyaml: decode the spec: %w", err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("ruleyaml: trailing data after the spec")
	}
	m, ok := spec.(map[string]any)
	if !ok {
		return nil, ErrNotObject
	}
	var b bytes.Buffer
	b.WriteString("---\napiVersion: ")
	writeString(&b, APIVersion)
	b.WriteString("\nkind: ")
	writeString(&b, "AlertRule")
	b.WriteString("\nmetadata:\n  uid: ")
	writeString(&b, d.UID)
	b.WriteString("\n  folder: ")
	writeString(&b, d.Folder)
	b.WriteString("\n")
	if err := member(&b, 0, "spec", m); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

// Stream encodes docs sorted by uid (byte order), each a document; zero docs is an empty body.
func Stream(docs []Doc) ([]byte, error) {
	sorted := slices.Clone(docs)
	slices.SortFunc(sorted, func(a, b Doc) int { return strings.Compare(a.UID, b.UID) })
	var out []byte
	for _, d := range sorted {
		b, err := Document(d)
		if err != nil {
			return nil, fmt.Errorf("ruleyaml: rule %s: %w", d.UID, err)
		}
		out = append(out, b...)
	}
	return out, nil
}

// member writes "key: v" (or "key:" and v's block) at indent.
func member(b *bytes.Buffer, indent int, key string, v any) error {
	pad(b, indent)
	writeKey(b, key)
	b.WriteByte(':')
	return value(b, indent, v)
}

// value writes v after a "key:" or "-" at indent: " scalar\n", " {}\n", " []\n", or "\n" and the
// block at indent + 2.
func value(b *bytes.Buffer, indent int, v any) error {
	switch x := v.(type) {
	case map[string]any:
		if len(x) == 0 {
			b.WriteString(" {}\n")
			return nil
		}
		b.WriteByte('\n')
		return mapping(b, indent+2, x, false)
	case []any:
		if len(x) == 0 {
			b.WriteString(" []\n")
			return nil
		}
		b.WriteByte('\n')
		return sequence(b, indent+2, x)
	default:
		b.WriteByte(' ')
		if err := scalar(b, x); err != nil {
			return err
		}
		b.WriteByte('\n')
		return nil
	}
}

// mapping writes m's members at indent, keys in UTF-16 code unit order; with onDash the first
// member continues a "- " already written.
func mapping(b *bytes.Buffer, indent int, m map[string]any, onDash bool) error {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.SortFunc(keys, compareUTF16)
	for i, k := range keys {
		if i == 0 && onDash {
			writeKey(b, k)
			b.WriteByte(':')
			if err := value(b, indent, m[k]); err != nil {
				return err
			}
			continue
		}
		if err := member(b, indent, k, m[k]); err != nil {
			return err
		}
	}
	return nil
}

// sequence writes s's items at indent: "- scalar", "- {}", "- []", a mapping's first member on
// the dash line and the rest at indent + 2, a sequence's items from the next line at indent + 2.
func sequence(b *bytes.Buffer, indent int, s []any) error {
	for _, it := range s {
		pad(b, indent)
		b.WriteByte('-')
		if x, ok := it.(map[string]any); ok && len(x) > 0 {
			b.WriteByte(' ')
			if err := mapping(b, indent+2, x, true); err != nil {
				return err
			}
			continue
		}
		if err := value(b, indent, it); err != nil {
			return err
		}
	}
	return nil
}

func scalar(b *bytes.Buffer, v any) error {
	switch x := v.(type) {
	case nil:
		return ErrNull
	case string:
		writeString(b, x)
	case json.Number:
		b.WriteString(x.String())
	case bool:
		if x {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
	default:
		return fmt.Errorf("ruleyaml: unexpected value %T", v)
	}
	return nil
}

func pad(b *bytes.Buffer, n int) {
	for range n {
		b.WriteByte(' ')
	}
}

// writeKey writes k plain when it is an identifier no YAML reader takes for a boolean or null,
// else quoted.
func writeKey(b *bytes.Buffer, k string) {
	if plainKey.MatchString(k) && !slices.Contains(reserved, strings.ToLower(k)) {
		b.WriteString(k)
		return
	}
	writeString(b, k)
}

const hexDigits = "0123456789ABCDEF"

// writeString writes s double-quoted: " and \ escaped, \n \t \r, every other C0 control, DEL and
// the C1 controls, U+2028, U+2029 and U+FEFF as \uXXXX (uppercase hex); everything else raw UTF-8.
func writeString(b *bytes.Buffer, s string) {
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '"':
			b.WriteString(`\"`)
		case r == '\\':
			b.WriteString(`\\`)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\t':
			b.WriteString(`\t`)
		case r == '\r':
			b.WriteString(`\r`)
		case r < 0x20, r >= 0x7f && r <= 0x9f, r == 0x2028, r == 0x2029, r == 0xfeff:
			b.WriteString(`\u`)
			for shift := 12; shift >= 0; shift -= 4 {
				b.WriteByte(hexDigits[(r>>shift)&0xf])
			}
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
}

// compareUTF16 orders strings by their UTF-16 code units (RFC 8785 §3.2.3, the JS default sort).
func compareUTF16(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}
