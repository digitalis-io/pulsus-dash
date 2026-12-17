// Package alertlinks is the query hash of the links between alert rules and board panels
// (T16-032, #524 Part A): the closure of a link's refs, its canonical JSON (RFC 8785) and its
// SHA-256. The TS mirror is client/src/alerts/links/; both read
// wire/fixtures/alert-links/hash.json. Link states (Table 4.17a) are #579.
package alertlinks

import (
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// Query is one ref of a rule or a panel: its ref A–D, language and text (byte-exact).
type Query struct{ Ref, Lang, Text string }

// MissingRefError names a ref the closure needs and the queries lack.
type MissingRefError struct{ Ref string }

func (e *MissingRefError) Error() string { return "alertlinks: missing ref " + e.Ref }

// isIdent is a byte of an identifier, label name or number: a ref token is never next to one.
func isIdent(c byte) bool {
	return c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == ':'
}

// ReferencedRefs returns the refs expr names, in order of first appearance (T07 §4.14 v1): A–D
// as a whole word, outside "…", '…' and `…` strings and # line comments. It is a byte-wise port
// of the client's scanRefs: every byte it tests is ASCII, so bytes and UTF-16 code units agree.
func ReferencedRefs(expr string) []string {
	var out []string
	scanRefs(expr, func(i int) {
		if r := expr[i : i+1]; !slices.Contains(out, r) {
			out = append(out, r)
		}
	})
	return out
}

// scanRefs calls fn with the offset of every ref token of expr, in order: the one scanner of
// ReferencedRefs and Expand.
func scanRefs(expr string, fn func(at int)) {
	for i := 0; i < len(expr); {
		c := expr[i]
		switch {
		case c == '"' || c == '\'' || c == '`':
			j := i + 1
			for j < len(expr) && expr[j] != c {
				if c != '`' && expr[j] == '\\' {
					j += 2
				} else {
					j++
				}
			}
			i = j + 1
		case c == '#':
			if k := strings.IndexByte(expr[i:], '\n'); k >= 0 {
				i += k
			} else {
				i = len(expr)
			}
		case c >= 'A' && c <= 'D' && (i == 0 || !isIdent(expr[i-1])) && (i+1 >= len(expr) || !isIdent(expr[i+1])):
			fn(i)
			i++
		default:
			i++
		}
	}
}

// PanelQueries returns a board panel's refs: its one query as ref A, else its queries. Legend
// names, ranking and the visualisation are not part of a query (T16-032).
func PanelQueries(p spec.Panel) []Query {
	if p.Query != nil {
		return []Query{{Ref: "A", Lang: p.Query.Lang, Text: p.Query.Text}}
	}
	out := make([]Query, 0, len(p.Queries))
	for _, q := range p.Queries {
		out = append(out, Query{Ref: q.Ref, Lang: q.Lang, Text: q.Text})
	}
	return out
}

// Closure returns refs and, transitively, the refs their expressions name, sorted by ref; a ref
// not in qs is a *MissingRefError.
func Closure(qs []Query, refs []string) ([]Query, error) {
	byRef := map[string]Query{}
	for _, q := range qs {
		if _, dup := byRef[q.Ref]; !dup {
			byRef[q.Ref] = q
		}
	}
	seen := map[string]bool{}
	todo := slices.Clone(refs)
	var out []Query
	for len(todo) > 0 {
		r := todo[len(todo)-1]
		todo = todo[:len(todo)-1]
		if seen[r] {
			continue
		}
		seen[r] = true
		q, ok := byRef[r]
		if !ok {
			return nil, &MissingRefError{Ref: r}
		}
		out = append(out, q)
		if q.Lang == "expression" {
			todo = append(todo, ReferencedRefs(q.Text)...)
		}
	}
	slices.SortFunc(out, func(a, b Query) int { return strings.Compare(a.Ref, b.Ref) })
	return out, nil
}

// Canonical is the RFC 8785 JSON of the closure of refs: [{"lang":…,"ref":…,"text":…},…] by ref.
func Canonical(qs []Query, refs []string) ([]byte, error) {
	c, err := Closure(qs, refs)
	if err != nil {
		return nil, err
	}
	var b strings.Builder
	b.WriteByte('[')
	for i, q := range c {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`{"lang":`)
		jcsString(&b, q.Lang)
		b.WriteString(`,"ref":`)
		jcsString(&b, q.Ref)
		b.WriteString(`,"text":`)
		jcsString(&b, q.Text)
		b.WriteByte('}')
	}
	b.WriteByte(']')
	return []byte(b.String()), nil
}

// jcsString writes s as an RFC 8785 string: \" and \\, the short escapes \b \f \n \r \t, any
// other U+0000–001F as \u00xx (lower-case hex), everything else as its raw UTF-8.
func jcsString(b *strings.Builder, s string) {
	const hexDigits = "0123456789abcdef"
	b.WriteByte('"')
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if c < 0x20 {
				b.WriteString(`\u00`)
				b.WriteByte(hexDigits[c>>4])
				b.WriteByte(hexDigits[c&0xf])
			} else {
				b.WriteByte(c)
			}
		}
	}
	b.WriteByte('"')
}

// QueryHash is "sha256:" + the lower-case hex SHA-256 of Canonical(qs, refs) (T16-032).
func QueryHash(qs []Query, refs []string) (string, error) {
	c, err := Canonical(qs, refs)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(c)
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

// RefHashes maps each ref of qs to QueryHash(qs, []string{ref}): the hash an Explore query has
// under that ref when it equals the ref's closure (T16-032, #647). A ref whose closure is missing
// is omitted.
func RefHashes(qs []Query) map[string]string {
	out := make(map[string]string, len(qs))
	for _, q := range qs {
		if _, done := out[q.Ref]; done {
			continue
		}
		closure := qs
		if q.Lang != "expression" {
			// A query that is not an expression is its own closure: no closure walk (#647 §4.4).
			closure = []Query{q}
		}
		if h, err := QueryHash(closure, []string{q.Ref}); err == nil {
			out[q.Ref] = h
		}
	}
	return out
}
