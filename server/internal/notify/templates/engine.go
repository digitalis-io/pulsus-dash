// Package templates renders notification titles and texts (#573, T16 §4.11, ALR-064, ALR-065,
// T16-019, T16-020, T16-027): the default templates, a contact point's overrides, the data
// model, the finishing of every output and the preview. Redaction runs three times: over the
// data, over each action value (the executor's hook) and over each finished output.
package templates

import (
	"container/list"
	"context"
	"embed"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

//go:embed defaults/*.tmpl
var defaultFS embed.FS

// The output limits (runes) and the test marker (T16-028).
const (
	TitleLimit = 250
	SMSLimit   = 160
	TextLimit  = 256 << 10
	TestPrefix = "[TEST] "
)

// The override template names.
const (
	overrideTitle = "override.title"
	overrideText  = "override.text"
)

// ErrRender is a default template that failed: the job fails with "notification could not be
// rendered".
var ErrRender = errors.New("templates: the default template failed")

// kindSpec is what a kind renders: its title template ("" pulsus.title), its text template and mode, and its
// HTML template ("" none).
type kindSpec struct {
	title string
	text  string
	mode  gotmpl.Mode
	html  string
}

var kinds = map[string]kindSpec{
	"webhook": {text: "pulsus.text", mode: gotmpl.ModeText},
	"slack":   {text: "slack.text", mode: gotmpl.ModeMrkdwn},
	// Named under the reserved prefix pulsus.: a library stored before #755 may hold any other name.
	"teams": {text: "pulsus.teams", mode: gotmpl.ModeText},
	"email": {text: "pulsus.text", mode: gotmpl.ModeText, html: "email.html"},
	// incident.io renders the text as Markdown (#756).
	"incidentio": {text: "pulsus.text", mode: gotmpl.ModeMarkdown},
	// A ticket keeps its summary while alerts come and go (#757): its title has no state and no count.
	"jira": {title: "pulsus.ticket_title", text: "pulsus.text", mode: gotmpl.ModeWiki},
}

// PreviewKinds are the kinds the preview renders.
var PreviewKinds = []string{"email", "slack", "teams", "webhook"}

func specOf(kind string) kindSpec {
	if k, ok := kinds[kind]; ok {
		return k
	}
	return kinds["webhook"]
}

// Engine renders notifications; one is shared by the worker, the preview and the contact point
// service. It is safe for concurrent use: its defaults are immutable, and its library cache
// (#628) is guarded by cacheMu.
type Engine struct {
	set      *gotmpl.Set
	logger   *slog.Logger
	cacheMu  sync.Mutex
	cache    libraryCache
	compiles atomic.Int64 // the library cache's compiles (its misses)
}

// New parses the embedded defaults; it panics if one fails to parse (a build defect).
func New() *Engine { return NewWithLogger(nil) }

// NewWithLogger is New with the logger of the library cache's events (nil discards).
func NewWithLogger(logger *slog.Logger) *Engine {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	entries, err := defaultFS.ReadDir("defaults")
	if err != nil {
		panic(err)
	}
	src := map[string]string{}
	for _, e := range entries {
		b, err := defaultFS.ReadFile("defaults/" + e.Name())
		if err != nil {
			panic(err)
		}
		src["defaults/"+e.Name()] = string(b)
	}
	set, err := gotmpl.Parse(src, funcs())
	if err != nil {
		panic(fmt.Sprintf("templates: a default template does not parse: %v", err))
	}
	return &Engine{set: set, logger: logger, cache: libraryCache{ll: list.New(), byKey: map[string]*list.Element{}}}
}

// hook is the policy over one action value.
func hook(p redact.Policy) func(string) (string, error) {
	return func(s string) (string, error) { return p.Apply("", s) }
}

// buildData is step 1: the data model with every tenant string redacted (statuses,
// fingerprints and times are service values, exempt).
func buildData(n *model.Notification, receiver, externalURL string, test bool, p redact.Policy) (*Data, error) {
	var err error
	keyed := func(k, v string) string {
		if err != nil {
			return ""
		}
		var out string
		if out, err = p.Apply(k, v); err != nil {
			err = redact.ErrPolicy
		}
		return out
	}
	str := func(v string) string { return keyed("", v) }
	kv := func(m map[string]string) KV {
		if err != nil {
			return KV{}
		}
		var out map[string]string
		if out, err = redact.Map(p, m); err != nil {
			return KV{}
		}
		return KV(out)
	}
	d := &Data{Receiver: str(receiver), Status: n.Status, NotificationReason: str(n.Reason), ExternalURL: str(externalURL),
		GroupLabels: kv(n.GroupLabels), CommonLabels: kv(n.CommonLabels), CommonAnnotations: kv(n.CommonAnnotations), RouteLabels: KV{},
		RCA: RCA{Evidence: []string{}}, Test: test, Alerts: make(Alerts, 0, len(n.Alerts))}
	if n.Incident != nil {
		// The incident's number and the routed alerts' common alertname (#694 §3.5): nothing of
		// the incident beyond what this receiver's notification already carries. The name passes
		// the policy under its label's key (#776).
		d.Incident = Incident{ID: str(n.Incident.ID), Title: keyed(model.AlertNameLabel, n.CommonLabels[model.AlertNameLabel])}
	}
	if err == nil {
		d.AlertName, err = alertName(n, p)
	}
	for _, a := range n.Alerts {
		x := Alert{Status: a.Status, Labels: kv(a.Labels), Annotations: kv(a.Annotations), StartsAt: a.StartsAt.UTC(),
			GeneratorURL: str(a.GeneratorURL), Fingerprint: a.Fingerprint, New: a.New}
		if a.EndsAt != nil {
			x.EndsAt = a.EndsAt.UTC()
		}
		d.Alerts = append(d.Alerts, x)
	}
	d.count()
	if err != nil {
		return nil, redact.ErrPolicy
	}
	return d, nil
}

// count sets the counts of d's alerts.
func (d *Data) count() {
	d.FiringCount, d.ResolvedCount, d.NewCount = 0, 0, 0
	for i := range d.Alerts {
		switch a := &d.Alerts[i]; a.Status {
		case "firing":
			d.FiringCount++
			if a.New {
				d.NewCount++
			}
		case "resolved":
			d.ResolvedCount++
		}
	}
}

// slot is one output's render: the override's source (nil: none), the default template, its
// mode and limit.
type slot struct {
	override *string
	name     string
	def      string
	mode     gotmpl.Mode
	limit    int
	title    bool
	plain    bool // also return the override's output escaped as plain text (the preview's SMS)
}

// exec renders one slot: the override, then on its *gotmpl.Error the default. failed is the
// override's error when it fell back.
func (e *Engine) exec(ctx context.Context, s slot, d *Data, p redact.Policy) (out string, failed *gotmpl.Error, err error) {
	out, _, _, failed, err = e.execPlain(ctx, e.set, s, d, p)
	return out, failed, err
}

// execPlain is exec that, for a slot asking for it, also returns the override's output escaped
// as plain text from the same evaluation; plainOK is false when the override fell back, there is
// none, or the plain output overflowed its own budget (an empty plain output is valid). The
// override joins base: the organisation's library (#628) or the defaults. A library template it
// calls runs in the override's budget, hook and mode; a template it names that base lacks is exec.
func (e *Engine) execPlain(ctx context.Context, base *gotmpl.Set, s slot, d *Data, p redact.Policy) (out, plain string, plainOK bool, failed *gotmpl.Error, err error) {
	o := gotmpl.Options{Mode: s.mode, Limits: gotmpl.DefaultLimits, Hook: hook(p)}
	if s.override != nil {
		var set *gotmpl.Set
		if set, err = base.With(s.name, *s.override); err == nil {
			if s.plain {
				// The plain output has its own budget: when it overflows, only it is lost.
				out, plain, plainOK, err = set.ExecuteBoth(ctx, s.name, d, o, gotmpl.ModeText)
			} else {
				out, err = set.Execute(ctx, s.name, d, o)
			}
		}
		switch {
		case err == nil:
			return out, plain, plainOK, nil, nil
		case errors.Is(err, gotmpl.ErrHook):
			return "", "", false, nil, redact.ErrPolicy
		case errors.As(err, &failed):
		default:
			return "", "", false, nil, err
		}
	}
	out, err = e.set.Execute(ctx, s.def, d, o)
	switch {
	case errors.Is(err, gotmpl.ErrHook):
		return "", "", false, nil, redact.ErrPolicy
	case err != nil:
		return "", "", false, nil, ErrRender
	}
	return out, "", false, failed, nil
}

func runOverride(ctx context.Context, base *gotmpl.Set, name, src string, d *Data, o gotmpl.Options) (string, error) {
	set, err := base.With(name, src)
	if err != nil {
		return "", err
	}
	return set.Execute(ctx, name, d, o)
}

// Render renders in under p (§4.2): the data, each output (an override that fails falls back to
// the default and sets Fallback), then the finishing, and the push when in has a PushBase. Any
// error returns empty output: it wraps redact.ErrPolicy, model.ErrTestMarker, ErrRender,
// model.ErrPushLink or model.ErrPushLinkRedacted.
func (e *Engine) Render(ctx context.Context, in model.RenderInput, p redact.Policy) (model.RenderOutput, error) {
	s, err := e.Session(in, p)
	if err != nil {
		return model.RenderOutput{}, err
	}
	return s.Render(ctx, len(in.N.Alerts))
}

// Session builds the redacted data of in once (step 1); its Render renders over a prefix of the
// alerts. An error wraps redact.ErrPolicy.
func (e *Engine) Session(in model.RenderInput, p redact.Policy) (model.RenderSession, error) {
	if p == nil {
		return nil, redact.ErrPolicy
	}
	d, err := buildData(in.N, in.Receiver, in.ExternalURL, in.Test, p)
	if err != nil {
		return nil, err
	}
	return &session{e: e, in: in, d: d, p: p}, nil
}

// session is one notification's built data.
type session struct {
	e  *Engine
	in model.RenderInput
	d  *Data
	p  redact.Policy
}

// Render is steps 2 and 3 over the first k alerts, within renderDeadline.
func (s *session) Render(ctx context.Context, k int) (model.RenderOutput, error) {
	k = min(max(k, 0), len(s.d.Alerts))
	d := *s.d
	d.Alerts = s.d.Alerts[:k:k]
	d.count()
	rctx, cancel := context.WithTimeout(ctx, renderDeadline)
	defer cancel()
	return s.e.renderData(rctx, s.in, &d, s.p)
}

// renderData is steps 2 and 3 over built data.
func (e *Engine) renderData(ctx context.Context, in model.RenderInput, d *Data, p redact.Policy) (model.RenderOutput, error) {
	out, _, err := e.renderSlots(ctx, in, d, p, false)
	return out, err
}

// slotResult is one slot's execution: its raw output, the override's output as plain text when
// asked for, and the override's error, if it fell back.
type slotResult struct {
	raw, plain string
	plainOK    bool
	failed     *gotmpl.Error
}

// renderSlots runs the title, the text and the kind's HTML once each, then finishes them, and
// composes the push when in has a PushBase; the results are the executions the outputs came from
// (the preview's diagnostics).
func (e *Engine) renderSlots(ctx context.Context, in model.RenderInput, d *Data, p redact.Policy, plainText bool) (model.RenderOutput, []slotResult, error) {
	ks := specOf(in.Kind)
	title := ks.title
	if title == "" {
		title = "pulsus.title"
	}
	slots := []slot{
		{override: in.Overrides.Title, name: overrideTitle, def: title, mode: gotmpl.ModeText, limit: TitleLimit, title: true},
		{override: in.Overrides.Text, name: overrideText, def: ks.text, mode: ks.mode, limit: TextLimit, plain: plainText && ks.mode != gotmpl.ModeText},
	}
	if ks.html != "" {
		slots = append(slots, slot{name: "html", def: ks.html, mode: gotmpl.ModeHTML, limit: TextLimit})
	}
	var out model.RenderOutput
	res := make([]string, len(slots))
	runs := make([]slotResult, len(slots))
	base := e.base(in.Library)
	for i, s := range slots {
		raw, plain, plainOK, failed, err := e.execPlain(ctx, base, s, d, p)
		if err != nil {
			return model.RenderOutput{}, nil, err
		}
		runs[i] = slotResult{raw: raw, plain: plain, plainOK: plainOK, failed: failed}
		if failed != nil && out.Fallback == "" {
			out.Fallback = string(failed.Code)
		}
		if failed != nil && in.Diag != nil && i < 2 {
			line, col := position(failed.Loc)
			in.Diag(model.SlotError{Member: [2]string{"title", "text"}[i], Code: string(failed.Code), Line: line, Col: col})
		}
		if res[i], err = Finish(raw, s.limit, s.title, in.Test, p); err != nil {
			return model.RenderOutput{}, nil, err
		}
	}
	out.Title, out.Text = res[0], res[1]
	if len(res) > 2 {
		out.HTML = res[2]
	}
	if in.PushBase != "" {
		// The push (#630) from the title slot's raw output: it errs with model.ErrPushLink,
		// model.ErrPushLinkRedacted, model.ErrTestMarker or redact.ErrPolicy.
		push, err := renderPush(in, d, runs[0].raw, p)
		if err != nil {
			return model.RenderOutput{}, nil, err
		}
		out.Push = push
	}
	return out, runs, nil
}

// Finish is the finishing of one output (§3.5), in order: normalise a title, fit to the limit
// (less the marker on a test job), add the marker, redact, replace an over-long result with the
// redacted "[redacted-oversize]" (fail closed when that is still too long), and put the marker
// back when redaction removed it. Every byte is a policy result or the exempt marker.
func Finish(o string, limit int, title, test bool, p redact.Policy) (string, error) {
	if title {
		o = strings.TrimSpace(strings.NewReplacer("\r", " ", "\n", " ").Replace(o))
	}
	reserve := 0
	if test {
		reserve = utf8.RuneCountInString(TestPrefix)
	}
	o = Truncate(o, limit-reserve)
	prefix := ""
	if test {
		prefix = TestPrefix
		o = prefix + o
	}
	o, err := p.Apply("", o)
	if err != nil {
		return "", redact.ErrPolicy
	}
	if utf8.RuneCountInString(o) > limit {
		if o, err = p.Apply("", prefix+redact.MaskOversize); err != nil || utf8.RuneCountInString(o) > limit {
			return "", redact.ErrPolicy
		}
	}
	if test && !strings.HasPrefix(o, TestPrefix) {
		o = TestPrefix + o
		if utf8.RuneCountInString(o) > limit {
			return "", model.ErrTestMarker
		}
	}
	return o, nil
}

// renderDeadline bounds the template executions of one render (§4.1).
const renderDeadline = 2 * time.Second
