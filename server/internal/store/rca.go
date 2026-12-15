package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// RCAIncident is an incident's state for a stage-1 run (#706): open, merged, the window's bounds
// and its applied origin unit (nil: none).
type RCAIncident struct {
	Open, Merged bool
	OpenedAt     time.Time
	LastOnsetAt  time.Time
	OriginUnit   *string
}

// RCARun is an incident's latest stage-1 run record (#706): the inputs hash and the unit (nil: no
// candidate).
type RCARun struct {
	InputsHash []byte
	Unit       *string
}

// RCAOpenIncident is one incident of the sweep's page.
type RCAOpenIncident struct {
	ID     uuid.UUID
	Number int64
}

// OriginRun is a run record to write.
type OriginRun struct {
	Incident      uuid.UUID
	InputsHash    []byte
	EngineVersion string
	Degraded      bool
	Unit          *string
	Fencing       int64
}

func textOrNull(s *string) pgtype.Text {
	if s == nil {
		return pgtype.Text{}
	}
	return pgtype.Text{String: *s, Valid: true}
}

// RCAIncident reads incident id for a run; ok is false when the organisation has no such incident.
// share locks the row FOR SHARE (the run's write).
func (t *OrgTx) RCAIncident(ctx context.Context, id uuid.UUID, share bool) (RCAIncident, bool, error) {
	var out []RCAIncident
	if share {
		rows, err := t.q.RCAIncidentForShare(ctx, dbgen.RCAIncidentForShareParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
		if err != nil {
			return RCAIncident{}, false, fmt.Errorf("store: rca incident: %w", err)
		}
		for _, r := range rows {
			out = append(out, RCAIncident{Open: r.Open, Merged: r.Merged, OpenedAt: r.OpenedAt.Time, LastOnsetAt: r.LastOnsetAt.Time,
				OriginUnit: textPtr(r.OriginUnit)})
		}
	} else {
		rows, err := t.q.RCAIncident(ctx, dbgen.RCAIncidentParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
		if err != nil {
			return RCAIncident{}, false, fmt.Errorf("store: rca incident: %w", err)
		}
		for _, r := range rows {
			out = append(out, RCAIncident{Open: r.Open, Merged: r.Merged, OpenedAt: r.OpenedAt.Time, LastOnsetAt: r.LastOnsetAt.Time,
				OriginUnit: textPtr(r.OriginUnit)})
		}
	}
	if len(out) == 0 {
		return RCAIncident{}, false, nil
	}
	return out[0], true, nil
}

// RCAIncidentEntities is incident id's distinct member entities in key order, at most 501.
func (t *OrgTx) RCAIncidentEntities(ctx context.Context, id uuid.UUID) ([]string, error) {
	out, err := t.q.RCAIncidentEntities(ctx, dbgen.RCAIncidentEntitiesParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return nil, fmt.Errorf("store: rca incident entities: %w", err)
	}
	return out, nil
}

// RCAEntityOnsets is, per entity of keys, the earliest start of a current active episode within
// [from, to] (an entity without one is absent).
func (t *OrgTx) RCAEntityOnsets(ctx context.Context, keys []string, from, to time.Time) (map[string]time.Time, error) {
	out := map[string]time.Time{}
	if len(keys) == 0 {
		return out, nil
	}
	rows, err := t.q.RCAEntityOnsets(ctx, dbgen.RCAEntityOnsetsParams{OrgID: pgUUID(t.org), Keys: keys, FromAt: stamp(from), ToAt: stamp(to)})
	if err != nil {
		return nil, fmt.Errorf("store: rca entity onsets: %w", err)
	}
	for _, r := range rows {
		if r.Onset.Valid {
			out[r.EntityKey] = r.Onset.Time.UTC()
		}
	}
	return out, nil
}

// RCARun is incident id's run record; ok is false when it has none.
func (t *OrgTx) RCARun(ctx context.Context, id uuid.UUID) (RCARun, bool, error) {
	rows, err := t.q.RCARun(ctx, dbgen.RCARunParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return RCARun{}, false, fmt.Errorf("store: rca run: %w", err)
	}
	if len(rows) == 0 {
		return RCARun{}, false, nil
	}
	return RCARun{InputsHash: rows[0].InputsHash, Unit: textPtr(rows[0].Unit)}, true, nil
}

// RCAPendingResults is the number of incident id's results not folded yet.
func (t *OrgTx) RCAPendingResults(ctx context.Context, id uuid.UUID) (int64, error) {
	n, err := t.q.RCAPendingResults(ctx, dbgen.RCAPendingResultsParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return 0, fmt.Errorf("store: rca pending results: %w", err)
	}
	return n, nil
}

// RecordOriginRun writes r as its incident's run record.
func (t *OrgTx) RecordOriginRun(ctx context.Context, r OriginRun) error {
	if err := t.q.RecordOriginRun(ctx, dbgen.RecordOriginRunParams{OrgID: pgUUID(t.org), ID: pgUUID(r.Incident), InputsHash: r.InputsHash,
		EngineVersion: r.EngineVersion, Degraded: r.Degraded, Unit: textOrNull(r.Unit), Fencing: r.Fencing}); err != nil {
		return fmt.Errorf("store: record origin run: %w", err)
	}
	return nil
}

// RCAOpenIncidentsAfter is the sweep's page: at most limit open, unmerged incidents numbered after
// after, in number order.
func (t *OrgTx) RCAOpenIncidentsAfter(ctx context.Context, after int64, limit int) ([]RCAOpenIncident, error) {
	rows, err := t.q.RCAOpenIncidentsAfter(ctx, dbgen.RCAOpenIncidentsAfterParams{OrgID: pgUUID(t.org), After: after,
		Lim: int32(min(max(limit, 1), 1<<20))}) // #nosec G115 -- bounded
	if err != nil {
		return nil, fmt.Errorf("store: rca open incidents: %w", err)
	}
	out := make([]RCAOpenIncident, 0, len(rows))
	for _, r := range rows {
		out = append(out, RCAOpenIncident{ID: uuid.UUID(r.ID.Bytes), Number: r.Number})
	}
	return out, nil
}

// OriginEpisodeLive reports whether entity's episode that started at onset is still current (an
// active member on entity whose instance is pending or firing with that start): the grouper's
// fold-time check (ADR-0082 decision A).
func (t *OrgTx) OriginEpisodeLive(ctx context.Context, entity string, onset time.Time) (bool, error) {
	ok, err := t.q.OriginEpisodeLive(ctx, dbgen.OriginEpisodeLiveParams{OrgID: pgUUID(t.org), Entity: entity, Onset: stamp(onset)})
	if err != nil {
		return false, fmt.Errorf("store: origin episode live: %w", err)
	}
	return ok, nil
}

// DeleteAllOriginRuns deletes every run record of the organisation (the grouper's recovery).
func (t *OrgTx) DeleteAllOriginRuns(ctx context.Context) error {
	if err := t.q.DeleteAllOriginRuns(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: delete all origin runs: %w", err)
	}
	return nil
}

// IsTimeout reports whether err is a deadline: a context deadline, or Postgres cancelling a
// statement (statement_timeout, 57014) or giving up on a lock (lock_timeout, 55P03).
func IsTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var pg *pgconn.PgError
	return errors.As(err, &pg) && (pg.Code == "57014" || pg.Code == "55P03")
}
