package templates

import (
	"context"
	"errors"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// TestValidate (ALR-064): the save check's message keys.
func TestValidate(t *testing.T) {
	e := New()
	inv := func(m string) []core.FieldIssue {
		return []core.FieldIssue{{Pointer: "/templates/" + m, Key: "contact.templates." + m + ".invalid"}}
	}
	for _, tc := range []struct {
		name string
		o    model.TemplateOverrides
		want []core.FieldIssue
	}{
		{"parse", model.TemplateOverrides{Title: ptr("{{")}, inv("title")},
		{"forbidden", model.TemplateOverrides{Text: ptr("{{now}}")}, inv("text")},
		{"exec", model.TemplateOverrides{Text: ptr("{{ index .Alerts 9 }}")}, inv("text")},
		{"redefinition", model.TemplateOverrides{Text: ptr(`{{ define "pulsus.title" }}x{{ end }}y`)}, inv("text")},
		{"empty", model.TemplateOverrides{Title: ptr("")}, inv("title")},
		{"size", model.TemplateOverrides{Title: ptr(strings.Repeat("x", MaxTemplateBytes+1))}, inv("title")},
		{"budget", model.TemplateOverrides{Text: ptr("{{ range 1000000000 }}x{{ end }}")},
			[]core.FieldIssue{{Pointer: "/templates/text", Key: "contact.templates.text.budget"}}},
		{"valid", model.TemplateOverrides{Title: ptr("{{ .CommonLabels.team }} down"), Text: ptr(`{{ template "pulsus.text" . }}`)}, nil},
	} {
		if got := e.Validate([]string{"webhook", "slack"}, tc.o, nil); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}

// TestKVRemoveBudget (#573 review r1 #4): Remove charges the copy before it makes it.
func TestKVRemoveBudget(t *testing.T) {
	kv := KV{}
	for i := range 20000 {
		kv[strconv.Itoa(i)] = strings.Repeat("v", 32)
	}
	set, err := gotmpl.Parse(map[string]string{"t": `{{ $r := .CommonLabels.Remove (stringSlice "1") }}`}, funcs())
	if err != nil {
		t.Fatal(err)
	}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	_, err = set.Execute(context.Background(), "t", &Data{CommonLabels: kv}, gotmpl.Options{Limits: gotmpl.Limits{Memory: 4096, Items: 1e9, Steps: 1e9}})
	runtime.ReadMemStats(&after)
	var te *gotmpl.Error
	if !errors.As(err, &te) || te.Code != gotmpl.CodeMemory {
		t.Fatalf("error %v, want memory", err)
	}
	if d := after.TotalAlloc - before.TotalAlloc; d > 256<<10 {
		t.Errorf("a refused Remove allocated %d bytes", d)
	}
}

// failFirst is a policy that fails its first call only.
type failFirst struct {
	mu    sync.Mutex
	calls int
}

func (p *failFirst) Apply(_, v string) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls++
	if p.calls == 1 {
		return "", errors.New("transient")
	}
	return v, nil
}

// TestPreview (#573 review r1 #7): one execution gives the outputs and the diagnostics; a policy
// failure returns no preview, even a transient one.
func TestPreview(t *testing.T) {
	e := New()
	res, err := e.Preview(context.Background(), "webhook", model.TemplateOverrides{Text: ptr("{{ .Foo")}, nil, redact.Default())
	if err != nil || res.OK || res.Fallback != "parse" || len(res.Errors) != 1 || res.Errors[0].Template != "text" || res.Outputs.Text == "" {
		t.Errorf("parse error preview: %+v %v", res, err)
	}
	res, err = e.Preview(context.Background(), "slack", model.TemplateOverrides{Title: ptr("{{ .CommonLabels.team }} down")}, nil, redact.Default())
	if err != nil || !res.OK || res.Outputs.Title != "payments down" || res.Outputs.SMS == "" || strings.Contains(res.Outputs.SMS, "*") {
		t.Errorf("slack preview: %+v %v", res, err)
	}
	// Slack: one evaluation gives the chat markup and the plain SMS.
	res, err = e.Preview(context.Background(), "slack", model.TemplateOverrides{Text: ptr(`{{ "A&B" }} <x>`)}, nil, redact.Default())
	if err != nil || res.Outputs.Text != "A&amp;B <x>" || res.Outputs.SMS != "A&B <x>" {
		t.Errorf("slack override: text %q sms %q (%v), want A&amp;B <x> and A&B <x>", res.Outputs.Text, res.Outputs.SMS, err)
	}
	// A Slack override that falls back: the SMS is the plain default's.
	plain, err := e.Preview(context.Background(), "webhook", model.TemplateOverrides{}, nil, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	res, err = e.Preview(context.Background(), "slack", model.TemplateOverrides{Text: ptr("{{ .Foo")}, nil, redact.Default())
	if err != nil || res.OK || res.Outputs.SMS != plain.Outputs.SMS || strings.Contains(res.Outputs.SMS, "*") {
		t.Errorf("slack fallback: sms %q (%v), want the plain default %q", res.Outputs.SMS, err, plain.Outputs.SMS)
	}
	res, err = e.Preview(context.Background(), "email", model.TemplateOverrides{Text: ptr("x")}, nil, &failFirst{})
	if !errors.Is(err, redact.ErrPolicy) || res.OK || res.Outputs != (PreviewOutputs{}) {
		t.Errorf("policy failure: %+v %v, want ErrPolicy and no preview", res, err)
	}
}

// TestPreviewMatchesRender (#573 review r3 #2): the plain SMS output of a Slack override is
// accounted apart, so the preview's text and fallback are exactly the worker's render.
func TestPreviewMatchesRender(t *testing.T) {
	e := New()
	o := model.TemplateOverrides{Text: ptr("{{ range 22000 }}x{{ end }}")}
	out, err := e.Render(context.Background(), model.RenderInput{Kind: "slack", N: Sample(), Receiver: "Preview", ExternalURL: SampleURL, Overrides: o},
		redact.Default())
	if err != nil || out.Fallback != "" || out.Text != strings.Repeat("x", 22000) {
		t.Fatalf("render: fallback %q, %d bytes, %v", out.Fallback, len(out.Text), err)
	}
	res, err := e.Preview(context.Background(), "slack", o, nil, redact.Default())
	if err != nil || !res.OK || res.Fallback != "" || res.Outputs.Text != out.Text || res.Outputs.SMS != strings.Repeat("x", 159)+"…" {
		t.Errorf("preview: ok %v fallback %q, text %d bytes, sms %q, %v", res.OK, res.Fallback, len(res.Outputs.Text), res.Outputs.SMS, err)
	}
}

// TestPreviewEmptyPlain (#573 review r4 #2): an override whose output is empty succeeds, with an
// empty text and an empty SMS, not the default's.
func TestPreviewEmptyPlain(t *testing.T) {
	res, err := New().Preview(context.Background(), "slack", model.TemplateOverrides{Text: ptr("{{if .Test}}test{{end}}")}, nil, redact.Default())
	if err != nil || !res.OK || res.Fallback != "" || res.Outputs.Text != "" || res.Outputs.SMS != "" {
		t.Errorf("preview: ok %v fallback %q text %q sms %q (%v)", res.OK, res.Fallback, res.Outputs.Text, res.Outputs.SMS, err)
	}
}

// TestValidateWithLibrary (ALR-064, #628 §3.3): an override may call the library; a call that
// resolves in neither the defaults, the library nor the override's own defines is invalid, even
// in a branch the sample never runs.
func TestValidateWithLibrary(t *testing.T) {
	e := New()
	lib, err := e.Compile([]model.NamedTemplate{{Name: "footer", Body: `{{ define "footer" }}— {{ .Status }}{{ end }}`, Version: 1}})
	if err != nil {
		t.Fatal(err)
	}
	call := model.TemplateOverrides{Text: ptr(`{{ template "footer" . }}`)}
	inv := []core.FieldIssue{{Pointer: "/templates/text", Key: "contact.templates.text.invalid"}}
	if got := e.Validate([]string{"webhook"}, call, lib); got != nil {
		t.Errorf("with the library: %v, want none", got)
	}
	if got := e.Validate([]string{"webhook"}, call, nil); !reflect.DeepEqual(got, inv) {
		t.Errorf("without it: %v, want %v", got, inv)
	}
	dead := model.TemplateOverrides{Text: ptr(`{{ if false }}{{ template "nope" . }}{{ end }}`)}
	if got := e.Validate([]string{"webhook"}, dead, lib); !reflect.DeepEqual(got, inv) {
		t.Errorf("an unresolved call never run: %v, want %v", got, inv)
	}
	own := model.TemplateOverrides{Text: ptr(`{{ define "mine" }}m{{ end }}{{ if false }}{{ template "mine" . }}{{ end }}`)}
	if got := e.Validate([]string{"webhook"}, own, nil); got != nil {
		t.Errorf("its own define: %v, want none", got)
	}
}
