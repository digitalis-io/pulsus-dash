//go:build itest

package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/retention"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// unrecorded is the tables whose rows may change without an entry, and why. Every other table, a new one too, is what people decide: TestAuditEveryChange holds that no transaction changes it without an entry.
// "table.column" allows a change of these columns alone.
var unrecorded = func() map[string]string {
	out := map[string]string{"alert_rules.last_eval_at": "the evaluator's", "alert_rules.last_eval_status": "the evaluator's", "alert_rules.starts_fresh": "the evaluator's", "silences.wake_pending": "the evaluator's", "rule_pause_spans.settled_at": "the evaluator's", "retention_policies.moved_rows": "how far the daily purge is",
		"api_tokens.last_used_at": "a request's", "api_tokens.last_used_ip": "a request's"}
	for why, tables := range map[string]string{
		"a preference that nobody else sees":       "stars recent_views",
		"the log itself":                           "audit_chain_heads",
		"the schema, the servers and their leases": "goose_db_version members job_leases capability_activation delivery_activation cut_plan",
		"what the evaluator works out":             "alert_events alert_instances alert_transitions alert_transition_carries alert_replay_coverage alert_replay_hours rule_eval_stats deployment_heartbeat heartbeat_state silence_windows silenced_alerts inhibit_sources",
		"what belongs to incidents, which alerts open and close; what people do to one is among the steps": "incidents incident_alerts incident_grouper_pending incident_grouper_state incident_origin_results incident_origin_runs incident_route_fallbacks incident_routes org_sequences",
		"messages on their way, and how they went":                                                         "alert_notifications delivery_jobs dispatch_state nflog nflog_lineages notification_deliveries notification_hour_counts notification_job_log notify_alerts notify_digest_members notify_digests notify_groups notify_integration_hosts notify_rate_buckets notify_route_state notify_tickets pipeline_alerts pipeline_integration_health pipeline_integration_outcomes pipeline_lanes pipeline_member_sent pipeline_notify_state push_subscription_state rule_routes",
		"who failed to sign in, which the sums of the log tell":                                            "sign_in_failures",
		"how far the daily purge is":                                                                       "retention_progress",
	} {
		for _, table := range strings.Fields(tables) {
			out[table] = why
		}
	}
	return out
}()

// noDiff is the actions that say all there is to say by themselves.
var noDiff = []string{"board.delete", "board.undelete", "alert_rule.delete", "contact_point.delete", "user.password_change", "session.open"}

const auditProbe = `
CREATE TABLE audit_probe (n bigserial, tbl text, op text, cols text[], tx xid8 DEFAULT pg_current_xact_id());
CREATE TABLE audit_refuse (x int);
CREATE FUNCTION audit_probe() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO audit_probe (tbl, op, cols) VALUES (regexp_replace(TG_TABLE_NAME, '_(r\d+|def)?(_\d{4}_.*)?$', ''), TG_OP, CASE WHEN TG_OP = 'UPDATE' THEN
    (SELECT array_agg(n.key ORDER BY n.key) FROM jsonb_each(to_jsonb(NEW)) n JOIN jsonb_each(to_jsonb(OLD)) o USING (key) WHERE n.value IS DISTINCT FROM o.value) END);
  RETURN NULL;
END $$;
CREATE FUNCTION audit_refuse() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN IF EXISTS (SELECT 1 FROM audit_refuse) THEN RAISE EXCEPTION 'no entry can be written'; END IF; RETURN NEW; END $$;
CREATE TRIGGER audit_refuse BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION audit_refuse();
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT c.oid::regclass AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relname NOT LIKE 'audit_probe%' AND c.relname <> 'audit_refuse' LOOP
    EXECUTE format('CREATE TRIGGER audit_probe AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit_probe()', r.t);
  END LOOP;
END $$;`

// auditEnv is a server whose database tells of every row that changes, in which transaction.
type auditEnv struct {
	t    *testing.T
	db   *storetest.TestDB
	s    *served
	cfg  string
	env  []string
	vars map[string]string
	left map[string]map[string]bool // route: the actions that it left
	all  map[string]bool            // every action that was seen
	who  auditCaller
	seen map[string]string // resource: subject
}

// auditCaller is who asks: a cookie, or a token's headers.
type auditCaller struct {
	name, kind, id, token, address string
	hdr                            []string
}

// auditStep is one change over HTTP. {…} in the route are filled with args, and $name everywhere with what earlier steps saved.
type auditStep struct {
	route, args, query, body string
	etag                     string            // the path whose ETag is sent
	save                     map[string]string // name: where it is in the answer
	want                     []string          // the entries: action kind:id, and the version of a board
	file, was, is            string            // the YAML of this path, with is in place of was: dry first, then with the digest of that
	private                  bool              // in a Personal area: recorded, but not what it says
}

func (e *auditEnv) fill(s string) string {
	return os.Expand(s, func(k string) string {
		v, ok := e.vars[k]
		if !ok {
			e.t.Fatalf("no $%s", k)
		}
		return v
	})
}

// mark is where the probe is now.
func (e *auditEnv) mark() string {
	return storetest.QueryString(e.t, e.db.SuperURL, "SELECT coalesce(max(n), 0)::text FROM audit_probe")
}

// silent is the transactions since a mark that changed something that people decide, and wrote no entry.
func (e *auditEnv) silent(since string) []string {
	var out []string
	for _, r := range storetest.QueryRows(e.t, e.db.SuperURL, `SELECT DISTINCT tx::text, tbl, op, coalesce(array_to_string(cols, ','), '') FROM audit_probe p WHERE n > $1::text::bigint AND tbl <> 'audit_events'
		AND NOT EXISTS (SELECT 1 FROM audit_probe a WHERE a.tx = p.tx AND a.tbl = 'audit_events') ORDER BY 1, 2`, since) {
		if _, ok := unrecorded[r[1]]; ok {
			continue
		}
		if r[2] == "UPDATE" && r[3] == "" || r[2] == "UPDATE" && !slices.ContainsFunc(strings.Split(r[3], ","), func(c string) bool { _, ok := unrecorded[r[1]+"."+c]; return !ok }) {
			continue
		}
		out = append(out, strings.Join(r[1:], " "))
	}
	return out
}

