package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The notification preview route's request and authorisation checks (#709 §3.4, §4.2).

// fakePreviews records the input of the one preview it answers.
type fakePreviews struct {
	in    *core.AlertPreviewInput
	calls int
}

func (f *fakePreviews) PreviewNotification(_ context.Context, _ *core.RequestCtx, in core.AlertPreviewInput) (core.AlertPreview, error) {
	f.calls++
	f.in = &in
	return core.AlertPreview{Identity: "saved", Source: "backtest", Status: "firing", Targets: []core.PreviewTarget{}}, nil
}

// teamAuthz reads the rules readable and writes the teams writable.
type teamAuthz struct {
	readable []uuid.UUID
	writable []string
}

func (a *teamAuthz) ReadableRules(context.Context, *core.RequestCtx) (core.RuleSet, error) {
	return core.RuleSet{IDs: a.readable, OwnerTeams: make([]string, len(a.readable))}, nil
}

func (a *teamAuthz) RuleAllowed(_ context.Context, _ *core.RequestCtx, p core.Permission, r core.RuleAuthzRef) (bool, error) {
	if p == core.PermRuleWrite {
		return slices.Contains(a.writable, r.OwnerTeam), nil
	}
	return slices.Contains(a.readable, r.ID), nil
}

func (a *teamAuthz) TeamRulesWritable(_ context.Context, _ *core.RequestCtx, team string) (bool, error) {
	return slices.Contains(a.writable, team), nil
}

// Holds lets every route through: the tests ask about the rule and the board.
func (*teamAuthz) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, nil
}

func (a *teamAuthz) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return true, nil
}

// previewDraft is a draft ParsePreview accepts.
const previewDraft = `{"kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],"condition":{"ref":"A"},"interval":"1m"}`

// previewBacktest is a backtest firing.
const previewBacktest = `{"backtest":{"labels":{"instance":"a"},"startMs":1000}}`

// notifyPreviewGateway is a gateway over a rule owned by team checkout and the authoriser az.
func notifyPreviewGateway(az core.Authorizer) (http.Handler, *fakePreviews, core.AlertRule) {
	rule := testRule()
	rule.OwnerTeam = "checkout"
	f := &fakePreviews{}
	return New(Deps{AlertRules: &fakeRules{rule: rule}, AlertPreviews: f, Authz: az, Org: core.OrgID{1}}), f, rule
}

// postPreview posts body to the preview route.
func postPreview(h http.Handler, body string) (*httptest.ResponseRecorder, map[string]any) {
	req := httptest.NewRequest(http.MethodPost, alertPreviewRoute, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var m map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &m)
	return rec, m
}

// errorField is an error answer's first field "pointer key".
func errorField(m map[string]any) string {
	e, _ := m["error"].(map[string]any)
	fs, _ := e["fields"].([]any)
	if len(fs) == 0 {
		return ""
	}
	f, _ := fs[0].(map[string]any)
	p, _ := f["pointer"].(string)
	k, _ := f["message_key"].(string)
	return p + " " + k
}

// TestPreviewDraftNeedsOwnerTeam (r5): a draft without its owner team is refused at
// /rule/ownerTeam before any read.
func TestPreviewDraftNeedsOwnerTeam(t *testing.T) {
	h, f, _ := notifyPreviewGateway(&teamAuthz{writable: []string{"payments"}})
	rec, m := postPreview(h, `{"rule":{"draft":`+previewDraft+`,"title":"checkout 5xx","severity":"SEV2"},"firing":`+previewBacktest+`}`)
	if rec.Code != http.StatusBadRequest || errorField(m) != "/rule/ownerTeam field.required" || f.calls != 0 {
		t.Fatalf("%d %s (%d previews), want 400 /rule/ownerTeam field.required", rec.Code, rec.Body, f.calls)
	}
}

// TestPreviewJobRejectsDraft (r6 #1): a past job takes the saved rule only: a draft beside it is
// preview.draft.jobFrozen at /rule/draft.
func TestPreviewJobRejectsDraft(t *testing.T) {
	h, f, rule := notifyPreviewGateway(&teamAuthz{writable: []string{"payments"}})
	body := `{"rule":{"uid":"` + rule.UID + `","draft":` + previewDraft + `,"ownerTeam":"payments","title":"checkout 5xx","severity":"SEV2"},` +
		`"firing":{"job":"` + uuid.NewString() + `"}}`
	rec, m := postPreview(h, body)
	if rec.Code != http.StatusBadRequest || errorField(m) != "/rule/draft preview.draft.jobFrozen" || f.calls != 0 {
		t.Fatalf("%d %s, want 400 /rule/draft preview.draft.jobFrozen", rec.Code, rec.Body)
	}
	rec, m = postPreview(h, `{"rule":{"uid":"`+rule.UID+`","title":"x"},"firing":{"job":"`+uuid.NewString()+`"}}`)
	if rec.Code != http.StatusBadRequest || errorField(m) != "/rule/title preview.draft.jobFrozen" {
		t.Errorf("a meta member with a job: %d %s", rec.Code, rec.Body)
	}
	rec, m = postPreview(h, `{"rule":{"draft":`+previewDraft+`},"firing":{"job":"`+uuid.NewString()+`"}}`)
	if rec.Code != http.StatusBadRequest || errorField(m) != "/rule/draft preview.draft.jobFrozen" {
		t.Errorf("a job without a uid: %d %s", rec.Code, rec.Body)
	}
}

