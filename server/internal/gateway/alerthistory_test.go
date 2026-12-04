package gateway

import (
	"fmt"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestParseQueries (#576 §3.2): every refusal of the state and history routes' query parameters
// is its exact {pointer, message key}; the valid forms parse, and the rule list's state filter
// takes each of the seven rule states and nothing else.
func TestParseQueries(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	ms := func(t time.Time) string { return strconv.FormatInt(t.UnixMilli(), 10) }
	repeat := func(name, value string, n int) string {
		var b strings.Builder
		for i := range n {
			if i > 0 {
				b.WriteByte('&')
			}
			b.WriteString(name + "=" + url.QueryEscape(fmt.Sprintf(value, i)))
		}
		return b.String()
	}
	instance := strings.Repeat("ab", 16)
	type row struct {
		name, route, query, pointer, key string
	}
	rows := []row{
		{"bad state", "instances", "state=bogus", "/state", "alerts.query.state.invalid"},
		{"empty state", "instances", "state=", "/state", "alerts.query.state.invalid"},
		{"empty state item", "instances", "state=firing,,pending", "/state", "alerts.query.state.invalid"},
		{"label without operator", "instances", "labels=env", "/labels", "alerts.query.labels.invalid"},
		{"label without name", "instances", "labels=%3Dprod", "/labels", "alerts.query.labels.invalid"},
		{"21 labels", "instances", repeat("labels", "k%d=v", 21), "/labels", "alerts.query.labels.invalid"},
		{"51 rules", "instances", repeat("rule", "r-%d", 51), "/rule", "alerts.query.rule.invalid"},
		{"bad rule uid", "instances", "rule=Bad_UID", "/rule", "alerts.query.rule.invalid"},
		{"limit 0", "instances", "limit=0", "/limit", "alerts.query.limit.invalid"},
		{"limit 501", "instances", "limit=501", "/limit", "alerts.query.limit.invalid"},
		{"limit not a number", "instances", "limit=ten", "/limit", "alerts.query.limit.invalid"},
		{"long cursor", "instances", "cursor=" + strings.Repeat("A", 1025), "/cursor", "history.cursor.invalid"},
		{"instances valid", "instances", "rule=r-1&rule=r-2&state=firing,pending&labels=env%3Dprod&labels=tier!%3Da&limit=500", "", ""},
		{"from equals to", "history", "from=" + ms(now.Add(-time.Hour)) + "&to=" + ms(now.Add(-time.Hour)), "/from", "history.window.invalid"},
		{"from after to", "history", "from=" + ms(now) + "&to=" + ms(now.Add(-time.Hour)), "/from", "history.window.invalid"},
		{"401 days", "history", "from=" + ms(now.Add(-401*24*time.Hour)) + "&to=" + ms(now), "/from", "history.window.tooLong"},
		{"to in the future", "history", "to=" + ms(now.Add(2*time.Minute)), "/to", "history.window.invalid"},
		{"from not a number", "history", "from=yesterday", "/from", "alerts.query.from.invalid"},
		{"bad kind", "history", "kind=both", "/kind", "alerts.query.kind.invalid"},
		{"bad instance", "history", "instance=xyz", "/instance", "alerts.query.instance.invalid"},
		{"history limit 1001", "history", "limit=1001", "/limit", "alerts.query.limit.invalid"},
		{"history valid", "history", "from=" + ms(now.Add(-400*24*time.Hour)) + "&to=" + ms(now) + "&kind=state&limit=1000&instance=" + instance, "", ""},
		{"notifications limit 201", "notifications", "limit=201", "/limit", "alerts.query.limit.invalid"},
		{"notifications valid", "notifications", "limit=200&instance=" + instance, "", ""},
		{"attempts limit 101", "attempts", "limit=101", "/limit", "alerts.query.limit.invalid"},
		{"attempts valid", "attempts", "limit=100", "", ""},
		{"rule list state", "rules", "state=burning", "/state", "rules.state.invalid"},
	}
	for _, r := range rows {
		t.Run(r.name, func(t *testing.T) {
			q, err := url.ParseQuery(r.query)
			if err != nil {
				t.Fatal(err)
			}
			var e *reqError
			switch r.route {
			case "instances":
				_, e = parseInstanceQuery(q)
			case "history":
				_, e = parseHistoryQuery(q, now, historyLimits{def: 200, max: 1000}, true)
			case "notifications":
				_, e = parseHistoryQuery(q, now, historyLimits{def: 50, max: 200}, false)
			case "attempts":
				_, _, e = parseAttemptsQuery(q)
			case "rules":
				_, _, e = listRuleParams(httptest.NewRequest("GET", rulesRoute+"?"+r.query, nil))
			}
			got := ""
			if e != nil {
				if e.body.Fields == nil || len(*e.body.Fields) != 1 {
					t.Fatalf("error %+v has no single field", e.body)
				}
				f := (*e.body.Fields)[0]
				got = f.Pointer + " " + f.MessageKey
			}
			want := ""
			if r.key != "" {
				want = r.pointer + " " + r.key
			}
			if got != want {
				t.Errorf("%s ?%.80s = %q, want %q", r.route, r.query, got, want)
			}
		})
	}
	t.Run("parsed values", func(t *testing.T) {
		q, _ := url.ParseQuery("rule=r-1&rule=r-2&state=firing,pending&labels=env%3Dprod&labels=tier!%3Da&limit=7")
		iq, e := parseInstanceQuery(q)
		if e != nil {
			t.Fatal(e.body)
		}
		want := []core.LabelMatcher{{Name: "env", Value: "prod"}, {Name: "tier", Value: "a", Negate: true}}
		if len(iq.Rules) != 2 || len(iq.States) != 2 || iq.Limit != 7 || fmt.Sprint(iq.Labels) != fmt.Sprint(want) {
			t.Errorf("instance query %+v", iq)
		}
		if iq, _ := parseInstanceQuery(url.Values{}); iq.States != nil || iq.Limit != 100 {
			t.Errorf("defaults %+v, want every state but normal (nil) and limit 100", iq)
		}
		hq, e := parseHistoryQuery(url.Values{}, now, historyLimits{def: 200, max: 1000}, true)
		if e != nil {
			t.Fatal(e.body)
		}
		if hq.From == nil || hq.To == nil || !hq.To.Equal(now) || !hq.From.Equal(now.Add(-24*time.Hour)) || hq.Kind != core.HistoryAll || hq.Limit != 200 {
			t.Errorf("default window %+v, want the last 24 h, kind all, limit 200", hq)
		}
		// A continuation leaves an absent window to the cursor.
		hq, _ = parseHistoryQuery(url.Values{"cursor": {"abc"}}, now, historyLimits{def: 50, max: 200}, false)
		if hq.From != nil || hq.To != nil || hq.Cursor != "abc" || hq.Limit != 50 {
			t.Errorf("continuation %+v, want no window and the cursor", hq)
		}
		if c, n, _ := parseAttemptsQuery(url.Values{}); c != "" || n != 50 {
			t.Errorf("attempts defaults %q %d, want no cursor and 50", c, n)
		}
	})
	t.Run("seven rule states", func(t *testing.T) {
		for _, s := range core.RuleStates {
			f, _, e := listRuleParams(httptest.NewRequest("GET", rulesRoute+"?state="+s, nil))
			if e != nil || len(f.States) != 1 || f.States[0] != s {
				t.Errorf("state=%s: %+v %v", s, f.States, e)
			}
		}
		f, _, e := listRuleParams(httptest.NewRequest("GET", rulesRoute+"?state=firing,paused", nil))
		if e != nil || len(f.States) != 2 {
			t.Errorf("state=firing,paused: %+v %v", f.States, e)
		}
	})
}
