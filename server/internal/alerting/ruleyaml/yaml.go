// Package ruleyaml is the canonical YAML of alert rules (#672, ALR-103, T11 §4.9).
package ruleyaml

// APIVersion is the apiVersion of every document.
const APIVersion = "dash.pulsus.io/v1"

// Doc is one rule: its uid, its folder uid and its spec as canonical JSON.
type Doc struct {
	UID, Folder string
	Spec        []byte
}

// Document encodes one document (stub, #672 tests first).
func Document(d Doc) ([]byte, error) { return []byte{}, nil }

// Stream encodes docs (stub, #672 tests first).
func Stream(docs []Doc) ([]byte, error) { return []byte{}, nil }
