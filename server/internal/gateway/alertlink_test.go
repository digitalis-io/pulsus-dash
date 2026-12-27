package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/static/statictest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The sample's compact link path (#630 §3.1) and the Location it answers.
const (
	linkPath     = "/a/checkout-errors/00000000000000a1/hjamc.hjap9"
	linkLocation = "../../../alerting/rules/checkout-errors?fp=00000000000000a1&from=1767222000000&to=1767228300000"
)

var linkRuleID = uuid.MustParse("01940000-0000-7000-8000-00000000c0de")

func linkRule() core.AlertRule {
	r := testRule()
	r.UID, r.ID = "checkout-errors", linkRuleID
	return r
}

// setAuthz is an authoriser that reads the rules of set (recording each ReadableRules call), or
// fails with err; it refuses every other relation except a rule read of a rule in set.
type setAuthz struct {
	set   core.RuleSet
	err   error
	calls int
	// asked are the rules RuleAllowed was asked about.
	asked []core.RuleAuthzRef
}

func (a *setAuthz) ReadableRules(context.Context, *core.RequestCtx) (core.RuleSet, error) {
	a.calls++
	return a.set, a.err
}

func (a *setAuthz) RuleAllowed(_ context.Context, _ *core.RequestCtx, p core.Permission, r core.RuleAuthzRef) (bool, error) {
	a.asked = append(a.asked, r)
	if a.err != nil {
		return false, a.err
	}
	return p == core.PermRuleRead && (a.set.All || slices.Contains(a.set.IDs, r.ID)), nil
}

func (a *setAuthz) TeamRulesWritable(context.Context, *core.RequestCtx, string) (bool, error) {
	return false, a.err
}

// Holds lets every route through: the tests ask about the rule and the board.
func (*setAuthz) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, nil
}

func (a *setAuthz) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return false, a.err
}

// linkServer is a gateway over f with the client document (so a fall-through would answer it)
// and the authoriser az (nil: authz.Roles).
func linkServer(t *testing.T, f core.AlertRules, az core.Authorizer) http.Handler {
	t.Helper()
	return New(Deps{AlertRules: f, Org: core.OrgID{1}, Authz: az, Assets: testSet(t)})
}

// getLink requests path as a phone's browser would (it accepts the document).
func getLink(h http.Handler, path string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.Header.Set("Accept", "text/html,application/xhtml+xml,*/*;q=0.8")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// wantRefused checks a refusal of path, asked as a browser and as an API client: both get status and
// no Location; the browser gets the app's document (#795: the app then says why the rule cannot be
// opened), byte for byte the same whatever was refused, and the client the JSON envelope. It returns
// the envelope.
func wantRefused(t *testing.T, name string, h http.Handler, path string, status int) string {
	t.Helper()
	page := getLink(h, path)
	if page.Code != status || page.Header().Get("Location") != "" || !bytes.Equal(page.Body.Bytes(), statictest.IndexHTML) {
		t.Errorf("%s: a browser got %d Location %q body %q; want %d, no Location, the document", name, page.Code,
			page.Header().Get("Location"), page.Body.String(), status)
	}
	for _, kv := range wantDocumentHeaders {
		want := kv[1]
		if kv[0] == "Cache-Control" {
			want = "no-store"
		}
		if got := page.Header().Values(kv[0]); len(got) != 1 || got[0] != want {
			t.Errorf("%s: a browser got %s %q, want exactly %q", name, kv[0], got, want)
		}
	}
	rec := do(h, http.MethodGet, path, "Accept", "application/json")
	if rec.Code != status || rec.Header().Get("Location") != "" || !strings.HasPrefix(rec.Body.String(), `{"error":`) ||
		strings.Contains(rec.Header().Get("Content-Type"), "text/html") {
		t.Errorf("%s: %d Location %q Content-Type %q body %q; want %d, no Location, an error envelope", name, rec.Code,
			rec.Header().Get("Location"), rec.Header().Get("Content-Type"), rec.Body.String(), status)
	}
	return rec.Body.String()
}

// TestAlertLinkOpensMessages (#795): the compact links of the really rendered pushes
// (wire/fixtures/alert-message-links) redirect to the address of the full link in the other kinds'
// messages about the same alert, but for the window, which a push fixes; the client's test follows
// that address to a page.
func TestAlertLinkOpensMessages(t *testing.T) {
	b, err := os.ReadFile("../../../wire/fixtures/alert-message-links/links.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Messages []struct {
			Kind, Message string
			Links         []string
		}
	}
	if err := json.Unmarshal(b, &fx); err != nil {
		t.Fatal(err)
	}
	full := map[string]string{}
	for _, m := range fx.Messages {
		if m.Kind == "slack" && len(m.Links) == 1 {
			full[m.Message], _, _ = strings.Cut(m.Links[0], "&from=")
		}
	}
	h, n := linkServer(t, &fakeRules{rule: linkRule()}, nil), 0
	for _, m := range fx.Messages {
		for _, l := range m.Links {
			if !strings.HasPrefix(l, "/a/") {
				continue
			}
			n++
			rec := getLink(h, l)
			loc, err := url.Parse(l)
			if err == nil {
				loc, err = loc.Parse(rec.Header().Get("Location"))
			}
			if err != nil {
				t.Fatal(err)
			}
			if got, _, _ := strings.Cut(loc.String(), "&from="); rec.Code != http.StatusFound || got != full[m.Message] || got == "" {
				t.Errorf("%s: %s opens %d %s, want %s", m.Message, l, rec.Code, loc, full[m.Message])
			}
		}
	}
	if n != 2 {
		t.Errorf("%d compact links in the fixture, want 2", n)
	}
}

