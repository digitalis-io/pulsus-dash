package history

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestCursorOpaque (#576 §4.5): a cursor round-trips under its key, route, filter and window; a
// flipped byte, another route, another filter or another from (or to) is history.cursor.invalid,
// as is another organisation's key.
func TestCursorOpaque(t *testing.T) {
	k := bytes.Repeat([]byte{7}, 32)
	from := time.UnixMicro(1_795_000_000_000_000).UTC()
	to := from.Add(24 * time.Hour)
	filter := sha256.Sum256([]byte("rule=a&kind=all"))
	pos := []byte("position-bytes-0123456789")
	c := cursor{route: routeTransitions, filter: filter, from: from, to: to, pos: pos}
	s, err := sealCursor(k, c)
	if err != nil {
		t.Fatal(err)
	}
	if s == "" {
		t.Fatal("empty cursor")
	}
	if bytes.Contains([]byte(s), pos) {
		t.Error("the cursor shows its position in clear")
	}
	got, err := openCursor(k, s, routeTransitions, filter, nil, nil)
	if err != nil {
		t.Fatalf("round trip: %v", err)
	}
	if !bytes.Equal(got.pos, pos) || !got.from.Equal(from) || !got.to.Equal(to) || got.route != routeTransitions || got.filter != filter {
		t.Errorf("round trip = %+v, want %+v", got, c)
	}
	if _, err := openCursor(k, s, routeTransitions, filter, &from, &to); err != nil {
		t.Errorf("the same window given again: %v", err)
	}
	s2, err := sealCursor(k, c)
	if err != nil {
		t.Fatal(err)
	}
	if s2 == s {
		t.Error("two seals of one cursor are equal: no fresh nonce")
	}
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		t.Fatalf("not base64url: %v", err)
	}
	other := sha256.Sum256([]byte("rule=b&kind=all"))
	later := from.Add(time.Microsecond)
	otherK := bytes.Repeat([]byte{8}, 32)
	cases := map[string]func() (cursor, error){
		"flipped byte": func() (cursor, error) {
			b := bytes.Clone(raw)
			b[len(b)/2] ^= 1
			return openCursor(k, base64.RawURLEncoding.EncodeToString(b), routeTransitions, filter, nil, nil)
		},
		"truncated":     func() (cursor, error) { return openCursor(k, s[:len(s)-4], routeTransitions, filter, nil, nil) },
		"not base64":    func() (cursor, error) { return openCursor(k, "!!", routeTransitions, filter, nil, nil) },
		"empty":         func() (cursor, error) { return openCursor(k, "", routeTransitions, filter, nil, nil) },
		"other route":   func() (cursor, error) { return openCursor(k, s, routeNotifications, filter, nil, nil) },
		"other filter":  func() (cursor, error) { return openCursor(k, s, routeTransitions, other, nil, nil) },
		"other from":    func() (cursor, error) { return openCursor(k, s, routeTransitions, filter, &later, nil) },
		"other to":      func() (cursor, error) { return openCursor(k, s, routeTransitions, filter, nil, &later) },
		"other org key": func() (cursor, error) { return openCursor(otherK, s, routeTransitions, filter, nil, nil) },
	}
	for name, f := range cases {
		if _, err := f(); !errors.Is(err, core.ErrCursorInvalid) {
			t.Errorf("%s: %v, want history.cursor.invalid", name, err)
		}
	}
}
