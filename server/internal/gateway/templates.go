package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The template preview route (#573 §3.3, ALR-064): hand-written so that the request is decoded
// strictly; described in api/openapi.yaml (previewTemplates) and excluded from the generated
// server. Organisation-scoped; the permission is alert.contact.write (the local principal holds
// every permission, D12).

// TemplatePreviews renders the sample notification with overrides under the organisation's
// redaction policy (contacts.Service).
type TemplatePreviews interface {
	PreviewTemplates(ctx context.Context, rc *core.RequestCtx, kind string, o core.ContactPointTemplates, draft *core.TemplateDraft) (templates.PreviewResult, error)
}

const (
	templatesPreviewRoute = "/api/dash/v1/alerting/templates/preview"
	maxPreviewBody        = 160 << 10 // two 16 KiB overrides and a 64 KiB library draft, JSON-escaped
	msgInvalidPreview     = "invalid template preview"
)

type templateRoutes struct{ d Deps }

// previewShape is the request's member names.
var previewShape = &redact.Shape{Keys: map[string]*redact.Shape{"kind": nil,
	"templates": {Keys: map[string]*redact.Shape{"title": nil, "text": nil}},
	"library":   {Keys: map[string]*redact.Shape{"name": nil, "body": nil}}}}

func (a *templateRoutes) mount(r chi.Router) { r.Post(templatesPreviewRoute, a.preview) }

// The JSON images of §3.3.
type (
	previewRequestJSON struct {
		Kind      *string          `json:"kind"`
		Templates *json.RawMessage `json:"templates"`
		Library   *json.RawMessage `json:"library"`
	}
	previewTemplatesJSON struct {
		Title *string `json:"title"`
		Text  *string `json:"text"`
	}
	previewOutputsJSON struct {
		Title string `json:"title"`
		Text  string `json:"text"`
		HTML  string `json:"html"`
		SMS   string `json:"sms"`
		Push  string `json:"push"`
	}
	previewErrorJSON struct {
		Template string `json:"template"`
		Code     string `json:"code"`
		Line     int    `json:"line"`
		Col      int    `json:"col"`
		Context  string `json:"context"`
	}
	previewJSON struct {
		OK       bool               `json:"ok"`
		Fallback *string            `json:"fallback"`
		Outputs  previewOutputsJSON `json:"outputs"`
		Errors   []previewErrorJSON `json:"errors"`
	}
)

// strictDecode decodes one JSON value into v, refusing unknown members and trailing data.
func strictDecode(body []byte, v any) bool {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return false
	}
	_, err := dec.Token()
	return errors.Is(err, io.EOF)
}

// previewRequest decodes and checks the request: a malformed body is 400, a kind or member
// outside the schema 422. A library draft (#628) must be {name, body} or null; its content is the
// save check's, reported in the preview's errors.
func previewRequest(body []byte) (string, core.ContactPointTemplates, *core.TemplateDraft, *reqError) {
	kind, o, e := previewOverrides(body)
	if e != nil {
		return "", o, nil, e
	}
	var req previewRequestJSON
	if !strictDecode(body, &req) || req.Library == nil || bytes.Equal(bytes.TrimSpace(*req.Library), []byte("null")) {
		return kind, o, nil, nil
	}
	var d libraryCreateJSON
	if !strictDecode(*req.Library, &d) || d.Name == nil || d.Body == nil {
		return "", o, nil, fieldError("/library", "templates.preview.invalid", msgInvalidPreview)
	}
	return kind, o, &core.TemplateDraft{Name: *d.Name, Body: *d.Body}, nil
}

// previewOverrides is the request's kind and overrides.
func previewOverrides(body []byte) (string, core.ContactPointTemplates, *reqError) {
	var req previewRequestJSON
	var o core.ContactPointTemplates
	// Exact member names first (encoding/json alone accepts any case), as the contact point
	// decoder requires.
	if fe := redact.ExactKeys(body, previewShape); fe != nil {
		return "", o, fieldError(fe.Pointer, "templates.preview.invalid", msgInvalidPreview)
	}
	if !strictDecode(body, &req) || req.Kind == nil {
		return "", o, fieldError("", "templates.preview.invalid", msgInvalidPreview)
	}
	var fields []api.FieldError
	if !slices.Contains(templates.PreviewKinds, *req.Kind) {
		fields = append(fields, api.FieldError{Pointer: "/kind", MessageKey: "templates.preview.kind.invalid"})
	}
	if req.Templates != nil && !bytes.Equal(bytes.TrimSpace(*req.Templates), []byte("null")) {
		var t previewTemplatesJSON
		if !strictDecode(*req.Templates, &t) {
			return "", o, fieldError("/templates", "templates.preview.invalid", msgInvalidPreview)
		}
		for _, m := range []struct {
			name string
			v    *string
		}{{"title", t.Title}, {"text", t.Text}} {
			if m.v != nil && (len(*m.v) < 1 || len(*m.v) > templates.MaxTemplateBytes) {
				fields = append(fields, api.FieldError{Pointer: "/templates/" + m.name, MessageKey: "contact.templates." + m.name + ".invalid"})
			}
		}
		o = core.ContactPointTemplates{Title: t.Title, Text: t.Text}
	}
	if len(fields) > 0 {
		return "", o, &reqError{status: http.StatusUnprocessableEntity, body: api.ErrorBody{Code: api.Invalid, Message: msgInvalidPreview,
			Fields: &fields}}
	}
	return *req.Kind, o, nil
}

func (a *templateRoutes) preview(w http.ResponseWriter, r *http.Request) {
	if a.d.Templates == nil || a.d.Org.IsZero() {
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	body, ok := readLimited(w, r, maxPreviewBody)
	if !ok {
		return
	}
	kind, o, draft, e := previewRequest(body)
	if e != nil {
		writeReqError(w, e)
		return
	}
	res, err := a.d.Templates.PreviewTemplates(r.Context(), ruleRC(r.Context()), kind, o, draft)
	switch {
	case errors.Is(err, redact.ErrPolicy):
		a.d.Logger.WarnContext(r.Context(), "template preview", "error", msgPolicyUnusable, "request_id", rcFrom(r.Context()).RequestID)
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgPolicyUnusable)
		return
	case err != nil:
		if !errors.Is(err, context.Canceled) {
			a.d.Logger.ErrorContext(r.Context(), "template preview", "error", err.Error(), "request_id", rcFrom(r.Context()).RequestID)
		}
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	out := previewJSON{OK: res.OK, Outputs: previewOutputsJSON{Title: res.Outputs.Title, Text: res.Outputs.Text, HTML: res.Outputs.HTML,
		SMS: res.Outputs.SMS, Push: res.Outputs.Push}, Errors: make([]previewErrorJSON, 0, len(res.Errors))}
	if res.Fallback != "" {
		fb := res.Fallback
		out.Fallback = &fb
	}
	for _, x := range res.Errors {
		out.Errors = append(out.Errors, previewErrorJSON{Template: x.Template, Code: x.Code, Line: x.Line, Col: x.Col, Context: x.Context})
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, out)
}
