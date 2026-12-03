package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The tenant redaction policy's statements (#604, T18-024): every one runs in the caller's
// organisation-bound transaction (RLS) and names the organisation explicitly.

// RedactionPolicyRow is an organisation's redaction_policies row. Doc is the stored JSON.
type RedactionPolicyRow struct {
	Version, SchemaVersion int64
	Doc                    []byte
	UpdatedAt              time.Time
	UpdatedBy              core.Actor
}

// RedactionPolicyIfChanged reads the organisation's policy version in one statement, with its
// document only when the version differs from known. No row is (0, nil, nil). It implements
// redact.Source.
func (t *OrgTx) RedactionPolicyIfChanged(ctx context.Context, known int64) (int64, []byte, error) {
	r, err := t.q.RedactionPolicyIfChanged(ctx, dbgen.RedactionPolicyIfChangedParams{Known: known, OrgID: pgUUID(t.org)})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return 0, nil, nil
	case err != nil:
		return 0, nil, fmt.Errorf("store: redaction policy version: %w", err)
	case r.Doc == "":
		return r.Version, nil, nil
	}
	return r.Version, []byte(r.Doc), nil
}

func redactionRow(version, schema int64, doc string, at pgtype.Timestamptz, kind string, by pgtype.UUID) RedactionPolicyRow {
	out := RedactionPolicyRow{Version: version, SchemaVersion: schema, Doc: []byte(doc), UpdatedAt: at.Time,
		UpdatedBy: core.Actor{Kind: core.ActorKind(kind)}}
	if by.Valid {
		out.UpdatedBy.ID = uuid.UUID(by.Bytes)
	}
	return out
}

// RedactionPolicy reads the organisation's row (locked with forUpdate); false when it has none.
func (t *OrgTx) RedactionPolicy(ctx context.Context, forUpdate bool) (RedactionPolicyRow, bool, error) {
	if forUpdate {
		r, err := t.q.RedactionPolicyForUpdate(ctx, pgUUID(t.org))
		ok, err := found("redaction policy", err)
		if !ok {
			return RedactionPolicyRow{}, false, err
		}
		return redactionRow(r.Version, r.SchemaVersion, r.Doc, r.UpdatedAt, r.UpdatedByKind, r.UpdatedBy), true, nil
	}
	r, err := t.q.RedactionPolicy(ctx, pgUUID(t.org))
	ok, err := found("redaction policy", err)
	if !ok {
		return RedactionPolicyRow{}, false, err
	}
	return redactionRow(r.Version, r.SchemaVersion, r.Doc, r.UpdatedAt, r.UpdatedByKind, r.UpdatedBy), true, nil
}

// InsertRedactionPolicy inserts the organisation's first row; false (nothing written) when a row
// exists already (a concurrent first save).
func (t *OrgTx) InsertRedactionPolicy(ctx context.Context, r RedactionPolicyRow) (bool, error) {
	n, err := t.q.InsertRedactionPolicy(ctx, dbgen.InsertRedactionPolicyParams{OrgID: pgUUID(t.org), Version: r.Version,
		SchemaVersion: r.SchemaVersion, Doc: r.Doc, UpdatedAt: ts(r.UpdatedAt), UpdatedByKind: string(r.UpdatedBy.Kind),
		UpdatedBy: nullUUID(r.UpdatedBy.ID)})
	if err != nil {
		return false, fmt.Errorf("store: insert redaction policy: %w", err)
	}
	return n > 0, nil
}

// UpdateRedactionPolicy replaces the row at version prev with r at version prev + 1 (r.Version is
// ignored); 0 rows when the stored version is not prev.
func (t *OrgTx) UpdateRedactionPolicy(ctx context.Context, prev int64, r RedactionPolicyRow) (int64, error) {
	n, err := t.q.UpdateRedactionPolicy(ctx, dbgen.UpdateRedactionPolicyParams{SchemaVersion: r.SchemaVersion, Doc: r.Doc,
		UpdatedAt: ts(r.UpdatedAt), UpdatedByKind: string(r.UpdatedBy.Kind), UpdatedBy: nullUUID(r.UpdatedBy.ID),
		OrgID: pgUUID(t.org), Prev: prev})
	if err != nil {
		return 0, fmt.Errorf("store: update redaction policy: %w", err)
	}
	return n, nil
}
