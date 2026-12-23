package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// fakeContacts is a scripted core.ContactPoints: err, when set, is returned by every method.
type fakeContacts struct {
	mu      sync.Mutex
	calls   []string
	err     error
	cp      core.ContactPoint
	test    core.ContactPointTest
	ifMatch int64
	body    []byte
	// lastFailed is the list row's (#765).
	lastFailed []string
}

func (f *fakeContacts) record(call string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call)
}

func (f *fakeContacts) ListContactPoints(context.Context, *core.RequestCtx) ([]core.ContactPointSummary, bool, error) {
	f.record("list")
	return []core.ContactPointSummary{{UID: f.cp.UID, Name: f.cp.Name, Version: f.cp.Version, UpdatedAt: f.cp.UpdatedAt,
		Integrations: []core.ContactPointIntegrationSummary{{UID: "a1", Kind: "webhook"}}, LastFailed: f.lastFailed}}, true, f.err
}

func (f *fakeContacts) GetContactPoint(_ context.Context, _ *core.RequestCtx, uid string) (core.ContactPoint, error) {
	f.record("get " + uid)
	return f.cp, f.err
}

func (f *fakeContacts) CreateContactPoint(_ context.Context, _ *core.RequestCtx, body []byte) (core.ContactPoint, error) {
	f.record("create")
	f.body = append([]byte(nil), body...)
	return f.cp, f.err
}

func (f *fakeContacts) SaveContactPoint(_ context.Context, _ *core.RequestCtx, uid string, ifMatch int64, body []byte) (core.ContactPointSaveResult, error) {
	f.record("save " + uid)
	f.ifMatch, f.body = ifMatch, append([]byte(nil), body...)
	return core.ContactPointSaveResult{ContactPoint: f.cp, Changed: true}, f.err
}

func (f *fakeContacts) DeleteContactPoint(_ context.Context, _ *core.RequestCtx, uid string, ifMatch int64, _ string) error {
	f.record("delete " + uid)
	f.ifMatch = ifMatch
	return f.err
}

func (f *fakeContacts) TestIntegration(_ context.Context, _ *core.RequestCtx, uid, integration string) (core.ContactPointTest, error) {
	f.record("test " + uid + " " + integration)
	return f.test, f.err
}

func testContactPoint() core.ContactPoint {
	at := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	return core.ContactPoint{UID: "pager", Name: "SRE pager", Version: 2, CreatedAt: at, UpdatedAt: at,
		Delivery:     core.ContactPointDelivery{Retries: 5, TimeoutSeconds: 10, SendResolved: true},
		Integrations: []core.ContactPointIntegration{{UID: "a1", Kind: "webhook", Settings: json.RawMessage(`{"url":{"set":true}}`)}}}
}

func contactServer(f core.ContactPoints) http.Handler {
	d := Deps{ContactPoints: f, Org: core.OrgID{1}}
	if f == nil {
		d.ContactPoints = nil
	}
	return New(d)
}

const cpPath = "/api/dash/v1/alerting/contact-points"

func hintReason(r ruleResp) string {
	e, _ := r.body["error"].(map[string]any)
	h, _ := e["hint"].(map[string]any)
	s, _ := h["reason"].(string)
	return s
}

