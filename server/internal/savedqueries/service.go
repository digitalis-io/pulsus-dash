// Package savedqueries is the saved queries service (SRF-083, T11-028): what a query page shows, kept under a name for its owner
// alone or for everybody. One row for each, changed with optimistic concurrency (T11-005) and one audit event per write in the
// same transaction (T11-006, T11-017).
//
// Every method answers for the caller (rc.Actor.Viewer()): another person's personal query is one that doesn't exist (IA-029),
// whatever the caller's role.
package savedqueries

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// uidAttempts bounds the retries of Create when a uid it made is taken.
const uidAttempts = 5

var (
	errNoFreeUID = errors.New("savedqueries: no free uid")
	uidPattern   = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)
)

// Service implements core.SavedQueries over the store.
type Service struct {
	db    *store.Db
	authz core.Authorizer
	now   func() time.Time
}

var _ core.SavedQueries = (*Service)(nil)

// New returns the service over db (the pulsus_app pool); a nil authoriser is authz.Roles.
func New(db *store.Db, az core.Authorizer) *Service {
	return &Service{db: db, authz: authz.Or(az), now: time.Now}
}

func refuse(pointer, key string) error { return &core.SavedQueryError{Pointer: pointer, Key: key} }

func forbidden() error { return &core.ForbiddenError{Permission: core.PermBoardWrite} }

// checkTitle trims a title and checks it: 1 to 200 code points, no control character.
func checkTitle(s string) (string, error) {
	s = strings.TrimSpace(s)
	switch {
	case s == "":
		return "", refuse("/title", core.SavedQueryTitleRequired)
	case utf8.RuneCountInString(s) > core.SavedQueryTitleMax:
		return "", refuse("/title", core.SavedQueryTitleTooLong)
	case !utf8.ValidString(s) || strings.ContainsFunc(s, unicode.IsControl):
		return "", refuse("/title", core.SavedQueryTitleInvalid)
	}
	return s, nil
}

// checkArea checks an area that a request names. A service account has no Personal area.
func checkArea(rc *core.RequestCtx, a core.SavedQueryArea) error {
	switch {
	case a != core.SavedQueryPersonal && a != core.SavedQueryShared:
		return refuse("/area", spec.SavedQueryInvalid)
	case a == core.SavedQueryPersonal && rc.Actor.Viewer() == uuid.Nil:
		return refuse("/area", core.SavedQueryAreaPersonal)
	}
	return nil
}

// checkSpec returns a request's spec in canonical form, and its language.
func checkSpec(raw []byte) (canon []byte, lang string, err error) {
	q, p := spec.ParseSavedQuery(raw)
	if p != nil {
		return nil, "", refuse("/spec"+p.Pointer, p.MessageKey)
	}
	canon, err = spec.Canonical(q)
	return canon, q.Lang, err
}

// stored returns a row's spec in canonical form, and its language.
func stored(r store.SavedQueryRow) (canon []byte, lang string, err error) {
	q, err := spec.StoredSavedQuery(r.Spec)
	if err != nil {
		return nil, "", err
	}
	canon, err = spec.Canonical(q)
	return canon, q.Lang, err
}

// ownerIn is the owner of a query of the caller's in the area.
func ownerIn(rc *core.RequestCtx, a core.SavedQueryArea) uuid.UUID {
	if a == core.SavedQueryPersonal {
		return rc.Actor.Viewer()
	}
	return uuid.Nil
}

func answer(r store.SavedQueryRow) (core.SavedQuery, error) {
	canon, _, err := stored(r)
	if err != nil {
		return core.SavedQuery{}, err
	}
	return core.SavedQuery{UID: r.UID, Title: r.Title, Area: r.Area(), ETag: r.ETag, UpdatedAt: r.UpdatedAt, UpdatedBy: r.UpdatedBy, Spec: canon}, nil
}

// mayWrite reports whether the caller may change or delete a query that they see: their own always, a shared one when they hold
// board.write (share), whoever made it.
func mayWrite(r store.SavedQueryRow, share bool) bool { return r.Personal || share }

// enter takes the tree lock, which a write into an area holds: the count of an area can't change under it, nor can sign-in be turned
// on. The local principal writes nothing once it is on: TurnOn has shared what was in its area, and nothing may come after.
func enter(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx) error {
	if err := tx.LockFolderTree(ctx); err != nil {
		return err
	}
	if rc.Actor.Viewer() != core.LocalPrincipalID {
		return nil
	}
	on, err := tx.SignInOn(ctx)
	if err != nil {
		return err
	}
	if on {
		return fmt.Errorf("savedqueries: %w", core.ErrSignInOn)
	}
	return nil
}

// fits refuses the query just written to the area when there is one too many now. The caller holds the tree lock.
func fits(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, a core.SavedQueryArea) error {
	n, err := tx.CountSavedQueries(ctx, rc.Actor.Viewer(), a)
	if err != nil {
		return err
	}
	if n > core.SavedQueriesMax {
		return refuse("/area", core.SavedQueriesTooMany)
	}
	return nil
}

