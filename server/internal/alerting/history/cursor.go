package history

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"strconv"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Cursors (#576 §3.1, §4.5): base64url(nonce ‖ AES-256-GCM_{HMAC(K, "cur1")}(v1 ‖ route ‖
// filter hash ‖ from µs ‖ to µs ‖ position)). The window travels in the cursor, so a continuation
// reuses page 1's resolved window. Fresh nonces make every cursor text new; the ETag hashes the
// logical position instead (tag).

// route is the route a cursor belongs to.
type route byte

// The routes of a cursor.
const (
	routeInstances     route = 1
	routeTransitions   route = 2
	routeNotifications route = 3
	routeAttempts      route = 4
	// 5 is routeIncidents (incidents.go).
	routeEvents route = 6
)

const (
	cursorVersion = 1
	cursorHeader  = 2 + sha256.Size + 16 // version, route, filter hash, from, to
	gcmNonceLen   = 12
	// MaxCursorLen bounds a cursor's text (the gateway refuses longer ones).
	MaxCursorLen = 1024
)

// cursor is a cursor's plaintext.
type cursor struct {
	route    route
	filter   [32]byte
	from, to time.Time
	pos      []byte
}

// tag is the cursor's logical position and window: what the ETag hashes in its place.
func (c cursor) tag() string {
	return hex.EncodeToString(c.pos) + "|" + strconv.FormatInt(c.from.UnixMicro(), 10) + "|" + strconv.FormatInt(c.to.UnixMicro(), 10)
}

// cursorAEAD is the GCM of HMAC(K, "cur1"); the derived key is zeroed before it returns.
func cursorAEAD(k []byte) (cipher.AEAD, error) {
	mac := hmac.New(sha256.New, k)
	mac.Write([]byte("cur1"))
	ck := mac.Sum(nil)
	defer clear(ck)
	block, err := aes.NewCipher(ck)
	if err != nil {
		return nil, fmt.Errorf("history: cursor key: %w", err)
	}
	return cipher.NewGCM(block)
}

// sealCursor encrypts c under K with a fresh nonce.
func sealCursor(k []byte, c cursor) (string, error) {
	aead, err := cursorAEAD(k)
	if err != nil {
		return "", err
	}
	plain := make([]byte, 0, cursorHeader+len(c.pos))
	plain = append(plain, cursorVersion, byte(c.route))
	plain = append(plain, c.filter[:]...)
	plain = binary.BigEndian.AppendUint64(plain, uint64(c.from.UnixMicro())) //nolint:gosec // the bit pattern of the µs
	plain = binary.BigEndian.AppendUint64(plain, uint64(c.to.UnixMicro()))   //nolint:gosec // the bit pattern of the µs
	plain = append(plain, c.pos...)
	out := make([]byte, gcmNonceLen, gcmNonceLen+len(plain)+aead.Overhead())
	if _, err := io.ReadFull(rand.Reader, out); err != nil {
		return "", fmt.Errorf("history: cursor nonce: %w", err)
	}
	out = aead.Seal(out, out[:gcmNonceLen], plain, nil)
	return base64.RawURLEncoding.EncodeToString(out), nil
}

// openCursor decrypts s under K and checks it against the request: its route and filter hash, and
// from and to when the request gives them. Any failure is core.ErrCursorInvalid.
func openCursor(k []byte, s string, r route, filter [32]byte, from, to *time.Time) (cursor, error) {
	if s == "" || len(s) > MaxCursorLen {
		return cursor{}, core.ErrCursorInvalid
	}
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(raw) < gcmNonceLen {
		return cursor{}, core.ErrCursorInvalid
	}
	aead, err := cursorAEAD(k)
	if err != nil {
		return cursor{}, core.ErrCursorInvalid
	}
	plain, err := aead.Open(nil, raw[:gcmNonceLen], raw[gcmNonceLen:], nil)
	if err != nil || len(plain) < cursorHeader || plain[0] != cursorVersion || route(plain[1]) != r {
		return cursor{}, core.ErrCursorInvalid
	}
	c := cursor{route: r}
	copy(c.filter[:], plain[2:2+sha256.Size])
	if c.filter != filter {
		return cursor{}, core.ErrCursorInvalid
	}
	at := 2 + sha256.Size
	c.from = time.UnixMicro(int64(binary.BigEndian.Uint64(plain[at:]))).UTC() //nolint:gosec // written by sealCursor
	c.to = time.UnixMicro(int64(binary.BigEndian.Uint64(plain[at+8:]))).UTC() //nolint:gosec // written by sealCursor
	if (from != nil && from.UnixMicro() != c.from.UnixMicro()) || (to != nil && to.UnixMicro() != c.to.UnixMicro()) {
		return cursor{}, core.ErrCursorInvalid
	}
	c.pos = plain[cursorHeader:]
	return c, nil
}
