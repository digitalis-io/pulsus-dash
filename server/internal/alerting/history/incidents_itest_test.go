//go:build itest

package history_test

import (
	"context"
	"errors"
	"net/http"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:incident-api (#695 part 1): the incident list, detail and writes over the history service
// and the gateway, on PostgreSQL 15 and 16 as pulsus_app. Fixtures go through the grouper: the
// evaluator's outbox events are written as superuser SQL, the grouper folds them in a fenced pass
// on a settable clock. T0 is an hour before the test starts (the partitions of the real date, and
// the Postgres clock of a human write, are after every fixture's onset).

const incidentsRoute = "/api/dash/v1/alerting/incidents"

// ienv is a history env with the grouper.
type ienv struct {
	*henv
	t0     time.Time
	gclock *incidentstest.Clock
	g      *incidents.Grouper
	w      *incidentstest.Writer
	last   time.Time
}

func newIEnv(t *testing.T, c storetest.Cluster) *ienv {
	t.Helper()
	e := newHEnv(t, c)
	t0 := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	e.clock.Set(time.Now().UTC())
	ie := &ienv{henv: e, t0: t0, gclock: incidentstest.NewClock(t0), last: t0}
	ie.w = &incidentstest.Writer{DB: e.db, F: incidentstest.Lease(t, e.tdb.SuperURL)}
	g, err := incidents.New(incidents.Options{DB: e.db, Clock: ie.gclock.Now, Logger: e.logger, Budget: incidentstest.PassBudget})
	if err != nil {
		t.Fatal(err)
	}
	ie.g = g
	return ie
}

// at is T0 + m minutes.
func (e *ienv) at(m float64) time.Time { return e.t0.Add(time.Duration(m * float64(time.Minute))) }

// rule creates a rule titled title at severity sev and returns its id and uid.
func (e *ienv) rule(t *testing.T, title, sev string) (uuid.UUID, string) {
	t.Helper()
	s := spec(title)
	s.Severity = sev
	return e.createRule(t, s)
}

// event writes rule's series n moving to `to` at at: the evaluator's outbox event and its
// instance row in that state (entity_id label entity).
func (e *ienv) event(t *testing.T, rule uuid.UUID, n byte, to, entity, sev string, at time.Time) {
	t.Helper()
	incidentstest.Emit(t, e.tdb.SuperURL, e.org, incidentstest.Event{Rule: rule, Series: n, To: to, At: at, Entity: entity, Severity: sev})
	incidentstest.Instance(t, e.tdb.SuperURL, e.org, rule, n, to, entity, at)
	if at.After(e.last) {
		e.last = at
	}
}

// group runs one grouper pass, its clock past every event written (by L and a minute).
func (e *ienv) group(t *testing.T) {
	t.Helper()
	e.gclock.Set(e.last.Add(incidents.Lateness + time.Minute))
	if err := e.g.Pass(itestCtx(t), e.w); err != nil {
		t.Fatalf("grouper pass: %v", err)
	}
}

// seriesID is the opaque id of rule uid's series n (label series sN), from the instance list.
func (e *ienv) seriesID(t *testing.T, uid string, n int) string {
	t.Helper()
	r := get(t, e.h, instancesRoute+"?state="+strings.Join(core.InstanceStates, ",")+"&rule="+uid)
	for _, it := range r.items() {
		if l, _ := it["labels"].(map[string]any); l["series"] == "s"+strconv.Itoa(n) {
			return it["instance"].(string)
		}
	}
	t.Fatalf("no series %d of %s in %s", n, uid, r.raw)
	return ""
}

// keepOnly is a read check that keeps the rules ids only.
func keepOnly(ids ...uuid.UUID) core.RuleReadFilter {
	return func(_ context.Context, _ *core.RequestCtx, refs []core.RuleAuthzRef) ([]uuid.UUID, error) {
		out := []uuid.UUID{}
		for _, r := range refs {
			if slices.Contains(ids, r.ID) {
				out = append(out, r.ID)
			}
		}
		return out, nil
	}
}

// onlyRules is an authoriser that reads the rules ids only (every other permission held).
type onlyRules struct{ ids []uuid.UUID }

func (o onlyRules) ReadableRules(context.Context, *core.RequestCtx) (core.RuleSet, error) {
	set := core.RuleSet{IDs: o.ids, OwnerTeams: make([]string, len(o.ids))}
	for i := range o.ids {
		set.OwnerTeams[i] = "team"
	}
	return set, nil
}
func (o onlyRules) RuleAllowed(_ context.Context, _ *core.RequestCtx, p core.Permission, r core.RuleAuthzRef) (bool, error) {
	return p != core.PermRuleRead || slices.Contains(o.ids, r.ID), nil
}
func (o onlyRules) TeamRulesWritable(context.Context, *core.RequestCtx, string) (bool, error) {
	return true, nil
}

// Holds lets every route through: the tests ask about the rule and the board.
func (onlyRules) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, nil
}

func (o onlyRules) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return true, nil
}

