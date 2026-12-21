package webhook

import (
	"encoding/json"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
)

// The settings' exact structure (#600 review r1 and r2; the checker is form.CheckShape).

var (
	str    = &form.Shape{Kind: form.KString}
	secret = &form.Shape{Kind: form.KSecret}
	// settingsShape is §3.6.
	settingsShape = &form.Shape{Kind: form.KObject, Fields: map[string]*form.Shape{
		"url": secret, "method": {Kind: form.KString, Enum: []string{"POST", "PUT"}}, "maxAlerts": {Kind: form.KNumber},
		"headers": {Kind: form.KArray, Max: maxHeaders, Elem: &form.Shape{Kind: form.KObject, Required: []string{"name"},
			Fields:   map[string]*form.Shape{"name": str, "value": str, "secretValue": secret},
			Inactive: inactiveHeader}},
		"auth": {Kind: form.KObject, Required: []string{"kind"},
			Fields: map[string]*form.Shape{"kind": {Kind: form.KString, Enum: []string{"none", "basic", "bearer", "oauth2"}}, "username": str,
				"password": secret, "token": secret,
				// OAuth2 client credentials (#602); binding is written by BindSecrets.
				"tokenUrl": str, "clientId": str, "clientSecret": secret, "scopes": {Kind: form.KArray, Max: maxScopes, Elem: str},
				"audience": str, "clientAuth": {Kind: form.KString, Enum: []string{"basic", "body"}}, "binding": str},
			Inactive: inactiveAuth},
		"signing": {Kind: form.KObject, Nullable: true, Fields: map[string]*form.Shape{"secret": secret, "header": str, "timestampHeader": str}},
		// The client certificate and key (#602); clientCertNotAfter is written by BindSecrets.
		"tls": {Kind: form.KObject, Nullable: true, Fields: map[string]*form.Shape{"caCertPem": str, "serverName": str, "clientCert": secret,
			"clientKey": secret, "clientCertNotAfter": str}},
		// The url's scheme of an OAuth2 webhook (#602), written by BindSecrets.
		"urlScheme": str,
	}}
)

// inactiveAuth: password is used by basic only, token by bearer only, clientSecret by oauth2 only;
// with oauth2, username is unused too.
func inactiveAuth(m map[string]any) []string {
	kind, _ := m["kind"].(string)
	var out []string
	if _, ok := m["password"]; ok && kind != "basic" {
		out = append(out, "password")
	}
	if _, ok := m["token"]; ok && kind != "bearer" {
		out = append(out, "token")
	}
	if _, ok := m["clientSecret"]; ok && kind != "oauth2" {
		out = append(out, "clientSecret")
	}
	if _, ok := m["username"]; ok && kind == "oauth2" {
		out = append(out, "username")
	}
	return out
}

// inactiveHeader: a header with a plain value has no secret value.
func inactiveHeader(m map[string]any) []string {
	_, value := m["value"]
	if _, secret := m["secretValue"]; value && secret {
		return []string{"secretValue"}
	}
	return nil
}

// CheckShape reports, before any secret slot is discovered, every member of raw that is not of
// the settings' exact structure (notify.ShapeChecker). It returns nil for well-formed settings.
func (n *Notifier) CheckShape(raw json.RawMessage) []notify.FieldError {
	return form.CheckShape(raw, settingsShape)
}
