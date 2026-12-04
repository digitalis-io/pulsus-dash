package history

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
)

// ETag is the weak entity tag of a response (#576 §4.5): W/"" around the first 16 hex of
// SHA-256 over the canonical JSON of v, the whole redacted response with its nextCursor replaced
// by the page's logical position and window (core.Page.CursorTag, "end" on the last page), so a
// fresh cursor nonce does not move it and any visible change does. encoding/json writes struct
// fields in order and map keys sorted: the encoding is canonical.
func ETag(v any) (string, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return "", fmt.Errorf("history: etag: %w", err)
	}
	sum := sha256.Sum256(b)
	return `W/"` + hex.EncodeToString(sum[:])[:16] + `"`, nil
}

// Matches reports whether an If-None-Match header value matches tag: "*", or a listed tag whose
// opaque part equals tag's (weak comparison).
func Matches(header, tag string) bool {
	opaque := func(s string) string { return strings.TrimPrefix(strings.TrimSpace(s), "W/") }
	want := opaque(tag)
	for _, part := range strings.Split(header, ",") {
		p := strings.TrimSpace(part)
		if p == "*" || (p != "" && opaque(p) == want) {
			return true
		}
	}
	return false
}
