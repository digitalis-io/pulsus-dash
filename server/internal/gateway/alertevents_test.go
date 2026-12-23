package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// eventHistory is a core.AlertHistory whose Events records its query and answers page or err.
type eventHistory struct {
	core.AlertHistory
	q    core.EventQuery
	page core.EventPage
	err  error
	at   core.EventLookup
	rule string
}

func (h *eventHistory) Events(_ context.Context, _ *core.RequestCtx, q core.EventQuery) (core.EventPage, error) {
	h.q = q
	return h.page, h.err
}

// TestEventsQuery (#792 §3.3): every refusal of the event list's parameters is its exact pointer and
// message key, and a full query reaches the service as given, with a read check.
func TestEventsQuery(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	ms := func(t time.Time) string { return strconv.FormatInt(t.UnixMilli(), 10) }
	from := "from=" + ms(now.Add(-time.Hour))
	svc := &eventHistory{page: core.EventPage{Page: core.Page{CursorTag: "end"}}}
	h := New(Deps{AlertHistory: svc, Org: core.OrgID(uuid.New()), Now: func() time.Time { return now }})
	do := func(q string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/dash/v1/alerting/events?"+q, nil))
		return rec
	}
	for _, x := range []struct{ name, q, want string }{
		{"no from", "", "/from alerts.query.from.invalid"},
		{"no from with a cursor", "cursor=abc", "/from alerts.query.from.invalid"},
		{"bad from", "from=yesterday", "/from alerts.query.from.invalid"},
		{"bad to", from + "&to=now", "/to alerts.query.to.invalid"},
		{"to before from", from + "&to=" + ms(now.Add(-2*time.Hour)), "/from history.window.invalid"},
		{"from in the future", "from=" + ms(now.Add(time.Hour)), "/from history.window.invalid"},
		{"to in the future", from + "&to=" + ms(now.Add(time.Hour)), "/to history.window.invalid"},
		{"401 days", "from=" + ms(now.Add(-401*24*time.Hour)), "/from history.window.tooLong"},
		{"bad state", from + "&state=firing,over", "/state alerts.query.state.invalid"},
		{"bad severity", from + "&severity=SEV5", "/severity alerts.query.severity.invalid"},
		{"bad rule", from + "&rule=NO", "/rule alerts.query.rule.invalid"},
		{"51 rules", from + strings.Repeat("&rule=a", 51), "/rule alerts.query.rule.invalid"},
		{"bad label", from + "&labels=job", "/labels alerts.query.labels.invalid"},
		{"long text", from + "&q=" + strings.Repeat("a", 101), "/q alerts.query.q.invalid"},
		{"fp without a rule", from + "&fp=0123456789abcdef", "/fp alerts.query.fp.invalid"},
		{"fp with two rules", from + "&rule=a&rule=b&fp=0123456789abcdef", "/fp alerts.query.fp.invalid"},
		{"bad fp", from + "&rule=a&fp=xyz", "/fp alerts.query.fp.invalid"},
		{"limit 201", from + "&limit=201", "/limit alerts.query.limit.invalid"},
	} {
		rec := do(x.q)
		var body struct {
			Error struct {
				Fields []struct {
					Pointer    string `json:"pointer"`
					MessageKey string `json:"message_key"`
				} `json:"fields"`
			} `json:"error"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		if rec.Code != http.StatusBadRequest || len(body.Error.Fields) != 1 || body.Error.Fields[0].Pointer+" "+body.Error.Fields[0].MessageKey != x.want {
			t.Errorf("%s: %d %s, want 400 %s", x.name, rec.Code, rec.Body.Bytes(), x.want)
		}
	}
	rec := do(from + "&state=firing,nodata&severity=SEV1,SEV2&rule=a&labels=env%3Dprod&labels=job!%3Dx&q=" + url.QueryEscape("p99 é") + "&fp=0123456789abcdef&limit=7")
	q := svc.q
	if rec.Code != http.StatusOK || !q.From.Equal(now.Add(-time.Hour)) || q.To != nil || fmt.Sprint(q.States, q.Severities, q.Rules) != "[firing nodata] [SEV1 SEV2] [a]" ||
		fmt.Sprint(q.Labels) != "[{env prod false} {job x true}]" || q.Text != "p99 é" || q.Fingerprint != "0123456789abcdef" || q.Limit != 7 || q.ReadCheck == nil {
		t.Errorf("%d %s, query %+v", rec.Code, rec.Body.Bytes(), q)
	}
	if do(from); svc.q.Limit != 50 || svc.q.States != nil {
		t.Errorf("defaults %+v, want limit 50 and every state", svc.q)
	}
	svc.err = core.ErrScopeDenied
	if rec := do(from); rec.Code != http.StatusForbidden {
		t.Errorf("a restricted scope: %d, want 403", rec.Code)
	}
	svc.err = &core.HistoryUnavailable{Reason: core.ReasonQueryTimeout}
	if rec := do(from); rec.Code != http.StatusServiceUnavailable {
		t.Errorf("a timeout: %d, want 503", rec.Code)
	}
}

// TestEventsPage (#792 §3.3): what isn't known is said only when it is so: each optional member is
// there with its value, or absent. The gaps are always a list.
func TestEventsPage(t *testing.T) {
	now := time.UnixMilli(1_797_940_800_000).UTC()
	at := func(d time.Duration) *time.Time { v := now.Add(d); return &v }
	svc := &eventHistory{}
	h := New(Deps{AlertHistory: svc, Org: core.OrgID(uuid.New()), Now: func() time.Time { return now }})
	do := func() string {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/dash/v1/alerting/events?from=1797937200000", nil))
		return strings.TrimSpace(rec.Body.String())
	}
	svc.page = core.EventPage{Page: core.Page{CursorTag: "end"}, Head: &core.EventHead{FiringNow: 7}}
	if got, want := do(), `{"items":[],"firingNow":7,"gaps":[]}`; got != want {
		t.Errorf("%s, want %s", got, want)
	}
	svc.page = core.EventPage{Items: []json.RawMessage{json.RawMessage(`{"a":1}`)}, Page: core.Page{NextCursor: "c", CursorTag: "t"}, SearchedTo: at(-time.Second),
		BeforeCapped: true, Head: &core.EventHead{HistoryFrom: at(-2 * time.Second), Gaps: []core.EventGap{{From: *at(-9 * time.Second), To: *at(-8 * time.Second)}},
			GapsKnownFrom: at(-3 * time.Second), StaleSince: at(-4 * time.Second), NoRules: true, Overdue: 2}}
	if got, want := do(), `{"items":[{"a":1}],"searchedTo":1797940799000,"beforeCapped":true,"firingNow":0,"historyFrom":1797940798000,`+
		`"gaps":[{"from":1797940791000,"to":1797940792000}],"gapsKnownFrom":1797940797000,"staleSince":1797940796000,"overdue":2,"noRules":true,"nextCursor":"c"}`; got != want {
		t.Errorf("%s, want %s", got, want)
	}
	svc.page = core.EventPage{Page: core.Page{CursorTag: "end"}}
	if got, want := do(), `{"items":[]}`; got != want {
		t.Errorf("a later page %s, want %s", got, want)
	}
}

// Event and EventRule answer err, or a rule version whose spec is rule.
func (h *eventHistory) Event(_ context.Context, _ *core.RequestCtx, q core.EventLookup) (json.RawMessage, error) {
	h.at = q
	return json.RawMessage(`{"at":1}`), h.err
}

func (h *eventHistory) EventRule(_ context.Context, _ *core.RequestCtx, q core.EventLookup) (core.RuleVersion, error) {
	h.at = q
	return core.RuleVersion{SchemaVersion: 1, Spec: json.RawMessage(h.rule)}, h.err
}

// TestEventSeries (#792 §3.4): the stored version's series is what the preview of the same query is, byte
// for byte, also for a rule that a save would refuse today; from and to are checked, and an event that
// isn't there, or is past retention, makes no query.
func TestEventSeries(t *testing.T) {
	u := newPreviewUpstream(t)
	svc := &eventHistory{}
	b := core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: u.URL, Kind: "pulsusdb"}
	view := core.BootstrapView{Org: core.Org{ID: pdbOrg, Slug: "default", Name: "Default organisation"}, Bindings: []core.TenantBinding{b}}
	h := New(Deps{Logger: slog.New(slog.DiscardHandler), Probe: &fakeProbe{version: 1}, SchemaLatest: 1,
		Bootstrap: func(context.Context) (core.BootstrapView, error) { return view, nil },
		Now:       func() time.Time { return goldenNow }, PulsusDB: pulsusdb.New(pulsusdb.Options{}), Org: pdbOrg, AlertHistory: svc})
	inst := strings.Repeat("ab", 16)
	path := "/api/dash/v1/alerting/events/checkout/" + inst + "/1767227000000/series"
	do := func(q string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path+q, nil))
		return rec
	}
	window := fmt.Sprintf("?from=%d&to=%d", pFrom, pTo)
	svc.rule = `{"title":"x","ownerTeam":"t","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],
		"condition":{"type":"threshold","ref":"A","op":"above","value":1.5},"interval":"45s","for":"0","severity":"SEV9"}`
	want := postJSON(h, previewRoute, previewBody(promDraft("up", "45s", ""), pFrom, pTo))
	got := do(window)
	if got.Code != http.StatusOK || got.Body.String() != want.Body.String() {
		t.Errorf("series %d %s\nwant %d %s", got.Code, got.Body, want.Code, want.Body)
	}
	if svc.at.RuleUID != "checkout" || svc.at.Instance != inst || svc.at.At.UnixMilli() != 1767227000000 || svc.at.ReadCheck == nil {
		t.Errorf("looked up %+v", svc.at)
	}
	calls := u.total()
	for _, x := range []struct {
		name, q string
		err     error
		code    int
		says    string
	}{
		{"no from", fmt.Sprintf("?to=%d", pTo), nil, 400, "/from alerts.query.from.invalid"},
		{"bad to", fmt.Sprintf("?from=%d&to=now", pFrom), nil, 400, "/to alerts.query.to.invalid"},
		{"to before from", fmt.Sprintf("?from=%d&to=%d", pTo, pFrom), nil, 400, "/to field.range"},
		{"too long for its step", fmt.Sprintf("?from=%d&to=%d", pFrom-40*24*3_600_000, pTo), nil, 400, "/from range.too_long"},
		{"no such event", window, core.ErrNotFound, 404, ""},
		{"past retention", window, &core.EventOutOfRetention{Oldest: time.UnixMilli(pFrom)}, 404, "history.event.outOfRetention"},
	} {
		svc.err = x.err
		rec := do(x.q)
		var body struct {
			Error struct {
				Hint   map[string]any
				Fields []struct {
					Pointer string
					Key     string `json:"message_key"`
				}
			}
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		says := ""
		if len(body.Error.Fields) == 1 {
			says = body.Error.Fields[0].Pointer + " " + body.Error.Fields[0].Key
		} else if r, ok := body.Error.Hint["reason"].(string); ok {
			says = r
		}
		if rec.Code != x.code || says != x.says {
			t.Errorf("%s: %d %q (%s), want %d %q", x.name, rec.Code, says, rec.Body, x.code, x.says)
		}
	}
	if n := u.total(); n != calls {
		t.Errorf("%d queries by refusals", n-calls)
	}
}
