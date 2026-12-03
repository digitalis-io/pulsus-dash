package notify

import (
	"time"

	"github.com/google/uuid"
)

// Notification is the payload of a delivery job (delivery_jobs.payload, written by #601): one
// aggregation group's alerts, already filtered by sendResolved.
type Notification struct {
	V                 int               `json:"v"` // 1
	GroupKey          string            `json:"groupKey"`
	Status            string            `json:"status"` // firing | resolved
	RouteID           string            `json:"routeId"`
	Reason            string            `json:"reason"`
	RoutePath         []string          `json:"routePath"`
	GroupLabels       map[string]string `json:"groupLabels"`
	CommonLabels      map[string]string `json:"commonLabels"`
	CommonAnnotations map[string]string `json:"commonAnnotations"`
	Alerts            []Alert           `json:"alerts"`
}

// Alert is one alert of a notification. Fingerprint is 16 hex of the instance's labels_hash.
type Alert struct {
	Status       string            `json:"status"`
	Labels       map[string]string `json:"labels"`
	Annotations  map[string]string `json:"annotations"`
	StartsAt     time.Time         `json:"startsAt"`
	EndsAt       *time.Time        `json:"endsAt,omitempty"`
	GeneratorURL string            `json:"generatorURL"`
	Fingerprint  string            `json:"fingerprint"`
	RuleID       uuid.UUID         `json:"ruleId"`
}

// RenderedNotification is a notification with its rendered title and body text (templates,
// T16 §4.9 row 9; empty until then). GroupID, set by the worker, is the lowercase hex
// HMAC-SHA256 of GroupKey under the organisation's group key (GroupID): an integration sends it
// instead of the internal group key, which embeds group label names and values.
type RenderedNotification struct {
	Notification
	Title, Body string
	GroupID     string
}
