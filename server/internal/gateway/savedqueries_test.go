package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/santhosh-tekuri/jsonschema/v6"
	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

const savedPath = "/api/dash/v1/saved-queries"

// fakeSaved is a scripted core.SavedQueries. err, when set, is returned by every method.
type fakeSaved struct {
	calls     []string
	err       error
	list      core.SavedQueryList
	unchanged bool
	made      core.SavedQueryNew
	change    core.SavedQueryChange
}

func sampleSaved() core.SavedQuery {
	return core.SavedQuery{UID: "s1", Title: "Errors", Area: core.SavedQueryShared, ETag: 1767190000000, UpdatedAt: time.Date(2026, 12, 31, 10, 0, 0, 0, time.UTC),
		UpdatedBy: core.Actor{Kind: core.ActorUser, ID: uuid.UUID{7}, Name: "Ada"}, Spec: []byte(`{"lang":"promql","queries":[{"ref":"A","text":"up"}]}`)}
}

const sampleSavedJSON = `{"uid":"s1","title":"Errors","area":"shared","etag":"1767190000000","updated_at":"2026-12-31T10:00:00Z",` +
	`"updated_by":{"kind":"user","name":"Ada","id":"07000000-0000-0000-0000-000000000000"},"spec":{"lang":"promql","queries":[{"ref":"A","text":"up"}]}}`

func (f *fakeSaved) List(_ context.Context, _ *core.RequestCtx, lang string) (core.SavedQueryList, error) {
	f.calls = append(f.calls, "list "+lang)
	return f.list, f.err
}

func (f *fakeSaved) Get(_ context.Context, _ *core.RequestCtx, uid string) (core.SavedQuery, error) {
	f.calls = append(f.calls, "get "+uid)
	return sampleSaved(), f.err
}

func (f *fakeSaved) Create(_ context.Context, _ *core.RequestCtx, n core.SavedQueryNew) (core.SavedQuery, error) {
	f.calls, f.made = append(f.calls, "create "+n.UID), n
	return sampleSaved(), f.err
}

func (f *fakeSaved) Update(_ context.Context, _ *core.RequestCtx, uid string, etag int64, c core.SavedQueryChange) (core.SavedQuery, bool, error) {
	f.calls, f.change = append(f.calls, "update "+uid+" "+strconv.FormatInt(etag, 10)), c
	return sampleSaved(), !f.unchanged, f.err
}

func (f *fakeSaved) Delete(_ context.Context, _ *core.RequestCtx, uid string, etag int64) error {
	f.calls = append(f.calls, "delete "+uid+" "+strconv.FormatInt(etag, 10))
	return f.err
}

func savedServer(f *fakeSaved) http.Handler {
	d := Deps{Probe: &fakeProbe{version: 1}, SchemaLatest: 1, Org: testOrg}
	if f != nil {
		d.SavedQueries = f
	}
	return New(d)
}

func savedFields(pointer, key string) string {
	return `{"error":{"code":"invalid","message":"invalid request","fields":[{"pointer":"` + pointer + `","message_key":"` + key + `"}]}}`
}