// entries is the log since a time in microseconds: action kind:id version, actor, token, address, request, subject, whether it has a diff.
func (e *auditEnv) entries(since string) [][]string {
	return storetest.QueryRows(e.t, e.db.SuperURL, `SELECT action, coalesce(resource_kind, '') || ':' || coalesce(resource_id, ''), coalesce(subject_version::text, ''), actor_kind, coalesce(actor_id::text, ''), coalesce(token_id::text, ''),
		coalesce(host(ip), ''), coalesce(request_id, ''), coalesce(subject_id::text, ''), (diff IS NOT NULL)::text FROM audit_events WHERE (extract(epoch FROM at) * 1e6)::bigint > $1::text::bigint AND action NOT LIKE '%.refused' ORDER BY at`, since)
}

func (e *auditEnv) last() string {
	return storetest.QueryString(e.t, e.db.SuperURL, "SELECT coalesce(max((extract(epoch FROM at) * 1e6)::bigint), 0)::text FROM audit_events")
}

// ask sends the step, with what is given in place of its own.
func (e *auditEnv) ask(x auditStep, who auditCaller, args, body, etag string) (int, http.Header, []byte) {
	method, path, _ := strings.Cut(x.route, " ")
	for _, a := range strings.Fields(args) {
		path = regexp.MustCompile(`\{\w+\}`).ReplaceAllStringFunc(path, func(m string) string {
			if a == "" {
				return m
			}
			v := a
			a = ""
			return v
		})
	}
	hdr := append(slices.Clone(who.hdr), "X-Forwarded-For", who.address)
	if etag != "" {
		hdr = append(hdr, "If-Match", etag)
	}
	if x.file != "" {
		hdr = append(hdr, "Content-Type", "application/yaml")
	}
	var b []byte
	if body != "" {
		b = []byte(body)
	}
	return do(e.t, e.s, method, path+e.fill(x.query), b, hdr...)
}

func (e *auditEnv) tagOf(x auditStep) string {
	if x.etag == "" {
		return ""
	}
	list, one, _ := strings.Cut(e.fill(x.etag), "#") // users have theirs in the list alone
	_, h, b := do(e.t, e.s, "GET", list, nil, append(slices.Clone(e.who.hdr), "X-Forwarded-For", e.who.address)...)
	if m := regexp.MustCompile(`"id":"` + one + `"[^{}]*"etag":"(\d+)"`).FindSubmatch(b); one != "" && m != nil {
		return `"` + string(m[1]) + `"`
	}
	if h.Get("ETag") == "" {
		e.t.Fatalf("no ETag of %s: %s", e.fill(x.etag), b)
	}
	return h.Get("ETag")
}

// run carries out a step: first in every way that is refused, and with a log that takes no entry, which must leave nothing at all; then as it should be.
func (e *auditEnv) run(x auditStep, viewer auditCaller) {
	t := e.t
	t.Helper()
	name := x.route + " by " + e.who.name
	args, body := e.fill(x.args), e.fill(x.body)
	nothing := func(what string, status int, answer []byte, least, most int, mark, last string) {
		t.Helper()
		if status < least || status > most {
			t.Errorf("%s, %s: %d %s, want %d to %d", name, what, status, answer, least, most)
		}
		if got, left := e.entries(last), e.silent(mark); len(got) > 0 || len(left) > 0 {
			t.Errorf("%s, %s: left the entries %v and the changes %v", name, what, got, left)
		}
	}
	tag := e.tagOf(x)
	if x.file != "" {
		if _, _, b := do(t, e.s, "GET", e.fill(x.file), nil, e.who.hdr...); strings.Contains(string(b), e.fill(x.was)) {
			body = strings.ReplaceAll(string(b), e.fill(x.was), e.fill(x.is))
		} else {
			t.Fatalf("%s: no %s in %s", name, e.fill(x.was), b)
		}
		x.query = "?dryRun=true"
		_, _, b := e.ask(x, e.who, args, body, tag)
		x.query = "?dryRun=false"
		if m := regexp.MustCompile(`"digest":"([^"]+)"`).FindSubmatch(b); m != nil {
			x.query += "&digest=" + string(m[1])
		}
	}
	try := func(what string, least, most int, who auditCaller, args, body, tag string) {
		t.Helper()
		mark, last := e.mark(), e.last()
		code, _, b := e.ask(x, who, args, body, tag)
		nothing(what, code, b, least, most, mark, last)
	}
	if !strings.Contains(x.route, "/me/") && !strings.Contains(x.route, " /auth/") && !x.private {
		try("as somebody who may not", 401, 403, viewer, args, body, tag)
	}
	if args != "" {
		try("of something that isn't there", 400, 499, e.who, strings.Repeat("nobody ", len(strings.Fields(args))), body, tag)
	}
	if tag != "" {
		try("with an old version", 400, 499, e.who, args, body, `"987654"`)
	}
	if body != "" {
		try("with a body that is wrong", 400, 499, e.who, args, `{"nobody": 1}`, tag)
	}
	storetest.Exec(t, e.db.SuperURL, "INSERT INTO audit_refuse VALUES (1)")
	try("while no entry can be written", 500, 599, e.who, args, body, tag)
	storetest.Exec(t, e.db.SuperURL, "DELETE FROM audit_refuse")

	mark, last := e.mark(), e.last()
	code, h, b := e.ask(x, e.who, args, body, e.tagOf(x))
	if code < 200 || code > 299 {
		t.Fatalf("%s: %d %s", name, code, b)
	}
	for k, where := range x.save {
		var v any
		if err := json.Unmarshal(b, &v); err != nil {
			t.Fatalf("%s: %v %s", name, err, b)
		}
		for _, p := range strings.Split(where, ".") {
			if l, ok := v.([]any); ok && len(l) > 0 {
				v = l[0]
			}
			m, _ := v.(map[string]any)
			v = m[p]
		}
		if e.vars[k] = fmt.Sprint(v); v == nil {
			t.Fatalf("%s: no %s in %s", name, where, b)
		}
	}
	var got, want []string
	for _, r := range e.entries(last) {
		if e.all[r[0]] = true; r[3] == "system" { // the server's own work beside it
			continue
		}
		got = append(got, strings.TrimSpace(r[0]+" "+r[1]+" "+r[2]))
		if e.left[x.route] == nil {
			e.left[x.route] = map[string]bool{}
		}
		e.left[x.route][r[0]] = true
		if who := e.who; r[3] != who.kind || r[4] != who.id || r[5] != who.token || r[6] != who.address || r[7] != h.Get("X-Request-Id") {
			t.Errorf("%s: %s is by %v, want %s %s %s %s %s", name, r[0], r[3:8], who.kind, who.id, who.token, who.address, h.Get("X-Request-Id"))
		}
		e.subject(name, r)
		if want := !x.private && !slices.Contains(noDiff, r[0]); (r[9] == "true") != want {
			t.Errorf("%s: %s has a diff: %s", name, r[0], r[9])
		}
	}
	for _, w := range x.want {
		want = append(want, e.fill(w))
	}
	if !slices.EqualFunc(got, want, entryIs) {
		t.Errorf("%s left\n%q, want\n%q", name, got, want)
	}
	if left := e.silent(mark); len(left) > 0 {
		t.Errorf("%s changed without an entry: %q", name, left)
	}
}

