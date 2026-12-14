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

// The notification preview's reads (#709): read only, under the organisation's RLS.

// PreviewJobRow is a delivery job as the preview reads it: never its body, only its size, its
// hash and whether it is frozen.
type PreviewJobRow struct {
	ID               uuid.UUID
	IdemKey          [32]byte
	ContactPointID   uuid.UUID
	IntegrationUID   string
	IntegrationIdx   int16
	IntegrationKind  string
	Kind             string
	Payload          []byte
	HasBody          bool
	BodySize         int64
	BodyHash         [32]byte
	TemplateFallback string
}

// DeliveryJobForPreview reads the job id of the organisation; core.ErrNotFound when there is none.
func (t *OrgTx) DeliveryJobForPreview(ctx context.Context, id uuid.UUID) (PreviewJobRow, error) {
	r, err := t.q.DeliveryJobForPreview(ctx, dbgen.DeliveryJobForPreviewParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if errors.Is(err, pgx.ErrNoRows) {
		return PreviewJobRow{}, core.ErrNotFound
	}
	if err != nil {
		return PreviewJobRow{}, fmt.Errorf("store: delivery job for preview: %w", err)
	}
	out := PreviewJobRow{ID: uuid.UUID(r.ID.Bytes), ContactPointID: uuid.UUID(r.ContactPointID.Bytes), IntegrationUID: r.IntegrationUid,
		IntegrationIdx: r.IntegrationIdx, IntegrationKind: r.IntegrationKind, Kind: r.Kind, Payload: []byte(r.Payload), HasBody: r.HasBody,
		BodySize: r.BodySize, TemplateFallback: r.TemplateFallback.String}
	copy(out.IdemKey[:], r.IdemKey)
	copy(out.BodyHash[:], r.BodyHash)
	return out, nil
}

// FrozenAlert is one alert a frozen body carried (alert_notifications).
type FrozenAlert struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	StartsAt   time.Time
	SentAs     string
}

// JobFrozenAlerts reads the members of the job's log row at at, of the rules given.
func (t *OrgTx) JobFrozenAlerts(ctx context.Context, job uuid.UUID, at time.Time, rules []uuid.UUID) ([]FrozenAlert, error) {
	ids := make([]pgtype.UUID, 0, len(rules))
	for _, r := range rules {
		ids = append(ids, pgUUID(r))
	}
	rows, err := t.q.JobFrozenAlerts(ctx, dbgen.JobFrozenAlertsParams{OrgID: pgUUID(t.org), RuleIds: ids, At: ts(at), JobID: pgUUID(job)})
	if err != nil {
		return nil, fmt.Errorf("store: job frozen alerts: %w", err)
	}
	out := make([]FrozenAlert, 0, len(rows))
	for _, r := range rows {
		a := FrozenAlert{Rule: uuid.UUID(r.RuleID.Bytes), StartsAt: r.StartsAt.Time.UTC(), SentAs: r.SentAs}
		copy(a.LabelsHash[:], r.LabelsHash)
		out = append(out, a)
	}
	return out, nil
}