// unit:saved-query-routes (SRF-083, T06-030): the status, headers and body of each answer, and in which order a request is checked.
func TestSavedQueryRoutes(t *testing.T) {
	const (
		one      = savedPath + "/s1"
		specJSON = `{"lang":"promql","queries":[{"ref":"A","text":"up"}]}`
		create   = `{"title":"Errors","area":"shared","spec":` + specJSON + `}`
		missing  = `{"error":{"code":"not_found","message":"saved query not found"}}`
		stale    = `{"error":{"code":"conflict","message":"saved query changed since it was read","hint":{"reason":"stale"}},"current":` + sampleSavedJSON + `}`
		role     = `{"error":{"code":"forbidden","message":"this needs the role Editor","hint":{"reason":"board.write","request_access":{"role":"editor"}}}}`
		down     = `{"error":{"code":"unavailable","message":"configuration store unavailable"}}`
		needed   = `{"error":{"code":"invalid","message":"If-Match is required"}}`
		badMatch = `{"error":{"code":"invalid","message":"If-Match must be an ETag from this API"}}`
		large    = `{"error":{"code":"invalid","message":"request body too large"}}`
		invalid  = spec.SavedQueryInvalid
		tag      = `"1767190000000"`
	)
	forbidden := &core.ForbiddenError{Permission: core.PermBoardWrite}
	conflict := &core.SavedQueryConflictError{Current: sampleSaved()}
	pad := func(n int) string { // a create of n bytes
		return create[:len(create)-1] + strings.Repeat(" ", n-len(create)) + "}"
	}
	for _, x := range []struct {
		name, method, path, body, match string
		err                             error
		code                            int
		want                            string // the whole answer
		calls                           []string
	}{
		{"list", "GET", savedPath, "", "", nil, 200, `{"items":[],"private":false}`, []string{"list "}},
		{"list of a language", "GET", savedPath + "?lang=logql", "", "", nil, 200, `{"items":[],"private":false}`, []string{"list logql"}},
		{"list of TraceQL", "GET", savedPath + "?lang=traceql", "", "", nil, 200, `{"items":[],"private":false}`, []string{"list traceql"}},
		{"list of another language", "GET", savedPath + "?lang=sql", "", "", nil, 400, savedFields("/lang", invalid), nil},
		{"list of no language", "GET", savedPath + "?lang=", "", "", nil, 400, savedFields("/lang", invalid), nil},
		{"list, down", "GET", savedPath, "", "", errors.New("down"), 503, down, []string{"list "}},

		{"create", "POST", savedPath, create, "", nil, 201, sampleSavedJSON, []string{"create "}},
		{"create under a uid", "POST", savedPath, `{"uid":"mine",` + create[1:], "", nil, 201, sampleSavedJSON, []string{"create mine"}},
		{"create under an empty uid", "POST", savedPath, `{"uid":"",` + create[1:], "", nil, 400, savedFields("/uid", invalid), nil},
		{"create under a uid of no shape", "POST", savedPath, `{"uid":"Mine_1",` + create[1:], "", nil, 400, savedFields("/uid", invalid), nil},
		{"create under a taken uid", "POST", savedPath, `{"uid":"mine",` + create[1:], "", &core.UIDTakenError{UID: "mine"}, 409,
			`{"error":{"code":"conflict","message":"the uid is taken","hint":{"reason":"uid_taken","uid":"mine"}}}`, []string{"create mine"}},
		{"create under a uid taken out of sight", "POST", savedPath, `{"uid":"mine",` + create[1:], "", &core.UIDTakenError{}, 409,
			`{"error":{"code":"conflict","message":"the uid is taken","hint":{"reason":"uid_taken"}}}`, []string{"create mine"}},
		{"create without a role", "POST", savedPath, create, "", forbidden, 403, role, []string{"create "}},
		{"create refused", "POST", savedPath, create, "", &core.SavedQueryError{Pointer: "/area", Key: core.SavedQueriesTooMany}, 400, savedFields("/area", "savedQueries.tooMany"), []string{"create "}},
		{"create without an area", "POST", savedPath, `{"title":"Errors","spec":` + specJSON + `}`, "", nil, 400, savedFields("/area", invalid), nil},
		{"create without a spec", "POST", savedPath, `{"title":"Errors","area":"shared"}`, "", nil, 400, savedFields("/spec", invalid), nil},
		{"create with an unknown member", "POST", savedPath, `{"folder":"root",` + create[1:], "", nil, 400, savedFields("/folder", invalid), nil},
		{"create in another case", "POST", savedPath, strings.Replace(create, `"title"`, `"Title"`, 1), "", nil, 400, savedFields("/Title", invalid), nil},
		{"create with a member twice", "POST", savedPath, `{"title":"x",` + create[1:], "", nil, 400, savedFields("/title", invalid), nil},
		{"create with an unknown member of the spec", "POST", savedPath, strings.Replace(create, `"lang"`, `"time":{},"lang"`, 1), "", nil, 400, savedFields("/spec/time", invalid), nil},
		{"create with a spec of null", "POST", savedPath, `{"title":"Errors","area":"shared","spec":null}`, "", nil, 400, savedFields("/spec", invalid), nil},
		{"create with trailing data", "POST", savedPath, create + `x`, "", nil, 400, savedFields("", invalid), nil},
		{"create of 256 KiB", "POST", savedPath, pad(256 << 10), "", nil, 201, sampleSavedJSON, []string{"create "}},
		{"create of a byte more", "POST", savedPath, pad(256<<10 + 1), "", nil, 413, large, nil},
		{"create after sign-in was turned on", "POST", savedPath, create, "", core.ErrSignInOn, 401, "?", []string{"create "}},
		{"create, down", "POST", savedPath, create, "", errors.New("down"), 503, down, []string{"create "}},

		{"get", "GET", one, "", "", nil, 200, sampleSavedJSON, []string{"get s1"}},
		{"get of an unknown one", "GET", one, "", "", core.ErrNotFound, 404, missing, []string{"get s1"}},
		{"get of no uid", "GET", savedPath + "/S_1", "", "", nil, 404, missing, nil},

		{"update", "PATCH", one, `{"title":"Errors"}`, tag, nil, 200, `{"saved_query":` + sampleSavedJSON + `,"changed":true}`, []string{"update s1 1767190000000"}},
		{"update of nothing", "PATCH", one, `{}`, tag, &core.SavedQueryError{Key: invalid}, 400, savedFields("", invalid), []string{"update s1 1767190000000"}},
		{"update with a null", "PATCH", one, `{"title":"x","spec":null}`, tag, nil, 400, savedFields("/spec", invalid), nil},
		{"update of the uid", "PATCH", one, `{"uid":"s2"}`, tag, nil, 400, savedFields("/uid", invalid), nil},
		{"update without If-Match", "PATCH", one, `{"title":"x"}`, "", nil, 428, needed, nil},
		{"update with a strange If-Match", "PATCH", one, `{"title":"x"}`, "*", nil, 400, badMatch, nil},
		{"update of an unknown one", "PATCH", one, `{"title":"x"}`, tag, core.ErrNotFound, 404, missing, []string{"update s1 1767190000000"}},
		{"update of no uid", "PATCH", savedPath + "/S_1", `{"title":"x"}`, tag, nil, 404, missing, nil},
		{"update without a role", "PATCH", one, `{"title":"x"}`, tag, forbidden, 403, role, []string{"update s1 1767190000000"}},
		{"update of a changed one", "PATCH", one, `{"title":"x"}`, tag, conflict, 409, stale, []string{"update s1 1767190000000"}},
		{"update too large", "PATCH", one, `{"title":"` + strings.Repeat("x", 256<<10) + `"}`, tag, nil, 413, large, nil},
		{"the size comes before the shape", "PATCH", one, `{"no":"` + strings.Repeat("x", 256<<10) + `"}`, "", nil, 413, large, nil},
		{"the shape comes before If-Match and the uid", "PATCH", savedPath + "/S_1", `{"no":1}`, "", nil, 400, savedFields("/no", invalid), nil},
		{"the uid comes before If-Match", "PATCH", savedPath + "/S_1", `{"title":"x"}`, "", nil, 404, missing, nil},

		{"delete", "DELETE", one, "", tag, nil, 204, "", []string{"delete s1 1767190000000"}},
		{"delete without If-Match", "DELETE", one, "", "", nil, 428, needed, nil},
		{"delete with a weak If-Match", "DELETE", one, "", `W/"1"`, nil, 400, badMatch, nil},
		{"delete with an If-Match above all", "DELETE", one, "", `"9223372036854775808"`, nil, 400, badMatch, nil},
		{"delete of an unknown one", "DELETE", one, "", tag, core.ErrNotFound, 404, missing, []string{"delete s1 1767190000000"}},
		{"delete of no uid", "DELETE", savedPath + "/S_1", "", tag, nil, 404, missing, nil},
		{"delete without a role", "DELETE", one, "", tag, forbidden, 403, role, []string{"delete s1 1767190000000"}},
		{"delete of a changed one", "DELETE", one, "", tag, conflict, 409, stale, []string{"delete s1 1767190000000"}},
	} {
		t.Run(x.name, func(t *testing.T) {
			f := &fakeSaved{err: x.err}
			var body []byte
			if x.body != "" {
				body = []byte(x.body)
			}
			var hdr []string
			if x.match != "" {
				hdr = []string{"If-Match", x.match}
			}
			r := call(t, savedServer(f), x.method, x.path, body, hdr...)
			if x.want != "?" && ((x.want == "") != (len(r.raw) == 0) || x.want != "" && !jsonEqual(t, r.raw, []byte(x.want))) || r.code != x.code {
				t.Errorf("%d %s, want %d %s", r.code, r.raw, x.code, x.want)
			}
			if !slices.Equal(f.calls, x.calls) {
				t.Errorf("calls %q, want %q", f.calls, x.calls)
			}
			wantTag, wantAt := "", ""
			if x.code == 200 && !strings.HasPrefix(x.name, "list") || x.code == 201 {
				wantTag = tag
			}
			if x.code == 201 {
				wantAt = one
			}
			if r.hdr.Get("ETag") != wantTag || r.hdr.Get("Location") != wantAt {
				t.Errorf("ETag %s, Location %s, want %s, %s", r.hdr.Get("ETag"), r.hdr.Get("Location"), wantTag, wantAt)
			}
		})
	}
	t.Run("a list with rows", func(t *testing.T) {
		q := sampleSaved()
		f := &fakeSaved{list: core.SavedQueryList{Private: true, Items: []core.SavedQuerySummary{{UID: q.UID, Title: q.Title, Area: core.SavedQueryPersonal, ETag: 7,
			UpdatedAt: q.UpdatedAt, UpdatedBy: core.LocalActor(), Lang: "logql", Text: "{a=\"b\"}", Queries: 1}}}}
		r := call(t, savedServer(f), "GET", savedPath, nil)
		want := `{"items":[{"uid":"s1","title":"Errors","area":"personal","etag":"7","updated_at":"2026-12-31T10:00:00Z","updated_by":{"kind":"local","name":"Local user"},` +
			`"lang":"logql","text":"{a=\"b\"}","queries":1}],"private":true}`
		if r.code != 200 || !jsonEqual(t, r.raw, []byte(want)) {
			t.Errorf("%d %s, want %s", r.code, r.raw, want)
		}
	})
	t.Run("what is sent arrives, and nothing else", func(t *testing.T) {
		f := &fakeSaved{unchanged: true}
		h := savedServer(f)
		call(t, h, "POST", savedPath, []byte(create))
		if f.made.Title != "Errors" || f.made.Area != core.SavedQueryShared || !jsonEqual(t, f.made.Spec, []byte(specJSON)) {
			t.Errorf("create %+v", f.made)
		}
		if r := call(t, h, "PATCH", one, []byte(`{"title":"x"}`), "If-Match", tag); r.body["changed"] != false || f.change.Title == nil || *f.change.Title != "x" || f.change.Area != nil || f.change.Spec != nil {
			t.Errorf("a new title: %s, %+v", r.raw, f.change)
		}
		call(t, h, "PATCH", one, []byte(`{"area":"personal","spec":`+specJSON+`}`), "If-Match", tag)
		if f.change.Title != nil || f.change.Area == nil || *f.change.Area != core.SavedQueryPersonal || !jsonEqual(t, f.change.Spec, []byte(specJSON)) {
			t.Errorf("a new area and spec: %+v", f.change)
		}
	})
	t.Run("no service", func(t *testing.T) {
		for _, x := range [][3]string{{"GET", savedPath, ""}, {"POST", savedPath, create}, {"GET", one, ""}, {"PATCH", one, `{"title":"x"}`}, {"DELETE", one, ""}} {
			if r := call(t, savedServer(nil), x[0], x[1], []byte(x[2]), "If-Match", tag); r.code != 503 {
				t.Errorf("%s %s = %d, want 503", x[0], x[1], r.code)
			}
		}
	})
}

