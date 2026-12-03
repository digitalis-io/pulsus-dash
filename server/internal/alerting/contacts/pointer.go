package contacts

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// A settings tree is JSON decoded with numbers kept as json.Number: map[string]any, []any,
// json.Number, string, bool or nil. Pointers are RFC 6901.

// decodeTree decodes exactly one JSON value.
func decodeTree(raw []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var t any
	if err := dec.Decode(&t); err != nil {
		return nil, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("contacts: trailing data after the JSON value")
	}
	return t, nil
}

// escapeToken escapes one reference token.
func escapeToken(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "~", "~0"), "/", "~1")
}

// tokens splits a pointer into its unescaped reference tokens ("" is the root: none).
func tokens(p string) []string {
	if p == "" {
		return nil
	}
	parts := strings.Split(strings.TrimPrefix(p, "/"), "/")
	for i, s := range parts {
		parts[i] = strings.ReplaceAll(strings.ReplaceAll(s, "~1", "/"), "~0", "~")
	}
	return parts
}

// child returns the member or element tok of node.
func child(node any, tok string) (any, bool) {
	switch n := node.(type) {
	case map[string]any:
		v, ok := n[tok]
		return v, ok
	case []any:
		i, err := strconv.Atoi(tok)
		if err != nil || i < 0 || i >= len(n) || strconv.Itoa(i) != tok {
			return nil, false
		}
		return n[i], true
	}
	return nil, false
}

// pathGet reads the node at the reference tokens path.
func pathGet(tree any, path []string) (any, bool) {
	node := tree
	for _, tok := range path {
		var ok bool
		if node, ok = child(node, tok); !ok {
			return nil, false
		}
	}
	return node, true
}

// pointerGet reads the node at p.
func pointerGet(tree any, p string) (any, bool) { return pathGet(tree, tokens(p)) }

// pointerSet sets the object member at p (its parent object must exist).
func pointerSet(tree any, p string, v any) bool {
	toks := tokens(p)
	if len(toks) == 0 {
		return false
	}
	parent, ok := pathGet(tree, toks[:len(toks)-1])
	m, isMap := parent.(map[string]any)
	if !ok || !isMap {
		return false
	}
	m[toks[len(toks)-1]] = v
	return true
}

// pathDelete removes the node at path: an object member is deleted, an array element is set to
// null (the indices of its siblings stay).
func pathDelete(tree any, path []string) {
	if len(path) == 0 {
		return
	}
	parent, ok := pathGet(tree, path[:len(path)-1])
	if !ok {
		return
	}
	tok := path[len(path)-1]
	switch n := parent.(type) {
	case map[string]any:
		delete(n, tok)
	case []any:
		if i, err := strconv.Atoi(tok); err == nil && i >= 0 && i < len(n) {
			n[i] = nil
		}
	}
}

// pointerDelete removes the node at p (pathDelete).
func pointerDelete(tree any, p string) { pathDelete(tree, tokens(p)) }

// walk calls fn for every node below the root of tree, parents first, with its reference tokens
// (a slice fn must not keep); fn returning false skips the node's children. No pointer is built:
// the cost is the number of nodes times the depth, both bounded by the body decoder.
func walk(node any, path []string, fn func(path []string, node any) bool) {
	switch n := node.(type) {
	case map[string]any:
		for k, v := range n {
			cp := append(path, k)
			if fn(cp, v) {
				walk(v, cp, fn)
			}
		}
	case []any:
		for i, v := range n {
			cp := append(path, strconv.Itoa(i))
			if fn(cp, v) {
				walk(v, cp, fn)
			}
		}
	}
}

// secretShaped reports whether node is a secret form: an object of exactly {value}, {keep} or
// {ref}, or {set} with at most last4 and rotated_at besides.
func secretShaped(node any) bool {
	m, ok := node.(map[string]any)
	if !ok || len(m) == 0 {
		return false
	}
	if len(m) == 1 {
		for k := range m {
			if k == "value" || k == "keep" || k == "ref" {
				return true
			}
		}
	}
	if _, ok := m["set"]; !ok {
		return false
	}
	for k := range m {
		if k != "set" && k != "last4" && k != "rotated_at" {
			return false
		}
	}
	return true
}

// randomID is n random characters of [0-9a-z].
func randomID(n int) (string, error) {
	const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz"
	out := make([]byte, 0, n)
	var buf [32]byte
	for len(out) < n {
		if _, err := rand.Read(buf[:]); err != nil {
			return "", fmt.Errorf("contacts: random id: %w", err)
		}
		for _, b := range buf {
			if b < 252 && len(out) < n { // 252 = 7·36: no modulo bias
				out = append(out, alphabet[b%36])
			}
		}
	}
	return string(out), nil
}
