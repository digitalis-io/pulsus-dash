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

// HeartbeatGroupKey is the group key, route id and route path of a heartbeat send (#645): never a
// dispatcher group (notify_groups refuses it).
const HeartbeatGroupKey = "@heartbeat"

// HeartbeatNotification is the payload of the organisation's heartbeat send for target, scheduled
// by tick (#645 §3.3): one firing Watchdog alert, no rule, no alert key, no pause check, no thread.
func HeartbeatNotification(org core.OrgID, tick, target time.Time) Notification {
	labels := map[string]string{"alertname": "Watchdog", "pulsus_system": "heartbeat", "severity": "none", "pulsus_state": "firing"}
	ann := map[string]string{"summary": "The alerting pipeline is working: this notification is sent about once a minute while it does.",
		"tick": tick.UTC().Format(time.RFC3339Nano), "target": target.UTC().Format(time.RFC3339Nano)}
	common := make(map[string]string, len(labels))
	for k, v := range labels {
		common[k] = v
	}
	commonAnn := make(map[string]string, len(ann))
	for k, v := range ann {
		commonAnn[k] = v
	}
	return Notification{V: 1, GroupKey: HeartbeatGroupKey, Status: "firing", RouteID: HeartbeatGroupKey, Reason: "heartbeat",
		RoutePath: []string{HeartbeatGroupKey}, GroupLabels: map[string]string{"alertname": "Watchdog"}, CommonLabels: common,
		CommonAnnotations: commonAnn,
		Alerts:            []Alert{{Status: "firing", Labels: labels, Annotations: ann, StartsAt: target.UTC(), Fingerprint: core.HeartbeatFingerprint(org)}}}
}

// DigestGroupKeyPrefix starts a digest job's group key (#633): the prefix, the contact point id,
// "|" and the integration uid. Never a dispatcher group.
const DigestGroupKeyPrefix = "@digest|"

// Digest is a digest job's members (#633, T16-015): the notifications coalesced into it, each
// with its full alerts, in coalescing order, and their delivery keys (hex, parallel to Members).
// Cause is rate_limit, after_mute (the same, of messages that only tell alerts after a mute, ADR-0098) or schedule; Host the destination host the limit was taken for ("" none);
// From and To the first and last coalescing time. A member is never itself a digest.
type Digest struct {
	Cause   string         `json:"cause"`
	Host    string         `json:"host,omitempty"`
	From    time.Time      `json:"from"`
	To      time.Time      `json:"to"`
	Members []Notification `json:"members"`
	Keys    []string       `json:"keys"`
	// Sent is how many of Members the frozen body has (#806). Short is set on a refused digest's short form: the refusal.
	Sent  int    `json:"sent,omitempty"`
	Short string `json:"short,omitempty"`
}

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
	// Carried are the alerts of the group that still fire and were in an earlier message, but are left
	// out of Alerts because an inhibition rule mutes them (#635), set by the dispatcher (#772): a message
	// that passes the earlier one lists them again if it was not delivered. Never emitted by an integration.
	Carried []AlertRef `json:"carried,omitempty"`
	// Took are the alerts of Alerts that the worker took over from messages this one passed (#790), set when it
	// freezes the body. Alone is set on a refused message's own part, sent again without them: it takes over
	// nothing (ADR-0086 §7); and on what is left of one that had old news (§10). Neither is ever emitted by an integration.
	Took []TookRef `json:"took,omitempty"`
	// MarksFailed is set by the worker with the marks (Alert.New, #783) when the history could not be read:
	// which alerts are new is then not known (#757). Never emitted by an integration.
	MarksFailed bool `json:"marksFailed,omitempty"`
	Alone       bool `json:"alone,omitempty"`
	// GroupFires is set by the worker on what is left of a message that had old news (ADR-0086 §10): the newer news has an alert of the group as firing or muted, so a receiver isn't told that the group is
	// over, whatever Status, which is that of Alerts, says. The webhook's status goes by it.
	GroupFires bool `json:"groupFires,omitempty"`
	// CollectedAt is set on a digest's member (#789): the database's time when the dispatcher collected it. A
	// message of the group that was queued later may have told its alerts. Never emitted by an integration.
	CollectedAt *time.Time `json:"collectedAt,omitempty"`
	// Seq is set on a digest's member with CollectedAt: its place among its group's messages, from the same sequence as a job's order_seq
	// (ADR-0086 §10). Never emitted by an integration.
	Seq int64 `json:"seq,omitempty"`
	// Digest is set on a digest job (#633): its members; Alerts is then empty.
	Digest *Digest `json:"digest,omitempty"`
	// Incident is set on an incident group's notification (#694): its incident's number only.
	Incident *IncidentRef `json:"incident,omitempty"`
}

