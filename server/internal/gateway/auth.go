package gateway

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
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

func (a *authRoutes) mount(r chi.Router) {
	r.Get(authOptionsPath, a.options)
	r.Post(authPasswordPath, a.signIn)
	r.Post(authLogoutPath, a.signOut)
	r.Post(authChangePath, a.change)
}

// available answers 503 without the service, and with on 409 while sign-in is off: until it is required nobody
// signs in, and no password can be tried.
func (a *authRoutes) available(w http.ResponseWriter, r *http.Request, on bool) bool {
	if a.d.Auth == nil || a.d.Org.IsZero() {
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return false
	}
	if on && !a.d.Auth.On() {
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: "sign-in is off", Hint: hint("reason", "sign_in.off")})
		return false
	}
	return true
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

func (a *authRoutes) options(w http.ResponseWriter, r *http.Request) {
	if !a.available(w, r, false) {
		return
	}
	ready, err := a.d.Auth.Ready(r.Context())
	if err != nil {
		a.fail(w, r, "options", err)
		return
	}
	writeJSON(w, http.StatusOK, signInOptionsJSON{SignIn: a.d.Auth.On(), Ready: ready, Methods: []string{"password"}})
}

// authBody reads a body strictly into v. The refusal names no property: a password may stand in place of one.
func authBody(w http.ResponseWriter, r *http.Request, v any, keys ...string) bool {
	body, ok := readLimited(w, r, maxAuthBody)
	if !ok {
		return false
	}
	shape := &redact.Shape{Keys: map[string]*redact.Shape{}}
	for _, k := range keys {
		shape.Keys[k] = nil
	}
	if !bytes.HasPrefix(bytes.TrimSpace(body), []byte("{")) { // null would pass for an empty object
		writeReqError(w, fieldError("", "auth.schema.invalid", msgInvalidRequest))
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err == nil && redact.ExactKeys(body, shape) == nil {
		if _, err := dec.Token(); errors.Is(err, io.EOF) {
			return true
		}
	}
	writeReqError(w, fieldError("", "auth.schema.invalid", msgInvalidRequest))
	return false
}

func (a *authRoutes) signIn(w http.ResponseWriter, r *http.Request) {
	if !a.available(w, r, true) {
		return
	}
	var b signInJSON
	if !authBody(w, r, &b, "email", "password", "new_password") {
		return
	}
	if b.Email == nil || b.Password == nil {
		writeReqError(w, fieldError("", "auth.schema.invalid", msgInvalidRequest))
		return
	}
	in := auth.SignIn{Email: *b.Email, Password: *b.Password, Address: a.d.Auth.Proxies().Client(r), Device: deviceOf(r),
		Session: cookieToken(r, sessionCookie), RequestID: rcFrom(r.Context()).RequestID}
	if b.NewPassword != nil {
		in.New = *b.NewPassword
	}
	out, err := a.d.Auth.SignIn(r.Context(), in)
	if err != nil {
		a.fail(w, r, "sign-in", err)
		return
	}
	setSession(w, out)
	writeJSON(w, http.StatusOK, signedInJSON{UserID: out.User.String()})
}

func (a *authRoutes) change(w http.ResponseWriter, r *http.Request) {
	if !a.available(w, r, true) {
		return
	}
	c, _ := callerFrom(r.Context())
	if c.session == nil { // turned on since the middleware asked
		writeReqError(w, errSignedOut)
		return
	}
	var b changeJSON
	if !authBody(w, r, &b, "current", "new") {
		return
	}
	if b.Current == nil || b.New == nil {
		writeReqError(w, fieldError("", "auth.schema.invalid", msgInvalidRequest))
		return
	}
	out, err := a.d.Auth.ChangePassword(r.Context(), auth.Change{Session: c.session, Current: *b.Current, New: *b.New,
		Address: a.d.Auth.Proxies().Client(r), Device: deviceOf(r), RequestID: rcFrom(r.Context()).RequestID})
	if err != nil {
		a.fail(w, r, "password change", err)
		return
	}
	setSession(w, out)
	w.WriteHeader(http.StatusNoContent)
}

func (a *authRoutes) signOut(w http.ResponseWriter, r *http.Request) {
	if !a.available(w, r, false) {
		return
	}
	var b signOutJSON
	if r.ContentLength != 0 && !authBody(w, r, &b, "everywhere") {
		return
	}
	t := cookieToken(r, sessionCookie)
	// A page of one person must not sign out another who has signed in in the same browser since.
	if page := r.Header.Get(userHeader); page != "" {
		s, err := a.d.Auth.Session(r.Context(), t)
		if err != nil && !errors.Is(err, auth.ErrNoSession) {
			a.fail(w, r, "sign-out", err)
			return
		}
		if s != nil && !strings.EqualFold(s.User.String(), page) {
			writeReqError(w, errUserChanged)
			return
		}
	}
	if err := a.d.Auth.SignOut(r.Context(), t, b.Everywhere, rcFrom(r.Context()).Actor.Address, rcFrom(r.Context()).RequestID); err != nil {
		a.fail(w, r, "sign-out", err) // the cookie stays, so that it can be tried again
		return
	}
	setCookie(w, sessionCookie, "", -1)
	w.WriteHeader(http.StatusNoContent)
}

// fail answers a refusal of the service. A wrong password and an unknown or disabled user are one answer.
func (a *authRoutes) fail(w http.ResponseWriter, r *http.Request, op string, err error) {
	var throttled *auth.ThrottledError
	var weak *auth.WeakError
	refuse := func(status int, code api.ErrorCode, message, reason string, wait time.Duration) {
		e := &reqError{status: status, body: api.ErrorBody{Code: code, Message: message, Hint: hint("reason", reason)}}
		if wait > 0 {
			e.retryAfter = strconv.FormatInt(int64((wait+time.Second-1)/time.Second), 10)
		}
		writeReqError(w, e)
	}
	switch {
	case errors.Is(err, auth.ErrSignIn):
		refuse(http.StatusUnauthorized, api.Unauthenticated, "e-mail or password is wrong", "sign_in.failed", 0)
	case errors.Is(err, auth.ErrNoSession):
		writeReqError(w, errSignedOut)
	case errors.Is(err, auth.ErrChangeRequired):
		refuse(http.StatusForbidden, api.Forbidden, "choose a password of your own", "password.change_required", 0)
	case errors.Is(err, auth.ErrWrongPassword):
		writeReqError(w, fieldError("/current", "password.wrong", "the current password is wrong"))
	case errors.As(err, &weak):
		e := fieldError("/new_password", "password.weak."+weak.Rule, weak.Text())
		if op == "password change" {
			e = fieldError("/new", "password.weak."+weak.Rule, weak.Text())
		}
		e.body.Hint = hint("reason", "password.weak")
		writeReqError(w, e)
	case errors.As(err, &throttled):
		refuse(http.StatusTooManyRequests, api.Unavailable, "too many attempts", "sign_in.throttled", throttled.RetryAfter)
	case errors.Is(err, auth.ErrBusy):
		refuse(http.StatusServiceUnavailable, api.Unavailable, "too many people are signing in", "sign_in.busy", auth.RetryBusy)
	case errors.Is(err, auth.ErrNoProxies):
		a.d.Logger.ErrorContext(r.Context(), "sign-in refused: server.trusted_proxies is not set on this node")
		refuse(http.StatusServiceUnavailable, api.Unavailable, "sign-in isn't set up on this server: server.trusted_proxies is not set", "sign_in.trusted_proxies", 0)
	default:
		if r.Context().Err() == nil {
			a.d.Logger.ErrorContext(r.Context(), "auth", "op", op, "error", err.Error(), "request_id", rcFrom(r.Context()).RequestID)
		}
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	}
}

func setSession(w http.ResponseWriter, s auth.SignedIn) {
	setCookie(w, sessionCookie, s.Session, int(sessionMaxAge/time.Second))
	if s.Device != "" {
		setCookie(w, deviceCookie, s.Device, int(deviceMaxAge/time.Second))
	}
}

// setCookie sets a host-only cookie that no script can read; a maxAge below 0 deletes it. SameSite is Lax, not
// Strict, so that a link in an alert message opens signed in.
func setCookie(w http.ResponseWriter, name, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: "/", MaxAge: maxAge, Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
}
