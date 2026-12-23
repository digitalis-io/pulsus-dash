// Package notify is the notification delivery engine (#572, T16 §4.9, ADR-0073 §4, ADR-0074):
// the Notifier interface every integration implements, the delivery worker that claims
// delivery_jobs on every serve process, sends each with its stored body inside one secret Use,
// records every attempt in notification_deliveries, and retries under the T16-014 policy.
package notify

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Caps are what an integration can do (T16 §4.9).
type Caps struct {
	Images, Interactive, UpdateInPlace, Resolve, TwoWay bool
}

// FieldError is one invalid setting: a JSON pointer into the settings and its message key.
type FieldError struct {
	Pointer    string
	MessageKey string
}

// ConfigError is the error of Validate: every invalid setting found.
type ConfigError struct {
	Fields []FieldError
}

func (e *ConfigError) Error() string {
	keys := make([]string, 0, len(e.Fields))
	for _, f := range e.Fields {
		keys = append(keys, f.Pointer+" "+f.MessageKey)
	}
	sort.Strings(keys)
	return "notify: invalid settings: " + strings.Join(keys, ", ")
}

// Notifier is one integration kind (T16 §4.9).
//
// Send runs inside secrets.UseAll. It returns nil for 2xx, *secrets.HTTPStatus{Code, RetryAfter}
// for any other answer, or the transport error as is; UseAll turns non-nil into
// *secrets.SendError. It fills Receipt.Resp in every case where an answer arrived.
type Notifier interface {
	Kind() string
	Caps() Caps
	Validate(settings json.RawMessage) error
	// Render builds the body once per job; policy is applied to every value (T16-019). The
	// result's Fallback is that of the title and text the body encodes (#573).
	Render(n *RenderedNotification, dc *DeliveryCtx, policy redact.Policy) (RenderResult, error)
	Send(ctx context.Context, n *RenderedNotification, dc *DeliveryCtx) (Receipt, error)
	Update(ctx context.Context, prior Receipt, n *RenderedNotification, dc *DeliveryCtx) (Receipt, error)
}

// SecretFields is implemented by a Notifier whose settings hold secret references
// ({"ref": "<uuid>"}): it maps each secret key (the DeliveryCtx.Secrets key, and the secret's
// owner field after the integration uid) to its ref.
type SecretFields interface {
	SecretRefs(settings json.RawMessage) (map[string]uuid.UUID, error)
}

// SecretSlot is one secret setting: its RFC 6901 pointer in the settings and its stable key (the
// DeliveryCtx.Secrets key; the secret's owner field is "<integration uid>.<Key>"). NoLast4: a
// written value is sealed without its last4, because its end is itself a credential (#755: a Teams
// Workflows URL ends in its signature).
type SecretSlot struct {
	Pointer, Key string
	NoLast4      bool
}

// SecretLayout is required of every SecretFields notifier (#600): the secret slots the shape of
// raw implies, whether or not a slot holds anything. It never reads a slot's content.
type SecretLayout interface {
	SecretSlots(raw json.RawMessage) ([]SecretSlot, error)
}

// SecretBinder is implemented by a notifier whose secret may be used only with part of its
// settings: email's password with the relay identity it was given for (#574). BindSecrets runs on
// a save's resolved settings (a set slot holds {"value"}, a kept one {"ref"}) against the stored
// settings of the same integration (nil: none). It writes the binding into settings, and refuses
// a kept secret whose binding no longer matches the new settings (the secret must be supplied
// again or dropped). SecretsBound reports whether stored settings still match their binding: the
// test send refuses, and the worker never uses, a secret for another identity.
type SecretBinder interface {
	BindSecrets(settings, stored map[string]any) []FieldError
	SecretsBound(settings json.RawMessage) bool
}

// TokenSource is implemented by a notifier whose sends need a credential obtained first (#602:
// the webhook's OAuth2 client credentials, ADR-0085). TokenKeys are the secret keys the token step
// opens (nil: no token step for these settings); the worker opens them as separate values from the
// send's and calls AcquireToken inside their own UseAll, before the send mark. AcquireToken's
// result is handed to Send as DeliveryCtx.Token. A failure is a credential request's: it has no
// mark and no attempt row.
type TokenSource interface {
	TokenKeys(settings json.RawMessage) []string
	AcquireToken(ctx context.Context, dc *DeliveryCtx) (tok any, err error)
}

