package history

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// View is one transaction of the live feed (#640 §4.3): the organisation's policy and instance
// key K, read in that transaction and zeroed when it ends, with the rows encoded as part A shows
// them. A View is valid only inside the function it was passed to.
type View struct {
	Tx *store.OrgTx
	rd *reader
}

// View runs fn in one transaction of org (a READ ONLY snapshot when snapshot is set, else READ
// COMMITTED) with a 5 s statement timeout, its policy and K. Errors are classified as the reads'
// are: *core.HistoryUnavailable with its reason, or a cancelled context.
func (s *Service) View(ctx context.Context, org core.OrgID, snapshot bool, fn func(ctx context.Context, v *View) error) error {
	return s.inTx(ctx, org, store.TxOptions{Snapshot: snapshot}, func(ctx context.Context, tx *store.OrgTx) error {
		return tx.SetStatementTimeout(ctx, statementTimeout)
	}, func(ctx context.Context, rd *reader) error {
		return fn(ctx, &View{Tx: rd.tx, rd: rd})
	})
}

// InstanceID is the opaque id of rule's instance lh under K.
func (v *View) InstanceID(rule uuid.UUID, lh [8]byte) string { return instanceID(v.rd.k, rule, lh) }

// Row is the feed's encoded row of r (AlertFeedRow: the part A instance without annotations and
// last notification, labels redacted, the ack only when effective) under severity.
func (v *View) Row(r store.InstanceRecord, severity string) ([]byte, error) {
	labels, err := redactMap(v.rd.pol, r.Labels)
	if err != nil {
		return nil, err
	}
	return EncodeFeedRow(v.rd.instance(r, labels, severity, nil))
}

// removedJSON is a feed row removed: its rule uid and instance id.
type removedJSON struct {
	Rule     string `json:"rule"`
	Instance string `json:"instance"`
}

// Removed is the encoded removal of rule's instance lh.
func (v *View) Removed(ruleUID string, rule uuid.UUID, lh [8]byte) ([]byte, error) {
	return encode(removedJSON{Rule: ruleUID, Instance: instanceID(v.rd.k, rule, lh)})
}

// feedRowJSON is AlertFeedRow: instanceJSON without annotations and lastNotification.
type feedRowJSON struct {
	Rule          string            `json:"rule"`
	Instance      string            `json:"instance"`
	IsPlaceholder bool              `json:"isPlaceholder"`
	State         string            `json:"state"`
	Since         int64             `json:"since"`
	ActiveAt      *int64            `json:"activeAt,omitempty"`
	FiredAt       *int64            `json:"firedAt,omitempty"`
	ResolvedAt    *int64            `json:"resolvedAt,omitempty"`
	LastEvalAt    *int64            `json:"lastEvalAt,omitempty"`
	Value         *string           `json:"value,omitempty"`
	Flags         []string          `json:"flags"`
	DataStatus    string            `json:"dataStatus"`
	Severity      string            `json:"severity"`
	EntityID      *uuid.UUID        `json:"entityId,omitempty"`
	AckedBy       *uuid.UUID        `json:"ackedBy,omitempty"`
	AckedAt       *int64            `json:"ackedAt,omitempty"`
	Labels        map[string]string `json:"labels"`
}

// EncodeFeedRow is a feed row's JSON (AlertFeedRow).
func EncodeFeedRow(i core.AlertInstance) (json.RawMessage, error) {
	return encode(feedRowJSON{Rule: i.Rule, Instance: i.Instance, IsPlaceholder: i.IsPlaceholder, State: i.State, Since: i.Since.UnixMilli(),
		ActiveAt: msPtr(i.ActiveAt), FiredAt: msPtr(i.FiredAt), ResolvedAt: msPtr(i.ResolvedAt), LastEvalAt: msPtr(i.LastEvalAt),
		Value: numText(i.Value), Flags: i.Flags, DataStatus: i.DataStatus, Severity: i.Severity, EntityID: i.EntityID, AckedBy: i.AckedBy,
		AckedAt: msPtr(i.AckedAt), Labels: i.Labels})
}

// Prepared is a page of records with their ids made under K. Stub (#670 tests first).
type Prepared struct{}

// Prepare makes recs' instance ids under K. Stub (#670 tests first).
func (v *View) Prepare([]store.InstanceRecord, map[uuid.UUID]string) *Prepared { return &Prepared{} }

// Encode redacts and encodes the rows. Stub (#670 tests first).
func (p *Prepared) Encode(context.Context, int) ([]json.RawMessage, error) {
	return nil, errors.New("history: Encode is not implemented")
}
