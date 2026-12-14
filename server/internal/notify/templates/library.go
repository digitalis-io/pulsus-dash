package templates

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The template library's limits (#628, T16 §4.11) and the render cache's bounds.
const (
	MaxLibraryTemplates = 100
	MaxLibraryBody      = 65536
	MaxLibraryBytes     = 512 << 10
	libraryCacheBytes   = 32 << 20
	libraryCacheEntries = 512
)

// Library is an organisation's compiled library: the defaults and every entry in one immutable
// set. A broken library renders the defaults alone.
type Library struct {
	key    string
	set    *gotmpl.Set
	bytes  int
	broken bool
}

// LibraryKey is the library's cache key.
func (l *Library) LibraryKey() string { return l.key }

// Compile compiles the defaults and ts into one set, uncached.
func (e *Engine) Compile(ts []model.NamedTemplate) (*Library, error) {
	return nil, errors.New("templates: not implemented")
}

// ResolveLibrary is the cached compile of ts for org; nil when ts is empty.
func (e *Engine) ResolveLibrary(org core.OrgID, ts []model.NamedTemplate) model.Library {
	return nil
}

// LibraryIssue is one save check failure of a library entry: Pointer /name or /body, Key the
// message key after "template.".
type LibraryIssue struct{ Pointer, Key string }

// OverrideRef is a saved contact point's overrides.
type OverrideRef struct {
	UID string
	O   model.TemplateOverrides
}

// CheckLibrary is the static save check of a library write.
func (e *Engine) CheckLibrary(changed *model.NamedTemplate, before, after []model.NamedTemplate, cps []OverrideRef) ([]LibraryIssue, core.TemplateRefs) {
	return nil, core.TemplateRefs{}
}

// Inspect is gotmpl.Set.Inspect over the defaults' set.
func (e *Engine) Inspect(name, src string) (gotmpl.Shape, error) { return e.set.Inspect(name, src) }

// PreviewDraft is Preview with the stored library and draft applied.
func (e *Engine) PreviewDraft(ctx context.Context, kind string, o model.TemplateOverrides, stored []model.NamedTemplate, draft model.NamedTemplate,
	p redact.Policy) (PreviewResult, error) {
	return e.Preview(ctx, kind, o, nil, p)
}
