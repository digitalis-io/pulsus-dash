//go:build itest

// Package notifytest seeds contact points (with their secrets in the real secret store) and
// delivery jobs for the delivery engine's itests. It is compiled only with -tags itest.
package notifytest

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/jira"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

func ctx(t testing.TB) context.Context {
	c, cancel := context.WithTimeout(context.Background(), time.Minute)
	t.Cleanup(cancel)
	return c
}

// Hook is a test integration. URL, the secret headers, the password, the bearer token and the
// signing secret are stored in the secret store; Headers are plain. Kind "" is webhook.
type Hook struct {
	Kind          string
	URL           string
	Method        string
	MaxAlerts     int
	Headers       map[string]string
	SecretHeaders map[string]string
	BasicUser     string
	BasicPassword string
	Bearer        string
	Signing       string
	Disabled      bool
	// CACertPEM is tls.caCertPem; ClientCert and ClientKey (PEM) are the client certificate and its
	// key (#602).
	CACertPEM             string
	ClientCert, ClientKey string
	// OAuth2 makes auth.kind oauth2 (#602), bound to its token URL and CACertPEM.
	OAuth2 *OAuth2
	// Email is an email integration's settings (kind "email") without the password; SMTPPassword,
	// when set, is stored in the secret store and referenced as auth.password (#574).
	Email        map[string]any
	SMTPPassword string
	// P256DH and Auth are a push integration's subscription keys (kind "push", #662): with URL as
	// the endpoint, the three secrets endpoint, p256dh and auth (base64url as a browser gives them).
	P256DH string
	Auth   string
	// RoutingKey is a pagerduty integration's routing key (kind "pagerduty", #754), stored in the
	// secret store; PagerDuty are its other settings (region, severity, customDetails).
	RoutingKey string
	PagerDuty  map[string]any
	// Token is an incidentio integration's token (kind "incidentio", #756), stored in the secret store;
	// URL is its source's URL, a plain setting. A jira integration's token too (#757); Jira are its other
	// settings (JiraSite.Settings).
	Token string
	Jira  map[string]any
}

// OAuth2 are a webhook's OAuth2 client credentials (#602).
type OAuth2 struct {
	TokenURL, ClientID, Secret, Audience, ClientAuth string
	Scopes                                           []string
}

// ContactPoint is a test contact point with one integration (uid "hook"). Default makes it the
// organisation's default (the dispatcher's receiver, #601); NoSendResolved turns sendResolved off.
type ContactPoint struct {
	Name           string
	Retries        int
	TimeoutSeconds int
	Hook           Hook
	Default        bool
	NoSendResolved bool
	// Templates is the stored templates column as is ("" NULL), never checked (#573).
	Templates string
	// UID is the contact point's uid; "" is a random cp-<hex>.
	UID string
	// Heartbeat makes it the organisation's heartbeat contact point (#645).
	Heartbeat bool
}

func secretInput(t testing.TB, v string) secrets.Input {
	t.Helper()
	b, _ := json.Marshal(map[string]string{"value": v})
	var in secrets.Input
	if err := json.Unmarshal(b, &in); err != nil {
		t.Fatalf("secret input: %v", err)
	}
	return in
}

// SeedContactPoint writes the contact point and its secrets (ApplyAll) in one transaction of org
// and returns its id.
func SeedContactPoint(t testing.TB, db *store.Db, s *secrets.Store, org core.OrgID, cp ContactPoint) uuid.UUID {
	t.Helper()
	id := uuid.New()
	var b [4]byte
	_, _ = rand.Read(b[:])
	uid := "cp-" + hex.EncodeToString(b[:])
	if cp.UID != "" {
		uid = cp.UID
	}
	if cp.Name == "" {
		cp.Name = uid
	}
	writeContactPoint(t, db, s, org, id, uid, cp, false)
	return id
}

// UpdateContactPoint saves cp over the contact point id in one transaction of org, as one PUT
// does (#628): its secrets are set again (the refs kept), and the row is written at version + 1
// with cp's name, integration, delivery and templates.
func UpdateContactPoint(t testing.TB, db *store.Db, s *secrets.Store, org core.OrgID, id uuid.UUID, uid string, cp ContactPoint) {
	t.Helper()
	if cp.Name == "" {
		cp.Name = uid
	}
	writeContactPoint(t, db, s, org, id, uid, cp, true)
}

