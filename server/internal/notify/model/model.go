// Package model holds the leaf types of notification delivery (#573): the notification payload
// of a delivery job and the input and output of a render. Package notify aliases them; package
// notify/templates renders them without importing the delivery engine.
package model

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// MetaGroupKey is the group key of the pipeline watchdog's meta notifications (#577): never a
// dispatcher group. Such a job already carries no more alerts than its integration sends.
const MetaGroupKey = "@meta"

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
	// Thread is the hex of the lineage's first nflog key (NflogKey(org, lineage, 1)): the parent
	// a threaded integration replies to (#574). MsgDomain is the lineage's msgid_domain. Both are
	// set by the dispatcher; a test notification and an older leader leave them empty.
	Thread    string `json:"thread,omitempty"`
	MsgDomain string `json:"msgDomain,omitempty"`
	// PauseCheckRules are the rules the worker checks for a pause before each attempt (#575): the
	// rules of the members that were eligible (not held) at the dispatch decision. Absent (a job
	// queued before routing, or by an earlier release): every rule of the alerts is checked.
	PauseCheckRules *[]uuid.UUID `json:"pauseCheckRules,omitempty"`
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
	// HeldRuleID is set, and RuleID left empty, on a member carried as firing only because its rule
	// is paused (a routed decision's H, #575): a worker of an earlier release pause-checks RuleID
	// and so does not hold the job back on it. No renderer reads either field.
	HeldRuleID *uuid.UUID `json:"heldRuleId,omitempty"`
	// Key is the hex of the episode's 24-byte alert key (rule id ‖ labels_hash), set by the
	// dispatcher (#576 §4.3): the job payload only, never emitted by an integration. The worker
	// records the alerts of a frozen body by it; a payload without it records none.
	Key string `json:"key,omitempty"`
}

// TemplateOverrides are a contact point's own title and text templates (nil: the default).
type TemplateOverrides = core.ContactPointTemplates

// RenderInput is what one render needs: the integration kind, the notification with the alerts
// actually sent, the receiver (the contact point's name), the public URL, whether the job is a
// test send, and the contact point's overrides.
type RenderInput struct {
	Kind        string
	N           *Notification
	Receiver    string
	ExternalURL string
	Test        bool
	Overrides   TemplateOverrides
}

// RenderOutput is a render's finished outputs. Fallback is the code of the first override that
// failed (its default was rendered instead), or "".
type RenderOutput struct {
	Title, Text, HTML string
	Fallback          string
}

// ErrTestMarker is a test job whose "[TEST] " marker could not be kept within the output's
// limit after redaction (T16-028): the job fails with "test marker could not be preserved".
var ErrTestMarker = errors.New("test marker could not be preserved")

// RenderSession renders one notification's title and text over the first k of its alerts: the
// data is redacted once per session, so a body that drops alerts renders again cheaply.
type RenderSession interface {
	Render(ctx context.Context, k int) (RenderOutput, error)
}
