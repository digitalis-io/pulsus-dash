package history

import (
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The JSON images of the incident API (api/openapi.yaml Incident, IncidentMember, IncidentLane,
// IncidentDetail; times in ms since the epoch).

type (
	incidentJSON struct {
		ID               string     `json:"id"`
		Number           int64      `json:"number"`
		Title            string     `json:"title"`
		Severity         string     `json:"severity"`
		Status           string     `json:"status"`
		OpenedAt         int64      `json:"openedAt"`
		LastOnsetAt      int64      `json:"lastOnsetAt"`
		LastActivityAt   int64      `json:"lastActivityAt"`
		ResolvedAt       *int64     `json:"resolvedAt,omitempty"`
		ResolvedBy       *uuid.UUID `json:"resolvedBy,omitempty"`
		ResolvedByName   string     `json:"resolvedByName,omitempty"`
		AckedAt          *int64     `json:"ackedAt,omitempty"`
		AckedBy          *uuid.UUID `json:"ackedBy,omitempty"`
		AckedByName      string     `json:"ackedByName,omitempty"`
		UnownedSince     *int64     `json:"unownedSince,omitempty"`
		CareScore        float64    `json:"careScore"`
		AlertCount       int        `json:"alertCount"`
		ActiveAlertCount int        `json:"activeAlertCount"`
		EntityIDs        []string   `json:"entityIds"`
		FirstEntity      string     `json:"firstEntity,omitempty"`
		MergedInto       string     `json:"mergedInto,omitempty"`
		OriginEntity     string     `json:"originEntity,omitempty"`
	}
	incidentMemberJSON struct {
		Rule      string            `json:"rule"`
		RuleTitle string            `json:"ruleTitle"`
		Instance  string            `json:"instance"`
		Labels    map[string]string `json:"labels"`
		EntityID  string            `json:"entityId,omitempty"`
		Severity  string            `json:"severity"`
		State     string            `json:"state"`
		JoinedAt  int64             `json:"joinedAt"`
		LeftAt    *int64            `json:"leftAt,omitempty"`
		Active    bool              `json:"active"`
		Sticky    bool              `json:"sticky"`
		Role      string            `json:"role"`
	}
	incidentSpanJSON struct {
		State string `json:"state"`
		From  int64  `json:"from"`
		To    *int64 `json:"to,omitempty"`
	}
	incidentAckJSON struct {
		At    int64 `json:"at"`
		Acked bool  `json:"acked"`
	}
	incidentNotificationJSON struct {
		At              int64  `json:"at"`
		SentAs          string `json:"sentAs"`
		IntegrationKind string `json:"integrationKind"`
		Outcome         string `json:"outcome"`
	}
	incidentLaneJSON struct {
		Spans         []incidentSpanJSON         `json:"spans"`
		Acks          []incidentAckJSON          `json:"acks"`
		Notifications []incidentNotificationJSON `json:"notifications"`
		Truncated     bool                       `json:"truncated"`
	}
	incidentDetailJSON struct {
		incidentJSON
		Members          []incidentMemberJSON `json:"members"`
		Lanes            []incidentLaneJSON   `json:"lanes"`
		MembersTruncated bool                 `json:"membersTruncated"`
		TimelineFrom     int64                `json:"timelineFrom"`
		TimelineTo       int64                `json:"timelineTo"`
	}
)

func incidentImage(i core.AlertIncident) incidentJSON {
	ents := i.EntityIDs
	if ents == nil {
		ents = []string{}
	}
	return incidentJSON{ID: i.ID, Number: i.Number, Title: i.Title, Severity: i.Severity, Status: i.Status, OpenedAt: i.OpenedAt.UnixMilli(),
		LastOnsetAt: i.LastOnsetAt.UnixMilli(), LastActivityAt: i.LastActivityAt.UnixMilli(), ResolvedAt: msPtr(i.ResolvedAt), ResolvedBy: i.ResolvedBy,
		ResolvedByName: i.ResolvedByName, AckedByName: i.AckedByName,
		AckedAt: msPtr(i.AckedAt), AckedBy: i.AckedBy, UnownedSince: msPtr(i.UnownedSince), CareScore: i.CareScore, AlertCount: i.AlertCount,
		ActiveAlertCount: i.ActiveAlertCount, EntityIDs: ents, FirstEntity: i.FirstEntity, MergedInto: i.MergedInto, OriginEntity: i.OriginEntity}
}

// EncodeIncident is an incident's JSON (Incident): the feed's row and the writes' answer.
func EncodeIncident(i core.AlertIncident) ([]byte, error) { return encode(incidentImage(i)) }

func ms(t time.Time) int64 { return t.UnixMilli() }

// EncodeIncidentDetail is an incident detail's JSON (IncidentDetail).
func EncodeIncidentDetail(d core.AlertIncidentDetail) ([]byte, error) {
	out := incidentDetailJSON{incidentJSON: incidentImage(d.AlertIncident), Members: make([]incidentMemberJSON, 0, len(d.Members)),
		Lanes: make([]incidentLaneJSON, 0, len(d.Lanes)), MembersTruncated: d.MembersTruncated, TimelineFrom: ms(d.TimelineFrom),
		TimelineTo: ms(d.TimelineTo)}
	for _, m := range d.Members {
		labels := m.Labels
		if labels == nil {
			labels = map[string]string{}
		}
		out.Members = append(out.Members, incidentMemberJSON{Rule: m.Rule, RuleTitle: m.RuleTitle, Instance: m.Instance, Labels: labels,
			EntityID: m.EntityID, Severity: m.Severity, State: m.State, JoinedAt: ms(m.JoinedAt), LeftAt: msPtr(m.LeftAt), Active: m.Active,
			Sticky: m.Sticky, Role: m.Role})
	}
	for _, l := range d.Lanes {
		lj := incidentLaneJSON{Spans: make([]incidentSpanJSON, 0, len(l.Spans)), Acks: make([]incidentAckJSON, 0, len(l.Acks)),
			Notifications: make([]incidentNotificationJSON, 0, len(l.Notifications)), Truncated: l.Truncated}
		for _, s := range l.Spans {
			lj.Spans = append(lj.Spans, incidentSpanJSON{State: s.State, From: ms(s.From), To: msPtr(s.To)})
		}
		for _, a := range l.Acks {
			lj.Acks = append(lj.Acks, incidentAckJSON{At: ms(a.At), Acked: a.Acked})
		}
		for _, n := range l.Notifications {
			lj.Notifications = append(lj.Notifications, incidentNotificationJSON{At: ms(n.At), SentAs: n.SentAs, IntegrationKind: n.IntegrationKind,
				Outcome: n.Outcome})
		}
		out.Lanes = append(out.Lanes, lj)
	}
	return encode(out)
}
