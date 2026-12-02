package spec

// CheckEnvelope checks a whole request body: exactly {"spec": …}. Stub.
func CheckEnvelope(body []byte) []FieldError { return nil }

// Parse runs the three passes over a spec. Stub.
func Parse(raw []byte) (Rule, error) { return Rule{}, nil }

// Decode reads a stored spec. Stub.
func Decode(raw []byte, schemaVersion int64) (Rule, error) { return Rule{}, nil }

// Canonical returns the canonical JSON of r. Stub.
func Canonical(r Rule) ([]byte, error) { return nil, nil }

// ContentHash is the SHA-256 of a canonical spec. Stub.
func ContentHash(canon []byte) [32]byte { return [32]byte{} }
