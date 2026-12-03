package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The redaction policy routes (plan #604 §3.8): hand-written so that the raw document reaches the
// strict parser; described in api/openapi.yaml and excluded from the generated server.
// Organisation-scoped (D12); the permission is redaction.write (#391).

// RedactionPolicies is the redaction policy service the routes use (redact.Service).
type RedactionPolicies interface {
	Get(ctx context.Context, rc *core.RequestCtx) (redact.View, error)
	Save(ctx context.Context, rc *core.RequestCtx, ifMatch int64, raw []byte) (redact.SaveResult, error)
	Test(ctx context.Context, rc *core.RequestCtx, draft []byte, kv []redact.KV) ([]redact.KV, error)
}

const (
	redactionRoute     = "/api/dash/v1/redaction-policy"
	maxRedactionTest   = 1 << 20
	maxRedactionValues = 100
	msgInvalidPolicy   = "invalid redaction policy"
	msgPolicyUnusable  = "the saved redaction policy is unusable"
)

// testShape is the /test request's property names.
var testShape = &redact.Shape{Keys: map[string]*redact.Shape{"policy": redact.DocShape,
	"values": {Array: true, Elem: &redact.Shape{Keys: map[string]*redact.Shape{"key": nil, "value": nil}}}}}

// redactionIfMatch is a strong ETag of a version, 0 included (no row yet).
var redactionIfMatch = regexp.MustCompile(`^"(0|[1-9][0-9]{0,18})"$`)

type redactionRoutes struct{ d Deps }

func (a *redactionRoutes) mount(r chi.Router) {
	r.Get(redactionRoute, a.get)
	r.Put(redactionRoute, a.put)
	r.Post(redactionRoute+"/test", a.test)
}

func (a *redactionRoutes) available(w http.ResponseWriter) bool {
	if a.d.Redaction != nil && !a.d.Org.IsZero() {
		return true
	}
	WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	return false
}

// The JSON images of the §3.8 schemas.
type (
	redactionBuiltInJSON struct {
		ProtectedKeys []string `json:"protectedKeys"`
		Detectors     []string `json:"detectors"`
	}
	redactionPolicyJSON struct {
		Policy    json.RawMessage      `json:"policy"`
		Version   int64                `json:"version"`
		ETag      string               `json:"etag"`
		UpdatedAt *time.Time           `json:"updatedAt,omitempty"`
		UpdatedBy *api.Author          `json:"updatedBy,omitempty"`
		BuiltIn   redactionBuiltInJSON `json:"builtIn"`
	}
	redactionSaveJSON struct {
		Policy  redactionPolicyJSON `json:"policy"`
		Changed bool                `json:"changed"`
	}
	redactionConflictJSON struct {
		Error   api.ErrorBody       `json:"error"`
		Current redactionPolicyJSON `json:"current"`
	}
	redactionKVJSON struct {
		Key   *string `json:"key"`
		Value *string `json:"value"`
	}
	redactionTestJSON struct {
		Policy json.RawMessage   `json:"policy"`
		Values []redactionKVJSON `json:"values"`
	}
	redactionKVOut struct {
		Key   string `json:"key"`
		Value string `json:"value"`
	}
	redactionTestResultJSON struct {
		Values []redactionKVOut `json:"values"`
	}
)

func toRedactionJSON(v redact.View) redactionPolicyJSON {
	out := redactionPolicyJSON{Policy: v.Doc.Canonical(), Version: v.Version, ETag: strconv.FormatInt(v.Version, 10),
		BuiltIn: redactionBuiltInJSON{ProtectedKeys: redact.BuiltinKeys(), Detectors: redact.BuiltinDetectors()}}
	if v.UpdatedAt != nil {
		t := v.UpdatedAt.UTC()
		out.UpdatedAt = &t
	}
	if v.UpdatedBy != nil {
		au := author(*v.UpdatedBy)
		out.UpdatedBy = &au
	}
	return out
}

func writeRedactionFields(w http.ResponseWriter, status int, msg, prefix string, fields []redact.FieldError) {
	out := make([]api.FieldError, 0, len(fields))
	for _, f := range fields {
		out = append(out, api.FieldError{Pointer: prefix + f.Pointer, MessageKey: f.MessageKey})
	}
	WriteErrorBody(w, status, api.ErrorBody{Code: api.Invalid, Message: msg, Fields: &out})
}

// fail answers a service error: 400 with fields, 409 with the current policy, 503 otherwise
// (logged unless cancelled; never with a value or a document).
func (a *redactionRoutes) fail(ctx context.Context, w http.ResponseWriter, op, prefix string, err error) {
	var ve *redact.ValidationError
	var ce *redact.ConflictError
	switch {
	case errors.As(err, &ve):
		status := http.StatusBadRequest
		if ve.TooLarge() {
			// The canonical (stored) form is over the limit, though the request was not.
			status = http.StatusRequestEntityTooLarge
		}
		writeRedactionFields(w, status, msgInvalidPolicy, prefix, ve.Fields)
	case errors.As(err, &ce):
		writeJSON(w, http.StatusConflict, redactionConflictJSON{Error: api.ErrorBody{Code: api.Conflict, Message: ce.Error()},
			Current: toRedactionJSON(ce.Current)})
	case errors.Is(err, redact.ErrPolicy):
		a.d.Logger.WarnContext(ctx, "redaction policy", "op", op, "error", msgPolicyUnusable, "request_id", rcFrom(ctx).RequestID)
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgPolicyUnusable)
	default:
		if !errors.Is(err, context.Canceled) {
			a.d.Logger.ErrorContext(ctx, "redaction policy", "op", op, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		}
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	}
}

// readLimited reads the body up to limit bytes, answering 413 past it and 400 on a read error.
func readLimited(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, bool) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		WriteError(w, http.StatusRequestEntityTooLarge, api.Invalid, "request body too large")
		return nil, false
	case err != nil:
		WriteError(w, http.StatusBadRequest, api.Invalid, "bad request")
		return nil, false
	}
	return body, true
}

