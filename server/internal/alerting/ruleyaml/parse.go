package ruleyaml

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The import's strict reader (#682 §3.1, T11 §4.9): a stream of kind AlertRule documents read
// back into the JSON of their specs, without any YAML feature part A's encoder never writes.
// Aliases, anchors, merge keys and explicit tags are refused (never expanded), as are duplicate
// keys, keys that are not scalars, nesting past 64 levels and numbers outside the JSON grammar.
// A plain scalar keeps its text: a string stays a string ("5m", "on"), an integer or a float in
// JSON's grammar is a number, true and false are booleans and null is null (which the rule spec
// refuses). Each refusal is a field issue at its JSON pointer from the document root.

// Parsed is one non-empty document of a stream: Index is its 0-based place among the non-empty
// documents and Line its first line (1-based). UID and Folder are its metadata when they match the
// uid pattern (else ""), Spec the JSON of its spec, nil when Errors is set.
type Parsed struct {
	Index, Line int
	UID, Folder string
	Spec        json.RawMessage
	Errors      []core.FieldIssue
}

// maxDepth is the deepest nesting of mappings and sequences a document may have.
const maxDepth = 64

// maxIssues bounds the refusals kept per document.
const maxIssues = 50

// kindAlertRule is every document's kind.
const kindAlertRule = "AlertRule"

// uidPattern is the uid and folder pattern of the rule routes.
var uidPattern = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)

// jsonNumber is a number as RFC 8259 writes it (no leading +, no leading or trailing dot, no hex,
// no infinities or NaN).
var jsonNumber = regexp.MustCompile(`^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$`)

// syntaxLine reads the line out of a YAML syntax error.
var syntaxLine = regexp.MustCompile(`^yaml: line ([0-9]+): (.*)$`)

// ParseStream decodes body's documents until its end. A body that is not YAML is a
// *core.ImportSyntaxError naming the non-empty document reading stopped in (0-based) and the
// line; more than maxDocs non-empty documents is a *core.ImportTooManyError with their count.
// Empty documents are skipped and not counted. Every other refusal is in its document's Errors.
func ParseStream(body []byte, maxDocs int) ([]Parsed, error) {
	dec := yaml.NewDecoder(bytes.NewReader(body))
	var nodes []*yaml.Node
	for {
		var n yaml.Node
		err := dec.Decode(&n)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, syntaxError(len(nodes), err)
		}
		if emptyDocument(&n) {
			continue
		}
		nodes = append(nodes, &n)
	}
	if len(nodes) > maxDocs {
		return nil, &core.ImportTooManyError{Count: len(nodes)}
	}
	out := make([]Parsed, 0, len(nodes))
	for i, n := range nodes {
		p := parseDocument(n)
		p.Index = i
		out = append(out, p)
	}
	return out, nil
}

// syntaxError is the decoder's error as a *core.ImportSyntaxError of document doc (line 0 when
// the decoder names none).
func syntaxError(doc int, err error) error {
	e := &core.ImportSyntaxError{Document: doc, Msg: strings.TrimPrefix(err.Error(), "yaml: ")}
	if m := syntaxLine.FindStringSubmatch(err.Error()); m != nil {
		e.Line, _ = strconv.Atoi(m[1])
		e.Msg = m[2]
	}
	return e
}

// emptyDocument reports a document with no content ("---" alone).
func emptyDocument(n *yaml.Node) bool {
	if len(n.Content) == 0 {
		return true
	}
	c := n.Content[0]
	return len(n.Content) == 1 && c.Kind == yaml.ScalarNode && c.Tag == "!!null" && c.Value == "" && c.Style == 0 && c.Anchor == ""
}

// reader collects a document's refusals.
type reader struct{ issues []core.FieldIssue }

func (r *reader) refuse(pointer, key string) {
	if len(r.issues) < maxIssues {
		r.issues = append(r.issues, core.FieldIssue{Pointer: pointer, Key: key})
	}
}

