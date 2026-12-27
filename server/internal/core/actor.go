package core

import "github.com/google/uuid"

// ActorKind says what kind of principal performed an action.
type ActorKind string

// ActorLocal is the fixed local principal, everyone while sign-in is off (D12, #60).
const ActorLocal ActorKind = "local"

// ActorSystem is the server itself, for writes no principal asked for (the delivery engine's
// per-organisation group key, #572).
const ActorSystem ActorKind = "system"

// ActorUser is a signed-in user (#60), and the fixture principals of the tests (#530).
const ActorUser ActorKind = "user"

// LocalPrincipalID is the user id of the fixed local principal in stars, recent_views and audit
// rows: 00000000-0000-0000-0000-000000000001.
var LocalPrincipalID = uuid.UUID{15: 1}

// Actor is the principal of a write: the author of a board version and the actor of an audit event.
// Name is the principal's display name when the write was made (Principal.Name; "" for the local
// principal and the server), stored with a rule version as its author name (#530 §3.7).
type Actor struct {
	Kind ActorKind
	ID   uuid.UUID
	Name string
}

// LocalActor returns the fixed local principal.
func LocalActor() Actor { return Actor{Kind: ActorLocal, ID: LocalPrincipalID} }

// SystemActor returns the server itself.
func SystemActor() Actor { return Actor{Kind: ActorSystem} }

// DisplayName is the name the API shows for the actor: its stored Name when it has one (#530
// §3.7), else "Local user" for the local principal, "System" for the server and "Unknown"
// otherwise.
func (a Actor) DisplayName() string {
	if a.Name != "" {
		return a.Name
	}
	switch a.Kind {
	case ActorLocal:
		return "Local user"
	case ActorSystem:
		return "System"
	}
	return "Unknown"
}

// RequestCtx (request.go) carries the actor of every service call.