func (a *redactionRoutes) get(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	v, err := a.d.Redaction.Get(r.Context(), ruleRC(r.Context()))
	if err != nil {
		a.fail(r.Context(), w, "get", "", err)
		return
	}
	w.Header().Set("ETag", etag(v.Version))
	writeJSON(w, http.StatusOK, toRedactionJSON(v))
}

func (a *redactionRoutes) put(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	h := r.Header.Get("If-Match")
	if h == "" {
		WriteError(w, http.StatusPreconditionRequired, api.Invalid, msgIfMatchNeeded)
		return
	}
	m := redactionIfMatch.FindStringSubmatch(h)
	if m == nil {
		WriteError(w, http.StatusBadRequest, api.Invalid, msgIfMatchBad)
		return
	}
	ifMatch, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil {
		WriteError(w, http.StatusBadRequest, api.Invalid, msgIfMatchBad)
		return
	}
	raw, ok := readLimited(w, r, redact.MaxDocBytes)
	if !ok {
		return
	}
	res, err := a.d.Redaction.Save(r.Context(), ruleRC(r.Context()), ifMatch, raw)
	if err != nil {
		a.fail(r.Context(), w, "save", "", err)
		return
	}
	w.Header().Set("ETag", etag(res.View.Version))
	writeJSON(w, http.StatusOK, redactionSaveJSON{Policy: toRedactionJSON(res.View), Changed: res.Changed})
}

// testRequest decodes a test body strictly; a refusal is one field error.
func testRequest(body []byte) (redactionTestJSON, *reqError) {
	var req redactionTestJSON
	// Exact property names (encoding/json alone accepts any case and repeats); the draft
	// policy's own names are checked by the service.
	if fe := redact.ExactKeys(body, testShape); fe != nil {
		return req, fieldError(fe.Pointer, fe.MessageKey, msgInvalidRequest)
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		return req, fieldError("", "redaction.schema.invalid", msgInvalidRequest)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return req, fieldError("", "redaction.schema.invalid", msgInvalidRequest)
	}
	// An explicit null is never a value (omit "policy" to test the saved policy).
	if bytes.Equal(bytes.TrimSpace(req.Policy), []byte("null")) {
		return req, fieldError("/policy", "redaction.schema.invalid", msgInvalidRequest)
	}
	switch {
	case len(req.Values) > maxRedactionValues:
		return req, fieldError("/values", "redaction.test.too_many", msgInvalidRequest)
	case len(req.Values) == 0:
		return req, fieldError("/values", "redaction.schema.invalid", msgInvalidRequest)
	}
	for i, kv := range req.Values {
		p := "/values/" + strconv.Itoa(i)
		switch {
		case kv.Key == nil:
			return req, fieldError(p+"/key", "redaction.schema.invalid", msgInvalidRequest)
		case kv.Value == nil:
			return req, fieldError(p+"/value", "redaction.schema.invalid", msgInvalidRequest)
		case len(*kv.Value) > redact.MaxValueBytes:
			return req, fieldError(p+"/value", "redaction.size.exceeded", msgInvalidRequest)
		}
	}
	return req, nil
}

func (a *redactionRoutes) test(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	body, ok := readLimited(w, r, maxRedactionTest)
	if !ok {
		return
	}
	req, e := testRequest(body)
	if e != nil {
		writeReqError(w, e)
		return
	}
	var draft []byte
	if len(req.Policy) > 0 {
		draft = req.Policy
	}
	kv := make([]redact.KV, len(req.Values))
	for i, x := range req.Values {
		kv[i] = redact.KV{Key: *x.Key, Value: *x.Value}
	}
	out, err := a.d.Redaction.Test(r.Context(), ruleRC(r.Context()), draft, kv)
	if err != nil {
		a.fail(r.Context(), w, "test", "/policy", err)
		return
	}
	res := redactionTestResultJSON{Values: make([]redactionKVOut, len(out))}
	for i, x := range out {
		res.Values[i] = redactionKVOut{Key: x.Key, Value: x.Value}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, res)
}