// IncidentRef names a notification's incident (#694 §3.5): "INC-42". Nothing else of the incident
// is carried: its title, other members and entities may be outside the receiver's scope.
type IncidentRef struct {
	ID string `json:"id"`
}

// AlertRef names an alert in one state from one start: its Key, its pulsus_state label, its StartsAt.
type AlertRef struct {
	Key      string    `json:"key"`
	State    string    `json:"state"`
	StartsAt time.Time `json:"startsAt"`
}

// TookRef is an alert that was taken over, with the place in the lane and the time of the message that told it: its news is as old as that (ADR-0086 §10).
type TookRef struct {
	AlertRef
	Seq int64     `json:"seq,omitempty"`
	At  time.Time `json:"at"`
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
	// and so does not hold the job back on it. No renderer shows either field; LeadAlert ranks a held
	// member after the others.
	HeldRuleID *uuid.UUID `json:"heldRuleId,omitempty"`
	// Key is the hex of the episode's 24-byte alert key (rule id ‖ labels_hash), set by the
	// dispatcher (#576 §4.3): the job payload only, never emitted by an integration. The worker
	// records the alerts of a frozen body by it; a payload without it records none.
	Key string `json:"key,omitempty"`
	// New is set on a firing alert that no delivered message to the job's integration has carried as
	// firing in its current run (#783): by the worker when it freezes the body, in the stored payload
	// too, so that a preview of the job repeats it. False: known, or not known to be new.
	New bool `json:"new,omitempty"`
	// RunStart is the start of the alert's unbroken run of firing, NoData and Error (#783), set by the
	// dispatcher when it is earlier than StartsAt (the start in its present state). The worker reads it
	// to set New; never emitted by an integration.
	RunStart *time.Time `json:"runStart,omitempty"`
	// UnmutedAt is when the alert was last told after a mute (ADR-0098), by the database's clock, set by the dispatcher in that message and in
	// every later one: a ticket's kind counts it as told only by a message that was decided since. Never emitted by an integration.
	UnmutedAt *time.Time `json:"unmutedAt,omitempty"`
}

// TemplateOverrides are a contact point's own title and text templates (nil: the default).
type TemplateOverrides = core.ContactPointTemplates

// NamedTemplate is one entry of the organisation's template library (#628, T16 §4.11): its name,
// its Go template source, and its row's id and version (with id, the render cache's key: an
// (id, version) never names two bodies).
type NamedTemplate struct {
	Name, Body string
	ID         uuid.UUID
	Version    int64
}

// Library is a compiled template library, opaque to the delivery worker (#628): the renderer
// that made it reads it back from RenderInput.Library. A nil Library renders the defaults alone.
type Library interface{ LibraryKey() string }

// RenderInput is what one render needs: the integration kind, the notification with the alerts
// actually sent, the receiver (the contact point's name), the public URL, whether the job is a
// test send, and the contact point's overrides. PushBase is the base of the push's compact link
// (server.public_url, #630): "" renders no push. At is the render time, which ends a firing
// alert's push window; a push render with a zero At fails with ErrPushLink.
type RenderInput struct {
	Kind        string
	N           *Notification
	Receiver    string
	ExternalURL string
	Test        bool
	Overrides   TemplateOverrides
	PushBase    string
	At          time.Time
	// Library is the organisation's template library the overrides may call (#628); nil: none.
	Library Library
	// Diag, when set, is told of each override that failed and fell back to its default (the
	// notification preview's diagnostics, #709); nil in the worker.
	Diag func(SlotError)
}

// SlotError is one override's failure in a render (#709): the member (title or text), its code
// and its position. It never carries the template source or a value.
type SlotError struct {
	Member, Code string
	Line, Col    int
}

// RenderOutput is a render's finished outputs. Push is the push body (at most 178 characters,
// ending with the compact link), or "" when the input had no PushBase. Fallback is the code of
// the first override that failed (its default was rendered instead), or "".
type RenderOutput struct {
	Title, Text, HTML string
	Push              string
	Fallback          string
}

// ErrTestMarker is a test job whose "[TEST] " marker could not be kept within the output's
// limit after redaction (T16-028): the job fails with "test marker could not be preserved".
var ErrTestMarker = errors.New("test marker could not be preserved")

// ErrPushLink is a push whose compact link cannot be built, or does not fit with the minimum of
// each part (#630): the job fails with "push link unavailable".
var ErrPushLink = errors.New("push link unavailable")

// ErrPushLinkRedacted is a push whose compact link the redaction policy would alter (#630,
// T16-019): the job fails with "push link could not be preserved". No other link is substituted.
var ErrPushLinkRedacted = errors.New("push link could not be preserved")

// RenderSession renders one notification's title and text over the first k of its alerts: the
// data is redacted once per session, so a body that drops alerts renders again cheaply.
type RenderSession interface {
	Render(ctx context.Context, k int) (RenderOutput, error)
}
