package history

import (
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The JSON images of the history items (api/openapi.yaml AlertInstance, AlertTransition,
// AlertNotification, Attempt; times in ms since the epoch). Each item is encoded once, as the
// service builds the page (#576 review r2 R2-2): its bytes count against the page's byte budget,
// feed the ETag and are the body sent.

// PageBudget is the encoded items' byte budget of a page: the page stops at the last item that
// keeps it under the budget (one item over it alone is still sent), with a cursor there.
const PageBudget = 4 << 20

type (
	instanceJSON struct {
		Rule             string            `json:"rule"`
		RuleTitle        string            `json:"ruleTitle"`
		Instance         string            `json:"instance"`
		IsPlaceholder    bool              `json:"isPlaceholder"`
		State            string            `json:"state"`
		Since            int64             `json:"since"`
		ActiveAt         *int64            `json:"activeAt,omitempty"`
		FiredAt          *int64            `json:"firedAt,omitempty"`
		ResolvedAt       *int64            `json:"resolvedAt,omitempty"`
		LastEvalAt       *int64            `json:"lastEvalAt,omitempty"`
		Value            *string           `json:"value,omitempty"`
		Flags            []string          `json:"flags"`
		DataStatus       string            `json:"dataStatus"`
		Severity         string            `json:"severity"`
		EntityID         *uuid.UUID        `json:"entityId,omitempty"`
		AckedBy          *uuid.UUID        `json:"ackedBy,omitempty"`
		AckedByName      string            `json:"ackedByName,omitempty"`
		AckedAt          *int64            `json:"ackedAt,omitempty"`
		Labels           map[string]string `json:"labels"`
		Annotations      map[string]string `json:"annotations"`
		LastNotification *notificationJSON `json:"lastNotification,omitempty"`
	}
	actorJSON struct {
		Kind string    `json:"kind"`
		ID   uuid.UUID `json:"id"`
		Name string    `json:"name,omitempty"`
	}
	transitionJSON struct {
		At          int64             `json:"at"`
		Kind        string            `json:"kind"`
		From        *string           `json:"from,omitempty"`
		To          string            `json:"to"`
		FlagsBefore []string          `json:"flagsBefore"`
		FlagsAfter  []string          `json:"flagsAfter"`
		Instance    string            `json:"instance"`
		RuleVersion int64             `json:"ruleVersion"`
		Severity    string            `json:"severity"`
		DataStatus  string            `json:"dataStatus"`
		Value       *string           `json:"value,omitempty"`
		Threshold   *string           `json:"threshold,omitempty"`
		EntityID    *uuid.UUID        `json:"entityId,omitempty"`
		Actor       *actorJSON        `json:"actor,omitempty"`
		Labels      map[string]string `json:"labels"`
	}
	contactPointJSON struct {
		UID     string `json:"uid"`
		Name    string `json:"name"`
		Deleted bool   `json:"deleted"`
	}
	integrationJSON struct {
		UID  string `json:"uid"`
		Kind string `json:"kind"`
	}
	notificationJSON struct {
		Job            uuid.UUID        `json:"job"`
		At             int64            `json:"at"`
		Instance       string           `json:"instance"`
		SentAs         string           `json:"sentAs"`
		AlertState     string           `json:"alertState"`
		StartsAt       int64            `json:"startsAt"`
		Skipped        *string          `json:"skipped,omitempty"`
		MayHaveArrived bool             `json:"mayHaveArrived,omitempty"`
		WaitsFor       *string          `json:"waitsFor,omitempty"`
		Reason         string           `json:"reason"`
		ContactPoint   contactPointJSON `json:"contactPoint"`
		Integration    integrationJSON  `json:"integration"`
		RouteID        string           `json:"routeId"`
		Outcome        string           `json:"outcome"`
		Attempts       int64            `json:"attempts"`
		FinishedAt     *int64           `json:"finishedAt,omitempty"`
		Truncated      int64            `json:"truncated"`
	}
	attemptJSON struct {
		Attempt      int64   `json:"attempt"`
		At           int64   `json:"at"`
		Status       string  `json:"status"`
		ResponseCode *int64  `json:"responseCode,omitempty"`
		LatencyMs    *int64  `json:"latencyMs,omitempty"`
		ErrorClass   *string `json:"errorClass,omitempty"`
		Reason       *string `json:"reason,omitempty"`
	}
)

func msPtr(t *time.Time) *int64 {
	if t == nil {
		return nil
	}
	v := t.UnixMilli()
	return &v
}

// numText is a sample as its shortest decimal text ("0.125"); nil stays absent.
func numText(v *float64) *string {
	if v == nil {
		return nil
	}
	s := strconv.FormatFloat(*v, 'g', -1, 64)
	return &s
}

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func encode(v any) ([]byte, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, fmt.Errorf("history: encode: %w", err)
	}
	return b, nil
}

func waitsFor(n core.AlertNotification) *string {
	if !n.HeldForPause {
		return nil
	}
	s := core.SkippedPaused
	return &s
}

func notificationImage(n core.AlertNotification) notificationJSON {
	return notificationJSON{Job: n.Job, At: n.At.UnixMilli(), Instance: n.Instance, SentAs: n.SentAs, AlertState: n.AlertState,
		StartsAt: n.StartsAt.UnixMilli(), Skipped: strPtr(n.Skipped), MayHaveArrived: n.MayHaveArrived, WaitsFor: waitsFor(n),
		Reason: n.Reason, ContactPoint: contactPointJSON{UID: n.ContactPoint.UID, Name: n.ContactPoint.Name, Deleted: n.ContactPoint.Deleted},
		Integration: integrationJSON{UID: n.IntegrationUID, Kind: n.IntegrationKind}, RouteID: n.RouteID, Outcome: n.Outcome,
		Attempts: n.Attempts, FinishedAt: msPtr(n.FinishedAt), Truncated: n.Truncated}
}

// EncodeInstance is an instance's JSON (AlertInstance, with lastNotification when set).
func EncodeInstance(i core.AlertInstance) ([]byte, error) {
	out := instanceJSON{Rule: i.Rule, RuleTitle: i.RuleTitle, Instance: i.Instance, IsPlaceholder: i.IsPlaceholder, State: i.State, Since: i.Since.UnixMilli(),
		ActiveAt: msPtr(i.ActiveAt), FiredAt: msPtr(i.FiredAt), ResolvedAt: msPtr(i.ResolvedAt), LastEvalAt: msPtr(i.LastEvalAt),
		Value: numText(i.Value), Flags: i.Flags, DataStatus: i.DataStatus, Severity: i.Severity, EntityID: i.EntityID, AckedBy: i.AckedBy,
		AckedByName: i.AckedByName, AckedAt: msPtr(i.AckedAt), Labels: i.Labels, Annotations: i.Annotations}
	if i.LastNotification != nil {
		n := notificationImage(*i.LastNotification)
		out.LastNotification = &n
	}
	return encode(out)
}

func encodeTransition(t core.AlertTransition) ([]byte, error) { return encode(transitionImage(t)) }

func transitionImage(t core.AlertTransition) transitionJSON {
	it := transitionJSON{At: t.At.UnixMilli(), Kind: t.Kind, From: t.From, To: t.To, FlagsBefore: t.FlagsBefore, FlagsAfter: t.FlagsAfter,
		Instance: t.Instance, RuleVersion: t.RuleVersion, Severity: t.Severity, DataStatus: t.DataStatus, Value: numText(t.Value),
		Threshold: numText(t.Threshold), EntityID: t.EntityID, Labels: t.Labels}
	if t.Actor != nil {
		it.Actor = &actorJSON{Kind: t.Actor.Kind, ID: t.Actor.ID, Name: t.Actor.Name}
	}
	return it
}

func encodeNotification(n core.AlertNotification) ([]byte, error) {
	return encode(notificationImage(n))
}

func encodeAttempt(a core.Attempt) ([]byte, error) {
	return encode(attemptJSON{Attempt: a.Attempt, At: a.At.UnixMilli(), Status: a.Status, ResponseCode: a.ResponseCode, LatencyMs: a.LatencyMs,
		ErrorClass: strPtr(a.ErrorClass), Reason: strPtr(a.Reason)})
}

// budget accumulates a page's encoded items under PageBudget.
type budget struct {
	items []json.RawMessage
	size  int
}

// add keeps b unless it would take the page over PageBudget (an item alone is always kept); it
// reports whether b was kept.
func (p *budget) add(b []byte) bool {
	if len(p.items) > 0 && p.size+len(b) > PageBudget {
		return false
	}
	p.items = append(p.items, b)
	p.size += len(b)
	return true
}