func i64(v int64) *int64    { return &v }
func sptr(v string) *string { return &v }
func keysOf(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// TestContactPointRoutes (#600 §3.1, T11-005): statuses, codes and hints of the six routes; the
// stale 409 alone carries the current contact point; no answer carries a submitted body.
func TestContactPointRoutes(t *testing.T) {
	const body = `{"name":"SRE pager","integrations":[]}`
	ifm := map[string]string{"If-Match": `"2"`}

	t.Run("happy paths", func(t *testing.T) {
		f := &fakeContacts{cp: testContactPoint()}
		h := contactServer(f)
		if r := doRule(t, h, http.MethodGet, cpPath, "", nil); r.status != http.StatusOK || r.body["truncated"] != true {
			t.Errorf("list: %d %s", r.status, r.raw)
		} else if items, _ := r.body["items"].([]any); len(items) != 1 || items[0].(map[string]any)["settings"] != nil {
			t.Errorf("list items %s, want one without settings", r.raw)
		}
		r := doRule(t, h, http.MethodPost, cpPath, body, nil)
		if r.status != http.StatusCreated || r.header.Get("ETag") != `"2"` || r.header.Get("Location") != cpPath+"/pager" {
			t.Errorf("create: %d ETag %q Location %q", r.status, r.header.Get("ETag"), r.header.Get("Location"))
		}
		if r.body["etag"] != "2" || r.body["uid"] != "pager" {
			t.Errorf("create body %s", r.raw)
		}
		if string(f.body) != body {
			t.Errorf("service got %q, want the raw body", f.body)
		}
		if r := doRule(t, h, http.MethodGet, cpPath+"/pager", "", nil); r.status != http.StatusOK || r.header.Get("ETag") != `"2"` {
			t.Errorf("get: %d %q", r.status, r.header.Get("ETag"))
		}
		r = doRule(t, h, http.MethodPut, cpPath+"/pager", body, ifm)
		if r.status != http.StatusOK || r.body["changed"] != true || f.ifMatch != 2 || r.header.Get("ETag") != `"2"` {
			t.Errorf("save: %d %s ifMatch %d", r.status, r.raw, f.ifMatch)
		}
		if r := doRule(t, h, http.MethodDelete, cpPath+"/pager", "", ifm); r.status != http.StatusNoContent {
			t.Errorf("delete: %d", r.status)
		}
		f.test = core.ContactPointTest{Outcome: "success", Integration: "a1", Kind: "webhook", Job: uuid.MustParse("01890000-0000-7000-8000-000000000001"),
			LatencyMs: i64(12), Status: i64(200), ContentKind: sptr("json"), ResponseLength: i64(17)}
		r = doRule(t, h, http.MethodPost, cpPath+"/pager/integrations/a1/test", "", nil)
		if got := strings.Join(keysOf(r.body), ","); r.status != http.StatusOK || got != "contentKind,integration,job,kind,latencyMs,outcome,responseLength,status" {
			t.Errorf("test: %d keys %s", r.status, got)
		}
		f.test = core.ContactPointTest{Outcome: "failed", Integration: "a1", Kind: "webhook", Job: f.test.Job, Class: sptr("internal"),
			Reason: sptr("egress_address")}
		r = doRule(t, h, http.MethodPost, cpPath+"/pager/integrations/a1/test", "", nil)
		if got := strings.Join(keysOf(r.body), ","); r.body["reason"] != "egress_address" || got != "class,integration,job,kind,outcome,reason" {
			t.Errorf("refused test: %d %s, want the reason and no host", r.status, r.raw)
		}
	})

	t.Run("nil service 503", func(t *testing.T) {
		h := contactServer(nil)
		for _, c := range [][2]string{{http.MethodGet, cpPath}, {http.MethodPost, cpPath}, {http.MethodGet, cpPath + "/pager"},
			{http.MethodPut, cpPath + "/pager"}, {http.MethodDelete, cpPath + "/pager"}, {http.MethodPost, cpPath + "/pager/integrations/a1/test"}} {
			if r := doRule(t, h, c[0], c[1], body, ifm); r.status != http.StatusServiceUnavailable {
				t.Errorf("%s %s: %d, want 503", c[0], c[1], r.status)
			}
		}
	})

	t.Run("If-Match", func(t *testing.T) {
		f := &fakeContacts{cp: testContactPoint()}
		h := contactServer(f)
		for _, m := range []string{http.MethodPut, http.MethodDelete} {
			if r := doRule(t, h, m, cpPath+"/pager", body, nil); r.status != http.StatusPreconditionRequired {
				t.Errorf("%s without If-Match: %d, want 428", m, r.status)
			}
			if r := doRule(t, h, m, cpPath+"/pager", body, map[string]string{"If-Match": `W/"2"`}); r.status != http.StatusBadRequest {
				t.Errorf("%s weak If-Match: %d, want 400", m, r.status)
			}
		}
		for _, m := range []string{http.MethodPut, http.MethodDelete} {
			for name, values := range map[string][]string{"empty": {""}, "repeated": {`"2"`, `"2"`}, "list": {`"2", "3"`}, "star": {"*"}} {
				req := httptest.NewRequest(m, cpPath+"/pager", strings.NewReader(body))
				for _, v := range values {
					req.Header.Add("If-Match", v)
				}
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, req)
				if rec.Code != http.StatusBadRequest {
					t.Errorf("%s with %s If-Match: %d, want 400", m, name, rec.Code)
				}
			}
		}
		if len(f.calls) != 0 {
			t.Errorf("calls %v, want none", f.calls)
		}
	})

	t.Run("bad uid and body", func(t *testing.T) {
		f := &fakeContacts{cp: testContactPoint()}
		h := contactServer(f)
		for _, c := range [][2]string{{http.MethodGet, cpPath + "/A_B"}, {http.MethodPut, cpPath + "/A_B"}, {http.MethodDelete, cpPath + "/A_B"},
			{http.MethodPost, cpPath + "/A_B/integrations/a1/test"}, {http.MethodPost, cpPath + "/pager/integrations/A_B/test"}} {
			r := doRule(t, h, c[0], c[1], body, ifm)
			if code, _, _ := errorOf(r); r.status != http.StatusNotFound || code != "not_found" {
				t.Errorf("%s %s: %d %q, want 404 not_found", c[0], c[1], r.status, code)
			}
		}
		for _, b := range []string{`[]`, `"x"`, `{`, ``} {
			if r := doRule(t, h, http.MethodPost, cpPath, b, nil); r.status != http.StatusBadRequest {
				t.Errorf("body %q: %d, want 400", b, r.status)
			}
		}
		big := `{"name":"` + strings.Repeat("x", 3<<20) + `"}`
		if r := doRule(t, h, http.MethodPost, cpPath, big, nil); r.status != http.StatusRequestEntityTooLarge {
			t.Errorf("3 MiB body: %d, want 413", r.status)
		}
		if len(f.calls) != 0 {
			t.Errorf("calls %v, want none", f.calls)
		}
	})

	cur := testContactPoint()
	errs := []struct {
		name   string
		err    error
		status int
		code   string
		reason string
	}{
		{"fields", &core.FieldsError{Fields: []core.FieldIssue{{Pointer: "/integrations/0/settings/url", Key: "contact.url.invalid"}}}, 422, "invalid", ""},
		{"stale", &core.ContactPointConflictError{Reason: core.ConflictStale, Current: &cur}, 409, "conflict", ""},
		{"uid_taken", &core.ContactPointConflictError{Reason: core.ConflictUIDTaken}, 409, "conflict", "uid_taken"},
		{"default_taken", &core.ContactPointConflictError{Reason: core.ConflictDefaultTaken}, 409, "conflict", "default_taken"},
		{"test_running", &core.ContactPointConflictError{Reason: core.ConflictTestRunning}, 409, "conflict", "test_running"},
		{"integration_disabled", &core.ContactPointConflictError{Reason: core.ConflictIntegrationDisabled}, 409, "conflict", "integration_disabled"},
		{"not found", core.ErrNotFound, 404, "not_found", ""},
		{"store unconfigured", core.ErrSecretStoreUnconfigured, 503, "unavailable", "secret_store_unconfigured"},
		{"test timeout", core.ErrTestTimeout, 503, "unavailable", "test_timeout"},
		{"delivery disabled", core.ErrDeliveryDisabled, 409, "conflict", "delivery_disabled"},
		{"unreadable", core.ErrSecretUnreadable, 500, "internal", ""},
		{"store error", errors.New("store: boom"), 503, "unavailable", ""},
	}
	for _, tc := range errs {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeContacts{cp: testContactPoint(), err: tc.err}
			h := contactServer(f)
			for _, c := range [][2]string{{http.MethodPost, cpPath}, {http.MethodPut, cpPath + "/pager"}, {http.MethodDelete, cpPath + "/pager"},
				{http.MethodPost, cpPath + "/pager/integrations/a1/test"}, {http.MethodGet, cpPath + "/pager"}} {
				r := doRule(t, h, c[0], c[1], body, ifm)
				code, msg, fields := errorOf(r)
				if r.status != tc.status || code != tc.code || hintReason(r) != tc.reason {
					t.Errorf("%s %s: %d %q reason %q, want %d %q %q (%s)", c[0], c[1], r.status, code, hintReason(r), tc.status, tc.code, tc.reason, r.raw)
				}
				if _, ok := r.body["current"]; ok != (tc.name == "stale") {
					t.Errorf("%s %s: current present %v (%s)", c[0], c[1], ok, r.raw)
				}
				if strings.Contains(string(r.raw), "submitted") || strings.Contains(string(r.raw), "boom") {
					t.Errorf("%s %s: answer %s carries a submitted body or the store's text", c[0], c[1], r.raw)
				}
				if tc.name == "fields" && (len(fields) != 1 || fields[0] != "/integrations/0/settings/url contact.url.invalid") {
					t.Errorf("fields %v", fields)
				}
				if tc.name == "unreadable" && msg != "the secret cannot be read; re-enter it" {
					t.Errorf("message %q", msg)
				}
			}
		})
	}
}

