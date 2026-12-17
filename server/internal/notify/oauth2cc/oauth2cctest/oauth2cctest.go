// Package oauth2cctest builds oauth2cc tokens for other packages' tests (#602).
package oauth2cctest

import (
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/oauth2cc"
)

// Token is a token of value v that expires at expiresAt, not from any cache.
func Token(v string, expiresAt time.Time) oauth2cc.Token { return oauth2cc.NewTestToken(v, expiresAt) }
