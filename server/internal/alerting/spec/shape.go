package spec

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"strings"
)

// Message keys of the shape pass (plan #524 §3.2).
const (
	keyInvalid      = "rule.json.invalid"
	keyDuplicateKey = "rule.json.duplicateKey"
	keyUnknownKey   = "rule.json.unknownKey"
	keyRequired     = "rule.json.required"
	keyNull         = "rule.json.null"
	keyType         = "rule.json.type"
	keyNUL          = "rule.text.nul"
	keyFanOutMany   = "rule.fanout.tooMany"
)

// maxSafeInt is 2^53 − 1, the largest integer both validators read exactly.
const maxSafeInt = "9007199254740991"

type kind int

const (
	kString kind = iota
	kBool
	kNumber // any JSON number that is a finite float64
	kInt    // an integer spelling (no '.', 'e' or 'E') within [min, max], max 2^53 − 1 when empty
	kArray
	kObject
	kMap // an object of any keys, each value of elem
	kAny // any JSON value, checked later (the spec inside the request envelope)
)

// valueType is the expected type of a value.
type valueType struct {
	kind  kind
	shape []field
	elem  *valueType
	// kInt: the bounds as decimal digit strings (max "" is maxSafeInt) and the keys of its two
	// refusals.
	min, max, keyNotInt, keyRange string
}

// field is one key of an object shape, in table order (missing required keys are reported in it).
type field struct {
	name     string
	required bool
	t        valueType
}

var (
	tString  = valueType{kind: kString}
	tBool    = valueType{kind: kBool}
	tNumber  = valueType{kind: kNumber}
	tStrings = valueType{kind: kArray, elem: &tString}

	queryShape = []field{{"ref", true, tString}, {"lang", true, tString}, {"text", true, tString},
		{"rate", false, tString},
		{"planStepMs", false, valueType{kind: kInt, min: "1000",
			keyNotInt: "rule.queries.planStepMs.notInteger", keyRange: "rule.queries.planStepMs.outOfRange"}},
		{"scrapeMs", false, valueType{kind: kInt, min: "15000", max: "86400000",
			keyNotInt: "rule.queries.scrapeMs.notInteger", keyRange: "rule.queries.scrapeMs.outOfRange"}}}
	conditionShape = []field{{"type", true, tString}, {"ref", false, tString}, {"op", false, tString},
		{"value", false, tNumber}, {"low", false, tNumber}, {"high", false, tNumber}, {"by", false, tNumber},
		{"byMode", false, tString}, {"over", false, tString}, {"minScore", false, tNumber}, {"objective", false, tNumber},
		{"windows", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: burnWindowShape}}}}
	burnWindowShape = []field{{"long", true, tString}, {"short", true, tString}, {"factor", true, tNumber}}
	filterShape     = []field{{"label", true, tString}, {"value", true, tString}}
	fanOutShape     = []field{{"variable", true, tString}, {"label", true, tString}, {"values", true, tStrings},
		{"allValue", false, tString}}
	sourceShape = []field{
		{"boardVersion", true, valueType{kind: kInt, min: "1",
			keyNotInt: "rule.links.source.boardVersion.notInteger", keyRange: "rule.links.source.boardVersion.outOfRange"}},
		{"queryHash", true, tString}}
	linkShape = []field{{"board", true, tString}, {"panel", true, tString}, {"refs", true, tStrings},
		{"origin", true, tBool}, {"source", true, valueType{kind: kObject, shape: sourceShape}}}
	ruleShape = []field{{"title", true, tString}, {"ownerTeam", true, tString}, {"tenant", false, tString},
		{"kind", true, tString},
		{"queries", true, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: queryShape}}},
		{"condition", true, valueType{kind: kObject, shape: conditionShape}},
		{"interval", true, tString}, {"for", true, tString}, {"keepFiringFor", false, tString},
		{"severity", true, tString}, {"noData", false, tString}, {"error", false, tString},
		{"notify", false, tBool}, {"damping", false, tBool},
		{"labels", false, valueType{kind: kMap, elem: &tString}},
		{"annotations", false, valueType{kind: kMap, elem: &tString}},
		{"vars", false, valueType{kind: kMap, elem: &tStrings}},
		{"varAll", false, valueType{kind: kMap, elem: &tString}},
		{"filters", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: filterShape}}},
		{"fanOut", false, valueType{kind: kObject, shape: fanOutShape}},
		{"sloRef", false, tString},
		{"links", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: linkShape}}}}
	tRule = valueType{kind: kObject, shape: ruleShape}
	// tPreviewDraft is the closed AlertRulePreviewDraft (#528 §3.6): the members of the rule
	// shape a preview plans with, and a condition of its ref alone.
	tPreviewDraft = valueType{kind: kObject, shape: []field{
		ruleField("tenant"), ruleField("kind"), ruleField("queries"),
		{"condition", true, valueType{kind: kObject, shape: []field{{"ref", true, tString}}}},
		ruleField("interval"), ruleField("vars"), ruleField("varAll"), ruleField("filters"), ruleField("fanOut")}}
	tEnvelope = valueType{kind: kObject, shape: []field{{"spec", true, valueType{kind: kAny}}}}
	tCreate   = valueType{kind: kObject, shape: []field{{"uid", false, tString}, {"spec", true, valueType{kind: kAny}}}}
)

