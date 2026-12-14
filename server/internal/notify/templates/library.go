package templates

import (
	"container/list"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The template library (#628, T16 §4.11, ALR-064): an organisation's named Go template sources,
// compiled with the defaults into one immutable set that overrides join (Set.With). The save
// check is static (nothing executes: a fragment's dot may be one alert); the render cache is
// keyed by the organisation and the rows' ids and versions.

// The template library's limits and the render cache's bounds.
const (
	MaxLibraryTemplates = 100
	MaxLibraryBody      = 65536
	MaxLibraryBytes     = 512 << 10
	libraryCacheBytes   = 32 << 20
	libraryCacheEntries = 512
	maxRefs             = 100
)

// entryName is a library entry's name (the table's CHECK and the API's pattern).
var entryName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)

// Library is an organisation's compiled library: the defaults and every entry in one immutable
// set. A broken library (its rows do not compile together, e.g. under a binary of another
// release) renders the defaults alone: every override call into it is exec.
type Library struct {
	key    string
	set    *gotmpl.Set
	bytes  int
	broken bool
}

// LibraryKey is the library's cache key: hex SHA-256 of the organisation and the rows' (id,
// version) in id order.
func (l *Library) LibraryKey() string { return l.key }

// libraryOf is the usable library of a render input; nil for none, a typed nil or a broken one.
func libraryOf(l model.Library) *Library {
	if x, ok := l.(*Library); ok && x != nil && !x.broken {
		return x
	}
	return nil
}

// base is the set overrides join: the library's, else the defaults'.
func (e *Engine) base(l model.Library) *gotmpl.Set {
	if x := libraryOf(l); x != nil {
		return x.set
	}
	return e.set
}

// Compile compiles the defaults and ts into one set, uncached. A failure is the first source's
// *gotmpl.Error that did not add (a syntax error, a forbidden form, a template defined twice).
func (e *Engine) Compile(ts []model.NamedTemplate) (*Library, error) {
	src := make(map[string]string, len(ts))
	n := 0
	for _, t := range ts {
		src[t.Name] = t.Body
		n += len(t.Body)
	}
	set, err := e.set.WithAll(src)
	if err != nil {
		var te *gotmpl.Error
		if errors.As(err, &te) {
			return nil, te
		}
		return nil, &gotmpl.Error{Code: gotmpl.CodeParse}
	}
	return &Library{set: set, bytes: n}, nil
}

// libraryKey is the cache key of org's rows ts.
func libraryKey(org core.OrgID, ts []model.NamedTemplate) string {
	sorted := slices.Clone(ts)
	slices.SortFunc(sorted, func(a, b model.NamedTemplate) int { return strings.Compare(string(a.ID[:]), string(b.ID[:])) })
	h := sha256.New()
	h.Write(org[:])
	var v [8]byte
	for _, t := range sorted {
		h.Write(t.ID[:])
		binary.BigEndian.PutUint64(v[:], uint64(t.Version)) // #nosec G115 -- a version is ≥ 1 (CHECK)
		h.Write(v[:])
	}
	return hex.EncodeToString(h.Sum(nil))
}

// libraryCache is the LRU of compiled libraries, bounded by entries and by bytes of source.
type libraryCache struct {
	ll    *list.List // front: most recently used; values *Library
	byKey map[string]*list.Element
	bytes int
}

// ResolveLibrary is the library of org's rows ts (the render's one statement read them), from
// the cache or compiled once; nil when ts is empty. A library that does not compile is cached
// broken, logged alerting_template_library_unusable (organisation and code only), and renders
// the defaults alone. The cache holds at most 512 libraries and 32 MiB of their source.
func (e *Engine) ResolveLibrary(org core.OrgID, ts []model.NamedTemplate) model.Library {
	if len(ts) == 0 {
		return nil
	}
	key := libraryKey(org, ts)
	e.cacheMu.Lock()
	if el, ok := e.cache.byKey[key]; ok {
		e.cache.ll.MoveToFront(el)
		l, _ := el.Value.(*Library)
		e.cacheMu.Unlock()
		return l
	}
	e.cacheMu.Unlock()
	// Compiled outside the lock: one organisation's compile never holds up another's render.
	e.compiles.Add(1)
	l, err := e.Compile(ts)
	if err != nil {
		var te *gotmpl.Error
		code := string(gotmpl.CodeParse)
		if errors.As(err, &te) {
			code = string(te.Code)
		}
		e.logger.Warn("alerting_template_library_unusable", "org", org.String(), "code", code)
		n := 0
		for _, t := range ts {
			n += len(t.Body)
		}
		l = &Library{bytes: n, broken: true}
	}
	l.key = key
	e.cacheMu.Lock()
	defer e.cacheMu.Unlock()
	if el, ok := e.cache.byKey[key]; ok { // compiled concurrently: keep the first
		e.cache.ll.MoveToFront(el)
		x, _ := el.Value.(*Library)
		return x
	}
	e.cache.byKey[key] = e.cache.ll.PushFront(l)
	e.cache.bytes += l.bytes
	for e.cache.ll.Len() > 1 && (e.cache.ll.Len() > libraryCacheEntries || e.cache.bytes > libraryCacheBytes) {
		back := e.cache.ll.Back()
		old, _ := e.cache.ll.Remove(back).(*Library)
		delete(e.cache.byKey, old.key)
		e.cache.bytes -= old.bytes
	}
	return l
}

// LibraryIssue is one save check failure of a library entry: Pointer /name or /body, Key the
// message key after "template.".
type LibraryIssue struct{ Pointer, Key string }

// OverrideRef is a saved contact point's overrides.
type OverrideRef struct {
	UID string
	O   model.TemplateOverrides
}

// reserved reports whether name is the defaults' or the renderer's: a default template's name,
// the prefixes pulsus., override. and defaults/, and html.
func (e *Engine) reserved(name string) bool {
	return e.set.Has(name) || name == "html" || strings.HasPrefix(name, "pulsus.") || strings.HasPrefix(name, "override.") ||
		strings.HasPrefix(name, "defaults/")
}

// shapes is the shape of each entry of a library, by name; an entry that does not parse provides
// its name alone and calls nothing.
func (e *Engine) shapes(ts []model.NamedTemplate) map[string]gotmpl.Shape {
	out := make(map[string]gotmpl.Shape, len(ts))
	for _, t := range ts {
		sh, err := e.set.Inspect(t.Name, t.Body)
		if err != nil {
			sh = gotmpl.Shape{Provides: []string{t.Name}}
		}
		out[t.Name] = sh
	}
	return out
}

// providedBy is the entry of shapes, other than self, that provides name ("" none).
func providedBy(shapes map[string]gotmpl.Shape, self, name string) string {
	names := make([]string, 0, len(shapes))
	for n := range shapes {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if n != self && slices.Contains(shapes[n].Provides, name) {
			return n
		}
	}
	return ""
}

// CheckLibrary is the static save check of a library write (§3.3): the issues of changed (nil on
// a delete) within after, sorted by pointer; when there are none, the referrers the write breaks
// going from before to after: every other entry whose calls resolve in before and not in after,
// and every saved override member that compiles under before and not under after. Nothing
// executes.
func (e *Engine) CheckLibrary(changed *model.NamedTemplate, before, after []model.NamedTemplate, cps []OverrideRef) ([]LibraryIssue, core.TemplateRefs) {
	if changed != nil {
		if issues := e.checkEntry(*changed, after); len(issues) > 0 {
			return issues, core.TemplateRefs{}
		}
	}
	return nil, e.referrers(changed, before, after, cps)
}

// checkEntry is the issues of c within after.
func (e *Engine) checkEntry(c model.NamedTemplate, after []model.NamedTemplate) []LibraryIssue {
	var out []LibraryIssue
	add := func(ptr, key string) {
		if !slices.Contains(out, LibraryIssue{Pointer: ptr, Key: key}) {
			out = append(out, LibraryIssue{Pointer: ptr, Key: key})
		}
	}
	shapes := e.shapes(after)
	switch {
	case !entryName.MatchString(c.Name):
		add("/name", "name.invalid")
	case e.reserved(c.Name):
		add("/name", "name.reserved")
	case providedBy(shapes, c.Name, c.Name) != "":
		add("/name", "name.taken")
	}
	if len(after) > MaxLibraryTemplates {
		add("/name", "limit.count")
	}
	sh, err := e.set.Inspect(c.Name, c.Body)
	switch {
	case len(c.Body) < 1 || len(c.Body) > MaxLibraryBody || !utf8.ValidString(c.Body) || err != nil:
		add("/body", "body.invalid")
	default:
		for _, p := range sh.Provides {
			if p == c.Name {
				continue
			}
			if e.reserved(p) {
				add("/body", "define.reserved")
			} else if providedBy(shapes, c.Name, p) != "" {
				add("/body", "define.taken")
			}
		}
		for _, call := range sh.Calls {
			if !e.set.Has(call) && !slices.Contains(sh.Provides, call) && providedBy(shapes, c.Name, call) == "" {
				add("/body", "body.unresolved")
			}
		}
	}
	total := 0
	for _, t := range after {
		total += len(t.Body)
	}
	if total > MaxLibraryBytes {
		add("/body", "limit.size")
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Pointer < out[j].Pointer })
	return out
}

