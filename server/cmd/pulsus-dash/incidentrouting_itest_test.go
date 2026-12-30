//go:build itest

package main

import (
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// e2e:one-page-per-incident (#694, ALR-074, SCN-006): serve runs in-process with a query source
// the test switches per rule, the delivery worker on and a webhook contact point "hook" whose title
// is {{ .Incident.ID }}; the policy routes everything to it, grouped by incident.

// incSource answers each rule by its title: one series {entity_id: e}, above the threshold once the
// title is set and below it while it is healthy. A title with neither has no series, so its rule
// goes to NoData and is paged for that, outside every incident.
type incSource struct {
	mu sync.Mutex
	on map[string]incSeries
}

type incSeries struct {
	entity string
	value  float64
}

func newIncSource() *incSource { return &incSource{on: map[string]incSeries{}} }

func (s *incSource) set(title, entity string) { s.put(title, incSeries{entity, 1}) }

func (s *incSource) healthy(title, entity string) { s.put(title, incSeries{entity, 0}) }

func (s *incSource) put(title string, x incSeries) {
	s.mu.Lock()
	s.on[title] = x
	s.mu.Unlock()
}

func (s *incSource) fake() *evaltest.FakeSource {
	return &evaltest.FakeSource{Fn: func(r *eval.Rule, _ time.Time) (eval.Answer, error) {
		s.mu.Lock()
		x, ok := s.on[r.Spec.Title]
		s.mu.Unlock()
		if !ok {
			return eval.Answer{}, nil
		}
		return eval.Answer{Series: []eval.Series{{Labels: []keyhash.Label{{Name: "entity_id", Value: x.entity}}, Value: x.value}}}, nil
	}}
}

// incidentRoute creates the contact point hook (title {{ .Incident.ID }}) and saves tree.
func (p *pipelineEnv) incidentRoute(t *testing.T, addr, tree string) {
	t.Helper()
	cp := []byte(`{"uid":"hook","name":"Hook","delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":false},
		"templates":{"title":"{{ .Incident.ID }}"},
		"integrations":[{"uid":"h","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/hook"}}}]}`)
	if code, _, b := doAt(t, addr, "POST", "/api/dash/v1/alerting/contact-points", cp); code != 201 {
		t.Fatalf("create hook: %d %s", code, b)
	}
	if code, _, b := doAt(t, addr, "PUT", "/api/dash/v1/alerting/notification-policy", []byte(tree), "If-Match", `"0"`); code != 200 {
		t.Fatalf("save the policy: %d %s", code, b)
	}
}

// ruleSpec is a threshold rule titled title at interval.
func ruleSpec(title, interval string) string {
	return `{"title":"` + title + `","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],
		"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"` + interval + `","for":"0","severity":"SEV2"}`
}

// createRuleAt creates a rule titled title at interval through the API (paused when asked) and
// returns its uid, id and ETag.
func createRuleAt(t *testing.T, addr, superURL, title, interval string, paused bool) (string, uuid.UUID, string) {
	t.Helper()
	path := "/api/dash/v1/alerting/rules"
	if paused {
		path += "?paused=true"
	}
	code, h, b := doAt(t, addr, "POST", path, []byte(`{"spec":`+ruleSpec(title, interval)+`}`))
	if code != 201 {
		t.Fatalf("create rule %s: %d %s", title, code, b)
	}
	var out struct {
		UID string `json:"uid"`
	}
	if err := json.Unmarshal(b, &out); err != nil || out.UID == "" {
		t.Fatalf("create rule answer %s: %v", b, err)
	}
	id := uuid.MustParse(storetest.QueryString(t, superURL, "SELECT id::text FROM alert_rules WHERE uid = $1", out.UID))
	return out.UID, id, h.Get("ETag")
}

// page is one webhook request to hook.
type page struct {
	Title, Status, GroupKey string
	Alerts                  int
}

func pages(t *testing.T, p *pipelineEnv) []page {
	t.Helper()
	var out []page
	for _, x := range p.rc.Posts() {
		if x.Path != "/hook" {
			continue
		}
		var b struct {
			Title    string            `json:"title"`
			Status   string            `json:"status"`
			GroupKey string            `json:"groupKey"`
			Alerts   []json.RawMessage `json:"alerts"`
		}
		if err := json.Unmarshal(x.Body, &b); err != nil {
			t.Fatalf("webhook body %s: %v", x.Body, err)
		}
		out = append(out, page{Title: b.Title, Status: b.Status, GroupKey: b.GroupKey, Alerts: len(b.Alerts)})
	}
	return out
}

// firingAt is the event time of rule's first firing transition (zero: none yet).
func firingAt(t *testing.T, superURL string, rule uuid.UUID) time.Time {
	t.Helper()
	if storetest.QueryInt(t, superURL, "SELECT count(*) FROM alert_events WHERE rule_id = $1 AND kind = 'transition' AND body->>'to' = 'firing'", rule) == 0 {
		return time.Time{}
	}
	return pgTimeOf(t, superURL, `SELECT min((body->>'t')::timestamptz) FROM alert_events WHERE rule_id = $1 AND kind = 'transition'
		AND body->>'to' = 'firing'`, rule)
}

// TestOnePagePerIncident (e2e:one-page-per-incident): R1..R3 on entity e1 and R4 on e2 start firing
// within one interval; with groupWait 40 s (one interval and a margin, so each incident's first
// page lists all its alerts) the hook gets two firing pages within 15 s of their groups'
// deadlines, INC-1 with 3 alerts and INC-2 with 1, and none more in the next 60 s.
func TestOnePagePerIncident(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPipelineEnv(t, c, "")
			src := newIncSource()
			src.healthy("r4", "e2") // not NoData, which would page
			s := p.serve(t, src.fake())
			defer s.stop(t)
			p.incidentRoute(t, s.addr, `{"receiver":"hook","groupBy":["@incident"],"groupWait":"40s","routes":[]}`)
			for _, title := range []string{"r1", "r2", "r3", "r4"} {
				createRuleAt(t, s.addr, p.db.SuperURL, title, "30s", false)
			}
			for _, title := range []string{"r1", "r2", "r3"} {
				src.set(title, "e1")
			}
			waitUntil(t, 90*time.Second, "the first firing transition on e1", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM alert_events WHERE kind = 'transition' AND body->>'to' = 'firing'") > 0
			})
			src.set("r4", "e2")
			waitUntil(t, 90*time.Second, "four firing transitions", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM alert_events WHERE kind = 'transition' AND body->>'to' = 'firing'") == 4
			})
			last := pgTimeOf(t, p.db.SuperURL, `SELECT max(coalesce(visible_at, created_at)) FROM alert_events WHERE kind = 'transition'
				AND body->>'to' = 'firing'`)
			p.rc.Wait(t, 2, 40*time.Second+30*time.Second+15*time.Second)
			now := pgTimeOf(t, p.db.SuperURL, "SELECT now()")
			if late := now.Sub(last); late > 40*time.Second+15*time.Second {
				t.Errorf("the second page came %v after the last transition, want within the group wait + 15 s", late)
			}
			got := map[string]int{}
			for _, pg := range pages(t, p) {
				if pg.Status == "firing" {
					got[pg.Title] = pg.Alerts
				}
			}
			if len(got) != 2 || got["INC-1"] != 3 || got["INC-2"] != 1 {
				t.Fatalf("pages %+v, want INC-1 with 3 alerts and INC-2 with 1", pages(t, p))
			}
			time.Sleep(60 * time.Second)
			if n := len(pages(t, p)); n != 2 {
				t.Errorf("%d pages after 60 s more, want still 2: %+v", n, pages(t, p))
			}
		})
	}
}

