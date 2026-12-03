package redact

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"regexp/syntax"
	"slices"
	"strconv"
	"strings"
)

// The policy document, schema version 1 (plan #604 §3.4).

// SchemaVersion is the document schema this server reads and writes.
const SchemaVersion = 1

// The document's limits (§3.4).
const (
	MaxDocBytes      = 65536
	maxKeys          = 256
	maxRules         = 64
	maxPatternBytes  = 512
	maxProgram       = 2000
	maxTotalProgram  = 40000
	detectorPhone    = "phone"
	detectorIP       = "ip"
	matchValue       = "value"
	matchKey         = "key"
	keySchemaInvalid = "redaction.schema.invalid"
	keySizeExceeded  = "redaction.size.exceeded"
)

var (
	keyPattern  = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$`)
	namePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)
)

// Doc is an organisation's redaction policy document: what the tenant adds to the built-in floor.
type Doc struct {
	SchemaVersion int64     `json:"schemaVersion"`
	Detectors     Detectors `json:"detectors"`
	ProtectedKeys []string  `json:"protectedKeys"`
	Rules         []Rule    `json:"rules"`
}

// Detectors are the optional detectors; absent ones are phone true, ip false.
type Detectors struct {
	Phone bool `json:"phone"`
	IP    bool `json:"ip"`
}

// Rule is one tenant RE2 rule. Match is "value" (mask each match in a value) or "key" (mask the
// whole value of a key the pattern matches, lower-cased).
type Rule struct {
	Name    string `json:"name"`
	Match   string `json:"match"`
	Pattern string `json:"pattern"`
}

// FieldError is one refusal: a JSON pointer into the document and a message key.
type FieldError struct {
	Pointer    string
	MessageKey string
}

// ValidationError lists every refusal of a document, ordered by pointer.
type ValidationError struct {
	Fields []FieldError
}

func (e *ValidationError) Error() string { return "redact: invalid policy document" }

// TooLarge reports whether the document was refused for its size (the API answers 413).
func (e *ValidationError) TooLarge() bool {
	for _, f := range e.Fields {
		if f.MessageKey == keySizeExceeded {
			return true
		}
	}
	return false
}

func invalid(pointer, key string) *ValidationError {
	return &ValidationError{Fields: []FieldError{{Pointer: pointer, MessageKey: key}}}
}

// DefaultDoc is the policy of an organisation without a row: no additions, phone on, ip off.
func DefaultDoc() Doc {
	return Doc{SchemaVersion: SchemaVersion, Detectors: Detectors{Phone: true}, ProtectedKeys: []string{}, Rules: []Rule{}}
}

// wireDoc is the strict decoding image of a document; pointers tell an explicit null from a value.
type wireDoc struct {
	SchemaVersion *int64           `json:"schemaVersion"`
	Detectors     map[string]*bool `json:"detectors"`
	ProtectedKeys []*string        `json:"protectedKeys"`
	Rules         []*wireRule      `json:"rules"`
}

type wireRule struct {
	Name    *string `json:"name"`
	Match   *string `json:"match"`
	Pattern *string `json:"pattern"`
}

// unknownField is encoding/json's message for a field DisallowUnknownFields refuses.
var unknownField = regexp.MustCompile(`^json: unknown field "(.*)"$`)

// Parse decodes a document strictly: at most MaxDocBytes, a single JSON object, no unknown field
// (in the document or a rule), schemaVersion 1, and detectors named phone or ip only. Absent
// detectors take their defaults; absent lists are empty. Its refusals are a *ValidationError;
// the limits on keys and rules are Validate's.
func Parse(raw []byte) (Doc, error) { return parse(raw, MaxDocBytes) }

// MaxStoredBytes is the largest stored document text (the redaction_policies check): jsonb's text
// of a canonical document of MaxDocBytes adds at most one space per separator.
const MaxStoredBytes = 2 * MaxDocBytes

// ParseStored decodes a stored document (doc::text) as strictly as Parse, under the database's
// bound; Validate then checks its canonical size.
func ParseStored(raw []byte) (Doc, error) { return parse(raw, MaxStoredBytes) }

func parse(raw []byte, limit int) (Doc, error) {
	if len(raw) > limit {
		return Doc{}, invalid("", keySizeExceeded)
	}
	// Property names must match exactly: encoding/json alone accepts any case and repeats.
	if fe := exactKeys(raw, docShape); fe != nil {
		return Doc{}, &ValidationError{Fields: []FieldError{*fe}}
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var w wireDoc
	if err := dec.Decode(&w); err != nil {
		if m := unknownField.FindStringSubmatch(err.Error()); m != nil {
			return Doc{}, invalid("/"+escapePointer(m[1]), keySchemaInvalid)
		}
		var ute *json.UnmarshalTypeError
		if errors.As(err, &ute) && ute.Field != "" {
			return Doc{}, invalid("/"+strings.ReplaceAll(ute.Field, ".", "/"), keySchemaInvalid)
		}
		return Doc{}, invalid("", keySchemaInvalid)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return Doc{}, invalid("", keySchemaInvalid)
	}
	// An explicit null is never a value: omit the field instead.
	var top map[string]json.RawMessage
	if json.Unmarshal(raw, &top) != nil {
		return Doc{}, invalid("", keySchemaInvalid)
	}
	var fields []FieldError
	null := func(p string) { fields = append(fields, FieldError{Pointer: p, MessageKey: keySchemaInvalid}) }
	for _, k := range []string{"detectors", "protectedKeys", "rules"} {
		if v, ok := top[k]; ok && bytes.Equal(bytes.TrimSpace(v), []byte("null")) {
			null("/" + k)
		}
	}
	if w.SchemaVersion == nil || *w.SchemaVersion != SchemaVersion {
		null("/schemaVersion")
	}
	d := DefaultDoc()
	for k, v := range w.Detectors {
		switch {
		case k != detectorPhone && k != detectorIP:
			fields = append(fields, FieldError{Pointer: "/detectors/" + escapePointer(k), MessageKey: "redaction.detector.unknown"})
		case v == nil:
			null("/detectors/" + k)
		case k == detectorPhone:
			d.Detectors.Phone = *v
		default:
			d.Detectors.IP = *v
		}
	}
	if w.ProtectedKeys != nil {
		d.ProtectedKeys = make([]string, len(w.ProtectedKeys))
		for i, k := range w.ProtectedKeys {
			if k == nil {
				null("/protectedKeys/" + strconv.Itoa(i))
				continue
			}
			d.ProtectedKeys[i] = *k
		}
	}
	if w.Rules != nil {
		d.Rules = make([]Rule, len(w.Rules))
		for i, r := range w.Rules {
			p := "/rules/" + strconv.Itoa(i)
			if r == nil {
				null(p)
				continue
			}
			for _, f := range []struct {
				name string
				v    *string
				dst  *string
			}{{"name", r.Name, &d.Rules[i].Name}, {"match", r.Match, &d.Rules[i].Match}, {"pattern", r.Pattern, &d.Rules[i].Pattern}} {
				if f.v == nil {
					null(p + "/" + f.name)
					continue
				}
				*f.dst = *f.v
			}
		}
	}
	if len(fields) > 0 {
		sortFields(fields)
		return Doc{}, &ValidationError{Fields: fields}
	}
	return d, nil
}

// escapePointer escapes a JSON pointer token (RFC 6901).
func escapePointer(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "~", "~0"), "/", "~1")
}

// Validate checks the document against the §3.4 limits and returns every refusal as a
// *ValidationError, ordered by pointer. A built-in key among protectedKeys is allowed (a no-op).
func (d Doc) Validate() error {
	var fields []FieldError
	add := func(p, k string) { fields = append(fields, FieldError{Pointer: p, MessageKey: k}) }
	if d.SchemaVersion != SchemaVersion {
		add("/schemaVersion", keySchemaInvalid)
	}
	if len(d.ProtectedKeys) > maxKeys {
		add("/protectedKeys", "redaction.keys.too_many")
	} else {
		seen := make(map[string]bool, len(d.ProtectedKeys))
		for i, k := range d.ProtectedKeys {
			p := "/protectedKeys/" + strconv.Itoa(i)
			lk := strings.ToLower(k)
			switch {
			case !keyPattern.MatchString(k):
				add(p, "redaction.key.invalid")
			case seen[lk]:
				add(p, "redaction.key.duplicate")
			}
			seen[lk] = true
		}
	}
	if len(d.Rules) > maxRules {
		add("/rules", "redaction.rules.too_many")
	} else {
		names := make(map[string]bool, len(d.Rules))
		total := 0
		for i, r := range d.Rules {
			p := "/rules/" + strconv.Itoa(i)
			switch {
			case !namePattern.MatchString(r.Name):
				add(p+"/name", "redaction.rule.name.invalid")
			case names[r.Name]:
				add(p+"/name", "redaction.rule.name.duplicate")
			}
			names[r.Name] = true
			if r.Match != matchValue && r.Match != matchKey {
				add(p+"/match", "redaction.rule.match.invalid")
			}
			size, key := checkPattern(r.Pattern)
			if key != "" {
				add(p+"/pattern", key)
			}
			total += size
		}
		if total > maxTotalProgram {
			add("/rules", "redaction.total.too_complex")
		}
	}
	// The stored form is the canonical one (defaults written, keys normalised), which can be
	// longer than the request; it must fit the same limit (the database's check allows for the
	// spaces jsonb adds).
	if len(fields) == 0 && len(d.Canonical()) > MaxDocBytes {
		add("", keySizeExceeded)
	}
	if len(fields) == 0 {
		return nil
	}
	sortFields(fields)
	return &ValidationError{Fields: fields}
}

// checkPattern returns the program size of a pattern (Go RE2, simplified) and the message key of
// its refusal, if any.
func checkPattern(p string) (int, string) {
	if len(p) > maxPatternBytes {
		return 0, "redaction.pattern.too_long"
	}
	re, err := syntax.Parse(p, syntax.Perl)
	if err != nil {
		return 0, "redaction.pattern.invalid"
	}
	prog, err := syntax.Compile(re.Simplify())
	if err != nil {
		return 0, "redaction.pattern.invalid"
	}
	size := len(prog.Inst)
	if size > maxProgram {
		return size, "redaction.pattern.too_complex"
	}
	if strings.ContainsRune(p, 0) {
		// Postgres jsonb cannot store a NUL, and no rule needs one.
		return size, "redaction.pattern.invalid"
	}
	c, err := regexp.Compile(p)
	if err != nil {
		return size, "redaction.pattern.invalid"
	}
	if c.MatchString("") {
		return size, "redaction.pattern.matches_empty"
	}
	return size, ""
}

// sortFields orders refusals by pointer, comparing numeric tokens as numbers.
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

// Canonical is the document's canonical JSON: protected keys lower-cased, deduplicated and
// sorted; rules in the given order; both detectors written; lists never null.
func (d Doc) Canonical() []byte {
	c := d.canonicalized()
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	// The document holds integers, strings and booleans only: encoding cannot fail.
	_ = enc.Encode(c)
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

// canonicalized is d in its canonical form (the form Save stores and Get shows).
func (d Doc) canonicalized() Doc {
	out := Doc{SchemaVersion: d.SchemaVersion, Detectors: d.Detectors, ProtectedKeys: make([]string, 0, len(d.ProtectedKeys)),
		Rules: append([]Rule{}, d.Rules...)}
	for _, k := range d.ProtectedKeys {
		out.ProtectedKeys = append(out.ProtectedKeys, strings.ToLower(k))
	}
	slices.Sort(out.ProtectedKeys)
	out.ProtectedKeys = slices.Compact(out.ProtectedKeys)
	return out
}

// Shape is the JSON a value may be, for ExactKeys. A nil *Shape is a scalar (string, number,
// boolean or null): a container there is refused before it is read. Keys lists an object's exact
// property names with each value's shape; AnyKeys allows any names (each once) with scalar
// values; Elem is an array's element shape.
type Shape struct {
	Keys    map[string]*Shape
	AnyKeys bool
	Elem    *Shape
	Array   bool // an array of Elem
}

// maxShapeDepth bounds the containers ExactKeys enters: the deepest schema (the /test envelope's
// policy → rules → rule → field) needs 4.
const maxShapeDepth = 5

// DocShape is the document's shape (the /test envelope nests it under "policy").
var DocShape = docShape

// docShape is the document's property names.
var docShape = &Shape{Keys: map[string]*Shape{
	"schemaVersion": nil,
	"detectors":     {AnyKeys: true},
	"protectedKeys": {Array: true},
	"rules":         {Array: true, Elem: &Shape{Keys: map[string]*Shape{"name": nil, "match": nil, "pattern": nil}}},
}}

// ExactKeys reports the first place raw departs from sh as a redaction.schema.invalid field: a
// property name not in sh exactly (case included) or repeated in its object, or a container
// where sh wants a scalar or another kind of container. It reads at most maxShapeDepth levels and
// builds a pointer only for the error it returns. Malformed JSON is left to the decoder (nil).
func ExactKeys(raw []byte, sh *Shape) *FieldError { return exactKeys(raw, sh) }

func exactKeys(raw []byte, sh *Shape) *FieldError {
	w := &keyWalker{dec: json.NewDecoder(bytes.NewReader(raw))}
	w.dec.UseNumber()
	if !w.walk(sh, 0) {
		if w.bad {
			return &FieldError{Pointer: w.pointer(), MessageKey: keySchemaInvalid}
		}
	}
	return nil
}

// keyWalker walks one JSON value; path holds the reference tokens to the current value (keys
// as strings, indexes as ints) and is turned into a pointer only on failure.
type keyWalker struct {
	dec  *json.Decoder
	path []any
	bad  bool // a shape departure (otherwise a stop is a token error, left to the decoder)
}

func (w *keyWalker) pointer() string {
	var b strings.Builder
	for _, t := range w.path {
		b.WriteByte('/')
		switch x := t.(type) {
		case string:
			b.WriteString(escapePointer(x))
		case int:
			b.WriteString(strconv.Itoa(x))
		}
	}
	return b.String()
}

func (w *keyWalker) fail() bool { w.bad = true; return false }

// walk reads one value at depth; false stops the walk.
func (w *keyWalker) walk(sh *Shape, depth int) bool {
	tok, err := w.dec.Token()
	if err != nil {
		return false
	}
	d, ok := tok.(json.Delim)
	if !ok {
		return true // a scalar fits any shape here; the decoder checks its type
	}
	if sh == nil || depth >= maxShapeDepth || (d == '[') != sh.Array {
		return w.fail()
	}
	if d == '[' {
		for i := 0; w.dec.More(); i++ {
			w.path = append(w.path, i)
			if !w.walk(sh.Elem, depth+1) {
				return false
			}
			w.path = w.path[:len(w.path)-1]
		}
	} else {
		seen := make(map[string]bool, len(sh.Keys))
		for w.dec.More() {
			kt, err := w.dec.Token()
			if err != nil {
				return false
			}
			k, _ := kt.(string)
			w.path = append(w.path, k)
			child, known := sh.Keys[k]
			if (!known && !sh.AnyKeys) || seen[k] {
				return w.fail()
			}
			seen[k] = true
			if !w.walk(child, depth+1) {
				return false
			}
			w.path = w.path[:len(w.path)-1]
		}
	}
	_, err = w.dec.Token() // the closing delimiter
	return err == nil
}