// subject: of the kinds whose uid can pass on, the entry has the id of the thing that had it then.
func (e *auditEnv) subject(name string, r []string) {
	kind, uid, _ := strings.Cut(r[1], ":")
	table := map[string]string{"board": "boards", "folder": "folders", "contact_point": "contact_points", "saved_query": "saved_queries"}[kind]
	if (table != "") != (r[8] != "") {
		e.t.Errorf("%s: %s %s has the subject %q", name, r[0], r[1], r[8])
	}
	if table == "" {
		return
	}
	now := storetest.QueryString(e.t, e.db.SuperURL, "SELECT coalesce((SELECT uid FROM "+table+" WHERE id = $1::text::uuid), 'gone')", r[8])
	if free := strings.HasSuffix(r[0], ".uid.free"); (now == uid) == free && e.seen[r[1]] != r[8] {
		e.t.Errorf("%s: %s %s is of %s", name, r[0], r[1], now)
	}
	if !strings.HasSuffix(r[0], ".uid.free") {
		e.seen[r[1]] = r[8]
	}
}

const (
	api       = "/api/dash/v1"
	auditRule = `{"title":"Rule $w","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"1m","for":"0","severity":"SEV3"}`
	auditPane = `{"title":"$title","panels":[{"id":"p","title":"Up","grid":{"x":0,"y":0,"w":6,"h":8},"query":{"lang":"promql","text":"up"},"vis":{"kind":"line"}}],"sections":[]}`
	auditSave = `{"lang":"promql","queries":[{"ref":"A","text":"up"}]}`
)

// elsewhere is the actions that nothing here brings about, and the tests that do.
var elsewhere = map[string]string{ // #nosec G101 -- names of tests
	"contact_point.restore": "TestProvisionHeartbeat in contacts: the configured heartbeat's contact point was deleted",
	"secret.kek_relabel":    "TestWrongLabel in secrets: a data key whose row names another KEK than opens it",
}

// reading: what only reads, and the preferences that nobody else sees, leaves no entry and changes nothing else.
func (e *auditEnv) reading() {
	t := e.t
	bodies := map[string]string{
		"POST " + api + "/redaction-policy/test":             `{"values":[{"key":"k","value":"v"}]}`,
		"POST " + api + "/board-imports/lookup":              `{"keys":["x"]}`,
		"POST " + api + "/alerting/silences/preview":         `{"scope":{"rules":["r-$w"]},"schedule":{"minutes":60}}`,
		"POST " + api + "/alerting/routing/simulate":         `{"labels":{"team":"sre"}}`,
		"POST " + api + "/alerting/routing/destinations":     `{"rule":{"uid":"r-$w","title":"Rule","severity":"SEV3","labels":{}}}`,
		"POST " + api + "/alerting/templates/preview":        `{"kind":"webhook"}`,
		"POST " + api + "/alerting/notification-policy/none": "",
	}
	first := map[string]string{"boards": "l-$w", "folders": "f-$w", "rules": "r-$w", "contact-points": "cp-${w}1", "silences": "s-$w", "incidents": "$incident", "service-accounts": "$account"}
	worked := 0
	for _, route := range append(operations(t), "GET /a/{uid}/{fp}/{win}") {
		x := auditRoutes[route]
		if len(x.changes) > 0 {
			continue
		}
		var args []string
		for _, part := range regexp.MustCompile(`([\w-]+)/\{\w+\}|\{\w+\}`).FindAllStringSubmatch(route, -1) {
			args = append(args, cmp.Or(first[part[1]], "1"))
		}
		body := ""
		if !strings.HasPrefix(route, "GET ") && x.own == "" {
			body = cmp.Or(bodies[route], "{}")
		}
		mark, last := e.mark(), e.last()
		code, _, b := e.ask(auditStep{route: route, query: "?tenant=default"}, e.who, e.fill(strings.Join(args, " ")), e.fill(body), "")
		if code < 300 {
			worked++
		} else if bodies[route] != "" {
			t.Errorf("%s: %d %s", route, code, b)
		}
		// What the server makes for itself when it is first asked for, such as the key of push messages, is its own.
		got := slices.DeleteFunc(e.entries(last), func(r []string) bool { return r[3] == "system" })
		if left := e.silent(mark); len(got) > 0 || len(left) > 0 {
			t.Errorf("%s left the entries %v and the changes %v", route, got, left)
		}
	}
	t.Logf("%d routes that only read answered", worked)
}

// command is a change without the API: with a log that takes no entry it fails and leaves nothing, else it leaves these entries of the system, which have no address, token or request.
func (e *auditEnv) command(name string, want []string, run func() error) {
	t := e.t
	t.Helper()
	if want != nil {
		storetest.Exec(t, e.db.SuperURL, "INSERT INTO audit_refuse VALUES (1)")
		mark, last := e.mark(), e.last()
		err := run()
		if got, left := e.entries(last), e.silent(mark); err == nil || len(got) > 0 || len(left) > 0 {
			t.Errorf("%s, while no entry can be written: %v, and left the entries %v and the changes %v", name, err, got, left)
		}
		storetest.Exec(t, e.db.SuperURL, "DELETE FROM audit_refuse")
	}
	mark, last := e.mark(), e.last()
	if err := run(); err != nil {
		t.Errorf("%s: %v", name, err)
	}
	var got []string
	for _, r := range e.entries(last) {
		got = append(got, r[0]+" "+r[1])
		if e.all[r[0]] = true; strings.Join(r[3:8], "") != "system" {
			t.Errorf("%s: %s is by %q", name, r[0], r[3:8])
		}
	}
	if left := e.silent(mark); len(left) > 0 || !slices.EqualFunc(got, want, entryIs) {
		t.Errorf("%s left\n%q, want\n%q, and the changes %v", name, got, want, left)
	}
}