// writeContactPoint inserts (or with update, saves) the contact point and its secrets.
func writeContactPoint(t testing.TB, db *store.Db, s *secrets.Store, org core.OrgID, id uuid.UUID, uid string, cp ContactPoint, update bool) {
	t.Helper()
	if cp.TimeoutSeconds == 0 {
		cp.TimeoutSeconds = 10
	}
	h := cp.Hook
	if h.Kind == "" {
		h.Kind = "webhook"
	}
	inputs := map[string]secrets.Input{}
	switch h.Kind {
	case "email":
	case "pagerduty":
		inputs["hook.routing_key"] = secretInput(t, h.RoutingKey)
	case "incidentio", "jira":
		inputs["hook.token"] = secretInput(t, h.Token)
	case "push":
		inputs["hook.endpoint"] = secretInput(t, h.URL)
		inputs["hook.p256dh"] = secretInput(t, h.P256DH)
		inputs["hook.auth"] = secretInput(t, h.Auth)
	default:
		inputs["hook.url"] = secretInput(t, h.URL)
	}
	if h.SMTPPassword != "" {
		inputs["hook.auth.password"] = secretInput(t, h.SMTPPassword)
	}
	for name, v := range h.SecretHeaders {
		inputs["hook.header."+strings.ToLower(name)] = secretInput(t, v)
	}
	if h.BasicPassword != "" {
		inputs["hook.auth.password"] = secretInput(t, h.BasicPassword)
	}
	if h.Bearer != "" {
		inputs["hook.auth.token"] = secretInput(t, h.Bearer)
	}
	if h.Signing != "" {
		inputs["hook.signing.secret"] = secretInput(t, h.Signing)
	}
	if h.OAuth2 != nil {
		inputs["hook.auth.client_secret"] = secretInput(t, h.OAuth2.Secret)
	}
	if h.ClientCert != "" {
		inputs["hook.tls.cert"] = secretInput(t, h.ClientCert)
		inputs["hook.tls.key"] = secretInput(t, h.ClientKey)
	}
	err := db.Tx(ctx(t), org, func(c context.Context, tx *store.OrgTx) error {
		refs, err := s.ApplyAll(c, tx, core.LocalActor(), secrets.OwnerRow{Table: "contact_points", ID: id}, inputs)
		if err != nil {
			return fmt.Errorf("apply secrets: %w", err)
		}
		ref := func(f string) map[string]string { return map[string]string{"ref": refs["hook."+f].String()} }
		settings := map[string]any{"url": ref("url")}
		if h.Method != "" {
			settings["method"] = h.Method
		}
		if h.MaxAlerts != 0 {
			settings["maxAlerts"] = h.MaxAlerts
		}
		var headers []map[string]any
		for name, v := range h.Headers {
			headers = append(headers, map[string]any{"name": name, "value": v})
		}
		for name := range h.SecretHeaders {
			headers = append(headers, map[string]any{"name": name, "secretValue": ref("header." + strings.ToLower(name))})
		}
		if len(headers) > 0 {
			settings["headers"] = headers
		}
		switch {
		case h.BasicPassword != "":
			settings["auth"] = map[string]any{"kind": "basic", "username": h.BasicUser, "password": ref("auth.password")}
		case h.Bearer != "":
			settings["auth"] = map[string]any{"kind": "bearer", "token": ref("auth.token")}
		}
		if h.Signing != "" {
			settings["signing"] = map[string]any{"secret": ref("signing.secret")}
		}
		if o := h.OAuth2; o != nil {
			auth := map[string]any{"kind": "oauth2", "tokenUrl": o.TokenURL, "clientId": o.ClientID, "clientSecret": ref("auth.client_secret"),
				"binding": webhook.Binding(o.TokenURL, h.CACertPEM)}
			if len(o.Scopes) > 0 {
				auth["scopes"] = o.Scopes
			}
			if o.Audience != "" {
				auth["audience"] = o.Audience
			}
			if o.ClientAuth != "" {
				auth["clientAuth"] = o.ClientAuth
			}
			settings["auth"] = auth
			if u, err := url.Parse(h.URL); err == nil {
				settings["urlScheme"] = u.Scheme
			}
		}
		if h.CACertPEM != "" || h.ClientCert != "" {
			tlsM := map[string]any{}
			if h.CACertPEM != "" {
				tlsM["caCertPem"] = h.CACertPEM
			}
			if h.ClientCert != "" {
				tlsM["clientCert"], tlsM["clientKey"] = ref("tls.cert"), ref("tls.key")
				if na, err := webhook.ClientCertNotAfter(h.ClientCert); err == nil {
					tlsM["clientCertNotAfter"] = na
				}
			}
			settings["tls"] = tlsM
		}
		if h.Kind == "email" {
			settings = map[string]any{}
			for k, v := range h.Email {
				settings[k] = v
			}
			if h.SMTPPassword != "" {
				a, _ := settings["auth"].(map[string]any)
				auth := map[string]any{"password": ref("auth.password")}
				for k, v := range a {
					auth[k] = v
				}
				settings["auth"] = auth
			}
		}
		if h.Kind == "push" {
			settings = map[string]any{"subscription": map[string]any{"endpoint": ref("endpoint"),
				"keys": map[string]any{"p256dh": ref("p256dh"), "auth": ref("auth")}}}
		}
		if h.Kind == "pagerduty" {
			settings = map[string]any{"routingKey": ref("routing_key")}
			for k, v := range h.PagerDuty {
				settings[k] = v
			}
		}
		if h.Kind == "incidentio" {
			settings = map[string]any{"url": h.URL, "token": ref("token")}
		}
		if h.Kind == "jira" {
			settings = map[string]any{}
			for k, v := range h.Jira {
				settings[k] = v
			}
			settings["token"] = map[string]any{"value": h.Token}
			if bad := jira.New(jira.Options{AllowHTTP: true}).BindSecrets(settings, nil); len(bad) > 0 {
				return fmt.Errorf("bind jira: %v", bad)
			}
			settings["token"] = ref("token")
		}
		integ, _ := json.Marshal([]map[string]any{{"uid": "hook", "kind": h.Kind, "disabled": h.Disabled, "settings": settings}})
		delivery, _ := json.Marshal(map[string]any{"retries": cp.Retries, "timeoutSeconds": cp.TimeoutSeconds, "sendResolved": !cp.NoSendResolved})
		now := time.Now().UTC()
		var tpl []byte
		if cp.Templates != "" {
			tpl = []byte(cp.Templates)
		}
		row := store.ContactPointRow{ID: id, UID: uid, Name: cp.Name, Integrations: integ, Delivery: delivery,
			IsDefault: cp.Default, IsHeartbeat: cp.Heartbeat, Version: 1, CreatedAt: now, UpdatedAt: now, Templates: tpl}
		if update {
			return tx.UpdateContactPoint(c, row)
		}
		return tx.InsertContactPoint(c, row)
	})
	if err != nil {
		t.Fatalf("write contact point: %v", err)
	}
}

