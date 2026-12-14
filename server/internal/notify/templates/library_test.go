package templates

import (
	"context"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// nt is a library entry at version 1 with a fresh id.
func nt(name, body string) model.NamedTemplate {
	return model.NamedTemplate{Name: name, Body: body, ID: uuid.New(), Version: 1}
}

// withEntry is lib with x added, or replacing the entry of its name.
func withEntry(lib []model.NamedTemplate, x model.NamedTemplate) []model.NamedTemplate {
	out := make([]model.NamedTemplate, 0, len(lib)+1)
	for _, l := range lib {
		if l.Name != x.Name {
			out = append(out, l)
		}
	}
	return append(out, x)
}

func compiled(t *testing.T, e *Engine, ts ...model.NamedTemplate) *Library {
	t.Helper()
	l, err := e.Compile(ts)
	if err != nil {
		t.Fatalf("compile: %v", err)
	}
	return l
}

// TestCheckLibrary (ALR-064, #628 §3.3): the static save check's message keys.
func TestCheckLibrary(t *testing.T) {
	e := New()
	name := func(k string) []LibraryIssue { return []LibraryIssue{{Pointer: "/name", Key: k}} }
	body := func(k string) []LibraryIssue { return []LibraryIssue{{Pointer: "/body", Key: k}} }
	var hundred, eight []model.NamedTemplate
	for i := range 100 {
		hundred = append(hundred, nt("t"+strconv.Itoa(i), "x"))
	}
	for i := range 8 {
		eight = append(eight, nt("s"+strconv.Itoa(i), strings.Repeat("x", 60<<10)))
	}
	for _, tc := range []struct {
		name    string
		before  []model.NamedTemplate
		changed model.NamedTemplate
		want    []LibraryIssue
	}{
		{"default name", nil, nt("pulsus.title", "x"), name("name.reserved")},
		{"override prefix", nil, nt("override.x", "x"), name("name.reserved")},
		{"html", nil, nt("html", "x"), name("name.reserved")},
		{"pattern", nil, nt("a b", "x"), name("name.invalid")},
		{"reserved define", nil, nt("glyphs", `{{ define "pulsus.glyph" }}x{{ end }}`), body("define.reserved")},
		{"define twice", []model.NamedTemplate{nt("a", `{{ define "x" }}1{{ end }}`)}, nt("b", `{{ define "x" }}2{{ end }}`), body("define.taken")},
		{"name defined", []model.NamedTemplate{nt("z", `{{ define "y" }}1{{ end }}`)}, nt("y", "x"), name("name.taken")},
		{"count", hundred, nt("t100", "x"), name("limit.count")},
		{"size", eight, nt("s8", strings.Repeat("x", 60<<10)), body("limit.size")},
		{"unresolved", nil, nt("m", `{{ template "missing" . }}`), body("body.unresolved")},
		{"too large", nil, nt("big", strings.Repeat("x", MaxLibraryBody+1)), body("body.invalid")},
		{"parse", nil, nt("p", "{{"), body("body.invalid")},
		{"forbidden", nil, nt("f", "{{ now }}"), body("body.invalid")},
		{"valid", []model.NamedTemplate{nt("sig", "— on-call")}, nt("footer", `{{ template "sig" . }} {{ template "pulsus.title" . }}`), nil},
	} {
		changed := tc.changed
		issues, refs := e.CheckLibrary(&changed, tc.before, withEntry(tc.before, changed), nil)
		if !reflect.DeepEqual(issues, tc.want) || !refs.IsZero() {
			t.Errorf("%s: %v %+v, want %v", tc.name, issues, refs, tc.want)
		}
	}
}

// TestCheckLibraryReferrers (ALR-064, #628 review r1 #2): a write's referrers are the entries
// whose calls stop resolving and the saved overrides that stop compiling, a define collision
// included; an override already broken is none.
func TestCheckLibraryReferrers(t *testing.T) {
	e := New()
	shared := nt("shared", `{{ define "footer" }}— on-call{{ end }}shared`)
	b := nt("b", `{{ template "footer" . }}`)
	before := []model.NamedTemplate{shared, b}
	cps := []OverrideRef{
		{UID: "cp1", O: model.TemplateOverrides{Text: ptr(`{{ template "footer" . }}`)}},
		{UID: "cp2", O: model.TemplateOverrides{Title: ptr(`{{ template "gone" . }}`)}},
	}
	updated := shared
	updated.Body, updated.Version = "shared", 2
	issues, refs := e.CheckLibrary(&updated, before, withEntry(before, updated), cps)
	if len(issues) != 0 || !reflect.DeepEqual(refs, core.TemplateRefs{ContactPoints: []string{"cp1"}, Templates: []string{"b"}}) {
		t.Errorf("update: %v %+v, want refs {[cp1] [b]}", issues, refs)
	}
	// Delete: the same referrers.
	if _, refs := e.CheckLibrary(nil, before, []model.NamedTemplate{b}, cps); !reflect.DeepEqual(refs.ContactPoints, []string{"cp1"}) {
		t.Errorf("delete: %+v, want cp1", refs)
	}
	// An override defining and calling sig stops compiling when an entry defines sig too.
	cp4 := []OverrideRef{{UID: "cp4", O: model.TemplateOverrides{Text: ptr(`{{ define "sig" }}mine{{ end }}{{ template "sig" . }}`)}}}
	sig2 := nt("sig2", `{{ define "sig" }}theirs{{ end }}`)
	issues, refs = e.CheckLibrary(&sig2, nil, []model.NamedTemplate{sig2}, cp4)
	if len(issues) != 0 || !reflect.DeepEqual(refs, core.TemplateRefs{ContactPoints: []string{"cp4"}}) {
		t.Errorf("collision: %v %+v, want refs {[cp4] []}", issues, refs)
	}
}

// footerBody is the entry footer: it defines footer, the team label after a dash.
const footerBody = `{{ define "footer" }}— {{ .CommonLabels.team }}{{ end }}`

// TestRenderWithLibrary (ALR-064): an override calls a library template in the kind's mode; with
// no library, or a broken one, the call is exec and the default renders, flagged.
func TestRenderWithLibrary(t *testing.T) {
	e := New()
	lib := e.ResolveLibrary(core.OrgID(uuid.New()), []model.NamedTemplate{nt("footer", footerBody)})
	o := model.TemplateOverrides{Text: ptr(`{{ template "footer" . }}`)}
	out, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: Sample(), Receiver: "r", Overrides: o, Library: lib}, redact.Default())
	if err != nil || out.Text != "— payments" || out.Fallback != "" {
		t.Errorf("webhook: %q %q %v, want — payments", out.Text, out.Fallback, err)
	}
	n := sampleWith(map[string]string{"team": "a<b"})
	out, err = e.Render(context.Background(), model.RenderInput{Kind: "slack", N: n, Receiver: "r", Overrides: o, Library: lib}, redact.Default())
	if err != nil || out.Text != "— a&lt;b" {
		t.Errorf("slack: %q %v, want — a&lt;b", out.Text, err)
	}
	def, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: Sample(), Receiver: "r"}, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	broken := e.ResolveLibrary(core.OrgID(uuid.New()), []model.NamedTemplate{nt("footer", "{{")})
	for name, l := range map[string]model.Library{"none": nil, "broken": broken} {
		out, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: Sample(), Receiver: "r", Overrides: o, Library: l}, redact.Default())
		if err != nil || out.Fallback != "exec" || out.Text != def.Text {
			t.Errorf("%s library: fallback %q text %q (%v), want exec and the default", name, out.Fallback, out.Text, err)
		}
	}
}