// commands is every command that changes something, and those that only look.
func (e *auditEnv) commands(kek string) {
	t := e.t
	next, key := kekFile(t, t.TempDir(), "next")
	ring, err := secrets.NewKeyring(key, nil)
	if err != nil {
		t.Fatal(err)
	}
	e.vars["lost"] = ring.CurrentID()
	yml := "postgres:\n  app_url_ref: env:PG_APP\n  maint_url_ref: env:PG_MAINT\nkek:\n  provider: file\n  key_ref: file:" + next + "\n"
	both, lost := writeConfig(t, yml+"  extra_key_refs: [\"file:"+kek+"\"]\n"), writeConfig(t, strings.Replace(yml, next, kek, 1))
	env := append(slices.Clone(e.env), "PG_MAINT="+e.db.MaintURL)
	id := func(sql string) string { return storetest.QueryString(t, e.db.SuperURL, sql) }
	for _, x := range []struct {
		cfg, args, stdin string
		want             []string
	}{
		{e.cfg, "users add --email cmd@example.org --name Cam --role viewer --password-stdin", benPass, []string{"user.create user:*"}},
		{e.cfg, "users set-role --email cmd@example.org --role editor", "", []string{"user.update user:*"}},
		{e.cfg, "users set-password --email cmd@example.org --password-stdin", benPass + " 2", []string{"user.password_reset user:*"}},
		{e.cfg, "service-accounts add --name cmd --role viewer", "", []string{"service_account.create service_account:*"}},
		{e.cfg, "service-accounts set-role --name cmd --role editor", "", []string{"service_account.update service_account:*"}},
		{e.cfg, "service-accounts disable --name cmd", "", []string{"service_account.update service_account:*"}},
		{e.cfg, "service-accounts enable --name cmd", "", []string{"service_account.update service_account:*"}},
		{e.cfg, "tokens add --service-account cmd --name made --role viewer", "", []string{"token.create token:*"}},
		{e.cfg, "tokens revoke --id $made", "", []string{"token.revoke token:*"}},
		{e.cfg, "sign-in off --confirm default", "", []string{"sign_in.off organisation:$org"}},
		{e.cfg, "sign-in on --yes --despite-warnings", "", []string{"sign_in.on organisation:$org"}},
		{both, "secrets rewrap", "", []string{"secret.kek_rewrap data_key:*"}},
		{lost, "secrets recover --lost-kek $lost", "", []string{"secret.dek_retire data_key:$key"}},
		{e.cfg, "migrate", "", nil},
		{e.cfg, "users list", "", nil},
		{e.cfg, "service-accounts list", "", nil},
		{e.cfg, "tokens list", "", nil},
		{e.cfg, "sign-in status", "", nil},
		{e.cfg, "config check", "", nil},
		{both, "secrets check --grace 1s", "", nil},
	} {
		if strings.Contains(x.args, "$made") {
			e.vars["made"] = id("SELECT id::text FROM api_tokens WHERE name = 'made'")
		}
		e.vars["key"] = id("SELECT id::text FROM data_keys LIMIT 1")
		var want []string
		for _, w := range x.want {
			want = append(want, e.fill(w))
		}
		e.command(x.args, want, func() error {
			if r := cli(t, x.cfg, env, nil, x.stdin+"\n", strings.Fields(e.fill(x.args))...); r.code != 0 {
				return fmt.Errorf("exit %d %s %s", r.code, r.stdout, r.stderr)
			}
			return nil
		})
	}
}

// entryIs compares an entry with what is wanted, which may end in a star for an id that the server made.
func entryIs(got, want string) bool {
	start, some := strings.CutSuffix(want, "*")
	return got == want || some && strings.HasPrefix(got, start)
}

