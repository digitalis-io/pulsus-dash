package contacts

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"unicode/utf8"
)

// The request body decoder (#600 review r1): a body is decoded token by token so that a duplicate
// member is refused (never silently shadowed), the depth and the number of values are bounded
// before anything walks the tree, and every string's raw bytes are checked for UTF-8 before the
// decoder would replace an invalid sequence.

const (
	// maxDepth bounds nesting: a webhook's deepest member
	// (/integrations/i/settings/headers/j/secretValue/value) is at depth 7.
	maxDepth = 16
	// maxNodes bounds the values of one body.
	maxNodes = 20000
	// maxIssues bounds the field failures kept for one answer.
	maxIssues = 100
	// maxPointer bounds the length of a pointer kept in an answer.
	maxPointer = 512
)

// bodyError is a body the decoder refuses as a whole: its pointer and message key.
type bodyError struct{ pointer, key string }

func (e *bodyError) Error() string { return "contacts: body refused: " + e.key }

// bodyDecoder builds the tree of one body.
type bodyDecoder struct {
	raw     []byte
	dec     *json.Decoder
	nodes   int
	badUTF8 []string // pointers of strings whose raw bytes are not UTF-8 (at most maxIssues)
}

// pointerOf joins reference tokens into a pointer, cut at maxPointer bytes.
func pointerOf(path []string) string { return appendPointer(nil, path) }

// appendPointer appends path to the pointer prefix b, escaping while appending and stopping at
// maxPointer bytes, so a long key is never copied whole.
func appendPointer(b []byte, path []string) string {
	for _, t := range path {
		if len(b) >= maxPointer {
			break
		}
		b = append(b, '/')
		for i := 0; i < len(t) && len(b) < maxPointer; i++ {
			switch t[i] {
			case '~':
				b = append(b, '~', '0')
			case '/':
				b = append(b, '~', '1')
			default:
				b = append(b, t[i])
			}
		}
	}
	if len(b) > maxPointer {
		b = b[:maxPointer]
	}
	return string(b)
}

// decodeBody decodes raw strictly: one JSON value, no duplicate member, at most maxDepth deep and
// maxNodes values. It returns the tree and the pointers of strings that are not valid UTF-8.
func decodeBody(raw []byte) (any, []string, error) {
	d := &bodyDecoder{raw: raw, dec: json.NewDecoder(bytes.NewReader(raw))}
	d.dec.UseNumber()
	t, err := d.value(nil, 0)
	if err != nil {
		return nil, nil, err
	}
	if _, err := d.dec.Token(); !errors.Is(err, io.EOF) {
		return nil, nil, &bodyError{key: "contact.body.invalid"}
	}
	return t, d.badUTF8, nil
}

// token reads the next token and reports whether its raw bytes are valid UTF-8 (separators and
// whitespace before it are ASCII, so the span's validity is the token's).
func (d *bodyDecoder) token() (json.Token, bool, error) {
	start := d.dec.InputOffset()
	tok, err := d.dec.Token()
	if err != nil {
		return nil, true, err
	}
	end := d.dec.InputOffset()
	ok := true
	if _, isString := tok.(string); isString && start >= 0 && end <= int64(len(d.raw)) && start <= end {
		ok = utf8.Valid(d.raw[start:end])
	}
	return tok, ok, nil
}

func (d *bodyDecoder) notUTF8(path []string) {
	if len(d.badUTF8) < maxIssues {
		d.badUTF8 = append(d.badUTF8, pointerOf(path))
	}
}

func (d *bodyDecoder) value(path []string, depth int) (any, error) {
	tok, valid, err := d.token()
	if err != nil {
		return nil, &bodyError{pointer: pointerOf(path), key: "contact.body.invalid"}
	}
	return d.from(tok, valid, path, depth)
}

func (d *bodyDecoder) from(tok json.Token, valid bool, path []string, depth int) (any, error) {
	d.nodes++
	if d.nodes > maxNodes {
		return nil, &bodyError{pointer: pointerOf(path), key: "contact.body.too_complex"}
	}
	switch t := tok.(type) {
	case json.Delim:
		if depth >= maxDepth {
			return nil, &bodyError{pointer: pointerOf(path), key: "contact.body.too_complex"}
		}
		child := func(tok string) []string { return append(path[:len(path):len(path)], tok) }
		switch t {
		case '{':
			m := map[string]any{}
			for d.dec.More() {
				ktok, kvalid, err := d.token()
				key, isKey := ktok.(string)
				if err != nil || !isKey {
					return nil, &bodyError{pointer: pointerOf(path), key: "contact.body.invalid"}
				}
				cp := child(key)
				if !kvalid {
					d.notUTF8(cp)
				}
				if _, dup := m[key]; dup {
					return nil, &bodyError{pointer: pointerOf(cp), key: "contact.body.duplicate"}
				}
				v, err := d.value(cp, depth+1)
				if err != nil {
					return nil, err
				}
				m[key] = v
			}
			if _, err := d.dec.Token(); err != nil {
				return nil, &bodyError{pointer: pointerOf(path), key: "contact.body.invalid"}
			}
			return m, nil
		case '[':
			arr := []any{}
			for i := 0; d.dec.More(); i++ {
				v, err := d.value(child(strconv.Itoa(i)), depth+1)
				if err != nil {
					return nil, err
				}
				arr = append(arr, v)
			}
			if _, err := d.dec.Token(); err != nil {
				return nil, &bodyError{pointer: pointerOf(path), key: "contact.body.invalid"}
			}
			return arr, nil
		}
		return nil, &bodyError{pointer: pointerOf(path), key: "contact.body.invalid"}
	case string:
		if !valid {
			d.notUTF8(path)
		}
		return t, nil
	default:
		return t, nil
	}
}