// ReplaceSecret writes value into the contact point's secret field (an owner field such as
// "hook.endpoint") as a save does: the row keeps its ref and gets a new rotated_at (#662).
func ReplaceSecret(t testing.TB, db *store.Db, s *secrets.Store, org core.OrgID, cp uuid.UUID, field, value string) {
	t.Helper()
	err := db.Tx(ctx(t), org, func(c context.Context, tx *store.OrgTx) error {
		_, err := s.ApplyAll(c, tx, core.LocalActor(), secrets.OwnerRow{Table: "contact_points", ID: cp},
			map[string]secrets.Input{field: secretInput(t, value)})
		return err
	})
	if err != nil {
		t.Fatalf("replace secret: %v", err)
	}
}

// Job is a test job. Zero values: kind notification, integration kind webhook, 6 attempts, 10 s
// timeout, 24 h lifetime, a random nflog key.
type Job struct {
	Notification    notify.Notification
	IntegrationKind string
	Kind            string
	MaxAttempts     int64
	TimeoutMs       int64
	Lifetime        time.Duration
	NflogKey        []byte
	// OrderKey is the job's order lane (#754, #772); nil: none.
	OrderKey []byte
	// AfterMute: the message only tells alerts after a mute (ADR-0098).
	AfterMute bool
	// ID is the job's id; zero: a new one.
	ID uuid.UUID
}

