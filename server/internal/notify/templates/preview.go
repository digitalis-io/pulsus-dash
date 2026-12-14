package templates

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// MaxTemplateBytes is the largest override.
const MaxTemplateBytes = 16384

// PreviewOutputs are a preview's finished outputs; HTML is "" for a kind without one. Push is the
// sample's push body (#630).
type PreviewOutputs struct {
	Title, Text, HTML, SMS, Push string
}

// PreviewError is one override's failure: which (title or text), its code and position, and at
// most 80 bytes of the template source. Never data.
type PreviewError struct {
	Template  string
	Code      string
	Line, Col int
	Context   string
}

// PreviewResult is a preview. OK is false when an override failed; Fallback is its code and the
// outputs are the defaults'.
type PreviewResult struct {
	OK       bool
	Fallback string
	Outputs  PreviewOutputs
	Errors   []PreviewError
}

// position splits an Error's location "name:line[:col]".
func position(loc string) (int, int) {
	parts := strings.Split(loc, ":")
	nums := []int{}
	for i := len(parts) - 1; i >= 1 && len(nums) < 2; i-- {
		n, err := strconv.Atoi(parts[i])
		if err != nil {
			break
		}
		nums = append([]int{n}, nums...)
	}
	switch len(nums) {
	case 2:
		return nums[0], nums[1]
	case 1:
		return nums[0], 0
	}
	return 0, 0
}

// check runs one override on Sample() as the kind would, joined to base, under p.
func (e *Engine) check(ctx context.Context, base *gotmpl.Set, member, src, kind string, p redact.Policy) *gotmpl.Error {
	d, err := buildData(Sample(), "Preview", SampleURL, false, p)
	if err != nil {
		return &gotmpl.Error{Code: gotmpl.CodeExec}
	}
	mode := gotmpl.ModeText
	if member == "text" {
		mode = specOf(kind).mode
	}
	name := overrideTitle
	if member == "text" {
		name = overrideText
	}
	_, err = runOverride(ctx, base, name, src, d, gotmpl.Options{Mode: mode, Limits: gotmpl.DefaultLimits, Hook: hook(p)})
	var te *gotmpl.Error
	if errors.As(err, &te) {
		return te
	}
	if err != nil {
		return &gotmpl.Error{Code: gotmpl.CodeExec}
	}
	return nil
}

// budget reports whether a code is a budget's.
func budget(c gotmpl.Code) bool {
	switch c {
	case gotmpl.CodeSteps, gotmpl.CodeOutput, gotmpl.CodeMemory, gotmpl.CodeDepth, gotmpl.CodeDeadline:
		return true
	}
	return false
}

// Validate checks overrides at save (§4.2): each member must be 1 to 16384 bytes of UTF-8, parse,
// use no forbidden form, name only templates that resolve in the defaults, lib (the organisation's
// stored library, #628; nil none) or its own defines (a static check: a branch the sample never
// runs too), and execute on Sample() for every kind, joined to lib. A failure is
// contact.templates.<member>.invalid, or .budget for a budget.
func (e *Engine) Validate(kinds []string, o model.TemplateOverrides, lib *Library) []core.FieldIssue {
	if len(kinds) == 0 {
		kinds = []string{"webhook"}
	}
	base := e.set
	if lib != nil && !lib.broken {
		base = lib.set
	}
	var out []core.FieldIssue
	for _, m := range []struct {
		name string
		src  *string
	}{{"title", o.Title}, {"text", o.Text}} {
		if m.src == nil {
			continue
		}
		ptr, key := "/templates/"+m.name, "contact.templates."+m.name+".invalid"
		if len(*m.src) < 1 || len(*m.src) > MaxTemplateBytes || !utf8.ValidString(*m.src) || !resolved(base, "override."+m.name, *m.src) {
			out = append(out, core.FieldIssue{Pointer: ptr, Key: key})
			continue
		}
		for _, k := range kinds {
			if te := e.check(context.Background(), base, m.name, *m.src, k, redact.Default()); te != nil {
				if budget(te.Code) {
					key = "contact.templates." + m.name + ".budget"
				}
				out = append(out, core.FieldIssue{Pointer: ptr, Key: key})
				break
			}
		}
	}
	return out
}

// resolved reports whether every name an override calls is a template of base or one it defines;
// a source that does not parse is left to the execution's check.
func resolved(base *gotmpl.Set, name, src string) bool {
	sh, err := base.Inspect(name, src)
	if err != nil {
		return true
	}
	for _, c := range sh.Calls {
		if !base.Has(c) && !slices.Contains(sh.Provides, c) {
			return false
		}
	}
	return true
}

// Preview renders Sample() for kind with the overrides under p, as the worker would (not a test
// job), once, with lib (the organisation's library, #628; nil none): the outputs (the push with PushBase SampleURL at SampleAt, #630), and the
// diagnostics of the very executions that produced them. A policy failure returns no preview; a
// push link that cannot be built or kept (model.ErrPushLink, model.ErrPushLinkRedacted) fails it
// as ErrRender does.
func (e *Engine) Preview(ctx context.Context, kind string, o model.TemplateOverrides, lib *Library, p redact.Policy) (PreviewResult, error) {
	d, err := buildData(Sample(), "Preview", SampleURL, false, p)
	if err != nil {
		return PreviewResult{}, err
	}
	rctx, cancel := context.WithTimeout(ctx, renderDeadline)
	defer cancel()
	in := model.RenderInput{Kind: kind, N: Sample(), Receiver: "Preview", ExternalURL: SampleURL, Overrides: o, PushBase: SampleURL, At: SampleAt}
	if lib != nil {
		in.Library = lib
	}
	out, runs, err := e.renderSlots(rctx, in, d, p, true)
	if err != nil {
		return PreviewResult{}, err
	}
	res := PreviewResult{OK: true, Fallback: out.Fallback, Errors: []PreviewError{},
		Outputs: PreviewOutputs{Title: out.Title, Text: out.Text, HTML: out.HTML, Push: out.Push}}
	for i, member := range []string{"title", "text"} {
		if f := runs[i].failed; f != nil {
			line, col := position(f.Loc)
			res.OK = false
			res.Errors = append(res.Errors, PreviewError{Template: member, Code: string(f.Code), Line: line, Col: col, Context: f.Context})
		}
	}
	// SMS: plain text, finished at 160. A kind whose text is plain reuses the text's execution;
	// for chat markup the override's own evaluation also gave its plain output, and without an
	// override (or when it fell back, or its plain output overflowed) the plain default runs.
	sms := runs[1].raw
	if specOf(kind).mode != gotmpl.ModeText {
		sms = runs[1].plain
		if !runs[1].plainOK {
			if sms, _, err = e.exec(rctx, slot{def: "pulsus.text", mode: gotmpl.ModeText, limit: SMSLimit}, d, p); err != nil {
				return PreviewResult{}, err
			}
		}
	}
	if res.Outputs.SMS, err = Finish(sms, SMSLimit, false, false, p); err != nil {
		return PreviewResult{}, err
	}
	return res, nil
}