// TestContactPointHealthJSON (#615): GET carries the health over the last hour as the alerting
// status derives it (core.DeliveryHealth over the sends; test sends left out), with the refusal
// reason of the newest finished notification row, and the last 7 days (#765); a write's answer
// carries none.
func TestContactPointHealthJSON(t *testing.T) {
	cp := testContactPoint()
	at := time.Date(2026, 12, 3, 12, 30, 0, 0, time.UTC)
	cp.Health = &core.ContactPointHealth{Outcomes: core.DeliveryOutcomes{
		Sends: map[string]core.OutcomeCount{"failed": {N: 1, Last: at}, "delivered": {N: 3, Last: at.Add(-time.Minute)}},
		Tests: map[string]core.OutcomeCount{"test": {N: 5, Last: at}}}, Reason: core.RefusalDeniedCIDR, ReasonAt: &at}
	f := &fakeContacts{cp: cp}
	r := doRule(t, contactServer(f), http.MethodGet, cpPath+"/pager", "", nil)
	h, _ := r.body["health"].(map[string]any)
	if r.status != http.StatusOK || h["windowSeconds"] != float64(3600) || h["state"] != "failing" || h["successRatio"] != 0.75 ||
		h["delivered"] != float64(3) || h["failed"] != float64(1) || h["lastFailedAt"] != float64(at.UnixMilli()) ||
		h["reason"] != "denied_cidr" || h["reasonAt"] != float64(at.UnixMilli()) {
		t.Fatalf("GET: %d %s, want failing 0.75 with reason denied_cidr", r.status, r.raw)
	}
	// A cluster address reads as any other blocked one (#767).
	cp.Health.Reason = core.RefusalClusterCIDR
	cluster := doRule(t, contactServer(&fakeContacts{cp: cp}), http.MethodGet, cpPath+"/pager", "", nil)
	if string(cluster.raw) != string(r.raw) {
		t.Errorf("a cluster refusal reads %s, another blocked address %s; want the same", cluster.raw, r.raw)
	}
	// The last 7 days (#765): the counts, the newest failure and each current integration's own.
	// Without Since the counts cover all 7 days.
	schema := componentSchema(t, "ContactPoint")
	weekOf := func(name string) string {
		r := doRule(t, contactServer(&fakeContacts{cp: cp}), http.MethodGet, cpPath+"/pager", "", nil)
		v, err := jsonschema.UnmarshalJSON(bytes.NewReader(r.raw))
		if err != nil {
			t.Fatal(err)
		}
		if err := schema.Validate(v); err != nil {
			t.Errorf("%s: the answer does not fit the schema: %v", name, err)
		}
		h, _ := r.body["health"].(map[string]any)
		b, _ := json.Marshal(h["week"])
		return string(b)
	}
	status := int64(429)
	fail := &core.DeliveryFailure{At: at, Integration: "a1", Kind: "slack", Class: "http_status", Status: &status}
	since := at.Add(-48 * time.Hour)
	cp.Health.Outcomes.Unsent = 2
	cp.Health.Week = core.DeliveryWeek{Since: &since, Sent: 212, Failed: 1, LastFailure: fail, Integrations: []core.IntegrationWeek{
		{UID: "a1", Sent: 212, Failed: 1, LastFailed: true, LastFailure: fail}, {UID: "b2"}}}
	const failJSON = `{"at":1796301000000,"class":"http_status","integration":"a1","kind":"slack","status":429}`
	want := `{"failed":1,"integrations":[{"failed":1,"lastFailed":true,"lastFailure":` + failJSON + `,"sent":212,"uid":"a1"},` +
		`{"failed":0,"lastFailed":false,"sent":0,"uid":"b2"}],"lastFailure":` + failJSON + `,"sent":212,"since":1796128200000}`
	if got := weekOf("with since"); got != want {
		t.Errorf("week\n%s\nwant\n%s", got, want)
	}
	if h, _ := doRule(t, contactServer(&fakeContacts{cp: cp}), http.MethodGet, cpPath+"/pager", "", nil).body["health"].(map[string]any); h["unsent"] != float64(2) {
		t.Errorf("unsent %v, want 2", h["unsent"])
	}
	cp.Health.Week = core.DeliveryWeek{Sent: 3, Failed: 1, LastFailure: &core.DeliveryFailure{At: at, Integration: "gone", Kind: "email", Class: "not_sent",
		Reason: "secrets_unavailable"}}
	want = `{"failed":1,"integrations":[],"lastFailure":{"at":1796301000000,"class":"not_sent","integration":"gone","kind":"email","reason":"secrets_unavailable"},"sent":3}`
	if got := weekOf("without since"); got != want {
		t.Errorf("week\n%s\nwant\n%s", got, want)
	}
	cp.Health = &core.ContactPointHealth{}
	f.cp = cp
	r = doRule(t, contactServer(f), http.MethodGet, cpPath+"/pager", "", nil)
	if h, _ := r.body["health"].(map[string]any); h == nil || h["state"] != "unknown" || h["successRatio"] != nil || h["reason"] != nil ||
		h["reasonAt"] != nil {
		t.Fatalf("GET without rows: %s, want unknown health without reason", r.raw)
	}
	cp.Health = nil
	f.cp = cp
	if r := doRule(t, contactServer(f), http.MethodPut, cpPath+"/pager", `{"name":"x","integrations":[]}`, map[string]string{"If-Match": `"2"`}); r.status != http.StatusOK {
		t.Fatalf("PUT: %d", r.status)
	} else if c, _ := r.body["contactPoint"].(map[string]any); c["health"] != nil {
		t.Fatalf("PUT answer carries health: %s", r.raw)
	}
}