// errSyntax aborts the shape pass: the text is not one JSON value.
var errSyntax = errors.New("not JSON")

// shapeChecker walks the tokens of a document in document order against a shape table.
type shapeChecker struct {
	dec    *json.Decoder
	fields []FieldError
}

func (c *shapeChecker) add(pointer, key string) {
	if len(c.fields) < maxFieldErrors {
		c.fields = append(c.fields, FieldError{Pointer: pointer, MessageKey: key})
	}
}

// checkShape returns the shape problems of raw against t (nil when clean). Text that is not
// exactly one JSON value reports only `"" rule.json.invalid`.
func checkShape(raw []byte, t valueType) []FieldError {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	c := &shapeChecker{dec: dec}
	if err := c.value("", t); err != nil {
		return []FieldError{{Pointer: "", MessageKey: keyInvalid}}
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return []FieldError{{Pointer: "", MessageKey: keyInvalid}}
	}
	return c.fields
}

func (c *shapeChecker) token() (json.Token, error) {
	tok, err := c.dec.Token()
	if err != nil {
		return nil, errSyntax
	}
	return tok, nil
}

// value reads one value at pointer and checks it against t.
func (c *shapeChecker) value(pointer string, t valueType) error {
	if t.kind == kAny {
		return c.skip()
	}
	tok, err := c.token()
	if err != nil {
		return err
	}
	return c.check(pointer, tok, t)
}

// check checks one value whose first token tok was read.
func (c *shapeChecker) check(pointer string, tok json.Token, t valueType) error {
	switch v := tok.(type) {
	case nil:
		c.add(pointer, keyNull)
	case json.Delim:
		switch {
		case v == '{' && t.kind == kObject:
			return c.object(pointer, t.shape)
		case v == '{' && t.kind == kMap:
			return c.mapObject(pointer, *t.elem)
		case v == '[' && t.kind == kArray:
			for i := 0; c.dec.More(); i++ {
				if err := c.value(pointer+"/"+strconv.Itoa(i), *t.elem); err != nil {
					return err
				}
			}
			_, err := c.token() // ']'
			return err
		}
		c.add(pointer, keyType)
		return c.skipRest()
	case string:
		switch {
		case strings.IndexByte(v, 0) >= 0:
			c.add(pointer, keyNUL)
		case t.kind != kString:
			c.add(pointer, keyType)
		}
	case bool:
		if t.kind != kBool {
			c.add(pointer, keyType)
		}
	case json.Number:
		c.number(pointer, string(v), t)
	}
	return nil
}

