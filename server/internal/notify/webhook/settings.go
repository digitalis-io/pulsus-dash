package webhook

import (
	"github.com/google/uuid"
)

// SecretField is a secret setting: {"ref": "<uuid>"} as stored, or {"value": "…"} as written
// (#600 seals it through the secret store before storing).
type SecretField struct {
	Ref   *uuid.UUID `json:"ref,omitempty"`
	Value *string    `json:"value,omitempty"`
}

// Header is one custom header: a plain value or a secret one, exactly one of them.
type Header struct {
	Name        string       `json:"name"`
	Value       *string      `json:"value,omitempty"`
	SecretValue *SecretField `json:"secretValue,omitempty"`
}

// Auth is the request's authentication.
type Auth struct {
	Kind     string       `json:"kind"` // none | basic | bearer
	Username string       `json:"username,omitempty"`
	Password *SecretField `json:"password,omitempty"`
	Token    *SecretField `json:"token,omitempty"`
}

// Signing signs the body with HMAC-SHA256.
type Signing struct {
	Secret          SecretField `json:"secret"`
	Header          string      `json:"header,omitempty"`
	TimestampHeader string      `json:"timestampHeader,omitempty"`
}

// TLS are extra trusted CAs and the server name.
type TLS struct {
	CACertPEM  string `json:"caCertPem,omitempty"`
	ServerName string `json:"serverName,omitempty"`
}

// Settings are a webhook integration's settings (T16 §4.9, ALR-055).
type Settings struct {
	URL       SecretField `json:"url"`
	Method    string      `json:"method,omitempty"`
	MaxAlerts int         `json:"maxAlerts,omitempty"`
	Headers   []Header    `json:"headers,omitempty"`
	Auth      *Auth       `json:"auth,omitempty"`
	Signing   *Signing    `json:"signing,omitempty"`
	TLS       *TLS        `json:"tls,omitempty"`
}
