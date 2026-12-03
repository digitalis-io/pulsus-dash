package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// fakeRedaction is a scripted RedactionPolicies.
type fakeRedaction struct {
	view    redact.View
	saveErr error
	changed bool
	calls   []string
	ifMatch int64
	raw     []byte
	draft   []byte
	kv      []redact.KV
	// validate makes Save and a draft Test parse and validate the document as the service does.
	validate bool
}

func (f *fakeRedaction) check(raw []byte) error {
	if !f.validate {
		return nil
	}
	d, err := redact.Parse(raw)
	if err == nil {
		err = d.Validate()
	}
	return err
}

func (f *fakeRedaction) Get(context.Context, *core.RequestCtx) (redact.View, error) {
	f.calls = append(f.calls, "get")
	return f.view, nil
}

func (f *fakeRedaction) Save(_ context.Context, _ *core.RequestCtx, ifMatch int64, raw []byte) (redact.SaveResult, error) {
	f.calls = append(f.calls, "save")
	f.ifMatch, f.raw = ifMatch, raw
	if err := f.check(raw); err != nil {
		return redact.SaveResult{}, err
	}
	if f.saveErr != nil {
		return redact.SaveResult{}, f.saveErr
	}
	v := f.view
	v.Version++
	return redact.SaveResult{View: v, Changed: f.changed}, nil
}

func (f *fakeRedaction) Test(_ context.Context, _ *core.RequestCtx, draft []byte, kv []redact.KV) ([]redact.KV, error) {
	f.calls = append(f.calls, "test")
	f.draft, f.kv = draft, kv
	if draft != nil {
		if err := f.check(draft); err != nil {
			return nil, err
		}
	}
	out := make([]redact.KV, len(kv))
	for i, x := range kv {
		out[i] = redact.KV{Key: x.Key, Value: "[redacted]"}
	}
	return out, nil
}

const redactionPath = "/api/dash/v1/redaction-policy"

type redactionResp struct {
	status int
	header http.Header
	body   map[string]any
}

func doRedaction(t *testing.T, f RedactionPolicies, method, path, body string, hdr map[string]string) redactionResp {
	t.Helper()
	h := New(Deps{Redaction: f, Org: core.OrgID{1}})
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	out := redactionResp{status: w.Code, header: w.Header()}
	_ = json.Unmarshal(w.Body.Bytes(), &out.body)
	return out
}

func redactionFields(r redactionResp) []string {
	e, _ := r.body["error"].(map[string]any)
	fs, _ := e["fields"].([]any)
	var out []string
	for _, f := range fs {
		m, _ := f.(map[string]any)
		out = append(out, fmt.Sprint(m["pointer"], " ", m["message_key"]))
	}
	return out
}