// auditSteps is a change by every route that a person and a token may ask, each needing what came before it.
func auditSteps() []auditStep {
	const boards, folders, saved, rules, points, templates, silences = api + "/boards", api + "/folders", api + "/saved-queries", api + "/alerting/rules", api + "/alerting/contact-points", api + "/alerting/notification-templates", api + "/alerting/silences"
	hook := func(n, more string) string {
		return `{"uid":"cp-${w}` + n + `","name":"On call ${w}` + n + `"` + more + `,"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"$hook/x"}}}]}`
	}
	return []auditStep{
		{route: "POST " + folders, body: `{"uid":"f-$w","title":"Folder $w","parent":"root"}`, want: []string{"folder.create folder:f-$w"}},
		{route: "POST " + folders, body: `{"uid":"g-$w","title":"Other $w","parent":"root"}`, want: []string{"folder.create folder:g-$w"}},
		{route: "PATCH " + folders + "/{uid}", args: "f-$w", etag: folders + "/f-$w", body: `{"title":"Renamed $w"}`, want: []string{"folder.rename folder:f-$w"}},
		{route: "PATCH " + folders + "/{uid}", args: "g-$w", etag: folders + "/g-$w", body: `{"parent":"f-$w"}`, want: []string{"folder.move folder:g-$w"}},
		{route: "POST " + boards, body: `{"uid":"b-$w","spec":` + auditPane + `,"folder":"g-$w"}`, want: []string{"board.create board:b-$w 1"}},
		{route: "PUT " + boards + "/{uid}", args: "b-$w", etag: boards + "/b-$w", body: `{"spec":{"title":"Changed","panels":[],"sections":[]}}`, want: []string{"board.update board:b-$w 2"}},
		{route: "POST " + boards + "/{uid}/versions/{n}/restore", args: "b-$w 1", etag: boards + "/b-$w", body: `{"message":"back"}`, want: []string{"board.restore board:b-$w 3"}},
		{route: "PUT " + boards + "/{uid}/folder", args: "b-$w", body: `{"folder":"f-$w"}`, want: []string{"board.move board:b-$w"}},
		{route: "DELETE " + boards + "/{uid}", args: "b-$w", etag: boards + "/b-$w", want: []string{"board.delete board:b-$w"}},
		{route: "POST " + api + "/deleted-boards/{uid}/restore", args: "b-$w", body: `{}`, want: []string{"board.undelete board:b-$w"}},
		{route: "DELETE " + boards + "/{uid}", args: "b-$w", etag: boards + "/b-$w", want: []string{"board.delete board:b-$w"}},
		{route: "POST " + boards, body: `{"uid":"b-$w","spec":` + auditPane + `,"folder":"g-$w"}`, want: []string{"board.uid.free board:b-$w", "board.create board:b-$w 1"}},
		{route: "DELETE " + folders + "/{uid}", args: "f-$w", etag: folders + "/f-$w", want: []string{"folder.delete folder:f-$w"}},
		{route: "POST " + folders, body: `{"uid":"f-$w","title":"Again $w","parent":"root"}`, want: []string{"folder.uid.free folder:f-$w", "folder.create folder:f-$w"}},

		{route: "POST " + saved, body: `{"uid":"q-$w","title":"Query $w","area":"shared","spec":` + auditSave + `}`, want: []string{"saved_query.create saved_query:q-$w"}},
		{route: "PATCH " + saved + "/{uid}", args: "q-$w", etag: saved + "/q-$w", body: `{"title":"Other $w"}`, want: []string{"saved_query.update saved_query:q-$w"}},
		{route: "DELETE " + saved + "/{uid}", args: "q-$w", etag: saved + "/q-$w", want: []string{"saved_query.delete saved_query:q-$w"}},
		{route: "POST " + api + "/annotations", body: `{"at":$now,"kind":"deploy","text":"$w"}`, save: map[string]string{"note": "id"}, want: []string{"annotation.create annotation:$note"}},
		{route: "DELETE " + api + "/annotations/{id}", args: "$note", want: []string{"annotation.delete annotation:$note"}},

		{route: "POST " + boards, body: `{"uid":"l-$w","spec":` + auditPane + `}`, want: []string{"board.create board:l-$w 1"}},
		{route: "POST " + rules, query: "?paused=true", body: `{"uid":"r-$w","spec":` + auditRule + `}`, want: []string{"alert_rule.create alert_rule:r-$w"}},
		{route: "POST " + rules + "/{uid}/resume", args: "r-$w", etag: rules + "/r-$w", want: []string{"alert_rule.resume alert_rule:r-$w"}},
		{route: "POST " + rules + "/{uid}/pause", args: "r-$w", etag: rules + "/r-$w", want: []string{"alert_rule.pause alert_rule:r-$w"}},
		{route: "PUT " + rules + "/{uid}", args: "r-$w", etag: rules + "/r-$w", body: `{"spec":` + strings.Replace(auditRule, "0.5", "0.6", 1) + `}`, want: []string{"alert_rule.update alert_rule:r-$w"}},
		{route: "POST " + rules + "/{uid}/links", args: "r-$w", etag: rules + "/r-$w", body: `{"board":"l-$w","panel":"p","refs":["A"]}`, want: []string{"alert_rule.pin alert_rule:r-$w"}},
		{route: "PUT " + boards + "/{uid}", args: "l-$w", etag: boards + "/l-$w", body: `{"spec":` + strings.Replace(auditPane, `"text":"up"`, `"text":"up > 0"`, 1) + `}`, want: []string{"board.update board:l-$w 2"}},
		{route: "POST " + rules + "/{uid}/links/{board}/{panel}/resync", args: "r-$w l-$w p", etag: rules + "/r-$w", body: `{}`, want: []string{"alert_rule.resync alert_rule:r-$w"}},
		{route: "DELETE " + rules + "/{uid}/links/{board}/{panel}", args: "r-$w l-$w p", etag: rules + "/r-$w", want: []string{"alert_rule.detach alert_rule:r-$w"}},
		{route: "POST " + rules + "/{uid}/links", args: "r-$w", etag: rules + "/r-$w", body: `{"board":"l-$w","newPanel":true}`, want: []string{"board.update board:l-$w 3", "alert_rule.pin alert_rule:r-$w"}},
		{route: "POST " + rules + "/batch", body: `{"rules":[{"spec":` + strings.Replace(auditRule, "Rule", "First", 1) + `},{"spec":` + strings.Replace(auditRule, "Rule", "Second", 1) + `}]}`,
			want: []string{"alert_rule.create alert_rule:*", "alert_rule.create alert_rule:*"}},
		{route: "DELETE " + rules + "/{uid}", args: "r-$w", etag: rules + "/r-$w", want: []string{"alert_rule.delete alert_rule:r-$w"}},
		{route: "POST " + rules, body: `{"uid":"r-$w","spec":` + auditRule + `}`, want: []string{"alert_rule.restore alert_rule:r-$w"}},
		{route: "POST " + rules + "/import", file: rules + "/export?uid=r-$w", was: "Rule $w", is: "Imported $w", want: []string{"alert_rule.import.update alert_rule:r-$w"}},
		{route: "POST " + rules + "/import", file: rules + "/export?uid=r-$w", was: "r-$w", is: "i-$w", want: []string{"alert_rule.import.create alert_rule:i-$w"}},
		{route: "DELETE " + rules + "/{uid}", args: "i-$w", etag: rules + "/i-$w", want: []string{"alert_rule.delete alert_rule:i-$w"}},
		{route: "POST " + rules + "/import", file: rules + "/export?uid=r-$w", was: "r-$w", is: "i-$w", want: []string{"alert_rule.import.restore alert_rule:i-$w"}},

		{route: "POST " + points, body: hook("1", ""), want: []string{"secret.set secret:*", "contact_point.create contact_point:cp-${w}1"}},
		{route: "POST " + points, body: hook("2", "$default"), want: []string{"secret.set secret:*", "contact_point.create contact_point:cp-${w}2"}},
		{route: "PUT " + points + "/{uid}", args: "cp-${w}1", etag: points + "/cp-${w}1", body: hook("1", ""), want: []string{"secret.replace secret:*", "contact_point.update contact_point:cp-${w}1"}},
		{route: "PUT " + points + "/{uid}", args: "cp-${w}1", etag: points + "/cp-${w}1", body: strings.Replace(hook("1", ""), `"uid":"hook"`, `"uid":"other"`, 1), want: []string{"secret.delete secret:*", "secret.set secret:*", "contact_point.update contact_point:cp-${w}1"}},
		{route: "POST " + points + "/{uid}/roles/{role}", args: "cp-${w}1 default", body: `{"from":"$holder"}`, want: []string{"contact_point.update contact_point:$holder", "contact_point.update contact_point:cp-${w}1"}},
		{route: "POST " + points + "/{uid}/integrations/{integration}/test", args: "cp-${w}1 other", want: []string{"contact_point.test contact_point:cp-${w}1"}},
		{route: "DELETE " + points + "/{uid}", args: "cp-${w}2", etag: points + "/cp-${w}2", want: []string{"secret.delete secret:*", "contact_point.delete contact_point:cp-${w}2"}},
		{route: "POST " + points, body: hook("2", ""), want: []string{"secret.set secret:*", "contact_point.uid.free contact_point:cp-${w}2", "contact_point.create contact_point:cp-${w}2"}},
		{route: "POST " + templates, body: `{"name":"t$w","body":"{{ define \"t$w\" }}a{{ end }}"}`, want: []string{"notification_template.create notification_template:t$w"}},
		{route: "PUT " + templates + "/{name}", args: "t$w", etag: templates + "/t$w", body: `{"body":"{{ define \"t$w\" }}b{{ end }}"}`, want: []string{"notification_template.update notification_template:t$w"}},
		{route: "DELETE " + templates + "/{name}", args: "t$w", etag: templates + "/t$w", want: []string{"notification_template.delete notification_template:t$w"}},
		{route: "PUT " + api + "/alerting/notification-policy", etag: api + "/alerting/notification-policy", body: `{"receiver":"cp-${w}1","groupWait":"1s"}`, want: []string{"notification_policy.$first notification_policy:$org"}},
		{route: "POST " + api + "/alerting/notification-policy/import", etag: api + "/alerting/notification-policy", file: api + "/alerting/notification-policy/export", was: "group_wait: 1s", is: "group_wait: 2s", want: []string{"notification_policy.import notification_policy:$org"}},
		{route: "POST " + silences, body: `{"uid":"s-$w","scope":{"rules":["r-$w"]},"schedule":{"minutes":60},"reason":"work"}`, want: []string{"silence.create silence:s-$w"}},
		{route: "PUT " + silences + "/{uid}", args: "s-$w", etag: silences + "/s-$w", body: `{"scope":{"rules":["r-$w"]},"schedule":{"minutes":90},"reason":"more work"}`, want: []string{"silence.update silence:s-$w"}},
		{route: "POST " + silences + "/{uid}/extend", args: "s-$w", etag: silences + "/s-$w", body: `{"minutes":30}`, want: []string{"silence.extend silence:s-$w"}},
		{route: "POST " + silences + "/{uid}/end", args: "s-$w", etag: silences + "/s-$w", body: `{"which":"all"}`, want: []string{"silence.end silence:s-$w"}},
		{route: "PUT " + api + "/redaction-policy", etag: api + "/redaction-policy", body: `{"schemaVersion":1,"protectedKeys":["k$w"]}`, want: []string{"redaction_policy.$first redaction_policy:$org"}},
		{route: "PUT " + api + "/retention/{domain}", args: "alert_history", body: `{"class":$class}`, want: []string{"retention_policy.update retention_policy:alert_history"}},
		{route: "GET " + api + "/audit/export", query: "?format=jsonl&from=$now", want: []string{"audit.export organisation:$org"}},
	}
}

