package history

import (
	"encoding/json"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The reference feed row (#670 tests): the encoding before the fast paths, json.Unmarshal and
// redact.Map on the labels, the id under K without a cipher cache, and json.Marshal of the
// AlertFeedRow image.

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
	AckedByName   string            `json:"ackedByName,omitempty"`
	AckedAt       *int64            `json:"ackedAt,omitempty"`
	Labels        map[string]string `json:"labels"`
	Incident      string            `json:"incident,omitempty"`
}

// refFeedRow is json.Marshal of i's AlertFeedRow image.
func refFeedRow(i core.AlertInstance) ([]byte, error) {
	return json.Marshal(feedRowJSON{Rule: i.Rule, Instance: i.Instance, IsPlaceholder: i.IsPlaceholder, State: i.State, Since: i.Since.UnixMilli(),
		ActiveAt: msPtr(i.ActiveAt), FiredAt: msPtr(i.FiredAt), ResolvedAt: msPtr(i.ResolvedAt), LastEvalAt: msPtr(i.LastEvalAt),
		Value: numText(i.Value), Flags: i.Flags, DataStatus: i.DataStatus, Severity: i.Severity, EntityID: i.EntityID, AckedBy: i.AckedBy, AckedByName: i.AckedByName,
		AckedAt: msPtr(i.AckedAt), Labels: i.Labels, Incident: i.Incident})
}

// ReferenceFeedRow is r's feed row as the View encoded it before #670 (itests compare with it).
func ReferenceFeedRow(v *View, r store.InstanceRecord, severity string) (json.RawMessage, error) {
	m := map[string]string{}
	if len(r.Labels) > 0 {
		if err := json.Unmarshal(r.Labels, &m); err != nil {
			return nil, errBadLabels
		}
	}
	labels, err := redact.Map(v.rd.pol, m)
	if err != nil {
		return nil, errRedaction
	}
	i := v.rd.instance(r, labels, instanceHead{severity: severity})
	i.Instance = instanceID(v.rd.k, r.Rule, r.LabelsHash)
	return refFeedRow(i)
}
