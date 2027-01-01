package gateway

import (
	"bufio"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The users as administrators manage them (#60 §5, ENT-001): hand-written, since the bodies are parsed as strictly as a
// sign-in's; described in api/openapi.yaml and excluded from the generated server. A temporary password is in the one
// answer that makes it, and nowhere else; no log or error holds what was sent.
const usersRoute = "/api/dash/v1/users"

type userRoutes struct {
	d Deps
	// deny is the guard's refusal, for a caller whose session still says administrator while the database doesn't.
	deny func(w http.ResponseWriter, r *http.Request, route string, p core.Permission, role string)
}

func (a *userRoutes) mount(r chi.Router) {
	r.Get(usersRoute, a.list)
	r.Post(usersRoute, a.add)
	r.Patch(usersRoute+"/{id}", a.edit)
	r.Post(usersRoute+"/{id}/password", a.reset)
	r.Post(usersRoute+"/{id}/boards/share", a.shareBoards)
	r.Delete(usersRoute+"/{id}/boards", a.deleteBoards)
}

type (
	userJSON struct {
		ID             string     `json:"id"`
		Email          string     `json:"email"`
		Name           string     `json:"name"`
		Role           string     `json:"role"`
		Active         bool       `json:"active"`
		Password       string     `json:"password"`
		TemporaryUntil *time.Time `json:"temporaryUntil,omitempty"`
		Kept           string     `json:"kept,omitempty"`
		CreatedAt      time.Time  `json:"createdAt"`
		LastSignInAt   *time.Time `json:"lastSignInAt,omitempty"`
		PersonalBoards int64      `json:"personalBoards,omitempty"`
		PasswordReset  *time.Time `json:"passwordResetAt,omitempty"`
		ResetWhileAway bool       `json:"resetWhileAway,omitempty"`
		ResetByYou     bool       `json:"resetByYou,omitempty"`
		ETag           string     `json:"etag"`
	}
	userListJSON struct {
		Items []userJSON `json:"items"`
	}
	userConflictJSON struct {
		Error   api.ErrorBody `json:"error"`
		Current userJSON      `json:"current"`
	}
	temporaryPasswordJSON struct {
		User              userJSON    `json:"user"`
		TemporaryPassword string      `json:"temporaryPassword"`
		MadeTokens        []tokenJSON `json:"madeTokens,omitempty"`
	}
	userBoardsJSON struct {
		User   userJSON `json:"user"`
		Boards int64    `json:"boards"`
		Folder string   `json:"folder,omitempty"`
		Title  string   `json:"title,omitempty"`
	}
	newUserJSON struct {
		Email *string `json:"email"`
		Name  *string `json:"name"`
		Role  *string `json:"role"`
		ownPasswordJSON
	}
	userEditJSON struct {
		Name   *string `json:"name"`
		Role   *string `json:"role"`
		Active *bool   `json:"active"`
		ownPasswordJSON
	}
	// ownPasswordJSON is the caller's own password beside a change that asks for it (auth.ErrPasswordRequired).
	ownPasswordJSON struct {
		Password *string `json:"password"`
	}
)

func utcTime(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	u := t.UTC()
	return &u
}

func toUserJSON(v core.UserView) userJSON {
	return userJSON{ID: v.ID.String(), Email: v.Email, Name: v.Name, Role: v.Role, Active: v.Active, Password: string(v.Password),
		TemporaryUntil: utcTime(v.TemporaryUntil), Kept: v.Kept, CreatedAt: v.CreatedAt.UTC(), LastSignInAt: utcTime(v.LastSignInAt), PersonalBoards: v.Boards, PasswordReset: utcTime(v.PasswordResetAt), ResetWhileAway: v.ResetWhileAway, ResetByYou: v.ResetByCaller, ETag: strconv.FormatInt(v.Etag, 10)}
}

// caller is the administrator who asks. While sign-in is off there is none: everyone who reaches the server is the
// local administrator, and any of them could prepare an account for the day it is turned on. So nothing is served.
func (a *userRoutes) caller(w http.ResponseWriter, r *http.Request) (core.Actor, bool) {
	if !(&authRoutes{d: a.d}).available(w, r, true) {
		return core.Actor{}, false
	}
	c, _ := callerFrom(r.Context())
	if c.session == nil { // turned on since the middleware asked
		writeReqError(w, errSignedOut)
		return core.Actor{}, false
	}
	return rcFrom(r.Context()).Actor, true // the session's, with the address
}

// own is the password that the caller gave beside a change, nil for none.
func (a *userRoutes) own(r *http.Request, b ownPasswordJSON) *auth.OwnPassword {
	c, _ := callerFrom(r.Context())
	if b.Password == nil || *b.Password == "" {
		return nil
	}
	return &auth.OwnPassword{Session: c.session, Password: *b.Password, Address: a.d.Auth.Proxies().Client(r), Device: deviceOf(r), RequestID: rcFrom(r.Context()).RequestID}
}

// target is the user a change is for and the etag it was read at.
func (a *userRoutes) target(w http.ResponseWriter, r *http.Request) (uuid.UUID, int64, bool) {
	p := chi.URLParam(r, "id")
	id, err := uuid.Parse(p)
	if err != nil || id.String() != p {
		a.fail(w, r, "user", core.ErrUserNotFound)
		return uuid.UUID{}, 0, false
	}
	etag, ok := contactIfMatch(w, r)
	return id, etag, ok
}

func (a *userRoutes) list(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	us, err := a.d.Auth.UserViews(r.Context(), by)
	if err != nil {
		a.fail(w, r, "list users", err)
		return
	}
	out := userListJSON{Items: make([]userJSON, 0, len(us))}
	for _, u := range us {
		out.Items = append(out.Items, toUserJSON(u))
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *userRoutes) add(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	var b newUserJSON
	if !authBody(w, r, &b, "email", "name", "role", "password") {
		return
	}
	if b.Email == nil || b.Name == nil || b.Role == nil {
		writeReqError(w, fieldError("", "auth.schema.invalid", msgInvalidRequest))
		return
	}
	u, password, err := a.d.Auth.InviteUser(r.Context(), by, a.own(r, b.ownPasswordJSON), auth.NewUser{Email: *b.Email, Name: *b.Name, Role: *b.Role}, rcFrom(r.Context()).RequestID)
	if err != nil {
		a.fail(w, r, "add user", err)
		return
	}
	a.temporary(w, http.StatusCreated, u, password, nil)
}

func (a *userRoutes) edit(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	id, etag, ok := a.target(w, r)
	if !ok {
		return
	}
	var b userEditJSON
	if !authBody(w, r, &b, "name", "role", "active", "password") {
		return
	}
	u, err := a.d.Auth.EditUser(r.Context(), by, a.own(r, b.ownPasswordJSON), id, etag, auth.UserEdit{Name: b.Name, Role: b.Role, Active: b.Active}, rcFrom(r.Context()).RequestID)
	if err != nil {
		a.fail(w, r, "change user", err)
		return
	}
	w.Header().Set("ETag", `"`+strconv.FormatInt(u.Etag, 10)+`"`)
	writeJSON(w, http.StatusOK, toUserJSON(u))
}

// reset reads a body only for the caller's own password.
func (a *userRoutes) reset(w http.ResponseWriter, r *http.Request) {
	by, ok := a.caller(w, r)
	if !ok {
		return
	}
	id, etag, ok := a.target(w, r)
	if !ok {
		return
	}
	var b ownPasswordJSON
	if in := bufio.NewReader(r.Body); r.ContentLength != 0 {
		if _, err := in.Peek(1); !errors.Is(err, io.EOF) { // an empty one of unknown length, as some proxies send it, is none
			r.Body = struct {
				io.Reader
				io.Closer
			}{in, r.Body}
			if !authBody(w, r, &b, "password") {
				return
			}
		}
	}
	u, password, made, err := a.d.Auth.ResetUser(r.Context(), by, a.own(r, b), id, etag, rcFrom(r.Context()).RequestID)
	if err != nil {
		a.fail(w, r, "reset password", err)
		return
	}
	a.temporary(w, http.StatusOK, u, password, made)
}

// shareBoards moves a disabled user's Personal area to Shared as one folder. It reads no body.
func (a *userRoutes) shareBoards(w http.ResponseWriter, r *http.Request) {
	by, id, etag, ok := a.leaver(w, r)
	if !ok {
		return
	}
	u, s, err := a.d.Auth.ShareBoards(r.Context(), by, a.d.Leavers, id, etag, rcFrom(r.Context()).RequestID)
	if err != nil {
		a.fail(w, r, "share boards", err)
		return
	}
	writeJSON(w, http.StatusOK, userBoardsJSON{User: toUserJSON(u), Boards: s.Boards, Folder: s.Folder, Title: s.Title})
}

// deleteBoards deletes what a disabled user has in Personal. It reads no body.
func (a *userRoutes) deleteBoards(w http.ResponseWriter, r *http.Request) {
	by, id, etag, ok := a.leaver(w, r)
	if !ok {
		return
	}
	u, n, err := a.d.Auth.DeleteBoards(r.Context(), by, a.d.Leavers, id, etag, rcFrom(r.Context()).RequestID)
	if err != nil {
		a.fail(w, r, "delete boards", err)
		return
	}
	writeJSON(w, http.StatusOK, userBoardsJSON{User: toUserJSON(u), Boards: n})
}

func (a *userRoutes) leaver(w http.ResponseWriter, r *http.Request) (core.Actor, uuid.UUID, int64, bool) {
	by, ok := a.caller(w, r)
	if !ok {
		return core.Actor{}, uuid.UUID{}, 0, false
	}
	if a.d.Leavers == nil {
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return core.Actor{}, uuid.UUID{}, 0, false
	}
	id, etag, ok := a.target(w, r)
	return by, id, etag, ok
}

// temporary answers with a temporary password, this once. Like every answer of the API it is no-store. made are the live tokens that the
// user made for service accounts, which a new password leaves.
func (a *userRoutes) temporary(w http.ResponseWriter, status int, u core.UserView, password string, made []core.TokenView) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("ETag", `"`+strconv.FormatInt(u.Etag, 10)+`"`)
	writeJSON(w, status, temporaryPasswordJSON{User: toUserJSON(u), TemporaryPassword: password, MadeTokens: toTokensJSON(made)})
}

func (a *userRoutes) fail(w http.ResponseWriter, r *http.Request, op string, err error) {
	var changed *core.UserChangedError
	var folder *core.FolderError
	conflict := func(reason, message string) {
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: message, Hint: hint("reason", reason)})
	}
	kept := func(reason, message string) {
		rc := rcFrom(r.Context())
		a.d.Logger.WarnContext(r.Context(), "user_change_refused", "reason", reason, "user_id", rc.Principal.ID, "target", chi.URLParam(r, "id"),
			"address", clientAddress(a.d, r), "request_id", rc.RequestID)
		conflict(reason, message)
	}
	switch {
	case errors.As(err, &changed):
		writeJSON(w, http.StatusConflict, userConflictJSON{Error: api.ErrorBody{Code: api.Conflict, Message: "the user was changed since they were read",
			Hint: hint("reason", "users.changed")}, Current: toUserJSON(changed.Current)})
	case errors.Is(err, core.ErrLastAdmin):
		kept("users.last_admin", "no other active administrator has a password of their own")
	case errors.Is(err, core.ErrOwnAccount):
		kept("users.self", "another administrator has to do this to your account")
	case errors.Is(err, core.ErrUserActive):
		conflict("users.active", core.ErrUserActive.Error())
	case errors.Is(err, core.ErrNoPersonalBoards):
		conflict("users.no_boards", core.ErrNoPersonalBoards.Error())
	case errors.As(err, &folder): // too many at once
		conflict("users.boards", "there are too many boards to move at once")
	case errors.Is(err, core.ErrUserExists):
		conflict("users.exists", "somebody has this e-mail already")
	case errors.Is(err, core.ErrUserNotFound):
		WriteError(w, http.StatusNotFound, api.NotFound, "user not found")
	case errors.Is(err, core.ErrNotAdmin):
		a.deny(w, r, r.Method+" "+chi.RouteContext(r.Context()).RoutePattern(), core.PermUserManage, authz.LeastRole(core.PermUserManage))
	case errors.Is(err, auth.ErrPasswordRequired):
		writeReqError(w, fieldError("/password", "password.required", "this needs your own password"))
	case errors.Is(err, auth.ErrWrongPassword):
		writeReqError(w, fieldError("/password", "password.wrong", "your password is wrong"))
	case errors.Is(err, auth.ErrEmail):
		writeReqError(w, fieldError("/email", "users.email", auth.ErrEmail.Error()))
	case errors.Is(err, auth.ErrName):
		writeReqError(w, fieldError("/name", "users.name", auth.ErrName.Error()))
	case errors.Is(err, auth.ErrRole):
		writeReqError(w, fieldError("/role", "users.role", auth.ErrRole.Error()))
	default:
		(&authRoutes{d: a.d}).fail(w, r, op, err) // busy, or the database
	}
}