// unit:redaction-routes (ALR-067, plan #604 §3.8).
func TestRedactionRoutes(t *testing.T) {
	valid := `{"schemaVersion":1,"protectedKeys":["customer_id"]}`
	t.Run("get", func(t *testing.T) {
		f := &fakeRedaction{view: redact.View{Doc: redact.DefaultDoc()}}
		r := doRedaction(t, f, http.MethodGet, redactionPath, "", nil)
		if r.status != http.StatusOK || r.header.Get("ETag") != `"0"` {
			t.Fatalf("GET: %d ETag %q, want 200 \"0\"", r.status, r.header.Get("ETag"))
		}
		bi, _ := r.body["builtIn"].(map[string]any)
		keys, _ := bi["protectedKeys"].([]any)
		dets, _ := bi["detectors"].([]any)
		if len(keys) != 13 || fmt.Sprint(dets) != "[secret card iban email]" || r.body["version"] != 0.0 || r.body["etag"] != "0" {
			t.Errorf("GET body %v, want 13 built-in keys, the four floor detectors, version 0", r.body)
		}
		if p, _ := r.body["policy"].(map[string]any); p["schemaVersion"] != 1.0 {
			t.Errorf("policy %v, want the default document", r.body["policy"])
		}
	})
	t.Run("put no If-Match 428", func(t *testing.T) {
		f := &fakeRedaction{}
		if r := doRedaction(t, f, http.MethodPut, redactionPath, valid, nil); r.status != http.StatusPreconditionRequired || len(f.calls) != 0 {
			t.Fatalf("%d calls %v, want 428 and no call", r.status, f.calls)
		}
	})
	t.Run("put weak If-Match 400", func(t *testing.T) {
		f := &fakeRedaction{}
		if r := doRedaction(t, f, http.MethodPut, redactionPath, valid, map[string]string{"If-Match": `W/"1"`}); r.status != http.StatusBadRequest || len(f.calls) != 0 {
			t.Fatalf("%d calls %v, want 400 and no call", r.status, f.calls)
		}
	})
	t.Run("put saves", func(t *testing.T) {
		f := &fakeRedaction{view: redact.View{Doc: redact.DefaultDoc()}, changed: true}
		r := doRedaction(t, f, http.MethodPut, redactionPath, valid, map[string]string{"If-Match": `"0"`})
		if r.status != http.StatusOK || r.header.Get("ETag") != `"1"` || r.body["changed"] != true || f.ifMatch != 0 || string(f.raw) != valid {
			t.Fatalf("PUT: %d ETag %q body %v ifMatch %d raw %s", r.status, r.header.Get("ETag"), r.body, f.ifMatch, f.raw)
		}
		if p, _ := r.body["policy"].(map[string]any); p["version"] != 1.0 {
			t.Errorf("PUT policy %v, want version 1", r.body["policy"])
		}
	})
	t.Run("put invalid 400", func(t *testing.T) {
		f := &fakeRedaction{saveErr: &redact.ValidationError{Fields: []redact.FieldError{{Pointer: "/rules/0/pattern", MessageKey: "redaction.pattern.invalid"}}}}
		r := doRedaction(t, f, http.MethodPut, redactionPath, valid, map[string]string{"If-Match": `"3"`})
		if fs := redactionFields(r); r.status != http.StatusBadRequest || len(fs) != 1 || fs[0] != "/rules/0/pattern redaction.pattern.invalid" {
			t.Fatalf("%d fields %v, want 400 with the pattern field", r.status, fs)
		}
	})
	t.Run("put conflict 409", func(t *testing.T) {
		f := &fakeRedaction{saveErr: &redact.ConflictError{Current: redact.View{Doc: redact.DefaultDoc(), Version: 2}}}
		r := doRedaction(t, f, http.MethodPut, redactionPath, valid, map[string]string{"If-Match": `"1"`})
		cur, _ := r.body["current"].(map[string]any)
		e, _ := r.body["error"].(map[string]any)
		if r.status != http.StatusConflict || cur["version"] != 2.0 || e["code"] != "conflict" {
			t.Fatalf("%d body %v, want 409 with error and current v2", r.status, r.body)
		}
	})
	t.Run("put too large 413", func(t *testing.T) {
		f := &fakeRedaction{}
		big := `{"schemaVersion":1,"protectedKeys":["` + strings.Repeat("a", 70*1024) + `"]}`
		if r := doRedaction(t, f, http.MethodPut, redactionPath, big, map[string]string{"If-Match": `"1"`}); r.status != http.StatusRequestEntityTooLarge || len(f.calls) != 0 {
			t.Fatalf("%d calls %v, want 413 and no call", r.status, f.calls)
		}
	})
	t.Run("put canonical too large 413", func(t *testing.T) {
		f := &fakeRedaction{saveErr: &redact.ValidationError{Fields: []redact.FieldError{{Pointer: "", MessageKey: "redaction.size.exceeded"}}}}
		r := doRedaction(t, f, http.MethodPut, redactionPath, valid, map[string]string{"If-Match": `"1"`})
		if fs := redactionFields(r); r.status != http.StatusRequestEntityTooLarge || len(fs) != 1 || fs[0] != " redaction.size.exceeded" {
			t.Fatalf("%d fields %v, want 413 with redaction.size.exceeded", r.status, fs)
		}
	})
	t.Run("test null policy 400", func(t *testing.T) {
		f := &fakeRedaction{}
		r := doRedaction(t, f, http.MethodPost, redactionPath+"/test", `{"policy":null,"values":[{"key":"","value":"x"}]}`, nil)
		if fs := redactionFields(r); r.status != http.StatusBadRequest || len(fs) != 1 || fs[0] != "/policy redaction.schema.invalid" || len(f.calls) != 0 {
			t.Fatalf("%d fields %v calls %v, want 400 /policy redaction.schema.invalid", r.status, fs, f.calls)
		}
		r = doRedaction(t, f, http.MethodPost, redactionPath+"/test", `{"values":[{"key":null,"value":"x"}]}`, nil)
		if fs := redactionFields(r); r.status != http.StatusBadRequest || len(fs) != 1 || fs[0] != "/values/0/key redaction.schema.invalid" {
			t.Fatalf("null key: %d fields %v", r.status, fs)
		}
	})
	t.Run("exact names and NUL 400", func(t *testing.T) {
		nul := `{"schemaVersion":1,"rules":[{"name":"a","match":"value","pattern":"x\u0000"}]}`
		variant := `{"schemaVersion":1,"rules":[],"RULES":null}`
		for _, c := range []struct{ name, body, want string }{
			{"PUT case variant", variant, "/RULES redaction.schema.invalid"},
			{"PUT NUL", nul, "/rules/0/pattern redaction.pattern.invalid"},
		} {
			r := doRedaction(t, &fakeRedaction{validate: true}, http.MethodPut, redactionPath, c.body, map[string]string{"If-Match": `"0"`})
			if fs := redactionFields(r); r.status != http.StatusBadRequest || len(fs) != 1 || fs[0] != c.want {
				t.Errorf("%s: %d %v, want 400 [%s]", c.name, r.status, fs, c.want)
			}
		}
		for _, c := range []struct{ name, body, want string }{
			{"draft case variant", `{"policy":` + variant + `,"values":[{"key":"","value":"x"}]}`, "/policy/RULES redaction.schema.invalid"},
			{"draft NUL", `{"policy":` + nul + `,"values":[{"key":"","value":"x"}]}`, "/policy/rules/0/pattern redaction.pattern.invalid"},
			{"envelope case variant", `{"values":[{"key":"","value":"x"}],"Values":null}`, "/Values redaction.schema.invalid"},
			{"value case variant", `{"values":[{"key":"","value":"x","Value":"y"}]}`, "/values/0/Value redaction.schema.invalid"},
		} {
			r := doRedaction(t, &fakeRedaction{validate: true}, http.MethodPost, redactionPath+"/test", c.body, nil)
			if fs := redactionFields(r); r.status != http.StatusBadRequest || len(fs) != 1 || fs[0] != c.want {
				t.Errorf("%s: %d %v, want 400 [%s]", c.name, r.status, fs, c.want)
			}
		}
	})
	t.Run("deep nesting 400", func(t *testing.T) {
		deep := func(prefix, suffix string, n int) string {
			return prefix + strings.Repeat("[", n) + strings.Repeat("]", n) + suffix
		}
		start := time.Now()
		r := doRedaction(t, &fakeRedaction{validate: true}, http.MethodPut, redactionPath, deep(`{"schemaVersion":`, `}`, 30000),
			map[string]string{"If-Match": `"0"`})
		if fs := redactionFields(r); r.status != http.StatusBadRequest || len(fs) != 1 || fs[0] != "/schemaVersion redaction.schema.invalid" {
			t.Errorf("PUT: %d %v", r.status, fs)
		}
		r = doRedaction(t, &fakeRedaction{validate: true}, http.MethodPost, redactionPath+"/test", deep(`{"values":[{"key":`, `,"value":"x"}]}`, 400000), nil)
		if fs := redactionFields(r); r.status != http.StatusBadRequest || len(fs) != 1 || fs[0] != "/values/0/key redaction.schema.invalid" {
			t.Errorf("test: %d %v", r.status, fs)
		}
		r = doRedaction(t, &fakeRedaction{validate: true}, http.MethodPost, redactionPath+"/test", deep(`{"policy":{"rules":[{"name":`, `}]},"values":[]}`, 400000), nil)
		if fs := redactionFields(r); r.status != http.StatusBadRequest || len(fs) != 1 || fs[0] != "/policy/rules/0/name redaction.schema.invalid" {
			t.Errorf("draft: %d %v", r.status, fs)
		}
		if d := time.Since(start); d > 2*time.Second {
			t.Errorf("deep bodies took %v, want a fast refusal", d)
		}
	})
	t.Run("test 200 no-store", func(t *testing.T) {
		f := &fakeRedaction{}
		r := doRedaction(t, f, http.MethodPost, redactionPath+"/test", `{"policy":`+valid+`,"values":[{"key":"customer_id","value":"C-1"}]}`, nil)
		vs, _ := r.body["values"].([]any)
		if r.status != http.StatusOK || r.header.Get("Cache-Control") != "no-store" || len(vs) != 1 || string(f.draft) != valid ||
			len(f.kv) != 1 || f.kv[0] != (redact.KV{Key: "customer_id", Value: "C-1"}) {
			t.Fatalf("test: %d %q %v draft %s kv %v", r.status, r.header.Get("Cache-Control"), r.body, f.draft, f.kv)
		}
		r = doRedaction(t, f, http.MethodPost, redactionPath+"/test", `{"values":[{"key":"","value":"x"}]}`, nil)
		if r.status != http.StatusOK || f.draft != nil {
			t.Errorf("saved policy: %d draft %s, want 200 and no draft", r.status, f.draft)
		}
	})
	t.Run("test 101 values 400", func(t *testing.T) {
		f := &fakeRedaction{}
		vals := strings.TrimSuffix(strings.Repeat(`{"key":"","value":"x"},`, 101), ",")
		r := doRedaction(t, f, http.MethodPost, redactionPath+"/test", `{"values":[`+vals+`]}`, nil)
		if fs := redactionFields(r); r.status != http.StatusBadRequest || len(fs) != 1 || fs[0] != "/values redaction.test.too_many" || len(f.calls) != 0 {
			t.Fatalf("%d fields %v calls %v, want 400 /values redaction.test.too_many", r.status, fs, f.calls)
		}
	})
	t.Run("unavailable 503", func(t *testing.T) {
		h := New(Deps{})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, redactionPath, nil))
		if w.Code != http.StatusServiceUnavailable {
			t.Errorf("no service: %d, want 503", w.Code)
		}
	})
}

// unit:redaction-permission-declared (T06-023 declaration): the three redaction policy
// operations are in the spec with their x-permission.
func TestRedactionPermissionDeclared(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths map[string]map[string]struct {
			OperationID string `yaml:"operationId"`
			Permission  string `yaml:"x-permission"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"getRedactionPolicy": "GET " + redactionPath, "putRedactionPolicy": "PUT " + redactionPath,
		"testRedactionPolicy": "POST " + redactionPath + "/test"}
	found := map[string]bool{}
	for path, ops := range spec.Paths {
		for method, op := range ops {
			w, ok := want[op.OperationID]
			if !ok {
				continue
			}
			found[op.OperationID] = true
			if got := strings.ToUpper(method) + " " + path; got != w {
				t.Errorf("%s: %s, want %s", op.OperationID, got, w)
			}
			if op.Permission != "redaction.write" {
				t.Errorf("%s: x-permission %q, want redaction.write", op.OperationID, op.Permission)
			}
		}
	}
	for id := range want {
		if !found[id] {
			t.Errorf("operation %s is not in the spec", id)
		}
	}
}