// Ordered is implemented by a notifier whose receiver keeps the state of the latest event of an
// alert group (PagerDuty's incidents, #754; incident.io's alerts, #756; Jira's tickets, #757): latest wins. At the mark a job a newer one of its lane
// (OrderKey) supersedes is never sent, and one waits while an earlier one is in flight. Its
// notifications are never coalesced into digests. Every other kind sends each message of its lane in
// turn (#772, ADR-0086).
type Ordered interface{ Ordered() }

// IsOrdered reports whether kind's notifier is Ordered.
func IsOrdered(kind string) bool {
	nt, ok := Lookup(kind)
	if !ok {
		return false
	}
	_, ok = nt.(Ordered)
	return ok
}

// OrderKey is an order lane (#754): SHA-256 of the contact point, the integration uid and what the
// lane follows, a lineage's thread or a group key (JobOrderKey); nil when that is empty. Only the
// dispatcher's jobs get one: tests, heartbeats and meta jobs have no lane.
func OrderKey(cp uuid.UUID, uid, of string) []byte {
	if of == "" {
		return nil
	}
	h := sha256.New()
	h.Write([]byte("pulsus-dash order lane v1\x00"))
	h.Write(cp[:])
	h.Write([]byte(uid))
	h.Write([]byte{0})
	h.Write([]byte(of))
	return h.Sum(nil)
}

// JobOrderKey is the order lane of a dispatcher's job (#772): OrderKey over the lineage's thread for an
// Ordered kind, over the group key for every other, whose messages stay in order across lineages.
func JobOrderKey(kind string, cp uuid.UUID, uid, groupKey, thread string) []byte {
	if IsOrdered(kind) {
		return OrderKey(cp, uid, thread)
	}
	return OrderKey(cp, uid, groupKey)
}

// latestKinds are the registered kinds that are Ordered, never nil: their jobs do not wait at the claim.
func latestKinds() []string {
	return slices.DeleteFunc(Kinds(), func(k string) bool { return !IsOrdered(k) })
}

// IncidentKeyed is implemented by a notifier whose receiver deduplicates by a key the sender
// chooses (PagerDuty's dedup_key, #754; incident.io's deduplication_key, #756), or marks what it makes with one (Jira's label, #757). The worker sets RenderedNotification.IncidentKey to the
// lowercase hex HMAC-SHA256, under the organisation's group key, of IncidentKeyPrefix, the group
// key, the integration uid and the lineage's thread: one incident per integration and lineage,
// stable across repeats, restarts and failover.
type IncidentKeyed interface {
	IncidentKeyPrefix() string
}

// incidentInternal is the string an incident key is the HMAC of.
func incidentInternal(prefix, groupKey, uid, thread string) string {
	return prefix + "\x00" + groupKey + "\x00" + uid + "\x00" + thread
}

// ErrNotSent is what Send returns when it refused to send (#602: the access token had less than
// the wire margin left): nothing was written to the wire. The worker records the attempt
// not_sent, outside max_attempts (ADR-0085 §4).
var ErrNotSent = errors.New("notify: not sent")

// ShapeChecker is implemented by a notifier whose settings have a fixed structure: CheckShape
// reports, before any slot is discovered or walked, every member outside it (unknown or
// case-variant names, wrong types, nulls where none is allowed, missing required members, arrays
// over their cap, secret forms where no secret belongs), at its parent level (#600).
type ShapeChecker interface {
	CheckShape(raw json.RawMessage) []FieldError
}

// ContentTypeClass is the receiver's content type as a fixed class, never the header's text.
type ContentTypeClass string

// The classes.
const (
	ContentJSON  ContentTypeClass = "json"
	ContentText  ContentTypeClass = "text"
	ContentHTML  ContentTypeClass = "html"
	ContentXML   ContentTypeClass = "xml"
	ContentOther ContentTypeClass = "other"
	ContentNone  ContentTypeClass = "none"
)