// TestOnePagePerIncidentFirstStart (#694 §4.5): on a fresh database, the first incident's first
// page names INC-1.
func TestOnePagePerIncidentFirstStart(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPipelineEnv(t, c, "")
			src := newIncSource()
			src.set("r1", "e1")
			s := p.serve(t, src.fake())
			defer s.stop(t)
			p.incidentRoute(t, s.addr, `{"receiver":"hook","groupBy":["@incident"],"routes":[]}`)
			createRuleAt(t, s.addr, p.db.SuperURL, "r1", "30s", false)
			p.rc.Wait(t, 1, 90*time.Second)
			time.Sleep(5 * time.Second)
			if ps := pages(t, p); len(ps) != 1 || ps[0].Title != "INC-1" || ps[0].Alerts != 1 {
				t.Fatalf("pages %+v, want one INC-1 page", ps)
			}
		})
	}
}

// TestOnePagePerIncidentGrouperStalled (#694 r1 #3, §4.5): the grouper is held while R1..R3 on e1
// fire: past MaxHold each is ingested into its rule's fallback group and paged there, once (no INC-n
// page). The grouper resumes when they are paged; their incident adopts the earliest fallback's key,
// so a fourth alert on e1 joins that group. Until then R4 is healthy: without a series it would go
// to NoData and be paged as well (#862).
func TestOnePagePerIncidentGrouperStalled(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPipelineEnv(t, c, "")
			src := newIncSource()
			src.healthy("r4", "e1")
			var held atomic.Bool
			p.holdGrouper = held.Load
			s := p.serve(t, src.fake())
			defer s.stop(t)
			p.incidentRoute(t, s.addr, `{"receiver":"hook","groupBy":["@incident"],"groupInterval":"30s","routes":[]}`)
			_, r4, _ := createRuleAt(t, s.addr, p.db.SuperURL, "r4", "30s", false)
			waitUntil(t, 60*time.Second, "the grouper's first visit", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM incident_grouper_state") > 0
			})
			held.Store(true)
			var ids []uuid.UUID
			for _, title := range []string{"r1", "r2", "r3"} {
				src.set(title, "e1") // before the rule exists: it fires at its first tick
				_, id, _ := createRuleAt(t, s.addr, p.db.SuperURL, title, "30s", false)
				ids = append(ids, id)
			}
			p.rc.Wait(t, 3, 160*time.Second+30*time.Second)
			for _, pg := range pages(t, p) {
				if strings.Contains(pg.Title, "INC-") || pg.Alerts != 1 {
					t.Errorf("page %+v, want fallback pages of one alert only", pg)
				}
			}
			if n := len(pages(t, p)); n != 3 {
				t.Fatalf("%d pages, want one fallback page per rule", n)
			}
			for _, id := range ids {
				key := policy.RuleKey("hook", id)
				if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM nflog WHERE group_key = $1", key); n != 1 {
					t.Errorf("%d notifications of the fallback group %s, want 1", n, key)
				}
			}
			held.Store(false)
			waitUntil(t, 60*time.Second, "the grouper's fold after the stall", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM incident_alerts") == 3
			})
			earliest, first := uuid.Nil, time.Time{}
			for _, id := range ids {
				if at := firingAt(t, p.db.SuperURL, id); first.IsZero() || at.Before(first) {
					earliest, first = id, at
				}
			}
			src.set("r4", "e1")
			key := policy.RuleKey("hook", earliest)
			waitUntil(t, 90*time.Second, "the fourth alert in the earliest fallback group", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, `SELECT count(*) FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id
					AND g.group_hash = a.group_hash WHERE a.rule_id = $1 AND g.group_key = $2`, r4, key) == 1
			})
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM notify_groups WHERE group_key LIKE '%|@incident=%'"); n != 0 {
				t.Errorf("%d incident groups, want none (the incident adopted the fallback)", n)
			}
			p.rc.Wait(t, 4, 90*time.Second)
			for _, pg := range pages(t, p) {
				if strings.Contains(pg.Title, "INC-") {
					t.Errorf("page %+v names an incident", pg)
				}
			}
			if n := len(pages(t, p)); n != 4 {
				t.Errorf("%d pages, want one per rule", n)
			}
		})
	}
}