// number checks a number token, as written, against t.
func (c *shapeChecker) number(pointer, s string, t valueType) {
	switch t.kind {
	case kNumber:
		// Float64 fails only out of range (1e400): not a finite number.
		if _, err := json.Number(s).Float64(); err != nil {
			c.add(pointer, keyType)
		}
	case kInt:
		maxInt := t.max
		if maxInt == "" {
			maxInt = maxSafeInt
		}
		switch {
		case strings.ContainsAny(s, ".eE"):
			c.add(pointer, t.keyNotInt)
		case strings.HasPrefix(s, "-") || cmpDecimal(s, t.min) < 0 || cmpDecimal(s, maxInt) > 0:
			c.add(pointer, t.keyRange)
		}
	default:
		c.add(pointer, keyType)
	}
}

// cmpDecimal compares two non-negative decimal digit strings without leading zeros: by length,
// then lexicographically.
func cmpDecimal(a, b string) int {
	if len(a) != len(b) {
		if len(a) < len(b) {
			return -1
		}
		return 1
	}
	return strings.Compare(a, b)
}

// object reads the members of an object after its '{'. A key holding U+0000 is rule.text.nul and
// its value is skipped; a repeated top-level fanOut is rule.fanout.tooMany (T16-034).
func (c *shapeChecker) object(pointer string, shape []field) error {
	seen := make(map[string]bool, len(shape))
	for c.dec.More() {
		tok, err := c.token()
		if err != nil {
			return err
		}
		key, _ := tok.(string)
		p := pointer + "/" + escapePointer(key)
		f, known := lookup(shape, key)
		switch {
		case strings.IndexByte(key, 0) >= 0:
			c.add(p, keyNUL)
			err = c.skip()
		case seen[key] && pointer == "" && key == "fanOut":
			c.add(p, keyFanOutMany)
			err = c.skip()
		case seen[key]:
			c.add(p, keyDuplicateKey)
			err = c.skip()
		case !known:
			c.add(p, keyUnknownKey)
			err = c.skip()
		default:
			err = c.value(p, f.t)
		}
		if err != nil {
			return err
		}
		seen[key] = true
	}
	if _, err := c.token(); err != nil { // '}'
		return err
	}
	for _, f := range shape {
		if f.required && !seen[f.name] {
			c.add(pointer+"/"+escapePointer(f.name), keyRequired)
		}
	}
	return nil
}

// mapObject reads the members of a map (labels, annotations, vars) after its '{'.
func (c *shapeChecker) mapObject(pointer string, elem valueType) error {
	seen := map[string]bool{}
	for c.dec.More() {
		tok, err := c.token()
		if err != nil {
			return err
		}
		key, _ := tok.(string)
		p := pointer + "/" + escapePointer(key)
		switch {
		case strings.IndexByte(key, 0) >= 0:
			c.add(p, keyNUL)
			err = c.skip()
		case seen[key]:
			c.add(p, keyDuplicateKey)
			err = c.skip()
		default:
			err = c.value(p, elem)
		}
		if err != nil {
			return err
		}
		seen[key] = true
	}
	_, err := c.token() // '}'
	return err
}

// ruleField is the field of the rule shape named name.
func ruleField(name string) field {
	f, _ := lookup(ruleShape, name)
	return f
}

func lookup(shape []field, key string) (field, bool) {
	for _, f := range shape {
		if f.name == key {
			return f, true
		}
	}
	return field{}, false
}

// skip reads one value of any type.
func (c *shapeChecker) skip() error {
	tok, err := c.token()
	if err != nil {
		return err
	}
	if d, ok := tok.(json.Delim); ok && (d == '{' || d == '[') {
		return c.skipRest()
	}
	return nil
}

// skipRest reads the rest of an object or array whose opening delimiter was read.
func (c *shapeChecker) skipRest() error {
	for depth := 1; depth > 0; {
		tok, err := c.token()
		if err != nil {
			return err
		}
		if d, ok := tok.(json.Delim); ok {
			if d == '{' || d == '[' {
				depth++
			} else {
				depth--
			}
		}
	}
	return nil
}

// escapePointer escapes a key for a JSON pointer (RFC 6901): ~ → ~0, / → ~1.
func escapePointer(key string) string {
	return strings.ReplaceAll(strings.ReplaceAll(key, "~", "~0"), "/", "~1")
}
