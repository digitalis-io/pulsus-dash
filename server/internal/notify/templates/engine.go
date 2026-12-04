// Package templates renders notification titles and texts (#573). Stubs for the failing tests:
// the engine arrives in a later commit.
package templates

import (
	"context"
	"embed"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

//go:embed defaults/*.tmpl
var defaultFS embed.FS

// The output limits and the test marker.
const (
	TitleLimit       = 250
	SMSLimit         = 160
	TextLimit        = 256 << 10
	TestPrefix       = "[TEST] "
	MaxTemplateBytes = 16384
)

// ErrRender is a default template that failed.
var ErrRender = errors.New("templates: the default template failed")

var errArgs = errors.New("templates: wrong arguments")

// PreviewKinds are the kinds the preview renders.
var PreviewKinds = []string{"email", "slack", "webhook"}

// Engine renders notifications (stub).
type Engine struct{}

// New returns the engine (stub).
func New() *Engine { return &Engine{} }

type slot struct {
	override *string
	name     string
	def      string
	mode     gotmpl.Mode
	limit    int
	title    bool
}

type session struct{}

func (session) Render(context.Context, int) (model.RenderOutput, error) {
	return model.RenderOutput{}, nil
}

// Render renders a notification (stub).
func (e *Engine) Render(context.Context, model.RenderInput, redact.Policy) (model.RenderOutput, error) {
	return model.RenderOutput{}, nil
}

// Session builds a render session (stub).
func (e *Engine) Session(model.RenderInput, redact.Policy) (model.RenderSession, error) {
	return session{}, nil
}

func (e *Engine) renderData(context.Context, model.RenderInput, *Data, redact.Policy) (model.RenderOutput, error) {
	return model.RenderOutput{}, nil
}

func (e *Engine) exec(context.Context, slot, *Data, redact.Policy) (string, gotmpl.Code, error) {
	return "", "", nil
}

func buildData(*model.Notification, string, string, bool, redact.Policy) (*Data, error) {
	return &Data{}, nil
}

// Finish finishes one output (stub).
func Finish(o string, _ int, _, _ bool, _ redact.Policy) (string, error) { return o, nil }

// Truncate cuts s (stub).
func Truncate(s string, _ int) string { return s }

func funcs() []gotmpl.Func { return nil }

// Funcs is the notification function table (stub).
func Funcs() []gotmpl.Func { return nil }

// PreviewOutputs are a preview's outputs.
type PreviewOutputs struct{ Title, Text, HTML, SMS string }

// PreviewError is one override's failure.
type PreviewError struct {
	Template  string
	Code      string
	Line, Col int
	Context   string
}

// PreviewResult is a preview.
type PreviewResult struct {
	OK       bool
	Fallback string
	Outputs  PreviewOutputs
	Errors   []PreviewError
}

// Validate checks overrides (stub).
func (e *Engine) Validate([]string, model.TemplateOverrides) []core.FieldIssue { return nil }

// Preview renders the sample (stub).
func (e *Engine) Preview(context.Context, string, model.TemplateOverrides, redact.Policy) (PreviewResult, error) {
	return PreviewResult{}, nil
}
