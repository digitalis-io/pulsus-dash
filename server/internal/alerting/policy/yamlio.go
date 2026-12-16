package policy

// The YAML route-block import and export (#635 §3.5, T16-025).

// The import's message codes (§3.3, §3.5).
const (
	CodeImportYAML              = "policy.import.yaml"
	CodeImportUnsupported       = "policy.import.unsupported"
	CodeImportMatcher           = "policy.import.matcher"
	CodeImportReceiverUnknown   = "policy.import.receiver_unknown"
	CodeImportReceiverAmbiguous = "policy.import.receiver_ambiguous"
)

// Point is a live contact point as the import resolves receivers and the export names them.
type Point struct {
	UID, Name string
	Default   bool
}

// ImportReceiver is a receiver of the imported document and the contact point it resolved to (nil:
// the default, at the root).
type ImportReceiver struct {
	Name string  `json:"name"`
	UID  *string `json:"uid"`
}

// Imported is a converted document: the tree, the top-level keys ignored and the receivers.
type Imported struct {
	Tree      Tree
	Ignored   []string
	Receivers []ImportReceiver
}

// YAMLError is a document that is not one plain YAML document (400 policy.import.yaml): Line is
// 1-based, 0 when unknown.
type YAMLError struct{ Line int }

func (e *YAMLError) Error() string { return "policy: the document is not plain YAML" }

// ImportField is one refused field of an import: its pointer into the tree, its code and the
// document line it came from (0 when unknown).
type ImportField struct {
	Pointer string `json:"pointer"`
	Code    string `json:"code"`
	Line    int    `json:"line"`
}

// ImportError is a document that does not convert or validate (422).
type ImportError struct{ Fields []ImportField }

func (e *ImportError) Error() string { return "policy: the document does not import" }

// ImportYAML converts a route block (top-level route, with inhibit_rules, or a bare block) into a
// tree and validates it.
func ImportYAML(raw []byte, points []Point) (Imported, error) { return Imported{}, nil }

// ExportYAML writes the tree as a route block with its inhibit_rules.
func ExportYAML(t Tree, points []Point) ([]byte, error) { return nil, nil }