// referrers is CheckLibrary's referrers of a write without issues.
func (e *Engine) referrers(changed *model.NamedTemplate, before, after []model.NamedTemplate, cps []OverrideRef) core.TemplateRefs {
	var refs core.TemplateRefs
	bShapes, aShapes := e.shapes(before), e.shapes(after)
	resolves := func(shapes map[string]gotmpl.Shape, sh gotmpl.Shape, self string) bool {
		for _, call := range sh.Calls {
			if !e.set.Has(call) && !slices.Contains(sh.Provides, call) && providedBy(shapes, self, call) == "" {
				return false
			}
		}
		return true
	}
	for _, t := range after {
		if changed != nil && t.Name == changed.Name {
			continue
		}
		if sh := aShapes[t.Name]; resolves(bShapes, sh, t.Name) && !resolves(aShapes, sh, t.Name) {
			refs.Templates = append(refs.Templates, t.Name)
		}
	}
	if len(cps) > 0 {
		var bSet, aSet *gotmpl.Set
		if l, err := e.Compile(before); err == nil {
			bSet = l.set
		}
		if l, err := e.Compile(after); err == nil {
			aSet = l.set
		}
		for _, cp := range cps {
			for _, m := range []struct {
				name string
				src  *string
			}{{overrideTitle, cp.O.Title}, {overrideText, cp.O.Text}} {
				if m.src != nil && compiles(bSet, m.name, *m.src) && !compiles(aSet, m.name, *m.src) {
					refs.ContactPoints = append(refs.ContactPoints, cp.UID)
					break
				}
			}
		}
	}
	refs.ContactPoints, refs.Templates = capRefs(refs.ContactPoints), capRefs(refs.Templates)
	return refs
}