// TestPreviewClaimedTeamNotWritable (r6 #2): a new draft claiming a team the caller cannot write
// is 403 with request_access owner_team.
func TestPreviewClaimedTeamNotWritable(t *testing.T) {
	h, f, _ := notifyPreviewGateway(&teamAuthz{writable: []string{"payments"}})
	rec, m := postPreview(h, `{"rule":{"draft":`+previewDraft+`,"ownerTeam":"ops","title":"checkout 5xx","severity":"SEV2"},"firing":`+previewBacktest+`}`)
	e, _ := m["error"].(map[string]any)
	hint, _ := e["hint"].(map[string]any)
	access, _ := hint["request_access"].(map[string]any)
	if rec.Code != http.StatusForbidden || access["owner_team"] != "ops" || f.calls != 0 {
		t.Fatalf("%d %s, want 403 request_access {owner_team: ops}", rec.Code, rec.Body)
	}
}

// TestPreviewSavedRuleUnreadable (r6 #2): a saved rule outside the read filter is the unknown
// rule's 404 at /rule/uid.
func TestPreviewSavedRuleUnreadable(t *testing.T) {
	h, f, rule := notifyPreviewGateway(&teamAuthz{writable: []string{"checkout"}})
	rec, m := postPreview(h, `{"rule":{"uid":"`+rule.UID+`"},"firing":`+previewBacktest+`}`)
	if rec.Code != http.StatusNotFound || errorField(m) != "/rule/uid rule.notFound" || f.calls != 0 {
		t.Fatalf("%d %s, want 404 /rule/uid", rec.Code, rec.Body)
	}
}

// TestPreviewReadableRuleOtherTeam (r6 #2): a draft of a readable saved rule claiming a team the
// caller writes previews, under the saved rule's id, with the draft's members.
func TestPreviewReadableRuleOtherTeam(t *testing.T) {
	rule := testRule()
	h, f, _ := notifyPreviewGateway(&teamAuthz{readable: []uuid.UUID{rule.ID}, writable: []string{"payments-sre"}})
	body := `{"rule":{"uid":"` + rule.UID + `","draft":` + previewDraft + `,"ownerTeam":"payments-sre","title":"checkout 5xx","severity":"SEV2",` +
		`"labels":{"team":"payments"},"annotations":{"summary":"s"},"notify":false},"firing":` + previewBacktest + `}`
	rec, _ := postPreview(h, body)
	if rec.Code != http.StatusOK || f.in == nil {
		t.Fatalf("%d %s, want 200", rec.Code, rec.Body)
	}
	r := f.in.Rule
	if r.ID != rule.ID || r.UID != rule.UID || !r.Draft || r.Title != "checkout 5xx" || r.Severity != "SEV2" || r.Labels["team"] != "payments" ||
		r.Annotations["summary"] != "s" || r.Notify {
		t.Errorf("rule %+v", r)
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Error("the preview is cacheable")
	}
}

// TestPreviewRequestShape: a uid alone takes no meta member; firing is exactly one; unknown
// members are refused.
func TestPreviewRequestShape(t *testing.T) {
	rule := testRule()
	h, _, _ := notifyPreviewGateway(&teamAuthz{readable: []uuid.UUID{rule.ID}, writable: []string{"payments"}})
	for _, c := range []struct{ body, want string }{
		{`{"rule":{"uid":"` + rule.UID + `","title":"x"},"firing":` + previewBacktest + `}`, "/rule/title field.unexpected"},
		{`{"rule":{"uid":"` + rule.UID + `"},"firing":{}}`, "/firing field.range"},
		{`{"rule":{"uid":"` + rule.UID + `","x":1},"firing":` + previewBacktest + `}`, "/rule/x field.unknown"},
		{`{"rule":{},"firing":` + previewBacktest + `}`, "/rule field.required"},
		{`{"rule":{"uid":"` + rule.UID + `"},"firing":{"job":"nope"}}`, "/firing/job field.type"},
	} {
		rec, m := postPreview(h, c.body)
		if rec.Code != http.StatusBadRequest || errorField(m) != c.want {
			t.Errorf("%s: %d %s, want %s", c.body, rec.Code, rec.Body, c.want)
		}
	}
}
