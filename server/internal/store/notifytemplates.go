package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The template library's statements (#628, T16 §4.11, T11 §4.6). Every method runs in an
// organisation-bound transaction (RLS) and names org_id explicitly.

// NotificationTemplateRow is one library entry.
type NotificationTemplateRow struct {
	Name      string
	ID        uuid.UUID
	Version   int64
	Body      string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// ContactPointOverrideRow is a live contact point's stored templates (canonical JSON).
type ContactPointOverrideRow struct {
	UID       string
	Templates []byte
}

// LockTemplateLibrary takes the organisation's library lock exclusively until COMMIT: a library
// write's first statement.
func (t *OrgTx) LockTemplateLibrary(ctx context.Context) error {
	if err := t.q.LockTemplateLibrary(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: lock template library: %w", err)
	}
	return nil
}

// ShareTemplateLibrary takes the organisation's library lock shared until COMMIT: a contact point
// save that checks its overrides against the library.
func (t *OrgTx) ShareTemplateLibrary(ctx context.Context) error {
	if err := t.q.ShareTemplateLibrary(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: share template library: %w", err)
	}
	return nil
}

// NotificationTemplateBodies reads every library entry by name.
func (t *OrgTx) NotificationTemplateBodies(ctx context.Context) ([]NotificationTemplateRow, error) {
	rows, err := t.q.NotificationTemplateBodies(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: template library: %w", err)
	}
	out := make([]NotificationTemplateRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, NotificationTemplateRow{Name: r.Name, ID: uuid.UUID(r.ID.Bytes), Version: r.Version, Body: r.Body,
			CreatedAt: r.CreatedAt.Time, UpdatedAt: r.UpdatedAt.Time})
	}
	return out, nil
}

// ContactPointForRender reads a live contact point and, when it has overrides, the library
// entries by name, in one statement (#628 §4.1): one snapshot of both. core.ErrNotFound when the
// contact point is absent or deleted.
func (t *OrgTx) ContactPointForRender(ctx context.Context, id uuid.UUID) (ContactPointRow, []NotificationTemplateRow, error) {
	rows, err := t.q.ContactPointForRender(ctx, dbgen.ContactPointForRenderParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return ContactPointRow{}, nil, fmt.Errorf("store: contact point for render: %w", err)
	}
	if len(rows) == 0 {
		return ContactPointRow{}, nil, core.ErrNotFound
	}
	r := rows[0]
	cp := ContactPointRow{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Name: r.Name, Integrations: []byte(r.Integrations), Delivery: []byte(r.Delivery),
		IsDefault: r.IsDefault, IsFallback: r.IsFallback, Version: r.Version, CreatedAt: r.CreatedAt.Time, UpdatedAt: r.UpdatedAt.Time,
		Templates: optBytes(r.Templates)}
	if r.ManagedBy.Valid {
		m := r.ManagedBy.String
		cp.ManagedBy = &m
	}
	var lib []NotificationTemplateRow
	for _, x := range rows {
		if !x.TemplateName.Valid {
			continue
		}
		lib = append(lib, NotificationTemplateRow{Name: x.TemplateName.String, ID: uuid.UUID(x.TemplateID.Bytes), Version: x.TemplateVersion.Int64,
			Body: x.TemplateBody.String})
	}
	return cp, lib, nil
}

// NotificationTemplateByName reads one entry; core.ErrNotFound when absent.
func (t *OrgTx) NotificationTemplateByName(ctx context.Context, name string) (NotificationTemplateRow, error) {
	r, err := t.q.NotificationTemplateByName(ctx, dbgen.NotificationTemplateByNameParams{OrgID: pgUUID(t.org), Name: name})
	if errors.Is(err, pgx.ErrNoRows) {
		return NotificationTemplateRow{}, core.ErrNotFound
	}
	if err != nil {
		return NotificationTemplateRow{}, fmt.Errorf("store: template: %w", err)
	}
	return NotificationTemplateRow{Name: r.Name, ID: uuid.UUID(r.ID.Bytes), Version: r.Version, Body: r.Body, CreatedAt: r.CreatedAt.Time,
		UpdatedAt: r.UpdatedAt.Time}, nil
}

// InsertNotificationTemplate inserts an entry at version 1; false when the name is taken.
func (t *OrgTx) InsertNotificationTemplate(ctx context.Context, name string, id uuid.UUID, body string) (bool, error) {
	n, err := t.q.InsertNotificationTemplate(ctx, dbgen.InsertNotificationTemplateParams{OrgID: pgUUID(t.org), Name: name, ID: pgUUID(id), Body: body})
	if err != nil {
		return false, fmt.Errorf("store: insert template: %w", err)
	}
	return n == 1, nil
}

// UpdateNotificationTemplate writes the body at version + 1 when the entry has id and version;
// false when it does not.
func (t *OrgTx) UpdateNotificationTemplate(ctx context.Context, name string, id uuid.UUID, version int64, body string) (bool, error) {
	n, err := t.q.UpdateNotificationTemplate(ctx, dbgen.UpdateNotificationTemplateParams{Body: body, OrgID: pgUUID(t.org), Name: name, ID: pgUUID(id),
		Version: version})
	if err != nil {
		return false, fmt.Errorf("store: update template: %w", err)
	}
	return n == 1, nil
}

// DeleteNotificationTemplate deletes the entry when it has id and version; false when it does not.
func (t *OrgTx) DeleteNotificationTemplate(ctx context.Context, name string, id uuid.UUID, version int64) (bool, error) {
	n, err := t.q.DeleteNotificationTemplate(ctx, dbgen.DeleteNotificationTemplateParams{OrgID: pgUUID(t.org), Name: name, ID: pgUUID(id), Version: version})
	if err != nil {
		return false, fmt.Errorf("store: delete template: %w", err)
	}
	return n == 1, nil
}

// ContactPointOverrides reads every live contact point's stored templates, by uid.
func (t *OrgTx) ContactPointOverrides(ctx context.Context) ([]ContactPointOverrideRow, error) {
	rows, err := t.q.ContactPointOverrides(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: contact point overrides: %w", err)
	}
	out := make([]ContactPointOverrideRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, ContactPointOverrideRow{UID: r.Uid, Templates: []byte(r.Templates)})
	}
	return out, nil
}
