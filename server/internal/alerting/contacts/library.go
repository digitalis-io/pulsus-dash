package contacts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The template library service (#628 §4.2, ALR-064, T16 §4.11): each write is one
// organisation-bound transaction that takes the library lock exclusively, reads the library and
// every saved override, refuses a write whose entry fails the static check (422) or that would
// stop a saved override or entry compiling (409 template_in_use), writes, and audits
// notification_template.<op> last (T11-017). A contact point save holds the same lock shared from
// its library read to its commit, so neither commits a dangling reference. Lock order: contact
// point row → library (shared) → secrets → audit; a library write takes library → audit only.

var _ core.NotificationTemplates = (*Service)(nil)

// libraryResource is the audit resource kind of a library entry.
const libraryResource = "notification_template"

// maxUsedBy is the most referrers of each kind a read lists.
const maxUsedBy = 100

// errLibraryUnchanged rolls back a save of the stored body.
var errLibraryUnchanged = errors.New("contacts: template unchanged")

// named is the library rows as the engine takes them.
func named(rows []store.NotificationTemplateRow) []model.NamedTemplate {
	out := make([]model.NamedTemplate, 0, len(rows))
	for _, r := range rows {
		out = append(out, model.NamedTemplate{Name: r.Name, Body: r.Body, ID: r.ID, Version: r.Version})
	}
	return out
}

// overrideRefs is every saved contact point's overrides; one that does not decode has none.
func overrideRefs(ctx context.Context, tx *store.OrgTx) ([]templates.OverrideRef, error) {
	rows, err := tx.ContactPointOverrides(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]templates.OverrideRef, 0, len(rows))
	for _, r := range rows {
		var o core.ContactPointTemplates
		if json.Unmarshal(r.Templates, &o) != nil || o.IsZero() {
			continue
		}
		out = append(out, templates.OverrideRef{UID: r.UID, O: o})
	}
	return out, nil
}

// libraryState is a write's steps 1 and 2: the lock, then the library and the saved overrides.
func (s *Service) libraryState(ctx context.Context, tx *store.OrgTx) ([]store.NotificationTemplateRow, []templates.OverrideRef, error) {
	if err := tx.LockTemplateLibrary(ctx); err != nil {
		return nil, nil, err
	}
	rows, err := tx.NotificationTemplateBodies(ctx)
	if err != nil {
		return nil, nil, err
	}
	cps, err := overrideRefs(ctx, tx)
	if err != nil {
		return nil, nil, err
	}
	return rows, cps, nil
}

// find is the row named name.
func find(rows []store.NotificationTemplateRow, name string) (store.NotificationTemplateRow, bool) {
	i := slices.IndexFunc(rows, func(r store.NotificationTemplateRow) bool { return r.Name == name })
	if i < 0 {
		return store.NotificationTemplateRow{}, false
	}
	return rows[i], true
}

// summary is an entry's list view: the names it defines besides its own.
func (s *Service) summary(r store.NotificationTemplateRow) core.NotificationTemplateSummary {
	out := core.NotificationTemplateSummary{Name: r.Name, ID: r.ID, Version: r.Version, Bytes: len(r.Body), Defines: []string{},
		UpdatedAt: r.UpdatedAt.UTC()}
	if sh, err := s.eng.Inspect(r.Name, r.Body); err == nil {
		for _, p := range sh.Provides {
			if p != r.Name {
				out.Defines = append(out.Defines, p)
			}
		}
	}
	return out
}