// A refusal by the service is logged and counted like one of the route's own check (docs/server/authorization.md).
func TestSavedQueryDenialCounts(t *testing.T) {
	reg := prometheus.NewRegistry()
	var log bytes.Buffer
	h := New(Deps{Org: testOrg, Registerer: reg, Logger: slog.New(slog.NewJSONHandler(&log, nil)), SavedQueries: &fakeSaved{err: &core.ForbiddenError{Permission: core.PermBoardWrite}}})
	call(t, h, "DELETE", savedPath+"/s1", nil, "If-Match", `"1"`)
	want := "# HELP dash_permission_denied_total Requests refused because the user's role lacks the permission.\n# TYPE dash_permission_denied_total counter\n" +
		"dash_permission_denied_total{permission=\"board.write\"} 1\n"
	if err := testutil.GatherAndCompare(reg, strings.NewReader(want), "dash_permission_denied_total"); err != nil {
		t.Error(err)
	}
	if !strings.Contains(log.String(), `"msg":"permission_denied"`) || !strings.Contains(log.String(), `"route":"DELETE `+savedPath+`/{uid}"`) {
		t.Errorf("the log: %s", &log)
	}
}

// The schema of the API takes and refuses the examples that the server and the client are tested with, but for what no schema can say.
func TestSavedQuerySchema(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var doc any
	if err := yaml.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	j, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(j))
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	const base = "https://dash.example.test/openapi.json"
	if err := c.AddResource(base, inst); err != nil {
		t.Fatal(err)
	}
	s, err := c.Compile(base + "#/components/schemas/SavedQuerySpec")
	if err != nil {
		t.Fatal(err)
	}
	if b, err = os.ReadFile("../../../api/fixtures/saved-queries/specs.json"); err != nil {
		t.Fatal(err)
	}
	var file struct {
		Accepted, Refused []struct {
			Name         string
			BeyondSchema bool
			Spec         json.RawMessage
		}
	}
	if err := json.Unmarshal(b, &file); err != nil || len(file.Accepted) == 0 || len(file.Refused) == 0 {
		t.Fatal(err, "no examples")
	}
	valid := func(raw []byte) bool {
		v, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		return s.Validate(v) == nil
	}
	for _, x := range file.Accepted {
		if !valid(x.Spec) {
			t.Errorf("%s: the schema refuses it", x.Name)
		}
	}
	for _, x := range file.Refused {
		if valid(x.Spec) != x.BeyondSchema {
			t.Errorf("%s: the schema takes it: %v", x.Name, !x.BeyondSchema)
		}
	}
}
