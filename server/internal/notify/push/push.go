// Package push is the Pulsus PWA push integration (kind "push", #662, ALR-055, T16 §4.9): one
// browser PushSubscription per integration, its endpoint and keys stored as secrets. The body is
// rendered once per job (ADR-0074) into a PDP1 envelope over #630's push output; each attempt
// encrypts it for the subscription (RFC 8291), authorises it with the organisation's VAPID key
// (RFC 8292) and posts it through the egress client (T18-021) with TTL, Urgency and the job's
// Topic (RFC 8030).
package push

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webpush"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// Kind is the integration kind.
const Kind = "push"

// Options configure the notifier: AllowHTTP accepts http endpoints (egress.allow_http);
// PublicURL is server.public_url, the VAPID subject (and, through the worker, the base of the
// push's link). Without it the settings are refused.
type Options struct {
	AllowHTTP bool
	PublicURL string
}

// Notifier is the push integration.
type Notifier struct {
	o Options
}

// New returns the notifier.
func New(o Options) *Notifier { return &Notifier{o: o} }

// Kind is "push".
func (n *Notifier) Kind() string { return Kind }

// Caps: a push is sent for resolved notifications too; each is a new message.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{Resolve: true} }

// ComposesPush marks the notifier as a notify.PushComposer: the worker renders #630's push output.
func (n *Notifier) ComposesPush() {}

// vapidKey is the DeliveryCtx.Secrets key of the organisation's VAPID key.
const vapidKey = "vapid"

// OrgSecrets is the organisation's VAPID key (notify.OrgSecrets), created on first use.
func (n *Notifier) OrgSecrets() []notify.OrgSecret {
	return []notify.OrgSecret{{Key: vapidKey, Field: VAPIDField, New: hexScalar}}
}

// Gone reports whether status says the subscription no longer exists: 404 and 410 (RFC 8030
// §6.2, §7.3). Both are already permanent failures (T16-014); the worker also records the
// endpoint version gone (notify.GoneTracker).
func (n *Notifier) Gone(status int) bool {
	return status == http.StatusNotFound || status == http.StatusGone
}

// EndpointKey is the secret key of the endpoint, whose version the gone state is kept for.
func (n *Notifier) EndpointKey() string { return keyEndpoint }

// The tag and topic derivations' prefixes.
const (
	tagPrefix   = "pulsus-push-tag\x00"
	topicPrefix = "pulsus-push-topic\x00"
)

// tagOf is the envelope's tag: the client's grouping of one alert group's pushes, from the
// organisation-keyed group id (never the HTTP Topic).
func tagOf(groupID string) string {
	h := sha256.Sum256([]byte(tagPrefix + groupID))
	return base64.RawURLEncoding.EncodeToString(h[:24])
}

// topicOf is the Topic of a job's attempts (RFC 8030 §5.4): 32 base64url characters from the
// job's idempotency key (T16-038). A push service replaces an undelivered message only with one of
// the same topic, so a retry replaces its own job's copy and distinct jobs never replace each
// other.
func topicOf(k [32]byte) string {
	h := sha256.Sum256(append([]byte(topicPrefix), k[:]...))
	return base64.RawURLEncoding.EncodeToString(h[:24])
}

// errDigest is a digest's composed render: the push carries one notification's link, so the
// composition does not fit and the digest's first member is sent alone (notify's packDigest).
var errDigest = errors.New("push: a digest is sent one member per push")

// Render builds the envelope once per job (§3.3): the body is #630's push output (finished and
// redacted, T16-019; its link last), the url the link, the tag of the group id, the lowest SEVn of
// the firing alerts (else of all), the test and resolved flags. A job without a push output fails
// with model.ErrPushLink.
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, _ redact.Policy) (notify.RenderResult, error) {
	if _, err := parse(dc.Settings); err != nil {
		return notify.RenderResult{}, err
	}
	if rn.Push == "" {
		if rn.Digest != nil {
			return notify.RenderResult{}, errDigest
		}
		return notify.RenderResult{}, model.ErrPushLink
	}
	e := Envelope{Body: rn.Push, Tag: tagOf(rn.GroupID), Sev: sevOf(rn.Alerts)}
	e.URL = rn.Push
	if i := strings.LastIndexByte(rn.Push, ' '); i >= 0 {
		e.URL = rn.Push[i+1:]
	}
	if dc.Test {
		e.Flags |= FlagTest
	}
	if rn.Status == "resolved" {
		e.Flags |= FlagResolved
	}
	b, err := e.Encode()
	if err != nil {
		return notify.RenderResult{}, err
	}
	return notify.RenderResult{Body: b, Kept: len(rn.Alerts), Fallback: rn.Fallback}, nil
}