// incHandler is a gateway over the env's service as the incident API, with az (nil: local).
func (e *ienv) incHandler(az core.Authorizer) http.Handler {
	return gateway.New(gateway.Deps{AlertHistory: e.svc, AlertIncidents: e.svc, AlertRules: e.rules, Org: e.org, Now: e.clock.Now, Authz: az})
}

// list is one page of the incident list of every rule.
func (e *ienv) list(t *testing.T, status string, limit int, cursor string, check core.RuleReadFilter) (core.AlertIncidentPage, error) {
	t.Helper()
	return e.svc.Incidents(itestCtx(t), e.rc(), core.AlertIncidentQuery{Status: status, Readable: core.AllRules, ReadCheck: check, Limit: limit,
		Cursor: cursor})
}

// listOf is a page of the incident list of the rules ids (their owner team "team", as the
// authoriser pins them) with the same read check.
func (e *ienv) listOf(t *testing.T, status string, ids ...uuid.UUID) (core.AlertIncidentPage, error) {
	t.Helper()
	set, _ := onlyRules{ids: ids}.ReadableRules(itestCtx(t), e.rc())
	return e.svc.Incidents(itestCtx(t), e.rc(), core.AlertIncidentQuery{Status: status, Readable: set, ReadCheck: keepOnly(ids...), Limit: 50})
}

func incidentIDs(p core.AlertIncidentPage) []string {
	out := []string{}
	for _, it := range p.Items {
		out = append(out, it.ID)
	}
	return out
}

// detail reads one incident of every readable rule (check nil: all).
func (e *ienv) detail(t *testing.T, id string, check core.RuleReadFilter) (core.AlertIncidentDetail, error) {
	t.Helper()
	return e.svc.Incident(itestCtx(t), e.rc(), id, core.AllRules, check)
}

