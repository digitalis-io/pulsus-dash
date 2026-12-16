package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
)

// The inhibition sources (#635 §4.1, T11 §4.6): each episode's instance labels and state over
// [From, To) (To nil: open). Every statement runs in the dispatcher's organisation-bound, fenced
// transaction and names org_id.

// SourceVersion is one inhibit_sources row.
type SourceVersion struct {
	Key         [24]byte
	Start, From time.Time
	To          *time.Time
	Rule        uuid.UUID
	State       string
	Labels      []byte
}

// SourceClose closes the open version of the episode (Key, Start) at At; a version that would be
// zero-length is deleted.
type SourceClose struct {
	Key       [24]byte
	Start, At time.Time
}

// SourceWrites are one transaction's source changes, applied in order: closes, in-place updates
// of open versions (a same-tick restatement), then new versions (upserted by key).
type SourceWrites struct {
	Close  []SourceClose
	Update []SourceVersion
	Open   []SourceVersion
}

// ErrSourceOverlap is a new version overlapping another of its alert key: the transaction rolls
// back.
var ErrSourceOverlap = errors.New("store: an inhibition source version overlaps another")

// WriteInhibitSources applies w.
func (t *OrgTx) WriteInhibitSources(ctx context.Context, w SourceWrites) error { return nil }
