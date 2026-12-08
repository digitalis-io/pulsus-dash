package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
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

// linkServer is a gateway over f with the client document (so a fall-through would answer it)
// and the rule read filter read.
func linkServer(t *testing.T, f core.AlertRules, read core.RuleReadFilter) http.Handler {
	t.Helper()
	return New(Deps{AlertRules: f, Org: core.OrgID{1}, RuleRead: read, Assets: testSet(t)})
}

// getLink requests path as a phone's browser would (it accepts the document).
func getLink(h http.Handler, path string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.Header.Set("Accept", "text/html,application/xhtml+xml,*/*;q=0.8")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// wantNoRedirect checks a refusal: status, no Location, a JSON envelope (never the document).
func wantNoRedirect(t *testing.T, name string, rec *httptest.ResponseRecorder, status int) {
	t.Helper()
	if rec.Code != status || rec.Header().Get("Location") != "" || !strings.HasPrefix(rec.Body.String(), `{"error":`) ||
		strings.Contains(rec.Header().Get("Content-Type"), "text/html") {
		t.Errorf("%s: %d Location %q Content-Type %q body %q; want %d, no Location, an error envelope", name, rec.Code,
			rec.Header().Get("Location"), rec.Header().Get("Content-Type"), rec.Body.String(), status)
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

// TestAlertLinkDenied (#630 issue: denied read, T16-036): a rule the read filter drops is the
// unknown rule's 404, on the link and on the rule read.
func TestAlertLinkDenied(t *testing.T) {
	var filtered [][]uuid.UUID
	deny := func(_ context.Context, _ *core.RequestCtx, ids []uuid.UUID) ([]uuid.UUID, error) {
		filtered = append(filtered, ids)
		return []uuid.UUID{}, nil
	}
	h := linkServer(t, &fakeRules{rule: linkRule()}, deny)
	rec := getLink(h, linkPath)
	wantNoRedirect(t, "filtered", rec, http.StatusNotFound)
	unknown := getLink(linkServer(t, &fakeRules{err: core.ErrNotFound}, nil), linkPath)
	if rec.Body.String() != unknown.Body.String() {
		t.Errorf("filtered body %q, unknown body %q: they must be the same", rec.Body.String(), unknown.Body.String())
	}
	if len(filtered) != 1 || len(filtered[0]) != 1 || filtered[0][0] != linkRuleID {
		t.Errorf("filter saw %v, want the rule's id once", filtered)
	}
	if r := doRule(t, h, http.MethodGet, rulesPath+"/checkout-errors", "", nil); r.status != http.StatusNotFound {
		t.Errorf("getAlertRule of a filtered rule: %d, want 404", r.status)
	}
	failing := func(context.Context, *core.RequestCtx, []uuid.UUID) ([]uuid.UUID, error) {
		return nil, errors.New("boom")
	}
	wantNoRedirect(t, "filter error", getLink(linkServer(t, &fakeRules{rule: linkRule()}, failing), linkPath), http.StatusServiceUnavailable)
}

// TestAlertLinkRefusals (#630 issue: no Location): every refusal is an error envelope without a
// Location, never the client document; a malformed path reads nothing.
func TestAlertLinkRefusals(t *testing.T) {
	for _, p := range []string{
		"/a/Bad_UID/00000000000000a1/hjamc.hjap9", "/a/checkout-errors/XYZ/hjamc.hjap9", "/a/checkout-errors/00000000000000a1/0hjamc.hjap9",
		"/a/checkout-errors/00000000000000a1/hjap9.hjamc", "/a/x", "/a/x/y", "/a/x/y/z/w", "/a/",
	} {
		f := &fakeRules{rule: linkRule()}
		wantNoRedirect(t, p, getLink(linkServer(t, f, nil), p), http.StatusNotFound)
		if len(f.calls) != 0 {
			t.Errorf("%s: calls %v, want none", p, f.calls)
		}
	}
	for _, c := range []struct {
		err    error
		status int
	}{{core.ErrNotFound, http.StatusNotFound}, {core.ErrScopeDenied, http.StatusForbidden}, {errors.New("store down"), http.StatusServiceUnavailable}} {
		wantNoRedirect(t, c.err.Error(), getLink(linkServer(t, &fakeRules{err: c.err}, nil), linkPath), c.status)
	}
	wantNoRedirect(t, "no service", getLink(linkServer(t, nil, nil), linkPath), http.StatusServiceUnavailable)
}
