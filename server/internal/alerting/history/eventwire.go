package history

import (
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The JSON image of an alert event (api/openapi.yaml AlertEvent; times in ms since the epoch).
type (
	eventRuleJSON struct {
		UID     string `json:"uid"`
		Title   string `json:"title"`
		Deleted bool   `json:"deleted"`
	}
	eventJSON struct {
		Rule          eventRuleJSON     `json:"rule"`
		Instance      string            `json:"instance"`
		At            int64             `json:"at"`
		Start         int64             `json:"start"`
		StartsBefore  bool              `json:"startsBefore"`
		State         string            `json:"state"`
		End           *int64            `json:"end,omitempty"`
		EndedBy       *string           `json:"endedBy,omitempty"`
		Severity      string            `json:"severity"`
		Value         *string           `json:"value,omitempty"`
		Threshold     *string           `json:"threshold,omitempty"`
		RuleVersion   int64             `json:"ruleVersion"`
		Silenced      bool              `json:"silenced"`
		IsPlaceholder bool              `json:"isPlaceholder"`
		Labels        map[string]string `json:"labels"`
		AckedAt       *int64            `json:"ackedAt,omitempty"`
		AckedBy       *string           `json:"ackedBy,omitempty"`
	}
)

func encodeEvent(e core.AlertEvent) ([]byte, error) {
	return encode(eventJSON{Rule: eventRuleJSON{UID: e.RuleUID, Title: e.RuleTitle, Deleted: e.RuleDeleted}, Instance: e.Instance,
		At: e.At.UnixMilli(), Start: e.Start.UnixMilli(), StartsBefore: e.StartsBefore, State: e.State, End: msPtr(e.End), EndedBy: strPtr(e.EndedBy),
		Severity: e.Severity, Value: numText(e.Value), Threshold: numText(e.Threshold), RuleVersion: e.RuleVersion, Silenced: e.Silenced,
		IsPlaceholder: e.IsPlaceholder, Labels: e.Labels, AckedAt: msPtr(e.AckedAt), AckedBy: strPtr(e.AckedBy)})
}