// parseDocument reads one document: the envelope, its metadata and its spec.
func parseDocument(doc *yaml.Node) Parsed {
	p := Parsed{Line: doc.Line}
	r := &reader{}
	root := doc.Content[0]
	// The YAML features the encoder never writes, everywhere in the document.
	r.check(root, "", 1)
	if root.Kind != yaml.MappingNode {
		if root.Kind != yaml.AliasNode {
			r.refuse("", "import.document.notMapping")
		}
		p.Errors = r.issues
		return p
	}
	members := map[string]*yaml.Node{}
	for i := 0; i+1 < len(root.Content); i += 2 {
		k := root.Content[i].Value
		switch k {
		case "apiVersion", "kind", "metadata", "spec":
			members[k] = root.Content[i+1]
		default:
			r.refuse("/"+escape(k), "import.document.unknownKey")
		}
	}
	for _, k := range []string{"apiVersion", "kind", "metadata", "spec"} {
		if members[k] == nil {
			r.refuse("/"+k, "import.document.required")
		}
	}
	r.envelopeString(members["apiVersion"], "/apiVersion", APIVersion, "import.document.apiVersion")
	r.envelopeString(members["kind"], "/kind", kindAlertRule, "import.document.kind")
	if m := members["metadata"]; m != nil {
		p.UID, p.Folder = r.metadata(m)
	}
	var spec []byte
	if s := members["spec"]; s != nil {
		if s.Kind != yaml.MappingNode {
			r.refuse("/spec", "import.document.type")
		} else {
			var b bytes.Buffer
			if nodeJSON(&b, s) {
				spec = b.Bytes()
			}
		}
	}
	if len(r.issues) > 0 {
		p.Errors = r.issues
		return p
	}
	p.Spec = spec
	return p
}

// envelopeString checks an envelope member that must be the string want: another type is
// import.document.type, another string key.
func (r *reader) envelopeString(n *yaml.Node, pointer, want, key string) {
	if n == nil {
		return
	}
	s, ok := stringValue(n)
	switch {
	case !ok:
		r.refuse(pointer, "import.document.type")
	case s != want:
		r.refuse(pointer, key)
	}
}

// metadata reads the metadata mapping: exactly uid and folder, each a string matching the uid
// pattern; an invalid one is refused and returned as "".
func (r *reader) metadata(m *yaml.Node) (uid, folder string) {
	if m.Kind != yaml.MappingNode {
		r.refuse("/metadata", "import.document.type")
		return "", ""
	}
	seen := map[string]bool{}
	for i := 0; i+1 < len(m.Content); i += 2 {
		k, v := m.Content[i].Value, m.Content[i+1]
		if k != "uid" && k != "folder" {
			r.refuse("/metadata/"+escape(k), "import.document.unknownKey")
			continue
		}
		seen[k] = true
		s, ok := stringValue(v)
		if !ok {
			r.refuse("/metadata/"+k, "import.document.type")
			continue
		}
		if !uidPattern.MatchString(s) {
			r.refuse("/metadata/"+k, "import.metadata."+k+".invalid")
			continue
		}
		if k == "uid" {
			uid = s
		} else {
			folder = s
		}
	}
	for _, k := range []string{"uid", "folder"} {
		if !seen[k] {
			r.refuse("/metadata/"+k, "import.document.required")
		}
	}
	return uid, folder
}

// stringValue is a string scalar's text (a quoted or plain string, or a date's text); a tagged
// or aliased node is not one.
func stringValue(n *yaml.Node) (string, bool) {
	if n.Kind != yaml.ScalarNode || (n.Tag != "!!str" && n.Tag != "!!timestamp") || n.Style&yaml.TaggedStyle != 0 {
		return "", false
	}
	return n.Value, true
}