// TestLibraryRedaction (ALR-067, T16-019): a library template's values pass the caller's policy
// hook and the finishing: no address reaches any output.
func TestLibraryRedaction(t *testing.T) {
	e := New()
	body := `{{ define "footer" }}owner {{ .CommonLabels.owner }} {{ "ops@example.test" }}{{ end }}`
	ts := []model.NamedTemplate{nt("footer", body)}
	lib := compiled(t, e, ts...)
	n := sampleWith(map[string]string{"owner": "oncall@example.test"})
	o := model.TemplateOverrides{Title: ptr(`{{ template "footer" . }}`), Text: ptr(`{{ template "footer" . }}`)}
	out, err := e.Render(context.Background(), model.RenderInput{Kind: "email", N: n, Receiver: "r", Overrides: o, Library: lib}, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	pre, err := e.Preview(context.Background(), "email", o, lib, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.Text, "owner [redacted") {
		t.Errorf("text %q, want the footer masked", out.Text)
	}
	for _, s := range []string{out.Title, out.Text, out.HTML, pre.Outputs.Title, pre.Outputs.Text, pre.Outputs.HTML, pre.Outputs.SMS} {
		for _, leak := range []string{"oncall@example.test", "ops@example.test"} {
			if strings.Contains(s, leak) {
				t.Errorf("%q leaks %q", s, leak)
			}
		}
	}
}

// TestLibraryBudgetShared (T16-020): a library template runs in its caller's budget.
func TestLibraryBudgetShared(t *testing.T) {
	e := New()
	lib := compiled(t, e, nt("footer", `{{ define "footer" }}{{ range 1000000 }}x{{ end }}{{ end }}`))
	def, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: Sample(), Receiver: "r"}, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	out, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: Sample(), Receiver: "r",
		Overrides: model.TemplateOverrides{Text: ptr(`{{ template "footer" . }}`)}, Library: lib}, redact.Default())
	if err != nil || out.Fallback != "steps" || out.Text != def.Text {
		t.Errorf("fallback %q (%v), text default %v; want steps and the default", out.Fallback, err, out.Text == def.Text)
	}
}

