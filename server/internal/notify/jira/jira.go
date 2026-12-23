// Package jira is the Jira ticket integration (kind "jira", T16 §4.9, ALR-055, #757): one ticket per alert
// group in Jira Cloud or Data Center, Jira Service Management included, one way. The first message makes the
// ticket, a new alert is a comment, and the end moves it to its resolved status (package ticket, ADR-0088).
// The stored body holds the whole create request; the API token, a secret, is only ever a header.
package jira

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
)

// Kind is the integration kind.
const Kind = "jira"

// Options configure the notifier: AllowHTTP accepts http URLs (egress.allow_http).
type Options struct{ AllowHTTP bool }

// Notifier is the Jira integration.
type Notifier struct{ o Options }

// New returns the notifier.
func New(o Options) *Notifier { return &Notifier{o: o} }

// Kind is "jira".
func (n *Notifier) Kind() string { return Kind }

// Ordered: a ticket keeps the group's latest state, so a newer notification of the lane supersedes an older
// unsent one (notify.Ordered, #754).
func (n *Notifier) Ordered() {}

// IncidentKeyPrefix makes the ticket one per integration and lineage (notify.IncidentKeyed, #754).
func (n *Notifier) IncidentKeyPrefix() string { return Kind }

// Caps: a resolved notification closes the ticket. One-way: nothing comes back.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{Resolve: true} }

const (
	keyToken   = "token"
	pointToken = "/token"

	deploymentCloud      = "cloud"
	deploymentDataCenter = "datacenter"
	priorityAuto         = "auto"
	priorityNone         = "none"

	maxToken  = 1024
	maxEmail  = 254
	maxName   = 255
	maxExtras = 20
	maxValue  = 1024
)

// Field is one more field of the create request: its id in Jira, and its value, sent as JSON when it parses as
// JSON and as text otherwise.
type Field struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// Settings are a Jira integration's settings. Binding is written by BindSecrets, never taken from a request.
type Settings struct {
	Deployment     string           `json:"deployment"`
	URL            string           `json:"url"`
	Email          string           `json:"email"`
	Token          form.SecretField `json:"token"`
	Project        string           `json:"project"`
	IssueType      string           `json:"issueType"`
	ResolvedStatus string           `json:"resolvedStatus"`
	Priority       string           `json:"priority"`
	ExtraFields    []Field          `json:"extraFields"`
	Binding        string           `json:"binding"`
}

// settingsShape is the exact structure (a missing member is Validate's).
var settingsShape = &form.Shape{Kind: form.KObject, Fields: map[string]*form.Shape{
	"deployment": {Kind: form.KString, Enum: []string{deploymentCloud, deploymentDataCenter}}, "url": {Kind: form.KString}, "email": {Kind: form.KString},
	"token": {Kind: form.KSecret}, "project": {Kind: form.KString}, "issueType": {Kind: form.KString}, "resolvedStatus": {Kind: form.KString},
	"priority": {Kind: form.KString, Enum: []string{priorityAuto, priorityNone}}, "binding": {Kind: form.KString},
	"extraFields": {Kind: form.KArray, Max: maxExtras, Elem: &form.Shape{Kind: form.KObject, Required: []string{"key", "value"},
		Fields: map[string]*form.Shape{"key": {Kind: form.KString}, "value": {Kind: form.KString}}}}}}

var (
	projectKey = regexp.MustCompile(`\A[A-Z][A-Z0-9_]{1,254}\z`)
	fieldID    = regexp.MustCompile(`\A(?:customfield_[0-9]{1,10}|[A-Za-z]{1,64})\z`)
)

// ownFields are the fields that the integration fills itself.
var ownFields = map[string]bool{"project": true, "issuetype": true, "summary": true, "description": true, "labels": true}

// parse decodes settings strictly, with the defaults filled in.
func parse(raw json.RawMessage) (*Settings, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var s Settings
	if err := dec.Decode(&s); err != nil {
		return nil, err
	}
	if s.Deployment == "" {
		s.Deployment = deploymentCloud
	}
	if s.Priority == "" {
		s.Priority = priorityAuto
	}
	return &s, nil
}

// CheckShape reports members outside the settings' structure (notify.ShapeChecker).
func (n *Notifier) CheckShape(raw json.RawMessage) []notify.FieldError {
	return form.CheckShape(raw, settingsShape)
}

// validToken reports whether s can be sent in a header: 1 to 1,024 visible ASCII characters.
func validToken(s string) bool {
	return s != "" && len(s) <= maxToken && !strings.ContainsFunc(s, func(r rune) bool { return r < 0x21 || r > 0x7E })
}

// validEmail reports whether s can be the user of Basic authentication: one @ between two parts, no colon.
func validEmail(s string) bool {
	user, host, ok := strings.Cut(s, "@")
	return ok && user != "" && host != "" && len(s) <= maxEmail && !strings.Contains(host, "@") && !strings.Contains(s, ":") && !strings.ContainsFunc(s, unicode.IsControl)
}

func validName(s string) bool {
	return strings.TrimSpace(s) != "" && utf8.RuneCountInString(s) <= maxName && !strings.ContainsFunc(s, unicode.IsControl)
}

