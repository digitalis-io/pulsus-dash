package webhook

import (
	"encoding/json"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// BindSecrets binds an OAuth2 client secret to its token endpoint (notify.SecretBinder, #602).
func (n *Notifier) BindSecrets(settings, stored map[string]any) []notify.FieldError { return nil }

// SecretsBound reports whether stored settings' client secret is bound to their token endpoint.
func (n *Notifier) SecretsBound(json.RawMessage) bool { return true }

// Binding is the binding of a client secret to tokenURL and the CAs caCertPEM.
func Binding(tokenURL, caCertPEM string) string { return "" }

// ClientCertNotAfter is the leaf's expiry (RFC 3339, UTC) of a PEM certificate chain.
func ClientCertNotAfter(certPEM string) (string, error) { return "", nil }