// ResponseMeta is what is kept of an answer: the content type class and the bytes drained
// (at most 10 MiB).
type ResponseMeta struct {
	ContentType ContentTypeClass
	Length      int64
}

// ValidStatus reports whether code is an HTTP status a receipt may keep: 100 to 599. Any other
// three-digit code a receiver sends is a failed response without a kept status (#600).
func ValidStatus(code int) bool { return code >= 100 && code <= 599 }

// Receipt is the outcome of one send. Status is 0 when no answer arrived.
type Receipt struct {
	Status  int
	Resp    ResponseMeta
	Latency time.Duration
	Data    json.RawMessage
	// Ticket is what a Ticketed notifier's send learnt of the group's ticket (#757), with any error; nil:
	// nothing is known, and a create may be under way.
	Ticket *store.TicketDone
}

// DeliveryCtx is one delivery's context. Secrets (key → plaintext) is valid only during Send,
// inside UseAll. Body is the stored body, sent verbatim.
type DeliveryCtx struct {
	Org core.OrgID
	// Ctx is the render's context (Render only; nil is context.Background): a notifier whose body
	// takes long to build stops when it ends (#574).
	Ctx context.Context //nolint:containedctx // Render has no context parameter
	// Job is the delivery job's id (logs only); Integration is its integration_idx, the index
	// whose job key a thread's parent is (#574).
	Job         uuid.UUID
	Integration int
	IdemKey     [32]byte
	Attempt     int64
	Test        bool
	Timeout     time.Duration
	Receiver    string
	Settings    json.RawMessage
	Body        []byte
	Secrets     map[string][]byte
	// Token is a TokenSource's credential for this send (#602), set by the worker; Send only.
	Token any
	// Ticket is the group's ticket at a Ticketed receiver (#757), set by the worker; Send only.
	Ticket    *TicketSend
	Egress    *egress.Client
	PublicURL string
	Version   string
	Now       func() time.Time
}

// PushComposer is implemented by a notifier whose body carries the push output (#662): the
// worker renders it with RenderInput.PushBase (server.public_url) and At (the render time), and
// sets RenderedNotification.Push.
type PushComposer interface{ ComposesPush() }

// OrgSecret is an organisation-owned secret a notifier sends with (#662: the push kind's VAPID
// key): Key is its DeliveryCtx.Secrets key, Field its owner field on the organisation's row, and
// New makes its value on first use.
type OrgSecret struct {
	Key, Field string
	New        func() ([]byte, error)
}

// OrgSecrets is implemented by a notifier that sends with organisation-owned secrets: the worker
// creates each on first use and opens it with the integration's secrets.
type OrgSecrets interface{ OrgSecrets() []OrgSecret }

// GoneTracker is implemented by a notifier whose receiver can report its subscription gone (#662,
// push: 404 and 410). The worker records the outcome per endpoint version (the secret under
// EndpointKey and its rotated_at), and fails later notification jobs on a gone version unsent.
type GoneTracker interface {
	Gone(status int) bool
	EndpointKey() string
}

// WirePayload is implemented by a notifier whose payload on the wire is not the whole stored body
// (email stores an envelope frame before the message, #574): the attempt's payload_hash is the
// SHA-256 of Wire(body); body_hash stays the stored bytes'.
type WirePayload interface {
	Wire(body []byte) []byte
}

var (
	registryMu sync.RWMutex
	registry   = map[string]Notifier{}
)

// Register adds a notifier; a later one of the same kind replaces it.
func Register(n Notifier) {
	registryMu.Lock()
	defer registryMu.Unlock()
	registry[n.Kind()] = n
}

// Kinds returns the registered kinds, sorted.
func Kinds() []string {
	registryMu.RLock()
	defer registryMu.RUnlock()
	out := make([]string, 0, len(registry))
	for k := range registry {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// Lookup returns the notifier of kind.
func Lookup(kind string) (Notifier, bool) {
	registryMu.RLock()
	defer registryMu.RUnlock()
	n, ok := registry[kind]
	return n, ok
}