// entryView is an entry's read view within the library rows and the saved overrides: what it
// calls, and what calls anything it provides (static: a caller's own define of the name is not a
// call of the entry).
func (s *Service) entryView(r store.NotificationTemplateRow, rows []store.NotificationTemplateRow, cps []templates.OverrideRef) core.NotificationTemplate {
	out := core.NotificationTemplate{NotificationTemplateSummary: s.summary(r), Body: r.Body, Calls: []string{}, CreatedAt: r.CreatedAt.UTC(),
		UsedBy: core.TemplateRefs{ContactPoints: []string{}, Templates: []string{}}}
	provides := []string{r.Name}
	if sh, err := s.eng.Inspect(r.Name, r.Body); err == nil {
		provides, out.Calls = sh.Provides, sh.Calls
	}
	calls := func(name, src string) bool {
		sh, err := s.eng.Inspect(name, src)
		if err != nil {
			return false
		}
		for _, c := range sh.Calls {
			if slices.Contains(provides, c) && !slices.Contains(sh.Provides, c) {
				return true
			}
		}
		return false
	}
	for _, x := range rows {
		if x.Name != r.Name && calls(x.Name, x.Body) && len(out.UsedBy.Templates) < maxUsedBy {
			out.UsedBy.Templates = append(out.UsedBy.Templates, x.Name)
		}
	}
	for _, cp := range cps {
		for _, m := range []*string{cp.O.Title, cp.O.Text} {
			if m != nil && calls("override.member", *m) && len(out.UsedBy.ContactPoints) < maxUsedBy {
				out.UsedBy.ContactPoints = append(out.UsedBy.ContactPoints, cp.UID)
				break
			}
		}
	}
	return out
}

// checkWrite is step 4: the static check of changed (nil: a delete) going from before to after.
func (s *Service) checkWrite(changed *model.NamedTemplate, before, after []model.NamedTemplate, cps []templates.OverrideRef) error {
	issues, refs := s.eng.CheckLibrary(changed, before, after, cps)
	if len(issues) > 0 {
		fields := make([]core.FieldIssue, 0, len(issues))
		for _, is := range issues {
			fields = append(fields, core.FieldIssue{Pointer: is.Pointer, Key: "template." + is.Key})
		}
		slices.SortStableFunc(fields, func(a, b core.FieldIssue) int { return strings.Compare(a.Pointer, b.Pointer) })
		return &core.FieldsError{Fields: fields}
	}
	if !refs.IsZero() {
		if refs.ContactPoints == nil {
			refs.ContactPoints = []string{}
		}
		if refs.Templates == nil {
			refs.Templates = []string{}
		}
		return &core.NotificationTemplateConflictError{Reason: core.TemplateConflictInUse, Refs: &refs}
	}
	return nil
}

// entryDoc is an entry's audit document.
func entryDoc(name, body string) ([]byte, error) {
	return spec.Canonical(map[string]string{"name": name, "body": body})
}

func (s *Service) auditEntry(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, op, name string, diff []byte) error {
	return s.auditKind(ctx, tx, rc, libraryResource, libraryResource+"."+op, name, uuid.Nil, diff)
}

// staleEntry is the conflict of a stale If-Match, with the entry as it is under the lock.
func (s *Service) staleEntry(r store.NotificationTemplateRow, rows []store.NotificationTemplateRow, cps []templates.OverrideRef) error {
	cur := s.entryView(r, rows, cps)
	return &core.NotificationTemplateConflictError{Reason: core.TemplateConflictStale, Current: &cur}
}

// ListNotificationTemplates lists the organisation's library entries by name.
func (s *Service) ListNotificationTemplates(ctx context.Context, rc *core.RequestCtx) ([]core.NotificationTemplateSummary, error) {
	var rows []store.NotificationTemplateRow
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		rows, err = tx.NotificationTemplateBodies(ctx)
		return err
	})
	if err != nil {
		return nil, err
	}
	out := make([]core.NotificationTemplateSummary, 0, len(rows))
	for _, r := range rows {
		out = append(out, s.summary(r))
	}
	return out, nil
}

// GetNotificationTemplate reads one entry, its calls and what calls it, in one REPEATABLE READ
// snapshot; core.ErrNotFound when absent.
func (s *Service) GetNotificationTemplate(ctx context.Context, rc *core.RequestCtx, name string) (core.NotificationTemplate, error) {
	var out core.NotificationTemplate
	err := s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		rows, err := tx.NotificationTemplateBodies(ctx)
		if err != nil {
			return err
		}
		r, ok := find(rows, name)
		if !ok {
			return core.ErrNotFound
		}
		cps, err := overrideRefs(ctx, tx)
		if err != nil {
			return err
		}
		out = s.entryView(r, rows, cps)
		return nil
	})
	return out, err
}