// Enqueue enqueues j for the contact point's integration 0 and returns the job id and its key.
func Enqueue(t testing.TB, db *store.Db, org core.OrgID, cp uuid.UUID, j Job) (uuid.UUID, [32]byte) {
	t.Helper()
	if j.Kind == "" {
		j.Kind = "notification"
	}
	if j.IntegrationKind == "" {
		j.IntegrationKind = "webhook"
	}
	if j.MaxAttempts == 0 {
		j.MaxAttempts = 6
	}
	if j.TimeoutMs == 0 {
		j.TimeoutMs = 10000
	}
	if j.Lifetime == 0 {
		j.Lifetime = 24 * time.Hour
	}
	if j.NflogKey == nil {
		j.NflogKey = make([]byte, 16)
		_, _ = rand.Read(j.NflogKey)
	}
	payload, err := json.Marshal(j.Notification)
	if err != nil {
		t.Fatal(err)
	}
	id := j.ID
	if id == uuid.Nil {
		id = uuid.New()
	}
	key := notify.JobKey(j.NflogKey, 0)
	err = db.Tx(ctx(t), org, func(c context.Context, tx *store.OrgTx) error {
		n, err := tx.EnqueueDeliveryJobs(c, []store.NewDeliveryJob{{ID: id, IdemKey: key, ContactPointID: cp, IntegrationUID: "hook",
			IntegrationIdx: 0, IntegrationKind: j.IntegrationKind, Kind: j.Kind, MaxAttempts: j.MaxAttempts, TimeoutMs: j.TimeoutMs, Lifetime: j.Lifetime, Fencing: 1, Payload: payload, OrderKey: j.OrderKey, AfterMute: j.AfterMute}})
		if err == nil && n != 1 {
			err = fmt.Errorf("enqueued %d jobs, want 1", n)
		}
		return err
	})
	if err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	return id, key
}

// Fixture is a firing notification with n alerts.
func Fixture(n int) notify.Notification {
	start := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	out := notify.Notification{V: 1, GroupKey: `{}:{alertname="HighLatency"}`, Status: "firing", RouteID: "root", Reason: "first",
		RoutePath: []string{"root"}, GroupLabels: map[string]string{"alertname": "HighLatency"},
		CommonLabels: map[string]string{"alertname": "HighLatency"}, CommonAnnotations: map[string]string{}}
	for i := range n {
		out.Alerts = append(out.Alerts, notify.Alert{Status: "firing", Labels: map[string]string{"alertname": "HighLatency", "instance": fmt.Sprintf("i-%d", i)},
			Annotations: map[string]string{"summary": "p99 latency above 500 ms"}, StartsAt: start.Add(time.Duration(i) * time.Minute),
			GeneratorURL: "https://dash.example.test/alerting/rules/high-latency", Fingerprint: fmt.Sprintf("%016x", i+1), RuleID: uuid.New()})
	}
	return out
}

// Post is one request a Receiver got.
type Post struct {
	At     time.Time
	Path   string
	Header http.Header
	Body   []byte
}

// Receiver is an httptest webhook receiver that answers 200 and records every request, never
// deduplicating by Idempotency-Key: a duplicate send shows as a second Post.
type Receiver struct {
	*httptest.Server
	mu    sync.Mutex
	posts []Post
}

// NewReceiver starts a receiver, closed at the test's end.
func NewReceiver(t testing.TB) *Receiver {
	t.Helper()
	rc := &Receiver{}
	rc.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		rc.mu.Lock()
		rc.posts = append(rc.posts, Post{At: time.Now(), Path: r.URL.Path, Header: r.Header.Clone(), Body: b})
		rc.mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(rc.Close)
	return rc
}

// Posts returns every request so far, in arrival order.
func (rc *Receiver) Posts() []Post {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return append([]Post(nil), rc.posts...)
}

// Count is the number of requests so far.
func (rc *Receiver) Count() int {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return len(rc.posts)
}

// Wait waits up to within for at least n requests and returns them.
func (rc *Receiver) Wait(t testing.TB, n int, within time.Duration) []Post {
	t.Helper()
	deadline := time.Now().Add(within)
	for rc.Count() < n {
		if time.Now().After(deadline) {
			t.Fatalf("receiver: %d requests after %v, want %d", rc.Count(), within, n)
		}
		time.Sleep(20 * time.Millisecond)
	}
	return rc.Posts()
}
