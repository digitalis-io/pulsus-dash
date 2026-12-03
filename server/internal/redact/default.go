package redact

import (
	"context"
	"regexp"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// emailPattern matches an e-mail address anywhere in a value.
var emailPattern = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)

// secretKeys are the (lower-cased) label and annotation names whose whole value is masked.
var secretKeys = map[string]bool{"password": true, "passwd": true, "secret": true, "token": true, "api_key": true,
	"apikey": true, "authorization": true, "cookie": true, "session": true, "private_key": true, "ssn": true,
	"credit_card": true, "card_number": true}

// The masks.
const (
	MaskValue = "[redacted]"
	MaskEmail = "[redacted-email]"
)

type defaultPolicy struct{}

// Apply masks the whole value of a secret-named key, and every e-mail address in any other value.
func (defaultPolicy) Apply(key, value string) (string, error) {
	if secretKeys[strings.ToLower(key)] {
		return MaskValue, nil
	}
	return emailPattern.ReplaceAllLiteralString(value, MaskEmail), nil
}

// Default is the built-in policy (T16-019, T18-024): e-mail addresses become [redacted-email];
// the value of a key named password, passwd, secret, token, api_key, apikey, authorization,
// cookie, session, private_key, ssn, credit_card or card_number (any case) becomes [redacted].
// It never fails.
func Default() Policy { return defaultPolicy{} }

type defaultLoader struct{}

func (defaultLoader) PolicyFor(context.Context, core.OrgID) (Policy, error) { return Default(), nil }

// DefaultLoader returns Default() for every organisation. The tenant-configurable policy (#604)
// replaces it.
func DefaultLoader() Loader { return defaultLoader{} }