// Validate checks the settings (ALR-062, #757 §3.4).
func (n *Notifier) Validate(raw json.RawMessage) error {
	if shape := n.CheckShape(raw); len(shape) > 0 {
		return &notify.ConfigError{Fields: shape}
	}
	s, err := parse(raw)
	if err != nil {
		return &notify.ConfigError{Fields: []notify.FieldError{{Pointer: "", MessageKey: "contact.settings.invalid"}}}
	}
	v := &form.Validator{}
	if !form.CheckURL(s.URL, n.o.AllowHTTP) || strings.ContainsAny(s.URL, "?#") {
		v.Add("/url")
	}
	if cloud := s.Deployment == deploymentCloud; cloud && !validEmail(s.Email) || !cloud && s.Email != "" {
		v.Add("/email")
	}
	v.Secret(pointToken, &s.Token, true, validToken)
	if !projectKey.MatchString(s.Project) {
		v.Add("/project")
	}
	if !validName(s.IssueType) {
		v.Add("/issueType")
	}
	if !validName(s.ResolvedStatus) {
		v.Add("/resolvedStatus")
	}
	seen := map[string]bool{}
	for i, f := range s.ExtraFields {
		at := "/extraFields/" + strconv.Itoa(i)
		if !fieldID.MatchString(f.Key) || ownFields[f.Key] || seen[f.Key] || f.Key == "priority" && s.Priority != priorityNone {
			v.Add(at + "/key")
		}
		seen[f.Key] = true
		if f.Value == "" || len(f.Value) > maxValue {
			v.Add(at + "/value")
		}
	}
	return v.Err()
}

// base is a site's URL as the requests, the binding and the ticket's place use it: the scheme and host in lower
// case, without a final slash. "" when it does not parse.
func base(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host) + strings.TrimRight(u.EscapedPath(), "/")
}

// TicketPlace is the site that the ticket ids belong to (notify.Ticketed).
func (n *Notifier) TicketPlace(raw json.RawMessage) string {
	s, err := parse(raw)
	if err != nil {
		return ""
	}
	return base(s.URL)
}

// binding is what a token is used with (T18-030): "v1:" + hex(SHA-256 of the site, the deployment and the
// email, each after its length).
func binding(site, deployment, email string) string {
	if deployment == "" {
		deployment = deploymentCloud
	}
	h := sha256.New()
	for _, p := range []string{base(site), deployment, email} {
		var n [8]byte
		binary.BigEndian.PutUint64(n[:], uint64(len(p)))
		h.Write(n[:])
		h.Write([]byte(p))
	}
	return "v1:" + hex.EncodeToString(h.Sum(nil))
}

// BindSecrets binds the token to its site and account (notify.SecretBinder): one written now records the
// binding; a kept one must have been bound to the same, else contact.secret.rebind_required at /token. A
// client's own binding is never kept.
func (n *Notifier) BindSecrets(settings, stored map[string]any) []notify.FieldError {
	delete(settings, "binding")
	text := func(k string) string { v, _ := settings[k].(string); return v }
	id := binding(text("url"), text("deployment"), text("email"))
	token, _ := settings["token"].(map[string]any)
	if _, kept := token["ref"]; kept {
		if was, _ := stored["binding"].(string); was != id {
			return []notify.FieldError{{Pointer: pointToken, MessageKey: "contact.secret.rebind_required"}}
		}
	} else if _, set := token["value"]; !set {
		return nil
	}
	settings["binding"] = id
	return nil
}

func bound(s *Settings) bool { return s.Binding == binding(s.URL, s.Deployment, s.Email) }

// SecretsBound reports whether stored settings' token is still bound to their site and account.
func (n *Notifier) SecretsBound(raw json.RawMessage) bool {
	s, err := parse(raw)
	return err == nil && bound(s)
}

// errNotObject is SecretSlots' error for settings that are not a JSON object.
var errNotObject = errors.New("jira: the settings are not a JSON object")

// SecretSlots lists the secret slots: the token, always (notify.SecretLayout).
func (n *Notifier) SecretSlots(raw json.RawMessage) ([]notify.SecretSlot, error) {
	var s map[string]json.RawMessage
	if err := json.Unmarshal(raw, &s); err != nil || s == nil {
		return nil, errNotObject
	}
	return []notify.SecretSlot{{Pointer: pointToken, Key: keyToken}}, nil
}

var errNotStored = errors.New("jira: the token is not a stored reference")

// SecretRefs maps the token key to its stored ref.
func (n *Notifier) SecretRefs(raw json.RawMessage) (map[string]uuid.UUID, error) {
	s, err := parse(raw)
	if err != nil {
		return nil, err
	}
	if s.Token.Ref == nil {
		return nil, errNotStored
	}
	return map[string]uuid.UUID{keyToken: *s.Token.Ref}, nil
}

// HostOf is the destination host (#633, notify.HostOf), from the settings alone.
func (n *Notifier) HostOf(raw json.RawMessage, _ map[string][]byte) string {
	s, err := parse(raw)
	if err != nil {
		return ""
	}
	return notify.URLHost(s.URL)
}
