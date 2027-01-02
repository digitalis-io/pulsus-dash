package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The audit log's routes (#992, ENT-018): hand-written for the message keys of their parameters; described in api/openapi.yaml and excluded from the generated server.
// What an answer may say is decided in auditlog, for all alike.

const (
	auditRoute = "/api/dash/v1/audit"
	// The entries of one page.
	auditDefault = 50
	auditMax     = 200
	// maxAuditKinds bounds change and kind: more than there are.
	maxAuditKinds = 32
)

type auditRoutes struct {
	d                   Deps
	exporting, checking atomic.Bool // one at a time for each server
}

func (a *auditRoutes) mount(r chi.Router) {
	r.Get(auditRoute, a.list)
	r.Get(auditRoute+"/export", a.export)
	r.Post(auditRoute+"/check", a.check)
	r.Get(auditRoute+"/copy", a.copy)
	r.Get(auditRoute+"/{id}", a.get)
}

func (a *auditRoutes) available(w http.ResponseWriter) bool {
	if a.d.AuditLog != nil && !a.d.Org.IsZero() {
		return true
	}
	WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	return false
}

func (a *auditRoutes) fail(ctx context.Context, w http.ResponseWriter, op string, err error) {
	if errors.Is(err, core.ErrNotFound) {
		WriteError(w, http.StatusNotFound, api.NotFound, "no such entry, or it is older than the log is kept")
		return
	}
	if errors.Is(err, core.ErrSignInOn) { // turned on since the middleware asked
		sawOn(a.d)
		writeReqError(w, errSignedOut)
		return
	}
	if !errors.Is(err, context.Canceled) {
		a.d.Logger.ErrorContext(ctx, "audit log", "op", op, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
	}
	if errors.Is(err, core.ErrAuditSlow) {
		WriteErrorBody(w, http.StatusServiceUnavailable, api.ErrorBody{Code: api.Unavailable, Message: core.ErrAuditSlow.Error(), Hint: hint("reason", "audit.slow")})
		return
	}
	WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
}

// auditID is an entry's id: its time in microseconds, which no other entry of the organisation has.
func auditID(at time.Time) string { return strconv.FormatInt(at.UnixMicro(), 10) }

func auditTime(id string) (time.Time, bool) {
	n, err := strconv.ParseInt(id, 10, 64)
	if err != nil || n < 1 || n/1000 > maxEpochMs || strconv.FormatInt(n, 10) != id {
		return time.Time{}, false
	}
	return time.UnixMicro(n).UTC(), true
}

// auditQuery is the filter and the limit that a request asks for.
func auditQuery(q url.Values) (core.AuditFilter, int, *reqError) {
	var f core.AuditFilter
	limit, bad := auditDefault, ""
	one := func(name string, read func(s string) bool) {
		s, has, ok := single(q, name)
		if has && bad == "" && (!ok || !read(s)) {
			bad = name
		}
	}
	id := func(to *uuid.UUID) func(string) bool {
		return func(s string) (ok bool) {
			u, err := uuid.Parse(s)
			*to = u
			return err == nil && u != uuid.Nil && u.String() == strings.ToLower(s)
		}
	}
	ms := func(to *time.Time) func(string) bool {
		return func(s string) bool {
			n, ok := epochParam(s)
			*to = time.UnixMilli(n).UTC()
			return ok
		}
	}
	one("actor", id(&f.Actor))
	one("token", id(&f.Token))
	one("subject", id(&f.Subject))
	for _, s := range q["change"] {
		f.Changes = append(f.Changes, core.AuditChange(s))
		if !slices.ContainsFunc(core.AuditActions, func(a core.AuditAction) bool { return string(a.Change) == s }) || len(f.Changes) > maxAuditKinds {
			bad = "change"
		}
	}
	for _, s := range q["kind"] {
		f.Kinds = append(f.Kinds, s)
		if !slices.ContainsFunc(core.AuditActions, func(a core.AuditAction) bool { return a.Resource == s }) || len(f.Kinds) > maxAuditKinds {
			bad = "kind"
		}
	}
	one("resource", func(s string) bool {
		kind, id, ok := strings.Cut(s, ":")
		f.Resource = &core.AuditResource{Kind: kind, ID: id}
		return ok && id != "" && len(id) <= 200 && utf8.ValidString(id) && !strings.ContainsRune(id, 0) &&
			slices.ContainsFunc(core.AuditActions, func(a core.AuditAction) bool { return a.Resource == kind })
	})
	one("from", ms(&f.From))
	one("to", ms(&f.To))
	one("before", func(s string) (ok bool) { f.Before, ok = auditTime(s); return ok })
	one("limit", func(s string) bool {
		n, err := strconv.Atoi(s)
		limit = n
		return err == nil && n >= 1 && n <= auditMax
	})
	if bad != "" {
		return f, 0, fieldError("/"+bad, "audit."+bad+".invalid", msgInvalidRequest)
	}
	return f, limit, nil
}

func (a *auditRoutes) list(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	f, limit, e := auditQuery(r.URL.Query())
	if e != nil {
		writeReqError(w, e)
		return
	}
	vs, more, err := a.d.AuditLog.AuditEntries(r.Context(), rcFrom(r.Context()), f, limit)
	if err != nil {
		a.fail(r.Context(), w, "list", err)
		return
	}
	out := api.AuditList{Items: make([]api.AuditEntry, 0, len(vs)), More: more}
	for _, v := range vs {
		out.Items = append(out.Items, toAPIAudit(v))
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *auditRoutes) get(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	at, ok := auditTime(chi.URLParam(r, "id"))
	if !ok {
		a.fail(r.Context(), w, "get", core.ErrNotFound)
		return
	}
	v, err := a.d.AuditLog.AuditEntry(r.Context(), rcFrom(r.Context()), at)
	if err != nil {
		a.fail(r.Context(), w, "get", err)
		return
	}
	writeJSON(w, http.StatusOK, toAPIAudit(v))
}

func (a *auditRoutes) copy(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	c, err := a.d.AuditLog.AuditCopy(r.Context(), rcFrom(r.Context()))
	if err != nil {
		a.fail(r.Context(), w, "copy", err)
		return
	}
	out := api.AuditCopy{On: c.On, CopiedTo: present(c.To), FailingSince: present(c.Failing), Reason: present(api.AuditCopyReason(c.Why)), Skipped: present(c.Skipped)}
	if !c.Entry.IsZero() {
		out.Entry = present(auditID(c.Entry))
	}
	if c.Waiting > 0 {
		out.Waiting = &api.AuditCopyWaiting{Count: int64(c.Waiting), OrMore: present(c.OrMore), Since: c.Since}
	}
	writeJSON(w, http.StatusOK, out)
}

func toAPIAudit(v core.AuditView) api.AuditEntry {
	out := api.AuditEntry{Id: auditID(v.At), At: v.At.UTC(), Actor: author(v.Actor), Action: v.Action, Change: api.AuditEntryChange(v.Change),
		Resource: api.AuditResource{Kind: v.ResourceKind, Id: v.ResourceID, Subject: present(v.Subject), Name: present(v.Name), Exists: v.Exists},
		Version:  present(v.Version), HasDiff: v.HasDiff, Withheld: v.Withheld, RequestId: present(v.RequestID), Facts: rawJSON(v.Facts), Values: rawJSON(v.Values), Diff: rawJSON(v.Diff)}
	if v.Owner != nil {
		out.Resource.Owner = &api.AuditOwner{Id: v.Owner.ID, Name: v.Owner.Name}
	}
	if v.Actor.Token != uuid.Nil {
		out.Token = &api.AuditToken{Id: v.Actor.Token, Name: present(v.Actor.TokenName)}
	}
	if v.Actor.Address.IsValid() {
		out.Address = present(v.Actor.Address.String())
	}
	return out
}
