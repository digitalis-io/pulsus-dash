package core

import (
	"net/netip"

	"github.com/google/uuid"
)

// ActorKind says what kind of principal performed an action.
type ActorKind string

// ActorLocal is the fixed local principal, everyone while sign-in is off (D12, #60).
const ActorLocal ActorKind = "local"

// ActorSystem is the server itself, for writes no principal asked for (the delivery engine's
// per-organisation group key, #572).
const ActorSystem ActorKind = "system"

// ActorUser is a signed-in user (#60), and the fixture principals of the tests (#530).
const ActorUser ActorKind = "user"

// ActorServiceAccount is a program with an identity of its own (#60). It comes with a token only.
const ActorServiceAccount ActorKind = "service_account"

// ActorNobody is who tried something without being known: a refused sign-in or access token (Refusal).
const ActorNobody ActorKind = "nobody"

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
	// Token is the access token that the request came with, uuid.Nil for none. It is stored in audit_events only.
	Token uuid.UUID
	// TokenName is the token's name, for AuthorName.
	TokenName string
	// Address is the network address that the request came from, the zero Addr if that isn't known. It is stored in audit_events only.
	Address netip.Addr
}

// Refusal is an attempt that was refused, for the audit log. It has nothing of what was typed or sent.
type Refusal struct {
	// Action is sign_in.refused, token.refused or access.refused, and Reason why, in a word that is ours: of access.refused the missing permission.
	Action, Reason string
	// Actor is who was refused access; the others have none.
	Actor Actor
	// Subject is the user or the token that it was tried with, uuid.Nil if nobody has it.
	Subject uuid.UUID
	// Address is the zero Addr if it isn't known.
	Address netip.Addr
}

// AuthorName is the name stored with a version that keeps its author's: with a token "terraform (production)", the account or
// the person, and the token.
func (a Actor) AuthorName() string {
	if a.Token == uuid.Nil || a.TokenName == "" {
		return a.Name
	}
	return a.Name + " (" + a.TokenName + ")"
}

// Viewer is whose Personal area the actor sees: uuid.Nil, which is nobody's, for a service account.
func (a Actor) Viewer() uuid.UUID {
	if a.Kind == ActorServiceAccount {
		return uuid.Nil
	}
	return a.ID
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
