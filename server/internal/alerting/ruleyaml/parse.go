package ruleyaml

import (
	"encoding/json"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Parsed is one non-empty document of an import stream.
type Parsed struct {
	Index, Line int
	UID, Folder string
	Spec        json.RawMessage
	Errors      []core.FieldIssue
}

// ParseStream decodes the documents of body (stub).
func ParseStream(body []byte, maxDocs int) ([]Parsed, error) { return nil, nil }
