package gateway

import (
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// Service accounts and access tokens over the API (#60 §7, ADR-0093): hand-written like the users' routes, whose rules they share. No token gets here
// (x-token none), and nobody while sign-in is off. The text of a token is in the one answer that makes it, and nowhere else.
const (
	accountsRoute = "/api/dash/v1/service-accounts"
	tokensRoute   = "/api/dash/v1/tokens"    // #nosec G101 -- a path
	myTokensRoute = "/api/dash/v1/me/tokens" // #nosec G101 -- a path
)

type tokenRoutes struct{ userRoutes }

func (a *tokenRoutes) mount(r chi.Router) {
	r.Get(accountsRoute, a.accounts)
	r.Post(accountsRoute, a.addAccount)
	r.Get(accountsRoute+"/{id}", a.account)
	r.Patch(accountsRoute+"/{id}", a.editAccount)
	r.Post(accountsRoute+"/{id}/tokens", a.addToken)
	r.Get(tokensRoute, a.all)
	r.Delete(tokensRoute+"/{id}", a.revoke)
	r.Get(myTokensRoute, a.mine)
	r.Post(myTokensRoute, a.addMine)
	r.Delete(myTokensRoute+"/{id}", a.revokeMine)
}

type (
	accountJSON struct {
		ID        string    `json:"id"`
		Name      string    `json:"name"`
		Role      string    `json:"role"`
		Active    bool      `json:"active"`
		CreatedAt time.Time `json:"createdAt"`
		ETag      string    `json:"etag"`
	}
	accountListJSON struct {
		Items []accountJSON `json:"items"`
	}
	accountConflictJSON struct {
		Error   api.ErrorBody `json:"error"`
		Current accountJSON   `json:"current"`
	}
	newAccountJSON struct {
		Name *string `json:"name"`
		Role *string `json:"role"`
	}
	accountEditJSON struct {
		Name   *string `json:"name"`
		Role   *string `json:"role"`
		Active *bool   `json:"active"`
		ownPasswordJSON
	}
	// actorJSON is an owner or a maker; a command has no id.
	actorJSON struct {
		Kind string `json:"kind"`
		ID   string `json:"id,omitempty"`
		Name string `json:"name"`
	}
	tokenJSON struct {
		ID            string     `json:"id"`
		Name          string     `json:"name"`
		Owner         actorJSON  `json:"owner"`
		Role          string     `json:"role"`
		EffectiveRole string     `json:"effectiveRole,omitempty"`
		Last4         string     `json:"last4"`
		CreatedAt     time.Time  `json:"createdAt"`
		CreatedBy     actorJSON  `json:"createdBy"`
		ExpiresAt     time.Time  `json:"expiresAt"`
		LastUsedAt    *time.Time `json:"lastUsedAt,omitempty"`
		LastUsedIP    string     `json:"lastUsedIp,omitempty"`
		RevokedAt     *time.Time `json:"revokedAt,omitempty"`
		State         string     `json:"state"`
	}
	tokenListJSON struct {
		Items       []tokenJSON `json:"items"`
		DefaultDays int         `json:"defaultDays"`
		MaxDays     int         `json:"maxDays"`
	}
	newTokenJSON struct {
		Name          *string `json:"name"`
		Role          *string `json:"role"`
		ExpiresInDays *int    `json:"expiresInDays"`
		ownPasswordJSON
	}
	madeTokenJSON struct {
		Token  tokenJSON `json:"token"`
		Secret string    `json:"secret"`
	}
)

func toAccountJSON(a core.ServiceAccount) accountJSON {
	return accountJSON{ID: a.ID.String(), Name: a.Name, Role: a.Role, Active: a.Active, CreatedAt: a.CreatedAt.UTC(), ETag: strconv.FormatInt(a.Etag, 10)}
}

func toActorJSON(a core.Actor) actorJSON {
	out := actorJSON{Kind: string(a.Kind), Name: a.DisplayName()}
	if a.ID != uuid.Nil {
		out.ID = a.ID.String()
	}
	return out
}

func toTokenJSON(v core.TokenView) tokenJSON {
	out := tokenJSON{ID: v.ID.String(), Name: v.Name, Owner: toActorJSON(v.Owner), Role: v.Role, EffectiveRole: v.EffectiveRole, Last4: v.Last4, CreatedAt: v.CreatedAt.UTC(),
		CreatedBy: toActorJSON(v.CreatedBy), ExpiresAt: v.ExpiresAt.UTC(), LastUsedAt: utcTime(v.LastUsedAt), RevokedAt: utcTime(v.RevokedAt), State: string(v.State)}
	if v.LastUsedIP.IsValid() {
		out.LastUsedIP = v.LastUsedIP.String()
	}
	return out
}

func toTokensJSON(vs []core.TokenView) []tokenJSON {
	out := make([]tokenJSON, 0, len(vs))
	for _, v := range vs {
		out = append(out, toTokenJSON(v))
	}
	return out
}

func writeAccount(w http.ResponseWriter, status int, a core.ServiceAccount) {
	w.Header().Set("ETag", `"`+strconv.FormatInt(a.Etag, 10)+`"`)
	writeJSON(w, status, toAccountJSON(a))
}

func writeTokens(w http.ResponseWriter, vs []core.TokenView) {
	writeJSON(w, http.StatusOK, tokenListJSON{Items: toTokensJSON(vs), DefaultDays: core.TokenDefaultDays, MaxDays: core.TokenMaxDays})
}

// id is the one that the path names, or a 404 with missing.
func (a *tokenRoutes) id(w http.ResponseWriter, r *http.Request, missing error) (uuid.UUID, bool) {
	p := chi.URLParam(r, "id")
	id, err := uuid.Parse(p)
	if err != nil || id.String() != p {
		a.fail(w, r, "id", missing)
		return uuid.UUID{}, false
	}
	return id, true
}

// onlyQuery reads the query, or answers 400 for a parameter that isn't among names or comes twice: a program that mistypes one mustn't take the
// whole list for what it looked for.
func onlyQuery(w http.ResponseWriter, r *http.Request, names ...string) (url.Values, bool) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	for k, vs := range q {
		if len(vs) > 1 || !slices.Contains(names, k) {
			err = errors.New("unknown or twice")
		}
	}
	if err != nil {
		WriteError(w, http.StatusBadRequest, api.Invalid, "a query parameter is unknown, malformed or there twice")
		return nil, false
	}
	return q, true
}