// TestIncidentList (T16 §5.1, T11-003): the derived status filter, number descending, keyset pages,
// a cursor bound to its filter, and another organisation's incident never listed.
func TestIncidentList(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rb, _ := e.rule(t, "B", "SEV2")
			rc, _ := e.rule(t, "C", "SEV2")
			rd, _ := e.rule(t, "D", "SEV2")
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(0))
			e.event(t, rb, 1, "firing", "e1", "SEV2", e.at(1))
			e.event(t, rc, 1, "firing", "e2", "SEV2", e.at(2))
			e.event(t, rc, 1, "normal", "e2", "SEV2", e.at(3))
			e.event(t, rd, 1, "firing", "e3", "SEV2", e.at(4))
			e.group(t)
			other := uuid.New()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'other', 'Other')", other)
			oi := uuid.New()
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
				VALUES ($1, $2, 9, 'Other', 'SEV1', 'open', now(), now(), now())`, other, oi)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, joined_at, last_enter_at, active)
				VALUES ($1, $2, $3, '\x0000000000000001', now(), now(), true)`, other, oi, ra)
			want := map[string][]string{core.IncidentStatusOpen: {"INC-3", "INC-1"}, core.IncidentStatusAll: {"INC-3", "INC-2", "INC-1"},
				core.IncidentStatusResolved: {"INC-2"}}
			for status, ids := range want {
				p, err := e.list(t, status, 50, "", nil)
				if err != nil {
					t.Fatalf("%s: %v", status, err)
				}
				if got := incidentIDs(p); !slices.Equal(got, ids) || p.NextCursor != "" {
					t.Errorf("%s: %v (next %q), want %v and no cursor", status, got, p.NextCursor, ids)
				}
			}
			var paged []string
			cursor := ""
			for i := 0; i < 5; i++ {
				p, err := e.list(t, core.IncidentStatusAll, 1, cursor, nil)
				if err != nil {
					t.Fatalf("page %d: %v", i, err)
				}
				paged = append(paged, incidentIDs(p)...)
				if i == 0 {
					if _, err := e.list(t, core.IncidentStatusOpen, 1, p.NextCursor, nil); !errors.Is(err, core.ErrCursorInvalid) {
						t.Errorf("the all cursor with status open: %v, want ErrCursorInvalid", err)
					}
					r := get(t, e.incHandler(nil), incidentsRoute+"?status=open&limit=1&cursor="+p.NextCursor)
					if r.status != http.StatusBadRequest || r.reason() != "history.cursor.invalid" {
						t.Errorf("the all cursor with status open over HTTP: %d %s, want 400 history.cursor.invalid", r.status, r.raw)
					}
				}
				if cursor = p.NextCursor; cursor == "" {
					break
				}
			}
			if !slices.Equal(paged, []string{"INC-3", "INC-2", "INC-1"}) {
				t.Errorf("limit 1 pages %v, want INC-3, INC-2, INC-1", paged)
			}
			r := get(t, e.incHandler(nil), incidentsRoute+"?status=all")
			if r.status != http.StatusOK || len(r.items()) != 3 || strings.Contains(string(r.raw), "INC-9") {
				t.Errorf("GET status=all: %d %s, want the three incidents of this organisation", r.status, r.raw)
			}
			if st, _ := r.items()[1]["status"].(string); st != "resolved" {
				t.Errorf("INC-2 status %q, want resolved", st)
			}
		})
	}
}

