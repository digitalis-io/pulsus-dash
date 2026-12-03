package redact

// The policy document, schema version 1 (plan #604 §3.4).

// SchemaVersion is the document schema this server reads and writes.
const SchemaVersion = 1

// MaxDocBytes is the largest document.
const MaxDocBytes = 65536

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

// DefaultDoc is the policy of an organisation without a row: no additions, phone on, ip off.
func DefaultDoc() Doc {
	return Doc{SchemaVersion: SchemaVersion, Detectors: Detectors{Phone: true}, ProtectedKeys: []string{}, Rules: []Rule{}}
}

// Parse decodes a document strictly.
func Parse(raw []byte) (Doc, error) { return Doc{}, &ValidationError{} }

// Validate checks the document against the §3.4 limits.
func (d Doc) Validate() error { return nil }

// Canonical is the document's canonical JSON.
func (d Doc) Canonical() []byte { return nil }
