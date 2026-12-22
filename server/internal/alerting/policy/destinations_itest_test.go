//go:build itest

package policy_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The destinations itests (#764 §3.1): where the rules' alerts go, and what a draft moves.

const (
	hookOn  = `[{"uid":"i1","kind":"webhook","disabled":false,"settings":{}}]`
	hookOff = `[{"uid":"i1","kind":"webhook","disabled":true,"settings":{}}]`
)

// point inserts a contact point named after its uid.
func (e *env) point(t *testing.T, org core.OrgID, uid, integrations string, def bool) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at, is_default)
		VALUES ($1, gen_random_uuid(), $2, $2, $3::text::jsonb, '{}', 1, now(), now(), $4)`, uuid.UUID(org), uid, integrations, def)
}

// rule inserts a live rule titled uid with the spec's labels (nil: none) and extra spec members.
func (e *env) rule(t *testing.T, org core.OrgID, uid, team string, extra map[string]any) uuid.UUID {
	t.Helper()
	spec := map[string]any{"title": uid, "severity": "SEV2"}
	if team != "" {
		spec["labels"] = map[string]string{"team": team}
	}
	for k, v := range extra {
		spec[k] = v
	}
	sb, _ := json.Marshal(spec)
	id := uuid.New()
	storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING", uuid.UUID(org))
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
		SELECT $1, $2, $3, f.id, gen_random_uuid(), $3, 'threshold', 1, 1, 0 FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`, uuid.UUID(org), id, uid)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
		VALUES ($1, $2, 1, $3::text::jsonb, 1, sha256(convert_to($3::text, 'UTF8')), 'local', 'ui')`, uuid.UUID(org), id, string(sb))
	return id
}

func (e *env) save(t *testing.T, org core.OrgID, tree string) {
	t.Helper()
	v, err := e.svc.Get(itestCtx(t), rc(org))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.Save(itestCtx(t), rc(org), v.Version, []byte(tree)); err != nil {
		t.Fatalf("save %s: %v", tree, err)
	}
}

func (e *env) dest(t *testing.T, org core.OrgID, req policy.DestRequest) policy.DestResult {
	t.Helper()
	res, err := e.svc.Destinations(itestCtx(t), rc(org), req)
	if err != nil {
		t.Fatalf("destinations: %v", err)
	}
	return res
}

var readAll = core.RuleSet{All: true}

// moveText is an answer's changed rules, each as "title now>next (depends)".
func moveText(res policy.DestResult) string {
	where := func(ds []policy.Destination) string {
		var out []string
		for _, d := range ds {
			s := "nobody"
			if d.ContactPoint != nil {
				s = d.ContactPoint.UID
			}
			if !d.Certain {
				s += "?"
			}
			out = append(out, s)
		}
		slices.Sort(out)
		return strings.Join(out, "+")
	}
	out := make([]string, 0, len(res.Rules))
	for _, r := range res.Rules {
		s := r.Title + " " + where(r.Now) + ">" + where(r.Next)
		if len(r.Depends) > 0 {
			s += " (" + strings.Join(r.Depends, ",") + ")"
		}
		out = append(out, s)
	}
	return strings.Join(out, "; ")
}

func route(match, receiver, extra string) string {
	op, value := "=", match
	if s, ok := strings.CutPrefix(match, "~"); ok {
		op, value = "=~", s
	}
	return fmt.Sprintf(`{"matchers":[{"name":"team","op":%q,"value":%q}],"receiver":%q%s}`, op, value, receiver, extra)
}

func routes(rs ...string) string { return `{"routes":[` + strings.Join(rs, ",") + `]}` }

// TestDestinationsMoves (acceptance 1): a draft that routes team=payments to P moves the rules with
// that label, a paused one too, may move the rule whose team the query sets, and leaves the others
// out, a rule with notify off among them; a changed value, a swap and continue may move that rule
// too. Nothing is stored.
func TestDestinationsMoves(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.point(t, e.org, "d", hookOn, true)
			e.point(t, e.org, "p", hookOn, false)
			e.point(t, e.org, "q", hookOn, false)
			e.rule(t, e.org, "pay", "payments", nil)
			e.rule(t, e.org, "search", "search", nil)
			e.rule(t, e.org, "free", "", nil)
			e.rule(t, e.org, "off", "payments", map[string]any{"notify": false})
			paused := e.rule(t, e.org, "paused", "payments", nil)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", paused)

			for i, x := range []struct{ head, draft, want string }{
				{"", routes(route("payments", "p", "")), "paused d>p; pay d>p; free d>d?+p? (team)"},
				{routes(route("payments", "p", "")), routes(route("search", "p", "")), "paused p>d; pay p>d; search d>p; free d?+p?>d?+p? (team)"},
				{routes(route("payments", "p", ""), route("~pay.*", "q", "")), routes(route("~pay.*", "q", ""), route("payments", "p", "")),
					"paused p>q; pay p>q; free d?+p?+q?>d?+p?+q? (team)"},
				{routes(route("payments", "p", ""), route("~pay.*", "q", "")), routes(route("payments", "p", `,"continue":true`), route("~pay.*", "q", "")),
					"paused p>p+q; pay p>p+q; free d?+p?+q?>d?+p?+q? (team)"},
			} {
				if x.head != "" {
					e.save(t, e.org, x.head)
				}
				before := treeOf(t, e, e.org)
				res := e.dest(t, e.org, policy.DestRequest{Draft: []byte(x.draft), Readable: readAll})
				if got := moveText(res); got != x.want {
					t.Errorf("%d: %s\nwant %s", i, got, x.want)
				}
				if n := len(res.Rules); res.MayMove != 1 || res.Moved != n-1 || res.Nobody != 0 || !res.Draft || res.Scope != "all" {
					t.Errorf("%d: %d moved, %d may move, %d nobody of %d (draft %v, scope %s)", i, res.Moved, res.MayMove, res.Nobody, n, res.Draft, res.Scope)
				}
				if treeOf(t, e, e.org) != before {
					t.Errorf("%d: the question stored something", i)
				}
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE resource_kind = 'notification_policy'"); n != 2 {
				t.Errorf("%d audit events, want the 2 saves'", n)
			}

			// Without a draft: the head's routes with their counts, and no rules.
			res := e.dest(t, e.org, policy.DestRequest{Readable: readAll})
			if len(res.Rules) != 0 || res.Draft || res.Version != 2 || res.RoutedVersion != 0 || len(res.Routes) != 3 {
				t.Fatalf("the head: %+v", res)
			}
			if r := res.Routes; r[0].Certain != 1 || r[0].Possible != 1 || r[1].Certain != 2 || r[1].Possible != 1 || r[2].Certain != 0 || r[2].Possible != 1 ||
				fmt.Sprint(r[2].At) != "[1]" || r[0].ContactPoint.UID != "d" {
				t.Errorf("counts %+v", r)
			}
			if ls := res.Labels; len(ls) != 3 || ls[2].Name != "team" || !slices.Equal(ls[2].Values, []string{"payments", "search"}) {
				t.Errorf("labels %+v", ls)
			}
			// One unsaved rule, every place by its route.
			res = e.dest(t, e.org, policy.DestRequest{Rule: &policy.RuleIn{Title: "new", Labels: map[string]string{"team": "payments"}}, Readable: readAll})
			if len(res.Rules) != 1 || len(res.Routes) != 0 || len(res.Labels) != 0 || res.Rules[0].UID != nil || moveText(res) != "new p>" ||
				fmt.Sprint(res.Rules[0].Now[0].At) != "[0]" {
				t.Errorf("one rule: %+v", res)
			}
			// A refused draft.
			_, err := e.svc.Destinations(itestCtx(t), rc(e.org), policy.DestRequest{Draft: []byte(routes(route("a", "gone", ""))), Readable: readAll})
			var ve *policy.ValidationError
			if !errors.As(err, &ve) || ve.Fields[0].Pointer != "/routes/0/receiver" || ve.Fields[0].Code != policy.CodeReceiver {
				t.Errorf("a draft naming no contact point: %v", err)
			}
		})
	}
}

// TestDestinationsNobody (acceptance 2): why nobody is notified, on the routes and on the rules, for
// a route no rule matches too; and the rules reaching nobody come first, among more than 200.
func TestDestinationsNobody(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			pay := &policy.RuleIn{Title: "pay", Labels: map[string]string{"team": "payments"}}
			one := func() policy.Destination {
				return e.dest(t, e.org, policy.DestRequest{Rule: pay, Readable: readAll}).Rules[0].Now[0]
			}
			if d := one(); d.Nobody != policy.NobodyNoDefault || d.ContactPoint != nil {
				t.Errorf("no default: %+v", d)
			}
			e.point(t, e.org, "p", hookOff, false)
			e.save(t, e.org, routes(route("payments", "p", "")))
			for _, x := range []struct{ integrations, want string }{{hookOff, policy.NobodyNoIntegration}, {"[]", policy.NobodyNoIntegration},
				{strings.TrimSuffix(hookOff, "]") + "," + strings.TrimPrefix(hookOn, "["), ""}} {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET integrations = $1::text::jsonb WHERE uid = 'p'", x.integrations)
				if d := one(); d.Nobody != x.want || d.ContactPoint == nil || d.ContactPoint.UID != "p" {
					t.Errorf("p with %s: %+v, want nobody %q", x.integrations, d, x.want)
				}
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET integrations = $1::text::jsonb WHERE uid = 'p'", hookOff)
			e.point(t, e.org, "d", hookOn, true)
			res := e.dest(t, e.org, policy.DestRequest{Draft: []byte(routes(route("payments", "p", ""), route("nobody-has-it", "p", ""))), Readable: readAll})
			if len(res.Routes) != 3 || res.Routes[2].Nobody != policy.NobodyNoIntegration || len(res.Rules) != 0 || res.Nobody != 0 {
				t.Errorf("a route no rule matches: %+v", res)
			}

			e.point(t, e.org, "q", hookOn, false)
			for i := range 249 {
				e.rule(t, e.org, fmt.Sprintf("a-%03d", i), "search", nil)
			}
			e.rule(t, e.org, "z-last", "lost", nil)
			res = e.dest(t, e.org, policy.DestRequest{Draft: []byte(routes(route("search", "q", ""), route("lost", "p", ""))), Readable: readAll})
			if res.Moved != 250 || res.Nobody != 1 || len(res.Rules) != policy.MaxMovedRules || res.Rules[0].Title != "z-last" || res.Rules[1].Title != "a-000" {
				t.Errorf("%d moved, %d nobody, %d listed, first %s", res.Moved, res.Nobody, len(res.Rules), res.Rules[0].Title)
			}
		})
	}
}

// TestDestinationsScope (T16-036): another organisation's rules and points, and the rules the caller
// does not read, are in no count, no suggestion and no list.
func TestDestinationsScope(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.point(t, e.org, "d", hookOn, true)
			e.point(t, e.org, "p", hookOn, false)
			e.point(t, e.orgB, "other", hookOn, true)
			mine := e.rule(t, e.org, "mine", "payments", map[string]any{"ownerTeam": "pay"})
			e.rule(t, e.org, "hidden", "secret", map[string]any{"ownerTeam": "sec"})
			e.rule(t, e.orgB, "foreign", "foreign", nil)
			draft := []byte(`{"receiver":"p","routes":[]}`)
			res := e.dest(t, e.org, policy.DestRequest{Draft: draft, Readable: core.RuleSet{IDs: []uuid.UUID{mine}, OwnerTeams: []string{"pay"}}})
			b, _ := json.Marshal(res)
			if res.Scope != "readable" || res.Moved != 1 || res.Routes[0].Certain != 1 || strings.Contains(string(b), "secret") ||
				strings.Contains(string(b), "hidden") || strings.Contains(string(b), "foreign") {
				t.Errorf("a scoped caller: %s", b)
			}
			res = e.dest(t, e.org, policy.DestRequest{Draft: draft, Readable: readAll})
			if b, _ := json.Marshal(res); res.Scope != "all" || res.Moved != 2 || strings.Contains(string(b), "foreign") {
				t.Errorf("a caller who reads all: %s", b)
			}
			res = e.dest(t, e.orgB, policy.DestRequest{Readable: readAll})
			if res.Routes[0].ContactPoint.UID != "other" || res.Routes[0].Certain != 1 {
				t.Errorf("the other organisation: %+v", res.Routes)
			}
		})
	}
}

// TestSaveAsWritten (#764 §3.2): an inheriting route whose matchers change keeps no groupBy when
// saved as written; the editor's default would group it by incident.
func TestSaveAsWritten(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			editor := policy.NewService(policy.Options{DB: e.db, IncidentDefault: true})
			tree := func(v string) []byte {
				return []byte(`{"groupBy":["job"],"routes":[{"name":"A","matchers":[{"name":"team","op":"=","value":"` + v + `"}]}]}`)
			}
			for i, x := range []struct {
				save func() (policy.SaveResult, error)
				want string
			}{
				{func() (policy.SaveResult, error) { return editor.SaveAsWritten(itestCtx(t), rc(e.org), 0, tree("a")) }, "unset"},
				{func() (policy.SaveResult, error) { return editor.SaveAsWritten(itestCtx(t), rc(e.org), 1, tree("b")) }, "unset"},
				{func() (policy.SaveResult, error) { return editor.Save(itestCtx(t), rc(e.org), 2, tree("c")) }, "@incident"},
			} {
				res, err := x.save()
				if err != nil || !res.Changed {
					t.Fatalf("%d: %+v, %v", i, res, err)
				}
				if got := groupByOf(t, treeOf(t, e, e.org), "A"); got != x.want {
					t.Errorf("%d: groupBy %s, want %s", i, got, x.want)
				}
			}
		})
	}
}
