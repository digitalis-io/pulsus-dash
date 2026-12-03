// Package secretstest holds the test helpers of the secret store (#571): AssertAbsent checks that
// no encoding of a secret value appears in logs, responses, rows or error text.
package secretstest

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"net/url"
	"testing"
)

// Forms returns the encodings of plain that AssertAbsent looks for: raw, %x, %X, %q (with and
// without its quotes), query- and path-escaped, and standard and URL-safe base64 (padded and raw).
func Forms(plain []byte) map[string][]byte {
	s := string(plain)
	q := fmt.Sprintf("%q", s)
	return map[string][]byte{
		"raw":            plain,
		"%x":             fmt.Appendf(nil, "%x", plain),
		"%X":             fmt.Appendf(nil, "%X", plain),
		"%q":             []byte(q),
		"%q inner":       []byte(q[1 : len(q)-1]),
		"query-escaped":  []byte(url.QueryEscape(s)),
		"path-escaped":   []byte(url.PathEscape(s)),
		"base64 std":     []byte(base64.StdEncoding.EncodeToString(plain)),
		"base64 std raw": []byte(base64.RawStdEncoding.EncodeToString(plain)),
		"base64 url":     []byte(base64.URLEncoding.EncodeToString(plain)),
		"base64 url raw": []byte(base64.RawURLEncoding.EncodeToString(plain)),
	}
}

// AssertAbsent fails t when any form of plain (Forms) occurs in any haystack. The failure names
// the form and the haystack's index, never the value.
func AssertAbsent(t testing.TB, plain []byte, haystacks ...[]byte) {
	t.Helper()
	if len(plain) == 0 {
		t.Fatal("AssertAbsent: empty value")
	}
	for name, form := range Forms(plain) {
		for i, h := range haystacks {
			if bytes.Contains(h, form) {
				t.Errorf("haystack %d contains the secret (%s form)", i, name)
			}
		}
	}
}