// accounts lists them all, or with ?name= the one that the name means, if there is one.
func (a *tokenRoutes) accounts(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	q, ok := onlyQuery(w, r, "name")
	if !ok {
		return
	}
	var err error
	var as []core.ServiceAccount
	if q.Has("name") {
		var one core.ServiceAccount
		if one, err = a.d.Auth.ServiceAccountByName(r.Context(), by, q.Get("name")); err == nil {
			as = append(as, one)
		} else if errors.Is(err, core.ErrServiceAccountNotFound) {
			err = nil
		}
	} else {
		as, err = a.d.Auth.ServiceAccounts(r.Context(), by)
	}
	if err != nil {
		a.fail(w, r, "list service accounts", err)
		return
	}
	out := accountListJSON{Items: make([]accountJSON, 0, len(as))}
	for _, x := range as {
		out.Items = append(out.Items, toAccountJSON(x))
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *tokenRoutes) account(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	id, ok := a.id(w, r, core.ErrServiceAccountNotFound)
	if !ok {
		return
	}
	x, err := a.d.Auth.ServiceAccount(r.Context(), by, id)
	if err != nil {
		a.fail(w, r, "service account", err)
		return
	}
	writeAccount(w, http.StatusOK, x)
}

func (a *tokenRoutes) addAccount(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	var b newAccountJSON
	if !authBody(w, r, &b, "name", "role") {
		return
	}
	if b.Name == nil || b.Role == nil {
		writeReqError(w, fieldError("", "auth.schema.invalid", msgInvalidRequest))
		return
	}
	x, err := a.d.Auth.AddServiceAccount(r.Context(), by, *b.Name, *b.Role, rcFrom(r.Context()).RequestID)
	if err != nil {
		a.fail(w, r, "add service account", err)
		return
	}
	w.Header().Set("Location", accountsRoute+"/"+x.ID.String())
	writeAccount(w, http.StatusCreated, x)
}

func (a *tokenRoutes) editAccount(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	id, ok := a.id(w, r, core.ErrServiceAccountNotFound)
	if !ok {
		return
	}
	etag, ok := contactIfMatch(w, r)
	if !ok {
		return
	}
	var b accountEditJSON
	if !authBody(w, r, &b, "name", "role", "active", "password") {
		return
	}
	x, err := a.d.Auth.EditServiceAccount(r.Context(), by, a.own(r, b.ownPasswordJSON), id, &etag, auth.AccountEdit{Name: b.Name, Role: b.Role, Active: b.Active}, rcFrom(r.Context()).RequestID)
	if err != nil {
		a.fail(w, r, "change service account", err)
		return
	}
	writeAccount(w, http.StatusOK, x)
}

// newToken reads what a new token is to be. Without a number of days it is the default.
func (a *tokenRoutes) newToken(w http.ResponseWriter, r *http.Request) (auth.NewToken, *auth.OwnPassword, bool) {
	var b newTokenJSON
	if !authBody(w, r, &b, "name", "role", "expiresInDays", "password") {
		return auth.NewToken{}, nil, false
	}
	if b.Name == nil || b.Role == nil {
		writeReqError(w, fieldError("", "auth.schema.invalid", msgInvalidRequest))
		return auth.NewToken{}, nil, false
	}
	n := auth.NewToken{Name: *b.Name, Role: *b.Role, Days: core.TokenDefaultDays}
	if b.ExpiresInDays != nil {
		n.Days = *b.ExpiresInDays
	}
	return n, a.own(r, b.ownPasswordJSON), true
}

// made answers with a token's text, this once. There is no ETag, which would be made of it.
func (a *tokenRoutes) made(w http.ResponseWriter, r *http.Request, text string, v core.TokenView, err error) {
	if err != nil {
		a.failToken(w, r, "make token", err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusCreated, madeTokenJSON{Token: toTokenJSON(v), Secret: text})
}

func (a *tokenRoutes) addToken(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	id, ok := a.id(w, r, core.ErrServiceAccountNotFound)
	if !ok {
		return
	}
	n, own, ok := a.newToken(w, r)
	if !ok {
		return
	}
	text, v, err := a.d.Auth.AddServiceAccountToken(r.Context(), by, own, id, n, rcFrom(r.Context()).RequestID)
	a.made(w, r, text, v, err)
}

func (a *tokenRoutes) addMine(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	n, own, ok := a.newToken(w, r)
	if !ok {
		return
	}
	text, v, err := a.d.Auth.AddMyToken(r.Context(), by, own, n, rcFrom(r.Context()).RequestID)
	a.made(w, r, text, v, err)
}

func (a *tokenRoutes) all(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	if _, ok := onlyQuery(w, r); !ok {
		return
	}
	vs, err := a.d.Auth.Tokens(r.Context(), by)
	if err != nil {
		a.fail(w, r, "list tokens", err)
		return
	}
	writeTokens(w, vs)
}

func (a *tokenRoutes) mine(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	if _, ok := onlyQuery(w, r); !ok {
		return
	}
	vs, err := a.d.Auth.MyTokens(r.Context(), by)
	if err != nil {
		a.fail(w, r, "list own tokens", err)
		return
	}
	writeTokens(w, vs)
}

func (a *tokenRoutes) revoke(w http.ResponseWriter, r *http.Request) {
	a.end(w, r, func(by core.Actor, id uuid.UUID) error {
		_, err := a.d.Auth.RevokeToken(r.Context(), by, id, rcFrom(r.Context()).RequestID)
		return err
	})
}

func (a *tokenRoutes) revokeMine(w http.ResponseWriter, r *http.Request) {
	a.end(w, r, func(by core.Actor, id uuid.UUID) error {
		return a.d.Auth.RevokeMyToken(r.Context(), by, id, rcFrom(r.Context()).RequestID)
	})
}

// end answers 204 for a token that had been revoked already too, so that a request whose answer was lost can be sent again.
func (a *tokenRoutes) end(w http.ResponseWriter, r *http.Request, f func(core.Actor, uuid.UUID) error) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	id, ok := a.id(w, r, core.ErrTokenNotFound)
	if !ok {
		return
	}
	if err := f(by, id); err != nil {
		a.fail(w, r, "revoke token", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// failToken is fail for a new token, whose role and name have keys of their own.
func (a *tokenRoutes) failToken(w http.ResponseWriter, r *http.Request, op string, err error) {
	var old *auth.OldNodesError
	switch {
	case errors.As(err, &old):
		a.d.Logger.WarnContext(r.Context(), "token_refused_old_nodes", "nodes", old.Names, "request_id", rcFrom(r.Context()).RequestID)
		a.conflict(w, "tokens.nodes", "a server of an older release is still running, which doesn't check access tokens; try again once all are updated")
	case errors.Is(err, core.ErrTokenMany):
		a.conflict(w, "tokens.many", core.ErrTokenMany.Error())
	case errors.Is(err, core.ErrTokenOwner):
		a.conflict(w, "service_accounts.disabled", "the service account is disabled")
	case errors.Is(err, core.ErrTokenRole):
		writeReqError(w, fieldError("/role", "tokens.role", core.ErrTokenRole.Error()))
	case errors.Is(err, auth.ErrRole):
		writeReqError(w, fieldError("/role", "tokens.role", auth.ErrRole.Error()))
	case errors.Is(err, auth.ErrTokenName):
		writeReqError(w, fieldError("/name", "tokens.name", auth.ErrTokenName.Error()))
	case errors.Is(err, auth.ErrTokenExpiry):
		writeReqError(w, fieldError("/expiresInDays", "tokens.expiry", auth.ErrTokenExpiry.Error()))
	default:
		a.fail(w, r, op, err)
	}
}

func (a *tokenRoutes) conflict(w http.ResponseWriter, reason, message string) {
	WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: message, Hint: hint("reason", reason)})
}

func (a *tokenRoutes) fail(w http.ResponseWriter, r *http.Request, op string, err error) {
	var other *core.AccountConflictError
	exists, reason := errors.Is(err, core.ErrServiceAccountExists), "service_accounts.changed"
	if exists {
		reason = "service_accounts.exists"
	}
	switch {
	case errors.As(err, &other):
		writeJSON(w, http.StatusConflict, accountConflictJSON{Error: api.ErrorBody{Code: api.Conflict, Message: other.Error(), Hint: hint("reason", reason)}, Current: toAccountJSON(other.Current)})
	case exists: // and gone or renamed since
		a.conflict(w, reason, core.ErrServiceAccountExists.Error())
	case errors.Is(err, core.ErrServiceAccountMany):
		a.conflict(w, "service_accounts.many", core.ErrServiceAccountMany.Error())
	case errors.Is(err, core.ErrServiceAccountNotFound), errors.Is(err, core.ErrTokenNotFound):
		WriteError(w, http.StatusNotFound, api.NotFound, err.Error())
	case errors.Is(err, auth.ErrAccountName):
		writeReqError(w, fieldError("/name", "service_accounts.name", auth.ErrAccountName.Error()))
	case errors.Is(err, auth.ErrRole):
		writeReqError(w, fieldError("/role", "service_accounts.role", auth.ErrRole.Error()))
	default:
		a.userRoutes.fail(w, r, op, err)
	}
}