// auditAlerts is what is done to an alert that fires and its incident.
func auditAlerts() []auditStep {
	const alert, incident = api + "/alerting/rules/{uid}/instances/{instance}/", api + "/alerting/incidents/{id}/"
	return []auditStep{
		{route: "POST " + alert + "ack", args: "fire-$w $instance", want: []string{"alert.ack alert_instance:fire-$w/$instance"}},
		{route: "POST " + alert + "unack", args: "fire-$w $instance", want: []string{"alert.unack alert_instance:fire-$w/$instance"}},
		{route: "POST " + incident + "ack", args: "$incident", want: []string{"incident.ack incident:$incident"}},
		{route: "POST " + incident + "unack", args: "$incident", want: []string{"incident.unack incident:$incident"}},
		{route: "POST " + incident + "resolve", args: "$incident", want: []string{"incident.resolve incident:$incident"}},
	}
}

// auditPeople is what no token may: users, accounts, tokens and passwords.
func auditPeople() []auditStep {
	const users, accounts, own = api + "/users", api + "/service-accounts", `"password":"` + benPass + `"`
	return []auditStep{
		{route: "POST " + users, body: `{"email":"$mail","name":"Kim","role":"editor",` + own + `}`, save: map[string]string{"user": "user.id", "temporary": "temporaryPassword"}, want: []string{"user.create user:$user"}},
		{route: "PATCH " + users + "/{id}", args: "$user", etag: users + "#$user", body: `{"name":"Kim Lee"}`, want: []string{"user.update user:$user"}},
		{route: "POST " + users + "/{id}/password", args: "$user", etag: users + "#$user", body: "{" + own + "}", save: map[string]string{"temporary": "temporaryPassword"}, want: []string{"user.password_reset user:$user"}},
		{route: "POST " + accounts, body: `{"name":"robot $mail","role":"viewer"}`, save: map[string]string{"account": "id"}, want: []string{"service_account.create service_account:$account"}},
		{route: "PATCH " + accounts + "/{id}", args: "$account", etag: accounts + "/$account", body: `{"name":"other $mail"}`, want: []string{"service_account.update service_account:$account"}},
		{route: "POST " + accounts + "/{id}/tokens", args: "$account", body: `{"name":"x","role":"viewer",` + own + `}`, save: map[string]string{"token": "token.id"}, want: []string{"token.create token:$token"}},
		{route: "DELETE " + api + "/tokens/{id}", args: "$token", want: []string{"token.revoke token:$token"}},
		{route: "POST " + api + "/me/tokens", body: `{"name":"x","role":"viewer",` + own + `}`, save: map[string]string{"token": "token.id"}, want: []string{"token.create token:$token"}},
		{route: "DELETE " + api + "/me/tokens/{id}", args: "$token", want: []string{"token.revoke token:$token"}},
	}
}

