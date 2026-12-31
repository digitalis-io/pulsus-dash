package core

import (
	"context"
	"time"
)

// SavedQueryArea is who sees a saved query (SRF-083): its owner alone, or everybody.
type SavedQueryArea string

// The two areas, as the API names them.
const (
	SavedQueryPersonal SavedQueryArea = "personal"
	SavedQueryShared   SavedQueryArea = "shared"
)

// Bounds of saved queries: those in Shared, and those of each person in Personal.
const (
	SavedQueriesMax    = 500
	SavedQueryTitleMax = 200
)

// Message keys of the refusals that aren't about the spec (those are in package spec).
const (
	SavedQueryTitleRequired = "savedQueries.title.required"
	SavedQueryTitleTooLong  = "savedQueries.title.tooLong"
	SavedQueryTitleInvalid  = "savedQueries.title.invalid"
	SavedQueryLangFixed     = "savedQueries.lang.fixed"
	SavedQueryAreaPersonal  = "savedQueries.area.personal"
	SavedQueriesTooMany     = "savedQueries.tooMany"
)

// SavedQuerySummary is a saved query in the list. Text is how its first query begins, at most 300 characters, and Queries how many
// it has.
type SavedQuerySummary struct {
	UID, Title string
	Area       SavedQueryArea
	ETag       int64
	UpdatedAt  time.Time
	UpdatedBy  Actor
	Lang, Text string
	Queries    int64
}

// SavedQueryList is what the caller may see, the last changed first. Private is as in BoardTree: whether Personal is
// kept from other people.
type SavedQueryList struct {
	Items   []SavedQuerySummary
	Private bool
}

// SavedQuery is a saved query with its spec, as canonical JSON (spec.SavedQuery).
type SavedQuery struct {
	UID, Title string
	Area       SavedQueryArea
	ETag       int64
	UpdatedAt  time.Time
	UpdatedBy  Actor
	Spec       []byte
}

// SavedQueryNew is a saved query to make. UID is "" for one that the service makes.
type SavedQueryNew struct {
	UID, Title string
	Area       SavedQueryArea
	Spec       []byte
}

// SavedQueryChange is what changes, at least one member; nil leaves it as it is. Spec is a whole one, in the language that the
// query has.
type SavedQueryChange struct {
	Title *string
	Area  *SavedQueryArea
	Spec  []byte
}

// SavedQueryError is a refused request: the field of its body that it is about, and the message key.
type SavedQueryError struct{ Pointer, Key string }

func (e *SavedQueryError) Error() string { return "saved query refused: " + e.Key }

// SavedQueryConflictError is a change or a delete of a query that isn't as the caller read it. Current is what it is.
type SavedQueryConflictError struct{ Current SavedQuery }

func (e *SavedQueryConflictError) Error() string { return "saved query changed since it was read" }

// SavedQueries is the saved queries service (internal/savedqueries). Every write is one transaction with its audit event. A refusal
// writes nothing and is a *SavedQueryError, a *SavedQueryConflictError, a *UIDTakenError, a *ForbiddenError, ErrNotFound or
// ErrSignInOn. Another person's personal query is one that doesn't exist, to administrators too (IA-029).
type SavedQueries interface {
	// List is of one language, or of all for "".
	List(ctx context.Context, rc *RequestCtx, lang string) (SavedQueryList, error)
	Get(ctx context.Context, rc *RequestCtx, uid string) (SavedQuery, error)
	Create(ctx context.Context, rc *RequestCtx, n SavedQueryNew) (SavedQuery, error)
	// Update reports false, and writes nothing, when the query is so already.
	Update(ctx context.Context, rc *RequestCtx, uid string, etag int64, c SavedQueryChange) (SavedQuery, bool, error)
	// Delete removes the row: its uid is free then.
	Delete(ctx context.Context, rc *RequestCtx, uid string, etag int64) error
}