// TestContactPointListLastFailed (#765): a list row carries the uids of its integrations whose last
// message failed, [] for none.
func TestContactPointListLastFailed(t *testing.T) {
	for _, uids := range [][]string{nil, {"a1"}} {
		r := doRule(t, contactServer(&fakeContacts{cp: testContactPoint(), lastFailed: uids}), http.MethodGet, cpPath, "", nil)
		v, err := jsonschema.UnmarshalJSON(bytes.NewReader(r.raw))
		if err != nil {
			t.Fatal(err)
		}
		if err := componentSchema(t, "ContactPointList").Validate(v); err != nil {
			t.Errorf("the list does not fit its schema: %v", err)
		}
		items, _ := r.body["items"].([]any)
		row, _ := items[0].(map[string]any)
		got, _ := json.Marshal(row["lastFailed"])
		if want := map[bool]string{true: `["a1"]`, false: "[]"}[len(uids) > 0]; string(got) != want {
			t.Errorf("lastFailed %s, want %s", got, want)
		}
	}
}

// TestInUseMessage (#771): the refusal says what holds the contact point and what to do about it.
func TestInUseMessage(t *testing.T) {
	for _, tc := range []struct {
		refs core.ContactPointRefs
		want string
	}{
		{core.ContactPointRefs{Versions: []int64{1, 3}, Newest: 3, SendingOff: true}, "point its routes elsewhere first"},
		{core.ContactPointRefs{Versions: []int64{1}, Newest: 3}, "still go by policy version 1, which names the contact point: delete it once version 3 is in use"},
		{core.ContactPointRefs{Versions: []int64{1}, Newest: 3, SendingOff: true}, "turn sending on, and delete it once version 3 is in use"},
		{core.ContactPointRefs{Groups: 2, Newest: 3}, "wait until they are resolved"},
		{core.ContactPointRefs{Groups: 2, Newest: 3, SendingOff: true}, "turn sending on, and wait until they are resolved"},
		{core.ContactPointRefs{Newest: 3}, msgContactInUse},
	} {
		if got := inUseMessage(tc.refs); !strings.Contains(got, tc.want) {
			t.Errorf("%+v: %q, want …%s…", tc.refs, got, tc.want)
		}
	}
}