// auditPersonal is what a person does in their Personal area: recorded, but without what it says. Once the log is to tell that too, only these cases turn round.
func auditPersonal() []auditStep {
	const boards, folders, saved = api + "/boards", api + "/folders", api + "/saved-queries"
	return []auditStep{
		{route: "POST " + folders, body: `{"uid":"pf-$w","title":"Mine","parent":"personal"}`, want: []string{"folder.create folder:pf-$w"}},
		{route: "PATCH " + folders + "/{uid}", args: "pf-$w", etag: folders + "/pf-$w", body: `{"title":"Mine too"}`, want: []string{"folder.rename folder:pf-$w"}},
		{route: "POST " + boards, body: `{"uid":"pb-$w","spec":` + auditPane + `,"folder":"personal"}`, want: []string{"board.create board:pb-$w 1"}},
		{route: "PUT " + boards + "/{uid}", args: "pb-$w", etag: boards + "/pb-$w", body: `{"spec":{"title":"Changed","panels":[],"sections":[]}}`, want: []string{"board.update board:pb-$w 2"}},
		{route: "POST " + boards + "/{uid}/versions/{n}/restore", args: "pb-$w 1", etag: boards + "/pb-$w", body: `{}`, want: []string{"board.restore board:pb-$w 3"}},
		{route: "PUT " + boards + "/{uid}/folder", args: "pb-$w", body: `{"folder":"pf-$w"}`, want: []string{"board.move board:pb-$w"}},
		{route: "DELETE " + boards + "/{uid}", args: "pb-$w", etag: boards + "/pb-$w", want: []string{"board.delete board:pb-$w"}},
		{route: "POST " + api + "/deleted-boards/{uid}/restore", args: "pb-$w", body: `{}`, want: []string{"board.undelete board:pb-$w"}},
		{route: "DELETE " + folders + "/{uid}", args: "pf-$w", etag: folders + "/pf-$w", want: []string{"folder.delete folder:pf-$w"}},
		{route: "POST " + saved, body: `{"uid":"pq-$w","title":"Mine","area":"personal","spec":` + auditSave + `}`, want: []string{"saved_query.create saved_query:pq-$w"}},
		{route: "PATCH " + saved + "/{uid}", args: "pq-$w", etag: saved + "/pq-$w", body: `{"title":"Mine too"}`, want: []string{"saved_query.update saved_query:pq-$w"}},
		{route: "DELETE " + saved + "/{uid}", args: "pq-$w", etag: saved + "/pq-$w", want: []string{"saved_query.delete saved_query:pq-$w"}},
		{route: "POST " + boards, body: `{"uid":"left-$w","spec":` + auditPane + `,"folder":"personal"}`, want: []string{"board.create board:left-$w 1"}},
	}
}