// audit appends the event of a write of the query subject, which has the uid. diff is nil for what is personal: that says who did what to which uid and when.
func (s *Service) audit(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, action, uid string, subject uuid.UUID, diff []byte) error {
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("savedqueries: new audit id: %w", err)
	}
	_, err = tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: s.now(), Actor: rc.Actor, Action: action, ResourceKind: "saved_query",
		ResourceID: uid, RequestID: rc.RequestID, Diff: diff, Subject: subject})
	return err
}

// document is what the audit log may know of a query: everything while it is shared, its area alone while it is personal.
func document(a core.SavedQueryArea, title string, canon []byte) ([]byte, error) {
	d := map[string]any{"area": a}
	if a == core.SavedQueryShared {
		d["title"], d["spec"] = title, json.RawMessage(canon)
	}
	return spec.Canonical(d)
}

// List implements core.SavedQueries.
func (s *Service) List(ctx context.Context, rc *core.RequestCtx, lang string) (core.SavedQueryList, error) {
	var out core.SavedQueryList
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		if out.Items, err = tx.SavedQueries(ctx, rc.Actor.Viewer(), lang); err != nil {
			return err
		}
		out.Private, err = tx.SignInOn(ctx)
		return err
	})
	if err != nil {
		return core.SavedQueryList{}, err
	}
	return out, nil
}

// Get implements core.SavedQueries.
func (s *Service) Get(ctx context.Context, rc *core.RequestCtx, uid string) (core.SavedQuery, error) {
	var out core.SavedQuery
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		r, err := tx.SavedQuery(ctx, rc.Actor.Viewer(), uid)
		if err != nil {
			return err
		}
		out, err = answer(r)
		return err
	})
	return out, err
}

// insert inserts the query under asked, or under a uid it makes when that is "", and returns the uid.
func (s *Service) insert(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, asked, lang string, w store.SavedQueryWrite) (string, error) {
	for range uidAttempts {
		uid := asked
		if asked == "" {
			var err error
			if uid, err = boards.NewUID(); err != nil {
				return "", err
			}
		}
		// The time in ms, so that an ETag of a deleted query never fits the next one of its uid (T11-028).
		ok, err := tx.InsertSavedQuery(ctx, uid, lang, s.now().UnixMilli(), w)
		if err != nil || ok {
			return uid, err
		}
		if asked == "" {
			continue
		}
		_, err = tx.SavedQuery(ctx, rc.Actor.Viewer(), uid)
		switch {
		case errors.Is(err, core.ErrNotFound):
			return "", &core.UIDTakenError{}
		case err != nil:
			return "", err
		}
		return "", &core.UIDTakenError{UID: uid}
	}
	return "", errNoFreeUID
}

// Create implements core.SavedQueries.
func (s *Service) Create(ctx context.Context, rc *core.RequestCtx, n core.SavedQueryNew) (core.SavedQuery, error) {
	var out core.SavedQuery
	if n.UID != "" && !uidPattern.MatchString(n.UID) {
		return out, refuse("/uid", spec.SavedQueryInvalid)
	}
	title, err := checkTitle(n.Title)
	if err != nil {
		return out, err
	}
	if err := checkArea(rc, n.Area); err != nil {
		return out, err
	}
	canon, lang, err := checkSpec(n.Spec)
	if err != nil {
		return out, err
	}
	share, err := s.authz.Holds(ctx, rc, core.PermBoardWrite)
	if err != nil {
		return out, err
	}
	if n.Area == core.SavedQueryShared && !share {
		return out, forbidden()
	}
	var diff []byte
	if n.Area == core.SavedQueryShared {
		to, err := document(n.Area, title, canon)
		if err != nil {
			return out, err
		}
		if diff, err = spec.Diff(nil, to); err != nil {
			return out, err
		}
	}
	id, err := core.NewID()
	if err != nil {
		return out, fmt.Errorf("savedqueries: new id: %w", err)
	}
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := enter(ctx, tx, rc); err != nil {
			return err
		}
		uid, err := s.insert(ctx, tx, rc, n.UID, lang, store.SavedQueryWrite{ID: id, Owner: ownerIn(rc, n.Area), Title: title, Spec: canon, By: rc.Actor})
		if err != nil {
			return err
		}
		if err := fits(ctx, tx, rc, n.Area); err != nil {
			return err
		}
		if err := s.audit(ctx, tx, rc, "saved_query.create", uid, id, diff); err != nil {
			return err
		}
		r, err := tx.SavedQuery(ctx, rc.Actor.Viewer(), uid)
		if err != nil {
			return err
		}
		out, err = answer(r)
		return err
	})
	if err != nil {
		return core.SavedQuery{}, err
	}
	return out, nil
}