// grouperFrontier is the persisted frontier (zero: none).
func grouperFrontier(t *testing.T, superURL string) time.Time {
	t.Helper()
	if storetest.QueryInt(t, superURL, "SELECT count(*) FROM incident_grouper_state WHERE frontier IS NOT NULL") == 0 {
		return time.Time{}
	}
	return pgTimeOf(t, superURL, "SELECT max(frontier) FROM incident_grouper_state")
}

// newestGrid is rule id's newest grid tick at or before now for interval.
func newestGrid(id uuid.UUID, interval time.Duration, now time.Time) time.Time {
	off := eval.OffsetOf(id, interval)
	return lease.TickAt(now.Add(-off), interval).Add(off).UTC()
}

// TestFrontierLifecycle (#694 r2 #1, e2e:one-page-per-incident): R1 on e1 fires and the frontier
// passes; then R2 on e1 (5 m) is created, resumed, rescheduled, restored, or created after a
// recovery and a takeover, and fires. R2's tick is never below the frontier persisted before (so
// its event is never late), R2 joins R1's incident, and there is one incident group with one
// first page.
func TestFrontierLifecycle(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, variant := range []string{"create", "resume", "reschedule", "restore", "recovery"} {
				t.Run(variant, func(t *testing.T) {
					t.Parallel()
					frontierLifecycle(t, c, variant)
				})
			}
		})
	}
}