// readBack is step 7: the entry as written, within the library as it is now.
func (s *Service) readBack(ctx context.Context, tx *store.OrgTx, name string, cps []templates.OverrideRef) (core.NotificationTemplate, error) {
	rows, err := tx.NotificationTemplateBodies(ctx)
	if err != nil {
		return core.NotificationTemplate{}, err
	}
	r, ok := find(rows, name)
	if !ok {
		return core.NotificationTemplate{}, fmt.Errorf("contacts: template %q not read back", name)
	}
	return s.entryView(r, rows, cps), nil
}

// CreateNotificationTemplate creates an entry at version 1 with a new id (§4.2).
func (s *Service) CreateNotificationTemplate(ctx context.Context, rc *core.RequestCtx, name, body string) (core.NotificationTemplate, error) {
	var out core.NotificationTemplate
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		rows, cps, err := s.libraryState(ctx, tx)
		if err != nil {
			return err
		}
		if _, ok := find(rows, name); ok {
			return &core.NotificationTemplateConflictError{Reason: core.TemplateConflictExists}
		}
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("contacts: new id: %w", err)
		}
		nt := model.NamedTemplate{Name: name, Body: body, ID: id, Version: 1}
		before := named(rows)
		if err := s.checkWrite(&nt, before, append(slices.Clone(before), nt), cps); err != nil {
			return err
		}
		ok, err := tx.InsertNotificationTemplate(ctx, name, id, body)
		if err != nil {
			return err
		}
		if !ok {
			return &core.NotificationTemplateConflictError{Reason: core.TemplateConflictExists}
		}
		doc, err := entryDoc(name, body)
		if err != nil {
			return err
		}
		diff, err := spec.Diff(nil, doc)
		if err != nil {
			return err
		}
		if err := s.auditEntry(ctx, tx, rc, "create", name, diff); err != nil {
			return err
		}
		out, err = s.readBack(ctx, tx, name, cps)
		return err
	})
	if err != nil {
		return core.NotificationTemplate{}, err
	}
	s.logger.InfoContext(ctx, "notification template saved", "op", "create", "template", name, "version", out.Version, "request_id", rc.RequestID)
	return out, nil
}

// SaveNotificationTemplate saves the body at version + 1 when ifMatch is the entry's id and
// version (T11-005); the stored body writes nothing (Changed false).
func (s *Service) SaveNotificationTemplate(ctx context.Context, rc *core.RequestCtx, name string, ifMatch core.TemplateTag, body string) (core.NotificationTemplateSaveResult, error) {
	var res core.NotificationTemplateSaveResult
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		rows, cps, err := s.libraryState(ctx, tx)
		if err != nil {
			return err
		}
		r, ok := find(rows, name)
		if !ok {
			return core.ErrNotFound
		}
		if r.ID != ifMatch.ID || r.Version != ifMatch.Version {
			return s.staleEntry(r, rows, cps)
		}
		if r.Body == body {
			res.Template = s.entryView(r, rows, cps)
			return errLibraryUnchanged
		}
		before := named(rows)
		nt := model.NamedTemplate{Name: name, Body: body, ID: r.ID, Version: r.Version + 1}
		after := make([]model.NamedTemplate, 0, len(before))
		for _, x := range before {
			if x.Name == name {
				x = nt
			}
			after = append(after, x)
		}
		if err := s.checkWrite(&nt, before, after, cps); err != nil {
			return err
		}
		ok, err = tx.UpdateNotificationTemplate(ctx, name, r.ID, r.Version, body)
		if err != nil {
			return err
		}
		if !ok {
			return s.staleEntry(r, rows, cps) // not reached under the lock
		}
		from, err := entryDoc(name, r.Body)
		if err != nil {
			return err
		}
		to, err := entryDoc(name, body)
		if err != nil {
			return err
		}
		diff, err := spec.Diff(from, to)
		if err != nil {
			return err
		}
		if err := s.auditEntry(ctx, tx, rc, "update", name, diff); err != nil {
			return err
		}
		res.Changed = true
		res.Template, err = s.readBack(ctx, tx, name, cps)
		return err
	})
	if errors.Is(err, errLibraryUnchanged) {
		return res, nil
	}
	if err != nil {
		return core.NotificationTemplateSaveResult{}, err
	}
	s.logger.InfoContext(ctx, "notification template saved", "op", "update", "template", name, "version", res.Template.Version,
		"request_id", rc.RequestID)
	return res, nil
}

