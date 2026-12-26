package gateway

import (
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
)

// The sign-in routes (#60, T06-022): hand-written, since they set cookies and parse their bodies strictly; described
// in api/openapi.yaml and excluded from the generated server. No answer, log or error holds what was sent.

const (
	authOptionsPath  = "/auth/options"
	authPasswordPath = "/auth/password"
	authLogoutPath   = "/auth/logout"
	authChangePath   = "/auth/password/change"
	// maxAuthBody holds an e-mail and two passwords of 128 characters, escaped.
	maxAuthBody = 8 << 10

	sessionMaxAge = 14 * 24 * time.Hour
	deviceMaxAge  = 180 * 24 * time.Hour
)

type authRoutes struct{ d Deps }

func (a *authRoutes) mount(r chi.Router) {}

// available answers 503 without the service, and with on 409 while sign-in is off: until it is required nobody
// signs in, and no password can be tried.
func (a *authRoutes) available(w http.ResponseWriter, r *http.Request, on bool) bool {
	return *new(bool)
}

type (
	signInOptionsJSON struct {
		SignIn  bool     `json:"sign_in"`
		Ready   bool     `json:"ready"`
		Methods []string `json:"methods"`
	}
	signInJSON struct {
		Email       *string `json:"email"`
		Password    *string `json:"password"`
		NewPassword *string `json:"new_password"`
	}
	signOutJSON struct {
		Everywhere bool `json:"everywhere"`
	}
	changeJSON struct {
		Current *string `json:"current"`
		New     *string `json:"new"`
	}
	signedInJSON struct {
		UserID string `json:"user_id"`
	}
)

func (a *authRoutes) options(w http.ResponseWriter, r *http.Request) {}

// authBody reads a body strictly into v. The refusal names no property: a password may stand in place of one.
func authBody(w http.ResponseWriter, r *http.Request, v any, keys ...string) bool { return *new(bool) }

func (a *authRoutes) signIn(w http.ResponseWriter, r *http.Request) {}

func (a *authRoutes) change(w http.ResponseWriter, r *http.Request) {}

func (a *authRoutes) signOut(w http.ResponseWriter, r *http.Request) {}

// fail answers a refusal of the service. A wrong password and an unknown or disabled user are one answer.
func (a *authRoutes) fail(w http.ResponseWriter, r *http.Request, op string, err error) {}

func setSession(w http.ResponseWriter, s auth.SignedIn) {}

// setCookie sets a host-only cookie that no script can read; a maxAge below 0 deletes it. SameSite is Lax, not
// Strict, so that a link in an alert message opens signed in.
func setCookie(w http.ResponseWriter, name, value string, maxAge int) {}