// TestIncidentDetail (ALR-039 data): a member's instance id is the instance list's, its entity and
// the incident's entities are masked by the policy, and its lane holds its state spans, its ack and
// its notification over [openedAt − 15 min, now].
func TestIncidentDetail(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, uid := e.rule(t, "Disk A", "SEV2")
			e.event(t, ra, 1, "pending", "e1", "SEV2", e.at(0))
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(1))
			e.insertTransitions(t, transitionRow{rule: ra, hash: lh(1), at: e.at(0), from: "normal", to: "pending"},
				transitionRow{rule: ra, hash: lh(1), at: e.at(1), from: "pending", to: "firing"})
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind,
				from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status, actor_kind, actor_id)
				SELECT org_id, 13, $2, gen_random_uuid(), id, head_version, $3, 'flag', 'firing', 'firing', $4, 0, 1, 'SEV2',
				  (SELECT b.id FROM tenant_bindings b LIMIT 1), '{}'::jsonb, 1, 'ok', 'local', '00000000-0000-0000-0000-000000000001'
				FROM alert_rules WHERE id = $1`, ra, e.at(3), incidentstest.Hash(1), e.at(1))
			cp := e.contactPoint(t, "pager", "Pager")
			e.notification(t, ra, cp, e.at(2), "delivered", lh(1))
			e.setPolicy(t, e.tdb.SuperURL, protect("entity_id"))
			e.group(t)
			d, err := e.detail(t, "INC-1", nil)
			if err != nil {
				t.Fatalf("detail: %v", err)
			}
			if len(d.Members) != 1 || len(d.Lanes) != 1 {
				t.Fatalf("%d members, %d lanes; want 1 and 1", len(d.Members), len(d.Lanes))
			}
			m := d.Members[0]
			if want := e.seriesID(t, uid, 1); m.Instance != want {
				t.Errorf("member instance %q, want the instance list's %q", m.Instance, want)
			}
			masked := m.Labels["entity_id"]
			if masked == "" || masked == "e1" || m.EntityID != masked || !slices.Equal(d.EntityIDs, []string{masked}) || d.FirstEntity != masked {
				t.Errorf("entity %q, entityIds %v, firstEntity %q, label %q; want the masked label everywhere", m.EntityID, d.EntityIDs, d.FirstEntity, masked)
			}
			if m.Rule != uid || m.RuleTitle != "Disk A" || m.Severity != "SEV2" || m.State != "firing" || !m.Active || !m.JoinedAt.Equal(e.at(0)) {
				t.Errorf("member %+v", m)
			}
			l := d.Lanes[0]
			one := e.at(1)
			wantSpans := []core.IncidentSpan{{State: "pending", From: e.at(0), To: &one}, {State: "firing", From: e.at(1)}}
			if !reflect.DeepEqual(l.Spans, wantSpans) {
				t.Errorf("spans %+v, want %+v", l.Spans, wantSpans)
			}
			if !reflect.DeepEqual(l.Acks, []core.IncidentAckMark{{At: e.at(3), Acked: true}}) {
				t.Errorf("acks %+v, want one ack at T0+3m", l.Acks)
			}
			if !reflect.DeepEqual(l.Notifications, []core.IncidentNotificationMark{{At: e.at(2), SentAs: "firing", IntegrationKind: "webhook",
				Outcome: "delivered"}}) {
				t.Errorf("notifications %+v, want one at T0+2m", l.Notifications)
			}
			if l.Truncated || d.MembersTruncated {
				t.Error("truncated")
			}
			if !d.TimelineFrom.Equal(e.at(-15)) || d.TimelineTo.Before(e.at(3)) {
				t.Errorf("timeline [%v, %v], want from T0−15m", d.TimelineFrom, d.TimelineTo)
			}
			r := get(t, e.incHandler(nil), incidentsRoute+"/INC-1")
			if r.status != http.StatusOK || r.body["id"] != "INC-1" || len(r.body["members"].([]any)) != 1 {
				t.Errorf("GET INC-1: %d %s", r.status, r.raw)
			}
		})
	}
}

// TestIncidentMixedVisibility (#695 r1 #1): every value of the row comes from the members the
// caller may read: a hidden member's severity, title, times and re-entry never show; once the
// readable member leaves, the incident is resolved for that caller.
func TestIncidentMixedVisibility(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "Disk A", "SEV3")
			rb, _ := e.rule(t, "Secret B", "SEV1")
			e.event(t, rb, 1, "firing", "e1", "SEV1", e.at(-4))
			e.event(t, ra, 1, "firing", "e1", "SEV3", e.at(0))
			e.group(t)
			check := keepOnly(ra)
			row := func() core.AlertIncident {
				t.Helper()
				d, err := e.detail(t, "INC-1", check)
				if err != nil {
					t.Fatalf("detail: %v", err)
				}
				return d.AlertIncident
			}
			before := row()
			if before.Severity != "SEV3" || !before.OpenedAt.Equal(e.at(0)) || !before.LastActivityAt.Equal(e.at(0)) || before.CareScore != 0.22 ||
				before.Title != "Disk A" || before.AlertCount != 1 || before.ActiveAlertCount != 1 || before.Status != "open" {
				t.Errorf("row %+v, want SEV3 Disk A opened and active at T0, care 0.22, one alert", before)
			}
			e.event(t, rb, 1, "normal", "e1", "SEV1", e.at(8))
			e.event(t, rb, 1, "firing", "e1", "SEV1", e.at(9))
			e.group(t)
			if after := row(); !reflect.DeepEqual(after, before) {
				t.Errorf("B's re-entry changed the row:\nbefore %+v\nafter  %+v", before, after)
			}
			e.event(t, ra, 1, "normal", "e1", "SEV3", e.at(20))
			e.group(t)
			res := row()
			if res.Status != "resolved" || res.ResolvedAt == nil || !res.ResolvedAt.Equal(e.at(20)) || res.CareScore != 0 || res.ActiveAlertCount != 0 {
				t.Errorf("after A leaves: %+v, want resolved at T0+20m, care 0", res)
			}
			if _, err := e.svc.SetIncident(itestCtx(t), e.rc(), "INC-1", core.IncidentAck, core.AllRules, check); !errors.Is(err, core.ErrIncidentNotOpen) {
				t.Errorf("ack: %v, want ErrIncidentNotOpen", err)
			}
			p, err := e.listOf(t, core.IncidentStatusOpen, ra)
			if err != nil || len(p.Items) != 0 {
				t.Errorf("open list %v %v, want empty", incidentIDs(p), err)
			}
			p, err = e.listOf(t, core.IncidentStatusResolved, ra)
			if err != nil || !slices.Equal(incidentIDs(p), []string{"INC-1"}) {
				t.Errorf("resolved list %v %v, want INC-1", incidentIDs(p), err)
			}
		})
	}
}

// TestIncidentReadFilter (T11-024): the detail lists the readable members only; an incident whose
// members are all unreadable is the unknown incident's 404 and is never listed.
func TestIncidentReadFilter(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rb, _ := e.rule(t, "B", "SEV2")
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(0))
			e.event(t, rb, 1, "firing", "e1", "SEV2", e.at(1))
			e.event(t, rb, 2, "firing", "e9", "SEV2", e.at(2))
			e.group(t)
			check := keepOnly(ra)
			d, err := e.detail(t, "INC-1", check)
			if err != nil || len(d.Members) != 1 || d.AlertCount != 1 {
				t.Errorf("INC-1: %d members, alertCount %d, %v; want 1", len(d.Members), d.AlertCount, err)
			}
			if _, err := e.detail(t, "INC-2", check); !errors.Is(err, core.ErrNotFound) {
				t.Errorf("INC-2 of B only: %v, want ErrNotFound", err)
			}
			p, err := e.list(t, core.IncidentStatusAll, 50, "", check)
			if err != nil || !slices.Equal(incidentIDs(p), []string{"INC-1"}) {
				t.Errorf("list %v %v, want INC-1 only", incidentIDs(p), err)
			}
			h := e.incHandler(onlyRules{ids: []uuid.UUID{ra}})
			hidden, unknown := get(t, h, incidentsRoute+"/INC-2"), get(t, h, incidentsRoute+"/INC-99")
			if hidden.status != http.StatusNotFound || unknown.status != http.StatusNotFound || string(hidden.raw) != string(unknown.raw) {
				t.Errorf("hidden %d %s, unknown %d %s; want one 404 body", hidden.status, hidden.raw, unknown.status, unknown.raw)
			}
			if r := get(t, h, incidentsRoute+"?status=all"); r.status != http.StatusOK || len(r.items()) != 1 {
				t.Errorf("list over HTTP: %d %s, want INC-1 only", r.status, r.raw)
			}
		})
	}
}

// TestIncidentListReadCheckStatus (#695 code review r1 #2): the derived status filter uses the
// members the read check keeps: an incident whose only kept member left, while a rejected member
// is still active, is resolved for the caller (listed under resolved, not under open).
func TestIncidentListReadCheckStatus(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rb, _ := e.rule(t, "B", "SEV2")
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(0))
			e.event(t, rb, 1, "firing", "e1", "SEV2", e.at(1))
			e.event(t, ra, 1, "normal", "e1", "SEV2", e.at(5))
			e.group(t)
			check := keepOnly(ra)
			if p, err := e.list(t, core.IncidentStatusResolved, 50, "", check); err != nil || !slices.Equal(incidentIDs(p), []string{"INC-1"}) {
				t.Errorf("resolved list %v %v, want INC-1 (its kept member left)", incidentIDs(p), err)
			}
			if p, err := e.list(t, core.IncidentStatusOpen, 50, "", check); err != nil || len(p.Items) != 0 {
				t.Errorf("open list %v %v, want none", incidentIDs(p), err)
			}
		})
	}
}

// TestIncidentListReadCheckWindow (#695 code review r1 #2): the window filter uses the time bounds
// of the members the read check keeps, and pages stay complete under it.
func TestIncidentListReadCheckWindow(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rb, _ := e.rule(t, "B", "SEV2")
			rc, _ := e.rule(t, "C", "SEV2")
			// INC-1: hidden B joined at T0 and is active to T0+30; kept A on T0+2 to T0+4.
			e.event(t, rb, 1, "firing", "e1", "SEV2", e.at(0))
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(2))
			e.event(t, ra, 1, "normal", "e1", "SEV2", e.at(4))
			e.event(t, rb, 1, "normal", "e1", "SEV2", e.at(30))
			// INC-2..INC-4: kept C alone, at T0+40, T0+60, T0+80, each resolved two minutes later.
			for i, m := range []float64{40, 60, 80} {
				e.event(t, rc, byte(i+1), "firing", "e"+strconv.Itoa(i+5), "SEV2", e.at(m))
				e.event(t, rc, byte(i+1), "normal", "e"+strconv.Itoa(i+5), "SEV2", e.at(m+2))
			}
			e.group(t)
			check := keepOnly(ra, rc)
			query := func(from, to *time.Time, limit int, cursor string) (core.AlertIncidentPage, error) {
				return e.svc.Incidents(itestCtx(t), e.rc(), core.AlertIncidentQuery{Status: core.IncidentStatusAll, From: from, To: to,
					Readable: core.AllRules, ReadCheck: check, Limit: limit, Cursor: cursor})
			}
			// After A left (T0+10): INC-1 is out for the caller although B was active to T0+30.
			from := e.at(10)
			if p, err := query(&from, nil, 50, ""); err != nil || !slices.Equal(incidentIDs(p), []string{"INC-4", "INC-3", "INC-2"}) {
				t.Errorf("from T0+10: %v %v, want INC-4..INC-2", incidentIDs(p), err)
			}
			// Before A joined (to T0+1): INC-1 is out for the caller although B joined at T0.
			to := e.at(1)
			if p, err := query(nil, &to, 50, ""); err != nil || len(p.Items) != 0 {
				t.Errorf("to T0+1: %v %v, want none", incidentIDs(p), err)
			}
			// to T0+50: only INC-1 (kept A) and INC-2; pages of one never stop early.
			to = e.at(50)
			var got []string
			cursor := ""
			for i := 0; i < 10; i++ {
				p, err := query(nil, &to, 1, cursor)
				if err != nil {
					t.Fatalf("page %d: %v", i, err)
				}
				got = append(got, incidentIDs(p)...)
				if cursor = p.NextCursor; cursor == "" {
					break
				}
			}
			if !slices.Equal(got, []string{"INC-2", "INC-1"}) {
				t.Errorf("to T0+50 in pages of one: %v, want INC-2, INC-1", got)
			}
		})
	}
}

// TestIncidentListScanCap (#695 code review r2 #2): a page scans at most 10 × limit incidents:
// twelve newer incidents the read check rejects make a short page that carries the cursor, and
// walking every page returns each match exactly once, in order.
func TestIncidentListScanCap(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rb, _ := e.rule(t, "B", "SEV2")
			// INC-1, INC-2: kept A; INC-3..INC-14: rejected B, each on its own entity.
			e.event(t, ra, 1, "firing", "a1", "SEV2", e.at(0))
			e.event(t, ra, 2, "firing", "a2", "SEV2", e.at(1))
			for i := range 12 {
				e.event(t, rb, byte(i+1), "firing", "b"+strconv.Itoa(i), "SEV2", e.at(float64(2+i)))
			}
			e.group(t)
			var got []string
			cursor := ""
			shortWithCursor := 0
			for i := 0; ; i++ {
				if i > 20 {
					t.Fatal("no last page")
				}
				p, err := e.list(t, core.IncidentStatusAll, 1, cursor, keepOnly(ra))
				if err != nil {
					t.Fatalf("page %d: %v", i, err)
				}
				if len(p.Items) == 0 && p.NextCursor != "" {
					shortWithCursor++
				}
				got = append(got, incidentIDs(p)...)
				if p.NextCursor == "" {
					break
				}
				if p.NextCursor == cursor {
					t.Fatalf("page %d: the cursor did not move", i)
				}
				cursor = p.NextCursor
			}
			if !slices.Equal(got, []string{"INC-2", "INC-1"}) {
				t.Errorf("pages of one: %v, want INC-2, INC-1 once each", got)
			}
			if shortWithCursor == 0 {
				t.Error("no short page with a cursor: the scan cap was not reached")
			}
		})
	}
}

// origin writes a stage-1 result for incident number n and runs the grouper over it: one pass
// stamps it, a second, five minutes later, folds it.
func (e *ienv) origin(t *testing.T, n int, unit, entity string, explained ...string) {
	t.Helper()
	id := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM incidents WHERE number = $1", n))
	incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, id, unit, entity, explained, e.last)
	e.group(t)
	e.last = e.last.Add(5 * time.Minute)
	e.group(t)
}

// TestIncidentMergedReads (§3.4, §4.5): the lists leave merged incidents out; a merged incident's
// detail names its survivor; the survivor's origin entity comes from a readable member with role
// origin, and the members carry their roles.
func TestIncidentMergedReads(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rb, _ := e.rule(t, "B", "SEV2")
			rc, _ := e.rule(t, "C", "SEV2")
			e.event(t, ra, 1, "firing", "psp-api", "SEV2", e.at(0))
			e.event(t, rb, 1, "firing", "e2", "SEV2", e.at(1))
			e.event(t, rc, 1, "firing", "e3", "SEV2", e.at(2))
			e.group(t)
			e.origin(t, 3, "u", "psp-api", "e2", "e3")
			e.origin(t, 2, "u", "psp-api", "e2", "e3")
			e.origin(t, 1, "u", "psp-api", "e2", "e3")
			for _, status := range []string{core.IncidentStatusOpen, core.IncidentStatusAll} {
				p, err := e.list(t, status, 50, "", nil)
				if err != nil || !slices.Equal(incidentIDs(p), []string{"INC-1"}) {
					t.Errorf("%s list %v %v, want INC-1 only", status, incidentIDs(p), err)
				}
			}
			d3, err := e.detail(t, "INC-3", nil)
			if err != nil || d3.MergedInto != "INC-1" || d3.Status != core.IncidentStatusResolved {
				t.Errorf("INC-3: mergedInto %q status %q %v, want INC-1 and resolved", d3.MergedInto, d3.Status, err)
			}
			d1, err := e.detail(t, "INC-1", nil)
			if err != nil || d1.OriginEntity != "psp-api" || d1.MergedInto != "" || len(d1.Members) != 3 {
				t.Fatalf("INC-1: originEntity %q mergedInto %q, %d members, %v; want psp-api, none, 3", d1.OriginEntity, d1.MergedInto, len(d1.Members), err)
			}
			roles := map[string]string{}
			for _, m := range d1.Members {
				roles[m.RuleTitle] = m.Role
			}
			if roles["A"] != "origin" || roles["B"] != "victim" || roles["C"] != "victim" {
				t.Errorf("roles %v, want A origin, B and C victim", roles)
			}
			r := get(t, e.incHandler(nil), incidentsRoute+"/INC-3")
			if r.status != http.StatusOK || r.body["mergedInto"] != "INC-1" {
				t.Errorf("GET INC-3: %d %s, want mergedInto INC-1", r.status, r.raw)
			}
			hidden, err := e.detail(t, "INC-1", keepOnly(rb, rc))
			if err != nil || hidden.OriginEntity != "" {
				t.Errorf("INC-1 without A: originEntity %q %v, want none", hidden.OriginEntity, err)
			}
		})
	}
}