// DeleteNotificationTemplate deletes the entry when ifMatch is its id and version, unless a saved
// override or entry calls anything it provides. The audit diff tests the deleted document, then
// replaces it with null: the body stays in the chain (T11-017).
func (s *Service) DeleteNotificationTemplate(ctx context.Context, rc *core.RequestCtx, name string, ifMatch core.TemplateTag) error {
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		rows, cps, err := s.libraryState(ctx, tx)
		if err != nil {
			return err
		}
		r, ok := find(rows, name)
		if !ok {
			return core.ErrNotFound
		}
		if r.ID != ifMatch.ID || r.Version != ifMatch.Version {
			return s.staleEntry(r, rows, cps)
		}
		before := named(rows)
		after := slices.DeleteFunc(slices.Clone(before), func(x model.NamedTemplate) bool { return x.Name == name })
		if err := s.checkWrite(nil, before, after, cps); err != nil {
			return err
		}
		ok, err = tx.DeleteNotificationTemplate(ctx, name, r.ID, r.Version)
		if err != nil {
			return err
		}
		if !ok {
			return s.staleEntry(r, rows, cps) // not reached under the lock
		}
		doc, err := entryDoc(name, r.Body)
		if err != nil {
			return err
		}
		diff, err := spec.Canonical([]any{map[string]any{"op": "test", "path": "", "value": json.RawMessage(doc)},
			map[string]any{"op": "replace", "path": "", "value": nil}})
		if err != nil {
			return err
		}
		return s.auditEntry(ctx, tx, rc, "delete", name, diff)
	})
	if err != nil {
		return err
	}
	s.logger.InfoContext(ctx, "notification template deleted", "op", "delete", "template", name, "request_id", rc.RequestID)
	return nil
}

// storedLibrary is a contact point save's library (§4.2): the lock shared until COMMIT, then the
// library compiled (uncached). A library that does not compile is none: the overrides are checked
// against the defaults alone, and the failure is logged.
func (s *Service) storedLibrary(ctx context.Context, tx *store.OrgTx) (*templates.Library, error) {
	if err := tx.ShareTemplateLibrary(ctx); err != nil {
		return nil, err
	}
	rows, err := tx.NotificationTemplateBodies(ctx)
	if err != nil {
		return nil, err
	}
	call(s.hooks.afterLibraryRead)
	if len(rows) == 0 {
		return nil, nil
	}
	lib, cerr := s.eng.Compile(named(rows))
	if cerr != nil {
		// The organisation and the code only: never a template name, source or value.
		code := string(gotmpl.CodeParse)
		var te *gotmpl.Error
		if errors.As(cerr, &te) {
			code = string(te.Code)
		}
		s.logger.WarnContext(ctx, "alerting_template_library_unusable", "org", tx.OrgID().String(), "code", code)
		return nil, nil
	}
	return lib, nil
}

// previewLibrary reads the organisation's library for a preview, in the policy's transaction.
func previewLibrary(ctx context.Context, tx *store.OrgTx) ([]model.NamedTemplate, error) {
	rows, err := tx.NotificationTemplateBodies(ctx)
	if err != nil {
		return nil, err
	}
	return named(rows), nil
}
