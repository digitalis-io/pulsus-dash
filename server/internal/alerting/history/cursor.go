package history

import (
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// route is the route a cursor belongs to.
type route byte

// The routes of a cursor.
const (
	routeInstances     route = 1
	routeTransitions   route = 2
	routeNotifications route = 3
	routeAttempts      route = 4
)

// cursor is a cursor's plaintext.
type cursor struct {
	route    route
	filter   [32]byte
	from, to time.Time
	pos      []byte
}

// sealCursor encrypts c (stub).
func sealCursor(_ []byte, _ cursor) (string, error) { return "", nil }

// openCursor decrypts s and checks it against the request (stub).
func openCursor(_ []byte, _ string, _ route, _ [32]byte, _, _ *time.Time) (cursor, error) {
	return cursor{}, core.ErrCursorInvalid
}
