package core

import (
	"errors"
	"time"

	"github.com/google/uuid"
)

// The local users (#60, ENT-001, T11 §4.2, ADR-0089).

// The built-in roles (ENT-003). Until the routes know them, only RoleAdmin gets past the gateway while
// sign-in is on.
const (
	RoleViewer    = "viewer"
	RoleResponder = "responder"
	RoleEditor    = "editor"
	RoleAdmin     = "admin"
)

// Roles are the built-in roles, the least first.
var Roles = []string{RoleViewer, RoleResponder, RoleEditor, RoleAdmin}

// User is a person who can sign in. Email is in its normal form (auth.NormalEmail). LastSignInAt is nil until
// the first session.
type User struct {
	ID                uuid.UUID
	Email, Name, Role string
	Active            bool
	Etag              int64
	CreatedAt         time.Time
	LastSignInAt      *time.Time
}

// ErrUserNotFound is a user the organisation doesn't have.
var ErrUserNotFound = errors.New("no such user")

// ErrUserExists is a second user with one e-mail.
var ErrUserExists = errors.New("a user with this e-mail exists")

// ErrLastAdmin is a change after which no active administrator with a password of their own would be left
// (users.last_admin); nothing was written.
var ErrLastAdmin = errors.New("no administrator with a password of their own would be left")
