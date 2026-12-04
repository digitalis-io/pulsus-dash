package history

import (
	"crypto/sha256"
	"encoding/hex"
	"hash"
	"strings"
)

// Tagger computes the weak entity tag of a response (#576 §4.5) incrementally, over the same
// canonical bytes the body is made of (each item encoded once, review r2 R2-2), with the
// nextCursor replaced by the page's logical position and window (core.Page.CursorTag, "end" on
// the last page), so a fresh cursor nonce does not move it and any visible change does:
// W/"" around the first 16 hex of the SHA-256.
type Tagger struct{ h hash.Hash }

// NewTagger starts a tag.
func NewTagger() *Tagger { return &Tagger{h: sha256.New()} }

// Write adds bytes of the canonical response.
func (t *Tagger) Write(b []byte) { t.h.Write(b) }

// Tag is the weak entity tag of the bytes written.
func (t *Tagger) Tag() string { return `W/"` + hex.EncodeToString(t.h.Sum(nil))[:16] + `"` }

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