// sevOf is the lowest n of the alerts' severity label SEV1 to SEV4 (any case) over the firing
// alerts; over all of them only when none is firing (a resolved alert never raises a firing
// push); 0 when none has one.
func sevOf(alerts []notify.Alert) uint8 {
	lowest := func(firingOnly bool) uint8 {
		var best uint8
		for _, a := range alerts {
			if firingOnly && a.Status != "firing" {
				continue
			}
			s := strings.ToUpper(a.Labels["severity"])
			if len(s) == 4 && strings.HasPrefix(s, "SEV") && s[3] >= '1' && s[3] <= '4' {
				if v := s[3] - '0'; best == 0 || v < best {
					best = v
				}
			}
		}
		return best
	}
	for _, a := range alerts {
		if a.Status == "firing" {
			return lowest(true)
		}
	}
	return lowest(false)
}

// urgencyOf is the Urgency header (RFC 8030 §5.3): a set urgency as it is; auto (or unset) by the
// first match of test → normal, resolved → low, SEV1 or SEV2 → high, SEV4 → low, else normal.
func urgencyOf(setting string, e Envelope) string {
	if setting != "" && setting != DefaultUrgency {
		return setting
	}
	switch {
	case e.Flags&FlagTest != 0:
		return "normal"
	case e.Flags&FlagResolved != 0:
		return "low"
	case e.Sev == 1 || e.Sev == 2:
		return "high"
	case e.Sev == 4:
		return "low"
	}
	return "normal"
}

// The send's errors (class internal, fixed text): unusable stored secrets or settings, a stored
// body that is not an envelope, an answer outside 100-599.
var (
	errBadSubscription = errors.New("push: the stored subscription or VAPID key is not usable")
	errBadBody         = errors.New("push: the stored body is not a push envelope")
	errBadStatus       = errors.New("push: the receiver answered a status outside 100-599")
)

// Send encrypts the stored envelope (dc.Body) for the subscription and posts it once (§3.4):
// aes128gcm, TTL, Urgency, the job's Topic and the VAPID authorisation, no redirects, nothing of
// the answer's body read. A non-2xx answer is *secrets.HTTPStatus with the parsed Retry-After.
// The decoded keys and the VAPID scalar are cleared when it returns.
func (n *Notifier) Send(ctx context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	s, err := parse(dc.Settings)
	if err != nil {
		return notify.Receipt{}, errBadSubscription
	}
	ttl, ok := ttlOf(s)
	if !ok {
		return notify.Receipt{}, errBadSubscription
	}
	endpoint, ok := dc.Secrets[keyEndpoint]
	if !ok || !form.CheckStoredURL(string(endpoint), n.o.AllowHTTP) {
		return notify.Receipt{}, form.StoredURLError(dc.Egress, string(endpoint), errBadSubscription)
	}
	if n.o.PublicURL == "" {
		return notify.Receipt{}, errBadSubscription
	}
	ua, okKey := decodeKey(string(dc.Secrets[keyP256DH]))
	auth, okAuth := decodeAuth(string(dc.Secrets[keyAuth]))
	defer clear(ua)
	defer clear(auth)
	scalar := make([]byte, hex.DecodedLen(len(dc.Secrets[vapidKey])))
	defer clear(scalar)
	_, errHex := hex.Decode(scalar, dc.Secrets[vapidKey])
	if !okKey || !okAuth || errHex != nil {
		return notify.Receipt{}, errBadSubscription
	}
	vapid, err := webpush.ParseVAPID(scalar)
	if err != nil {
		return notify.Receipt{}, errBadSubscription
	}
	env, err := DecodeEnvelope(dc.Body)
	if err != nil {
		return notify.Receipt{}, errBadBody
	}
	body, err := webpush.Encrypt(ua, auth, dc.Body, rand.Reader)
	if err != nil {
		return notify.Receipt{}, errBadSubscription
	}
	now := time.Now()
	if dc.Now != nil {
		now = dc.Now()
	}
	authz, err := vapid.Authorization(string(endpoint), n.o.PublicURL, now, rand.Reader)
	if err != nil {
		return notify.Receipt{}, errBadSubscription
	}
	h := http.Header{}
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Content-Encoding", "aes128gcm")
	h.Set("TTL", strconv.FormatInt(ttl, 10))
	h.Set("Urgency", urgencyOf(s.Urgency, env))
	h.Set("Topic", topicOf(dc.IdemKey))
	h.Set("Authorization", authz)
	h.Set("User-Agent", "pulsus-dash/"+dc.Version)
	resp, err := dc.Egress.Do(ctx, egress.Request{Org: dc.Org, Method: http.MethodPost, URL: string(endpoint), Header: h, Body: body,
		Timeout: dc.Timeout})
	if err != nil {
		return notify.Receipt{}, err
	}
	if !notify.ValidStatus(resp.Status) {
		return notify.Receipt{Latency: resp.Latency}, errBadStatus
	}
	rc := notify.Receipt{Status: resp.Status, Latency: resp.Latency,
		Resp: notify.ResponseMeta{ContentType: notify.ClassifyContentType(resp.Header.Get("Content-Type")), Length: resp.Length}}
	if resp.Status >= 200 && resp.Status <= 299 {
		return rc, nil
	}
	ra, _ := notify.ParseRetryAfter(resp.Header.Get("Retry-After"), resp.Header.Get("Date"), now)
	return rc, &secrets.HTTPStatus{Code: resp.Status, RetryAfter: ra}
}

// Update is Send: a push cannot be updated in place.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}