func frontierLifecycle(t *testing.T, c storetest.Cluster, variant string) {
	p := newPipelineEnv(t, c, "")
	src := newIncSource()
	src.set("r1", "e1")
	s := p.serve(t, src.fake())
	defer func() { s.stop(t) }()
	p.incidentRoute(t, s.addr, `{"receiver":"hook","groupBy":["@incident"],"routes":[]}`)
	createRuleAt(t, s.addr, p.db.SuperURL, "r1", "30s", false)
	waitUntil(t, 2*time.Minute, "R1's incident and a frontier", func() bool {
		return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM incident_alerts") == 1 && !grouperFrontier(t, p.db.SuperURL).IsZero()
	})
	// passed waits until the persisted frontier is past R2's newest grid tick and returns it.
	passed := func(id uuid.UUID) time.Time {
		var f time.Time
		waitUntil(t, 2*time.Minute, "the frontier past R2's newest grid tick", func() bool {
			f = grouperFrontier(t, p.db.SuperURL)
			return f.After(newestGrid(id, 5*time.Minute, pgTimeOf(t, p.db.SuperURL, "SELECT now()")))
		})
		return f
	}
	var r2 uuid.UUID
	var f0 time.Time
	switch variant {
	case "create":
		f0 = grouperFrontier(t, p.db.SuperURL)
		src.set("r2", "e1")
		_, r2, _ = createRuleAt(t, s.addr, p.db.SuperURL, "r2", "5m", false)
	case "resume":
		uid, id, etag := createRuleAt(t, s.addr, p.db.SuperURL, "r2", "5m", true)
		r2 = id
		f0 = passed(r2)
		src.set("r2", "e1")
		if code, _, b := doAt(t, s.addr, "POST", "/api/dash/v1/alerting/rules/"+uid+"/resume", nil, "If-Match", etag); code != 200 {
			t.Fatalf("resume: %d %s", code, b)
		}
	case "reschedule":
		uid, id, etag := createRuleAt(t, s.addr, p.db.SuperURL, "r2", "10m", false)
		r2 = id
		waitUntil(t, time.Minute, "R2's first tick", func() bool {
			return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM alert_rules WHERE id = $1 AND last_eval_at IS NOT NULL", r2) == 1
		})
		f0 = passed(r2)
		src.set("r2", "e1")
		if code, _, b := doAt(t, s.addr, "PUT", "/api/dash/v1/alerting/rules/"+uid, []byte(`{"spec":`+ruleSpec("r2", "5m")+`}`), "If-Match", etag); code != 200 {
			t.Fatalf("reschedule: %d %s", code, b)
		}
	case "restore":
		uid, id, etag := createRuleAt(t, s.addr, p.db.SuperURL, "r2", "5m", false)
		r2 = id
		if code, _, b := doAt(t, s.addr, "DELETE", "/api/dash/v1/alerting/rules/"+uid, nil, "If-Match", etag); code != 204 {
			t.Fatalf("delete: %d %s", code, b)
		}
		f0 = passed(r2)
		restoreRule(t, p, uid)
		src.set("r2", "e1")
		_, h, _ := doAt(t, s.addr, "GET", "/api/dash/v1/alerting/rules/"+uid, nil)
		if code, _, b := doAt(t, s.addr, "POST", "/api/dash/v1/alerting/rules/"+uid+"/resume", nil, "If-Match", h.Get("ETag")); code != 200 {
			t.Fatalf("resume the restored rule: %d %s", code, b)
		}
	case "recovery":
		storetest.Exec(t, p.db.SuperURL, "UPDATE incident_grouper_state SET failed_at = now()")
		s.stop(t)
		s = p.serve(t, src.fake()) // a new process: a takeover
		waitUntil(t, 2*time.Minute, "the recovery", func() bool {
			return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM incident_grouper_state WHERE failed_at IS NULL AND gap_until IS NOT NULL") == 1
		})
		f0 = grouperFrontier(t, p.db.SuperURL)
		src.set("r2", "e1")
		_, r2, _ = createRuleAt(t, s.addr, p.db.SuperURL, "r2", "5m", false)
	}
	var at time.Time
	waitUntil(t, 6*time.Minute, "R2's firing transition", func() bool {
		at = firingAt(t, p.db.SuperURL, r2)
		return !at.IsZero()
	})
	if at.Before(f0) {
		t.Errorf("R2 fired at %v, below the frontier %v persisted before it (late)", at, f0)
	}
	waitUntil(t, time.Minute, "R2 grouped", func() bool {
		return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM incident_alerts WHERE rule_id = $1 AND active", r2) > 0
	})
	// The incident each is active in (after a recovery R1 is also a resolved member of the one the
	// recovery cut).
	inc := func(rule uuid.UUID) string {
		return storetest.QueryString(t, p.db.SuperURL, `SELECT coalesce((SELECT incident_id::text FROM incident_alerts WHERE rule_id = $1 AND active
			ORDER BY joined_at DESC LIMIT 1), '')`, rule)
	}
	r1 := uuid.MustParse(storetest.QueryString(t, p.db.SuperURL, "SELECT id::text FROM alert_rules WHERE title = 'r1'"))
	if inc(r2) == "" || inc(r2) != inc(r1) {
		t.Fatalf("R2 in incident %q, R1 in %q; want one incident", inc(r2), inc(r1))
	}
	key := policy.IncidentKey("hook", uuid.MustParse(inc(r2)))
	firsts := func() int64 {
		return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM nflog WHERE group_key = $1 AND reason = 'first'", key)
	}
	waitUntil(t, 2*time.Minute, "R2 in its incident's group and the group's first page", func() bool {
		return storetest.QueryInt(t, p.db.SuperURL, `SELECT count(*) FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id
			AND g.group_hash = a.group_hash WHERE a.rule_id = $1 AND g.group_key = $2`, r2, key) > 0 && firsts() > 0
	})
	time.Sleep(15 * time.Second)
	if n := firsts(); n != 1 {
		t.Errorf("%d first pages in the incident's group, want 1 (nflog: %s)", n,
			storetest.QueryString(t, p.db.SuperURL, "SELECT coalesce(string_agg(group_key || ' ' || reason, '; ' ORDER BY sent_at), '') FROM nflog"))
	}
	// After a recovery the incident the recovery cut keeps the group R1's episode was placed in
	// (sticky, ADR-0077 §3): one group per incident.
	if variant != "recovery" {
		if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM notify_groups WHERE group_key LIKE '%|@incident=%'"); n != 1 {
			t.Errorf("%d incident groups, want 1", n)
		}
	}
}

// restoreRule restores the deleted rule uid by import (paused, #682).
func restoreRule(t *testing.T, p *pipelineEnv, uid string) {
	t.Helper()
	app, err := store.Open(itestCtx(t), p.db.AppURL, 4)
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	org := core.OrgID(uuid.MustParse(p.org))
	rc := &core.RequestCtx{Org: org, Actor: core.LocalActor(), RequestID: "itest-restore", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
	body, err := ruleyaml.Document(ruleyaml.Doc{UID: uid, Folder: "root", Spec: []byte(ruleSpec("r2", "5m"))})
	if err != nil {
		t.Fatal(err)
	}
	svc := rules.New(app, nil)
	dry, err := svc.ImportRules(itestCtx(t), rc, body, core.RuleImportRequest{DryRun: true})
	if err != nil || len(dry.Items) != 1 || dry.Items[0].Action != core.ImportRestore {
		t.Fatalf("dry run: %+v %v", dry, err)
	}
	if _, err := svc.ImportRules(itestCtx(t), rc, body, core.RuleImportRequest{Digest: dry.Digest}); err != nil {
		t.Fatalf("restore: %v", err)
	}
}
