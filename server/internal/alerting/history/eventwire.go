package history

import (
	"encoding/json"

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
		AckedByName   string            `json:"ackedByName,omitempty"`
	}
)

func encodeEvent(e core.AlertEvent) ([]byte, error) { return encode(eventImage(e)) }

func eventImage(e core.AlertEvent) eventJSON {
	return eventJSON{Rule: eventRuleJSON{UID: e.RuleUID, Title: e.RuleTitle, Deleted: e.RuleDeleted}, Instance: e.Instance,
		At: e.At.UnixMilli(), Start: e.Start.UnixMilli(), StartsBefore: e.StartsBefore, State: e.State, End: msPtr(e.End), EndedBy: strPtr(e.EndedBy),
		Severity: e.Severity, Value: numText(e.Value), Threshold: numText(e.Threshold), RuleVersion: e.RuleVersion, Silenced: e.Silenced,
		IsPlaceholder: e.IsPlaceholder, Labels: e.Labels, AckedAt: msPtr(e.AckedAt), AckedBy: strPtr(e.AckedBy), AckedByName: e.AckedByName}
}

// The JSON image of an event's page (AlertEventDetail): the event, then the rest.
type (
	eventAtJSON struct {
		At int64 `json:"at"`
	}
	eventBoardJSON struct {
		UID   string `json:"uid"`
		Title string `json:"title"`
	}
	eventPanelIDJSON struct {
		ID    string `json:"id"`
		Title string `json:"title"`
	}
	eventPanelJSON struct {
		Board eventBoardJSON   `json:"board"`
		Panel eventPanelIDJSON `json:"panel"`
	}
	eventDetailJSON struct {
		eventJSON
		LastEvalAt      *int64           `json:"lastEvalAt,omitempty"`
		Stale           bool             `json:"stale"`
		CanAck          bool             `json:"canAck"`
		HeadVersion     *int64           `json:"headVersion,omitempty"`
		SeriesKey       string           `json:"seriesKey"`
		Summary         *string          `json:"summary,omitempty"`
		Description     *string          `json:"description,omitempty"`
		RunbookURL      *string          `json:"runbookUrl,omitempty"`
		RunbookRedacted bool             `json:"runbookRedacted,omitempty"`
		Condition       json.RawMessage  `json:"condition,omitempty"`
		For             string           `json:"for,omitempty"`
		Log             []transitionJSON `json:"log"`
		LogTruncated    bool             `json:"logTruncated"`
		Panels          []eventPanelJSON `json:"panels"`
		Previous        *eventAtJSON     `json:"previous,omitempty"`
		Next            *eventAtJSON     `json:"next,omitempty"`
	}
)