// itest:audit-every-change (ENT-017, T11-017): every route of auditRoutes that changes something does it over HTTP, as a person and with a token, and leaves exactly its entries: who, with which token, from where, by which request, about what.
// Nothing is changed without one, whatever a transaction touches; and what is refused or fails, also because no entry can be written, leaves neither.
func TestAuditEveryChange(t *testing.T) {
	c := storetest.Clusters(t)[0]
	db := storetest.NewDB(t, c) // one version of PostgreSQL will do, as for the guide
	hook := notifytest.NewReceiver(t)
	kek, _ := kekFile(t, t.TempDir(), "kek")
	seed := seedYAML + "server:\n  trusted_proxies: [127.0.0.1/32]\nkek:\n  provider: file\n  key_ref: file:" + kek + "\n"
	cfg, env := dbConfig(t, db, seed)
	if r := migrateCLI(t, cfg, env); r.code != 0 {
		t.Fatalf("migrate: %d %s", r.code, r.stderr)
	}
	org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
	cfg, env = dbConfig(t, db, seed+"egress:\n  allow_http: true\n  exceptions: [{org: "+org+", cidr: 127.0.0.0/8}]\n")
	storetest.Exec(t, db.SuperURL, auditProbe)
	for name := range unrecorded {
		table, _, _ := strings.Cut(name, ".")
		if storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM pg_trigger WHERE tgname = 'audit_probe' AND tgrelid = to_regclass($1::text)", table) != 1 {
			t.Errorf("unrecorded has %s, and there is no such table", name)
		}
	}
	p := &pipelineEnv{db: db, org: org, cfg: cfg, env: append(env, deliveryOn), rc: hook}
	e := &auditEnv{t: t, db: db, cfg: cfg, env: env, vars: map[string]string{"hook": hook.URL, "title": "Board", "now": fmt.Sprint(time.Now().UnixMilli())}, left: map[string]map[string]bool{}, all: map[string]bool{}, seen: map[string]string{}}
	begin := e.mark()
	e.s = p.serve(t, &evaltest.FakeSource{Fn: func(r *eval.Rule, _ time.Time) (eval.Answer, error) {
		return eval.Answer{Series: []eval.Series{{Labels: []keyhash.Label{{Name: "job", Value: r.UID}}, Value: 1}}}, nil
	}})
	for _, role := range []string{"admin", "viewer"} {
		addPerson(t, cfg, env, role+"@example.org", role)
	}
	if r := cli(t, cfg, env, nil, "", "service-accounts", "add", "--name", "guide", "--role", "admin"); r.code != 0 {
		t.Fatal(r.stderr)
	}
	secret, _ := tokenAdd(t, cfg, env, "--service-account", "guide", "--name", "all", "--role", "admin")
	waitUntil(t, 20*time.Second, "the heartbeat", func() bool { return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM members") == 1 })
	if r := cli(t, cfg, env, nil, "", "sign-in", "on", "--yes"); r.code != 0 {
		t.Fatalf("sign-in on: %d %s %s", r.code, r.stdout, r.stderr)
	}
	waitUntil(t, 5*time.Second, "sign-in", func() bool { code, _, _ := do(t, e.s, "GET", api+"/version", nil); return code == 401 })
	id := func(sql string) string { return storetest.QueryString(t, db.SuperURL, sql) }
	person := auditCaller{name: "a person", kind: "user", id: id("SELECT id::text FROM users WHERE email = 'admin@example.org'"), address: "192.0.2.10", hdr: []string{"Cookie", signInAt(t, e.s.addr, "admin@example.org")}}
	viewer := auditCaller{name: "a viewer", address: "192.0.2.30", hdr: []string{"Cookie", signInAt(t, e.s.addr, "viewer@example.org")}}
	account := id("SELECT id::text FROM service_accounts")
	token := auditCaller{name: "a token", kind: "service_account", id: account, token: id("SELECT id::text FROM api_tokens"), address: "192.0.2.20", hdr: []string{"Authorization", "Bearer " + secret, "X-Pulsus-User", account}}

	e.vars["org"] = org
	all := func(who auditCaller, steps []auditStep) {
		t.Helper()
		e.who = who
		for _, x := range steps {
			e.run(x, viewer)
		}
	}
	as := func(w string) { e.vars["w"] = w }
	e.who = person
	for _, w := range []string{"p", "t"} { // they fire meanwhile
		as(w)
		e.run(auditStep{route: "POST " + api + "/alerting/rules", body: `{"uid":"fire-$w","spec":` + strings.NewReplacer("Rule", "Firing", "1m", "30s").Replace(auditRule) + `}`, want: []string{"alert_rule.create alert_rule:fire-$w"}}, viewer)
	}
	as("p")
	e.vars["first"], e.vars["class"], e.vars["default"], e.vars["holder"] = "create", "6", `,"isDefault":true`, "cp-p2"
	all(person, auditSteps())
	as("t")
	e.vars["first"], e.vars["class"], e.vars["default"], e.vars["holder"] = "update", "25", "", "cp-p1"
	all(token, auditSteps())

	// Two people who leave, each with a board of their own.
	for w, route := range map[string]string{"1": "POST " + api + "/users/{id}/boards/share", "2": "DELETE " + api + "/users/{id}/boards"} {
		as(w)
		e.vars["mail"] = "kim" + w + "@example.org"
		all(person, auditPeople())
		leaver := auditCaller{name: "a new person", kind: "user", id: e.vars["user"], address: "192.0.2.4" + w}
		all(leaver, []auditStep{{route: "POST /auth/password", body: `{"email":"$mail","password":"$temporary","new_password":"` + adaPass + ` new"}`, want: []string{"user.password_change user:$user", "session.open user:$user"}}})
		signIn := func(pass string) {
			_, h, _ := do(t, e.s, "POST", "/auth/password", []byte(e.fill(`{"email":"$mail","password":"`+pass+`"}`)))
			leaver.hdr = []string{"Cookie", strings.SplitN(h.Get("Set-Cookie"), ";", 2)[0]}
		}
		signIn(adaPass + " new")
		mine := auditPersonal()
		for i := range mine {
			mine[i].private = true
		}
		all(leaver, mine)
		all(leaver, []auditStep{{route: "POST /auth/password/change", body: `{"current":"` + adaPass + ` new","new":"` + adaPass + ` newer"}`, want: []string{"user.password_change user:$user"}}})
		signIn(adaPass + " newer")
		all(leaver, []auditStep{{route: "POST /auth/logout", body: `{"everywhere":true}`, want: []string{"session.close user:$user"}}})
		all(person, []auditStep{
			{route: "PATCH " + api + "/users/{id}", args: "$user", etag: api + "/users#$user", body: `{"active":false}`, want: []string{"user.update user:$user"}},
			{route: route, args: "$user", etag: api + "/users#$user", want: []string{map[string]string{"1": "user.boards_share user:$user", "2": "user.boards_delete user:$user"}[w]}},
		})
	}

	for w, who := range map[string]auditCaller{"p": person, "t": token} {
		as(w)
		waitUntil(t, 90*time.Second, "an alert with an incident", func() bool {
			_, _, b := do(t, e.s, "GET", api+"/alerting/instances?state=firing", nil, person.hdr...)
			m := regexp.MustCompile(`"instance":"([^"]+)"[^{}]*"rule":"fire-` + w + `"|"rule":"fire-` + w + `"[^{}]*"instance":"([^"]+)"`).FindSubmatch(b)
			rows := storetest.QueryRows(t, db.SuperURL, "SELECT 'INC-' || n.number FROM alert_instances i JOIN alert_rules r ON r.id = i.rule_id JOIN incidents n ON n.id = i.incident_id WHERE r.uid = $1", "fire-"+w)
			if m == nil || len(rows) == 0 {
				return false
			}
			e.vars["incident"], e.vars["instance"] = rows[0][0], string(m[1])+string(m[2])
			return true
		})
		all(who, auditAlerts())
	}
	e.who = person
	e.reading()
	e.commands(kek)
	// The server's own work: what was kept of the alert history under the earlier class goes, and refused attempts are summed up when it stops.
	app, err := store.Open(itestCtx(t), db.AppURL, 4)
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	e.command("the daily purge", []string{"retention_policy.converge retention_policy:alert_history"}, func() error {
		r, err := retention.New(app, nil, nil).Converge(itestCtx(t))
		if err == nil && r.Converged == 0 {
			err = errors.New("nothing converged")
		}
		return err
	})
	signedOut := func() bool { code, _, _ := do(t, e.s, "GET", api+"/version", nil); return code == 401 }
	waitUntil(t, 5*time.Second, "sign-in again", signedOut)
	do(t, e.s, "GET", api+"/version", nil, "Authorization", "Bearer "+secret[:len(secret)-1]+"x")
	do(t, e.s, "POST", "/auth/password", []byte(`{"email":"admin@example.org","password":"not this one"}`))
	e.s.stop(t)
	for _, row := range storetest.QueryRows(t, db.SuperURL, "SELECT DISTINCT action FROM audit_events") {
		e.all[row[0]] = true
	}
	if left := e.silent(begin); len(left) > 0 {
		t.Errorf("changed without an entry, by whatever: %q", slices.Compact(left))
	}
	for r, x := range auditRoutes {
		if got := slices.Sorted(maps.Keys(e.left[r])); len(x.changes) > 0 && !slices.Equal(got, slices.Sorted(slices.Values(x.changes))) {
			t.Errorf("%s left %v, auditRoutes has %v", r, got, x.changes)
		}
	}
	for _, a := range core.AuditActions {
		if where := elsewhere[a.Name]; e.all[a.Name] == (where != "") {
			t.Errorf("%s: seen here %v, elsewhere %q: what writes it is among the steps or the commands, or its test is named in elsewhere", a.Name, e.all[a.Name], where)
		}
	}
}