// TestAlertLinkRoute (#630 issue: redirect): the compact link answers a relative 302 to the Alert
// Lens with the link's fixed window, after one rule read in the caller's organisation.
func TestAlertLinkRoute(t *testing.T) {
	f := &fakeRules{rule: linkRule()}
	rec := getLink(linkServer(t, f, nil), linkPath)
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != linkLocation {
		t.Fatalf("%d Location %q, want 302 %q", rec.Code, rec.Header().Get("Location"), linkLocation)
	}
	if rec.Body.Len() != 0 || rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Errorf("body %q Cache-Control %q Referrer-Policy %q", rec.Body.String(), rec.Header().Get("Cache-Control"),
			rec.Header().Get("Referrer-Policy"))
	}
	if len(f.calls) != 1 || f.calls[0] != "get checkout-errors" || f.rc == nil || f.rc.Org != (core.OrgID{1}) {
		t.Errorf("calls %v rc %+v, want one GetRule in org A", f.calls, f.rc)
	}
}

// pushLinkPath renders a push for one firing (or resolved) alert of checkout-errors as the worker
// would at at, and returns its compact link's path.
func pushLinkPath(t *testing.T, start time.Time, end *time.Time, at time.Time) string {
	t.Helper()
	n := templates.Sample()
	a := n.Alerts[0]
	a.StartsAt, a.EndsAt, a.Status = start, end, "firing"
	if end != nil {
		a.Status = "resolved"
	}
	n.Alerts = []model.Alert{a}
	out, err := templates.New().Render(context.Background(), model.RenderInput{Kind: "webhook", N: n, Receiver: "r",
		ExternalURL: templates.SampleURL, PushBase: templates.SampleURL, At: at}, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	_, path, ok := strings.Cut(out.Push, " "+templates.SampleURL)
	if !ok || !strings.HasPrefix(path, "/a/") {
		t.Fatalf("push %q has no compact link", out.Push)
	}
	return path
}

// TestAlertLinkRefire (#630 issue: re-fire, review r1 #2): a push's link keeps its own window
// after the alert resolves and fires again; it never opens "now" nor the later push's window.
func TestAlertLinkRefire(t *testing.T) {
	day := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	push1 := pushLinkPath(t, day, nil, day.Add(10*time.Minute))                             // firing, rendered 00:10
	push2 := pushLinkPath(t, day.Add(2*time.Hour), nil, day.Add(2*time.Hour+5*time.Minute)) // re-fired 02:00, rendered 02:05
	f := &fakeRules{rule: linkRule()}
	h := linkServer(t, f, nil)
	// Opened at 03:00: the route has no clock, so the answer is the push's own.
	rec := getLink(h, push1)
	want1 := "../../../alerting/rules/checkout-errors?fp=00000000000000a1&from=1767222000000&to=1767227100000"
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != want1 {
		t.Errorf("push 1: %d %q, want %q", rec.Code, rec.Header().Get("Location"), want1)
	}
	rec = getLink(h, push2)
	want2 := "../../../alerting/rules/checkout-errors?fp=00000000000000a1&from=1767229200000&to=1767234000000"
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != want2 {
		t.Errorf("push 2: %d %q, want %q", rec.Code, rec.Header().Get("Location"), want2)
	}
	if strings.Contains(push1, "now") || push1 == push2 {
		t.Errorf("push 1 %q, push 2 %q", push1, push2)
	}
}

// TestAlertLinkDenied (#630 issue: denied read, T16-036): a rule the caller cannot read is the
// unknown rule's 404, on the link and on the rule read.
func TestAlertLinkDenied(t *testing.T) {
	deny := &setAuthz{set: core.RuleSet{IDs: []uuid.UUID{}}}
	h := linkServer(t, &fakeRules{rule: linkRule()}, deny)
	filtered := wantRefused(t, "filtered", h, linkPath, http.StatusNotFound)
	unknown := wantRefused(t, "unknown", linkServer(t, &fakeRules{err: core.ErrNotFound}, nil), linkPath, http.StatusNotFound)
	if filtered != unknown {
		t.Errorf("filtered body %q, unknown body %q: they must be the same", filtered, unknown)
	}
	if len(deny.asked) != 2 || deny.asked[0].ID != linkRuleID || deny.asked[1].ID != linkRuleID {
		t.Errorf("the authoriser was asked about %v, want the rule once a request", deny.asked)
	}
	if r := doRule(t, h, http.MethodGet, rulesPath+"/checkout-errors", "", nil); r.status != http.StatusNotFound {
		t.Errorf("getAlertRule of a filtered rule: %d, want 404", r.status)
	}
	failing := &setAuthz{err: errors.New("boom")}
	wantRefused(t, "filter error", linkServer(t, &fakeRules{rule: linkRule()}, failing), linkPath, http.StatusServiceUnavailable)
}

// TestAlertLinkRefusals (#630 issue: no Location; #795): every refusal has no Location, and is the
// app's document for a browser and an error envelope for any other client; a malformed path reads
// nothing. Without the app's assets, or with another method, it is always the envelope.
func TestAlertLinkRefusals(t *testing.T) {
	for _, p := range []string{
		"/a/Bad_UID/00000000000000a1/hjamc.hjap9", "/a/checkout-errors/XYZ/hjamc.hjap9", "/a/checkout-errors/00000000000000a1/0hjamc.hjap9",
		"/a/checkout-errors/00000000000000a1/hjap9.hjamc", "/a/x", "/a/x/y", "/a/x/y/z/w", "/a/",
	} {
		f := &fakeRules{rule: linkRule()}
		wantRefused(t, p, linkServer(t, f, nil), p, http.StatusNotFound)
		if len(f.calls) != 0 {
			t.Errorf("%s: calls %v, want none", p, f.calls)
		}
	}
	for _, c := range []struct {
		err    error
		status int
	}{{core.ErrNotFound, http.StatusNotFound}, {core.ErrScopeDenied, http.StatusForbidden}, {errors.New("store down"), http.StatusServiceUnavailable}} {
		wantRefused(t, c.err.Error(), linkServer(t, &fakeRules{err: c.err}, nil), linkPath, c.status)
	}
	wantRefused(t, "no service", linkServer(t, nil, nil), linkPath, http.StatusServiceUnavailable)
	bare := getLink(New(Deps{AlertRules: &fakeRules{err: core.ErrNotFound}, Org: core.OrgID{1}}), linkPath)
	post := do(linkServer(t, &fakeRules{}, nil), http.MethodPost, "/a/x", "Accept", "text/html")
	for name, rec := range map[string]*httptest.ResponseRecorder{"no assets": bare, "POST": post} {
		if rec.Code != http.StatusNotFound || !strings.HasPrefix(rec.Body.String(), `{"error":`) {
			t.Errorf("%s: %d %q, want the 404 envelope", name, rec.Code, rec.Body.String())
		}
	}
}

// unit TestDetachRouteUnit (#530 §3.5): DELETE …/rules/{uid}/links/{board}/{panel} answers a
// reader's detach 200 with the save and its ETag, a board-write-only detach 204 with no body or
// ETag; a malformed path is the one 404 of the route without a call; If-Match is optional (0 when
// absent); a *core.ForbiddenError is 403 forbidden with its permission and request_access, and
// fields only with a pointer; managed is 409 conflict; a reader's missing If-Match is 428.
func TestDetachRouteUnit(t *testing.T) {
	path := rulesPath + "/r1/links/checkout/p-1"
	f := &fakeRules{rule: testRule(), detachReader: true}
	h := New(Deps{AlertRules: f, Org: core.OrgID{1}})
	r := doRule(t, h, http.MethodDelete, path, "", map[string]string{"If-Match": `"3"`})
	rule, _ := r.body["rule"].(map[string]any)
	if r.status != http.StatusOK || r.header.Get("ETag") != `"3"` || r.body["changed"] != true || rule["uid"] != "r1" {
		t.Fatalf("reader: %d ETag %q %s", r.status, r.header.Get("ETag"), r.raw)
	}
	if len(f.calls) != 1 || f.calls[0] != "detach r1 checkout p-1" || f.ifMatch != 3 {
		t.Errorf("reader: calls %v ifMatch %d", f.calls, f.ifMatch)
	}

	f = &fakeRules{rule: testRule()}
	h = New(Deps{AlertRules: f, Org: core.OrgID{1}})
	r = doRule(t, h, http.MethodDelete, path, "", nil)
	if r.status != http.StatusNoContent || len(r.raw) != 0 || r.header.Get("ETag") != "" {
		t.Fatalf("board write only: %d ETag %q body %q", r.status, r.header.Get("ETag"), r.raw)
	}
	if len(f.calls) != 1 || f.ifMatch != 0 {
		t.Errorf("board write only: calls %v ifMatch %d, want one call without If-Match", f.calls, f.ifMatch)
	}

	unknown := doRule(t, New(Deps{AlertRules: &fakeRules{err: core.ErrNotFound}, Org: core.OrgID{1}}), http.MethodDelete, path, "", nil)
	if unknown.status != http.StatusNotFound {
		t.Fatalf("not found: %d %s", unknown.status, unknown.raw)
	}
	if code, msg, _ := errorOf(unknown); code != "not_found" || msg != "alert rule link not found" {
		t.Errorf("not found: %s %q", code, msg)
	}
	for _, p := range []string{rulesPath + "/R1/links/checkout/p-1", rulesPath + "/r1/links/Checkout/p-1", rulesPath + "/r1/links/checkout/p_1",
		rulesPath + "/r1/links/" + strings.Repeat("b", 41) + "/p-1", rulesPath + "/r1/links/checkout/" + strings.Repeat("p", 41)} {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, New(Deps{AlertRules: f, Org: core.OrgID{1}}), http.MethodDelete, p, "", nil)
		if r.status != http.StatusNotFound || string(r.raw) != string(unknown.raw) || len(f.calls) != 0 {
			t.Errorf("%s: %d %s calls %v, want the route's 404 without a call", p, r.status, r.raw, f.calls)
		}
	}
	if r := doRule(t, New(Deps{AlertRules: &fakeRules{}, Org: core.OrgID{1}}), http.MethodDelete, path, "", map[string]string{"If-Match": "*"}); r.status != http.StatusBadRequest {
		t.Errorf("If-Match *: %d, want 400", r.status)
	}

	for _, c := range []struct {
		name   string
		err    error
		status int
		code   string
		hint   map[string]any
		fields []string
	}{
		{"detach denied", &core.ForbiddenError{Permission: core.PermRuleWriteOrBoardWrite, OwnerTeam: "payments"}, http.StatusForbidden, "forbidden",
			map[string]any{"reason": "alert.rule.write|board.write", "request_access": map[string]any{"owner_team": "payments"}}, nil},
		{"managed", core.ErrRuleManaged, http.StatusConflict, "conflict", map[string]any{"reason": "managed"}, nil},
		{"no If-Match", core.ErrPreconditionRequired, http.StatusPreconditionRequired, "invalid", nil, nil},
	} {
		r := doRule(t, New(Deps{AlertRules: &fakeRules{err: c.err}, Org: core.OrgID{1}}), http.MethodDelete, path, "", nil)
		code, _, fields := errorOf(r)
		e, _ := r.body["error"].(map[string]any)
		h, _ := e["hint"].(map[string]any)
		if r.status != c.status || code != c.code || (c.hint != nil && !reflect.DeepEqual(h, c.hint)) || len(fields) != len(c.fields) {
			t.Errorf("%s: %d %s, want %d %s hint %v", c.name, r.status, r.raw, c.status, c.code, c.hint)
		}
	}

	// A refused create or save: the board link's pointer is a field; a team's refusal has none.
	board := &core.ForbiddenError{Permission: core.PermBoardRead, Board: "db", Pointer: "/spec/links/0/board"}
	r = doRule(t, New(Deps{AlertRules: &fakeRules{err: board}, Org: core.OrgID{1}}), http.MethodPost, rulesPath, validRuleBody(t), nil)
	code, _, fields := errorOf(r)
	e, _ := r.body["error"].(map[string]any)
	if r.status != http.StatusForbidden || code != "forbidden" || !reflect.DeepEqual(fields, []string{"/spec/links/0/board rule.links.board.forbidden"}) ||
		!reflect.DeepEqual(e["hint"], map[string]any{"reason": "board.read", "request_access": map[string]any{"board": "db"}}) {
		t.Errorf("board refusal: %d %s", r.status, r.raw)
	}
	team := &core.ForbiddenError{Permission: core.PermRuleWrite, OwnerTeam: "search"}
	r = doRule(t, New(Deps{AlertRules: &fakeRules{err: team}, Org: core.OrgID{1}}), http.MethodPut, rulesPath+"/r1", validRuleBody(t),
		map[string]string{"If-Match": `"3"`})
	code, _, fields = errorOf(r)
	e, _ = r.body["error"].(map[string]any)
	if r.status != http.StatusForbidden || code != "forbidden" || fields != nil ||
		!reflect.DeepEqual(e["hint"], map[string]any{"reason": "alert.rule.write", "request_access": map[string]any{"owner_team": "search"}}) {
		t.Errorf("team refusal: %d %s", r.status, r.raw)
	}
	if _, has := e["fields"]; has {
		t.Errorf("team refusal has fields: %s", r.raw)
	}
}