// lock holds the query for a change or a delete: it is there for the caller, they may write it, and it is as they read it, in this order.
// to is the area that a change names, nil for none.
func lock(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, uid string, etag int64, share bool, to *core.SavedQueryArea) (store.SavedQueryRow, error) {
	r, err := tx.LockSavedQuery(ctx, rc.Actor.Viewer(), uid)
	if err != nil {
		return r, err
	}
	if moves := to != nil && *to != r.Area(); !mayWrite(r, share) || moves && !share {
		return r, forbidden()
	}
	if r.ETag != etag {
		cur, err := answer(r)
		if err != nil {
			return r, err
		}
		return r, &core.SavedQueryConflictError{Current: cur}
	}
	return r, nil
}

// Update implements core.SavedQueries.
func (s *Service) Update(ctx context.Context, rc *core.RequestCtx, uid string, etag int64, c core.SavedQueryChange) (core.SavedQuery, bool, error) {
	var out core.SavedQuery
	if c.Title == nil && c.Area == nil && c.Spec == nil {
		return out, false, refuse("", spec.SavedQueryInvalid)
	}
	var title, newLang string
	var newSpec []byte
	var err error
	if c.Title != nil {
		if title, err = checkTitle(*c.Title); err != nil {
			return out, false, err
		}
	}
	if c.Area != nil {
		if err := checkArea(rc, *c.Area); err != nil {
			return out, false, err
		}
	}
	if c.Spec != nil {
		if newSpec, newLang, err = checkSpec(c.Spec); err != nil {
			return out, false, err
		}
	}
	share, err := s.authz.Holds(ctx, rc, core.PermBoardWrite)
	if err != nil {
		return out, false, err
	}
	changed := false
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if c.Area != nil {
			if err := enter(ctx, tx, rc); err != nil {
				return err
			}
		}
		r, err := lock(ctx, tx, rc, uid, etag, share, c.Area)
		if err != nil {
			return err
		}
		oldSpec, lang, err := stored(r)
		if err != nil {
			return err
		}
		if c.Spec != nil && newLang != lang {
			return refuse("/spec/lang", core.SavedQueryLangFixed)
		}
		area := r.Area()
		w := store.SavedQueryWrite{ID: r.ID, Title: r.Title, By: rc.Actor}
		specNow := oldSpec
		if c.Title != nil {
			w.Title = title
		}
		if c.Area != nil {
			area = *c.Area
		}
		if c.Spec != nil {
			w.Spec, specNow = newSpec, newSpec
		}
		w.Owner = ownerIn(rc, area)
		if w.Title == r.Title && area == r.Area() && bytes.Equal(specNow, oldSpec) {
			out, err = answer(r)
			return err
		}
		if err := tx.UpdateSavedQuery(ctx, rc.Actor.Viewer(), w); err != nil {
			return err
		}
		if area != r.Area() {
			if err := fits(ctx, tx, rc, area); err != nil {
				return err
			}
		}
		var diff []byte
		if r.Area() == core.SavedQueryShared || area == core.SavedQueryShared {
			from, err := document(r.Area(), r.Title, oldSpec)
			if err != nil {
				return err
			}
			to, err := document(area, w.Title, specNow)
			if err != nil {
				return err
			}
			if diff, err = spec.Diff(from, to); err != nil {
				return err
			}
		}
		if err := s.audit(ctx, tx, rc, "saved_query.update", uid, r.ID, diff); err != nil {
			return err
		}
		if r, err = tx.SavedQuery(ctx, rc.Actor.Viewer(), uid); err != nil {
			return err
		}
		changed = true
		out, err = answer(r)
		return err
	})
	if err != nil {
		return core.SavedQuery{}, false, err
	}
	return out, changed, nil
}

// Delete implements core.SavedQueries. The row is gone for good, so the event of a shared one keeps what it was.
func (s *Service) Delete(ctx context.Context, rc *core.RequestCtx, uid string, etag int64) error {
	share, err := s.authz.Holds(ctx, rc, core.PermBoardWrite)
	if err != nil {
		return err
	}
	return s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		r, err := lock(ctx, tx, rc, uid, etag, share, nil)
		if err != nil {
			return err
		}
		var diff []byte
		if !r.Personal {
			canon, _, err := stored(r)
			if err != nil {
				return err
			}
			was, err := document(r.Area(), r.Title, canon)
			if err != nil {
				return err
			}
			if diff, err = spec.Canonical([]map[string]any{{"op": "test", "path": "", "value": json.RawMessage(was)}, {"op": "remove", "path": ""}}); err != nil {
				return err
			}
		}
		if err := tx.DeleteSavedQuery(ctx, rc.Actor.Viewer(), r.ID); err != nil {
			return err
		}
		return s.audit(ctx, tx, rc, "saved_query.delete", uid, r.ID, diff)
	})
}