// compiles reports whether an override member joins set (no non-empty template defined twice)
// and every name it calls resolves in the set with its own defines.
func compiles(set *gotmpl.Set, name, src string) bool {
	if set == nil {
		return false
	}
	joined, err := set.With(name, src)
	if err != nil {
		return false
	}
	sh, err := set.Inspect(name, src)
	if err != nil {
		return false
	}
	for _, call := range sh.Calls {
		if !joined.Has(call) {
			return false
		}
	}
	return true
}

// capRefs sorts, dedupes and keeps at most 100 references (nil when none).
func capRefs(xs []string) []string {
	if len(xs) == 0 {
		return nil
	}
	slices.Sort(xs)
	xs = slices.Compact(xs)
	return xs[:min(len(xs), maxRefs)]
}

// Inspect is gotmpl.Set.Inspect with the template functions (the defaults' set unchanged).
func (e *Engine) Inspect(name, src string) (gotmpl.Shape, error) { return e.set.Inspect(name, src) }

// PreviewDraft is the preview with a draft library entry (§3.5): the draft replaces the stored
// entry of its name, or is added. A draft that fails the save check lists each issue as an error
// of template library (parse and forbidden positioned, any other issue forbidden at 0), and the
// stored library renders (ok false); a clean draft renders with an uncached compile of the
// stored library and the draft.
func (e *Engine) PreviewDraft(ctx context.Context, kind string, o model.TemplateOverrides, stored []model.NamedTemplate, draft model.NamedTemplate,
	p redact.Policy) (PreviewResult, error) {
	after := make([]model.NamedTemplate, 0, len(stored)+1)
	for _, t := range stored {
		if t.Name != draft.Name {
			after = append(after, t)
		}
	}
	after = append(after, draft)
	issues, _ := e.CheckLibrary(&draft, stored, after, nil)
	if len(issues) == 0 {
		if lib, err := e.Compile(after); err == nil {
			return e.Preview(ctx, kind, o, lib, p)
		}
		issues = []LibraryIssue{{Pointer: "/body", Key: "body.invalid"}}
	}
	var lib *Library
	if len(stored) > 0 {
		lib, _ = e.Compile(stored) // a stored library that does not compile renders the defaults
	}
	res, err := e.Preview(ctx, kind, o, lib, p)
	if err != nil {
		return PreviewResult{}, err
	}
	res.OK = false
	for _, is := range issues {
		pe := PreviewError{Template: "library", Code: string(gotmpl.CodeForbidden)}
		if is.Key == "body.invalid" {
			var te *gotmpl.Error
			if _, err := e.set.Inspect(draft.Name, draft.Body); errors.As(err, &te) {
				pe.Code, pe.Context = string(te.Code), te.Context
				pe.Line, pe.Col = position(te.Loc)
			}
		}
		res.Errors = append(res.Errors, pe)
	}
	return res, nil
}