// check refuses the YAML features the encoder never writes in n and below it: an alias, an
// anchor, an explicit tag, a merge key, a duplicate or non-scalar key, nesting past maxDepth and
// a number outside JSON's grammar. depth is n's nesting (the root mapping is 1).
func (r *reader) check(n *yaml.Node, pointer string, depth int) {
	switch {
	case n.Kind == yaml.AliasNode:
		r.refuse(pointer, "import.yaml.alias")
		return
	case n.Anchor != "":
		r.refuse(pointer, "import.yaml.anchor")
	case n.Style&yaml.TaggedStyle != 0:
		r.refuse(pointer, "import.yaml.tag")
	}
	if (n.Kind == yaml.MappingNode || n.Kind == yaml.SequenceNode) && depth > maxDepth {
		r.refuse(pointer, "import.yaml.tooDeep")
		return
	}
	switch n.Kind {
	case yaml.MappingNode:
		seen := map[string]bool{}
		for i := 0; i+1 < len(n.Content); i += 2 {
			k, v := n.Content[i], n.Content[i+1]
			if k.Kind != yaml.ScalarNode {
				r.refuse(pointer, "import.yaml.key")
				continue
			}
			at := pointer + "/" + escape(k.Value)
			switch {
			case k.Tag == "!!merge":
				r.refuse(at, "import.yaml.merge")
				continue
			case k.Anchor != "":
				r.refuse(at, "import.yaml.anchor")
			case k.Style&yaml.TaggedStyle != 0:
				r.refuse(at, "import.yaml.tag")
			}
			if seen[k.Value] {
				r.refuse(at, "import.yaml.duplicateKey")
				continue
			}
			seen[k.Value] = true
			r.check(v, at, depth+1)
		}
	case yaml.SequenceNode:
		for i, c := range n.Content {
			r.check(c, pointer+"/"+strconv.Itoa(i), depth+1)
		}
	case yaml.ScalarNode:
		if (n.Tag == "!!int" || n.Tag == "!!float") && !jsonNumber.MatchString(n.Value) {
			r.refuse(pointer, "import.yaml.number")
		}
	}
}

// nodeJSON writes n as JSON to b, keys in document order; false when n holds something check
// refuses (the document is then refused, so its JSON is never used).
func nodeJSON(b *bytes.Buffer, n *yaml.Node) bool {
	switch n.Kind {
	case yaml.MappingNode:
		b.WriteByte('{')
		for i := 0; i+1 < len(n.Content); i += 2 {
			if i > 0 {
				b.WriteByte(',')
			}
			writeJSONString(b, n.Content[i].Value)
			b.WriteByte(':')
			if !nodeJSON(b, n.Content[i+1]) {
				return false
			}
		}
		b.WriteByte('}')
	case yaml.SequenceNode:
		b.WriteByte('[')
		for i, c := range n.Content {
			if i > 0 {
				b.WriteByte(',')
			}
			if !nodeJSON(b, c) {
				return false
			}
		}
		b.WriteByte(']')
	case yaml.ScalarNode:
		return scalarJSON(b, n)
	default:
		return false
	}
	return true
}

// scalarJSON writes a scalar as JSON: a number verbatim, a boolean, null, else its text as a
// string.
func scalarJSON(b *bytes.Buffer, n *yaml.Node) bool {
	switch n.Tag {
	case "!!int", "!!float":
		if !jsonNumber.MatchString(n.Value) {
			return false
		}
		b.WriteString(n.Value)
	case "!!bool":
		// The YAML 1.2 booleans (true, True, TRUE and the false forms).
		if strings.EqualFold(n.Value, "true") {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
	case "!!null":
		b.WriteString("null")
	default:
		writeJSONString(b, n.Value)
	}
	return true
}

// writeJSONString writes s as a JSON string.
func writeJSONString(b *bytes.Buffer, s string) {
	q, err := json.Marshal(s)
	if err != nil {
		// json.Marshal of a string does not fail (invalid UTF-8 is replaced); stay valid regardless.
		b.WriteString(strconv.Quote(s))
		return
	}
	b.Write(q)
}

// escape is k as a JSON pointer token (RFC 6901: ~ is ~0, / is ~1).
func escape(k string) string {
	return strings.ReplaceAll(strings.ReplaceAll(k, "~", "~0"), "/", "~1")
}