// TestResolveLibraryCache (#628 §3.3): one compile per (org, rows' ids and versions); a new
// version compiles its own body; another organisation never shares a set; the cache evicts the
// least recently used past 32 MiB of source.
func TestResolveLibraryCache(t *testing.T) {
	e := New()
	org, other := core.OrgID(uuid.New()), core.OrgID(uuid.New())
	v1 := nt("footer", `{{ define "footer" }}v1{{ end }}`)
	o := model.TemplateOverrides{Text: ptr(`{{ template "footer" . }}`)}
	render := func(l model.Library) string {
		out, err := e.Render(context.Background(), model.RenderInput{Kind: "webhook", N: Sample(), Receiver: "r", Overrides: o, Library: l}, redact.Default())
		if err != nil {
			t.Fatal(err)
		}
		return out.Text
	}
	a := e.ResolveLibrary(org, []model.NamedTemplate{v1})
	b := e.ResolveLibrary(org, []model.NamedTemplate{v1})
	if e.compiles.Load() != 1 || a == nil || a != b {
		t.Fatalf("same rows: %d compiles, %v %v", e.compiles.Load(), a, b)
	}
	v2 := v1
	v2.Version, v2.Body = 2, `{{ define "footer" }}v2{{ end }}`
	if l := e.ResolveLibrary(org, []model.NamedTemplate{v2}); e.compiles.Load() != 2 || render(l) != "v2" {
		t.Errorf("v2: %d compiles, text %q", e.compiles.Load(), render(l))
	}
	if l := e.ResolveLibrary(other, []model.NamedTemplate{v1}); e.compiles.Load() != 3 || l == a {
		t.Errorf("another org: %d compiles, shared %v", e.compiles.Load(), l == a)
	}
	if e.ResolveLibrary(org, nil) != nil {
		t.Error("no rows: a library")
	}
	// 33 MiB of other libraries (512 KiB each) evict the first.
	big := strings.Repeat("x", 64<<10)
	for i := range 66 {
		ts := make([]model.NamedTemplate, 0, 8)
		for j := range 8 {
			ts = append(ts, nt("e"+strconv.Itoa(j), big))
		}
		e.ResolveLibrary(core.OrgID(uuid.New()), ts)
		_ = i
	}
	n := e.compiles.Load()
	if e.ResolveLibrary(org, []model.NamedTemplate{v1}); e.compiles.Load() != n+1 {
		t.Errorf("the first library was not evicted: %d compiles after %d", e.compiles.Load(), n)
	}
}

// TestPreviewLibraryDraft (ALR-064, #628 §3.5): a draft entry that fails the save check is an
// error of template library, positioned, and the stored library renders; a clean draft renders.
func TestPreviewLibraryDraft(t *testing.T) {
	e := New()
	stored := []model.NamedTemplate{nt("footer", `{{ define "footer" }}stored{{ end }}`)}
	o := model.TemplateOverrides{Text: ptr(`{{ template "footer" . }}`)}
	res, err := e.PreviewDraft(context.Background(), "webhook", o, stored, model.NamedTemplate{Name: "footer", Body: "{{ .Foo"}, redact.Default())
	want := PreviewError{Template: "library", Code: "parse", Line: 1, Col: 0, Context: "{{ .Foo"}
	if err != nil || res.OK || len(res.Errors) != 1 || res.Errors[0] != want || res.Outputs.Text != "stored" {
		t.Errorf("bad draft: %+v %v, want ok false, %+v, the stored output", res, err, want)
	}
	res, err = e.PreviewDraft(context.Background(), "webhook", o, stored, model.NamedTemplate{Name: "footer", Body: `{{ define "footer" }}draft {{ .Status }}{{ end }}`},
		redact.Default())
	if err != nil || !res.OK || res.Outputs.Text != "draft firing" {
		t.Errorf("clean draft: %+v %v, want draft firing", res, err)
	}
}
