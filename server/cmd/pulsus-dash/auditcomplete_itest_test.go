//go:build itest

package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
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

// unrecorded is the tables whose rows may change without an entry, and why; "table.column" is a column that may. Every other table, a new one too, is what people decide.
var unrecorded = map[string]string{
	"stars": "a preference that nobody else sees", "recent_views": "a preference that nobody else sees", "audit_chain_heads": "the log itself", "sign_in_failures": "who failed to sign in, which the sums of the log tell",
	"goose_db_version": "the schema", "audit_chain_cuts": "the daily run of the log's keeping: what it dropped is older than the class, which has its entry", "install_state.audit_run_at": "that run", "install_state.audit_run_since": "that run", "install_state.audit_held": "that run", "members": "the servers that run", "push_subscription_state": "the last contact with a device", "job_leases": "the leases of the servers", "capability_activation": "what all servers can do by now", "delivery_activation": "since when messages are sent",
	"api_tokens.last_used_at": "a request's", "api_tokens.last_used_ip": "a request's", "sessions.idle_expires_at": "a request's",
}

// byServer is what may change without an entry in a transaction that the server makes for itself (store.WithSystem), and only there. What a request or a command changes of it is among the rows of its step.
var byServer = func() map[string]string {
	out := map[string]string{"alert_rules.last_eval_at": "the evaluator's", "alert_rules.last_eval_status": "the evaluator's", "alert_rules.starts_fresh": "the evaluator's", "silences.wake_pending": "the evaluator's", "rule_pause_spans.settled_at": "the evaluator's",
		"retention_policies.moved_rows": "how far the daily purge is"}
	for why, tables := range map[string]string{
		"a plan of the daily purge":                "cut_plan",
		"what the evaluator works out":             "alert_events alert_instances alert_transitions alert_transition_carries alert_replay_coverage alert_replay_hours rule_eval_stats deployment_heartbeat heartbeat_state silence_windows silenced_alerts inhibit_sources",
		"incidents, which alerts open":             "incidents incident_alerts incident_grouper_pending incident_grouper_state incident_origin_results incident_origin_runs incident_route_fallbacks incident_routes org_sequences",
		"messages on their way, and how they went": "alert_notifications delivery_jobs dispatch_state nflog nflog_lineages notification_deliveries notification_hour_counts notification_job_log notify_alerts notify_digest_members notify_digests notify_groups notify_integration_hosts notify_rate_buckets notify_route_state notify_tickets pipeline_alerts pipeline_integration_health pipeline_integration_outcomes pipeline_lanes pipeline_member_sent pipeline_notify_state rule_routes",
		"how far the daily purge is":               "retention_progress",
		"how far the lines of the log are":         "audit_line_cursors",
	} {
		for _, table := range strings.Fields(tables) {
			out[table] = why
		}
	}
	return out
}()

// byPeople is the columns of those tables that are what somebody decided, whoever writes them.
var byPeople = []string{"incidents.acked_at", "incidents.acked_by", "incidents.unacked_at", "incidents.resolved_by"}

// ownKeys is the actions by which the server makes its own keys when it first needs them, at whatever moment that is.
var ownKeys = []string{"secret.set", "secret.create"}

// noDiff is the actions that say all there is to say by themselves.
var noDiff = []string{"board.delete", "board.undelete", "alert_rule.delete", "contact_point.delete", "user.password_change", "session.open"}

// audit_probe has each row that changes, before and after: its name for people, which is that of what it belongs to and the former one when that changes, its key, for whom the transaction is, and when.
const auditProbe = `
CREATE TABLE audit_probe (n bigserial, tbl text, op text, cols text[], was jsonb, now jsonb, name text, key text, viewer text, at timestamptz DEFAULT clock_timestamp(), tx xid8 DEFAULT pg_current_xact_id());
CREATE TABLE audit_refuse (x int);
CREATE FUNCTION audit_probe() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE j jsonb := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
BEGIN
  INSERT INTO audit_probe (was, now, tbl, op, viewer, cols, key, name) VALUES (CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END, CASE WHEN TG_OP <> 'DELETE' THEN j END, regexp_replace(TG_TABLE_NAME, '_(r\d+|def)?(_\d{4}_.*)?$', ''), CASE TG_OP WHEN 'INSERT' THEN '+' WHEN 'UPDATE' THEN '~' ELSE '-' END, coalesce(current_setting('pulsus.viewer', true), ''),
    CASE WHEN TG_OP = 'UPDATE' THEN (SELECT array_agg(n.key ORDER BY n.key) FROM jsonb_each(j) n JOIN jsonb_each(to_jsonb(OLD)) o USING (key) WHERE n.value IS DISTINCT FROM o.value) END,
    (SELECT string_agg(j->>a.attname, '/' ORDER BY a.attnum) FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey) WHERE i.indrelid = TG_RELID AND i.indisprimary AND a.attname <> 'org_id'),
    coalesce(CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD)->>'uid' END, j->>'uid', 'INC-' || (j->>'number'), CASE TG_TABLE_NAME WHEN 'notification_templates' THEN j->>'name' WHEN 'api_tokens' THEN j->>'id' END, (SELECT b.uid FROM boards b WHERE b.id::text = j->>'board_id'), (SELECT r.uid FROM alert_rules r WHERE r.id::text = j->>'rule_id'),
      (SELECT c.uid FROM contact_points c WHERE c.id::text = coalesce(j->>'owner_id', j->>'contact_point_id')), (SELECT s.uid FROM silences s WHERE s.id::text = j->>'silence_id'), j->>'domain', j->>'user_id', j->>'id', ''));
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
	did  map[string]bool            // every command that was run
	// errorf is t.Errorf, but where the test looks whether it would tell.
	errorf func(format string, args ...any)
	steps  []auditBegin
	who    auditCaller
	seen   map[string]string // resource: subject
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
	save                     map[string]string // name: where it is in the answer, or the SELECT that gives it afterwards
	want                     []string          // the entries: action kind:id, and the version of a board
	rows                     string            // the rows that change: + made, ~ changed, - gone, then table:name, as auditEnv.changed has them; with a ? behind it, if it was there to change
	kind                     string            // the type of a body that isn't JSON
	file, was, is            string            // the YAML of this path, with is in place of was: dry first, then with the digest of that
	private                  bool              // in a Personal area, where the role asks for nothing
	same                     bool              // nothing of what the thing says changes, so the entry may say nothing either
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

// changed is the rows that changed since a mark and that must not without an entry: those of transactions that have none, and those of the requests and commands that have one. What the server
// does for itself beside them is in neither, if it may do it or has an entry of its own: for a key that it makes, that is the rows of keys.
func (e *auditEnv) changed(since string) (silent []string, rows []auditRow) {
	at := map[string]int{}
	for _, r := range storetest.QueryRows(e.t, e.db.SuperURL, `SELECT p.op, p.tbl, p.name, coalesce(p.key, ''), p.viewer, coalesce(array_to_string(p.cols, ','), ''), to_char(p.at, 'HH24:MI:SS.MS'), coalesce(x.own, false)::text, (x.tx IS NOT NULL)::text, p.n::text, p.tx::text,
		coalesce(p.was::text, 'null'), coalesce(p.now::text, 'null')
		FROM audit_probe p LEFT JOIN (SELECT a.tx, bool_and(e.actor_kind = 'system' AND e.action = ANY (string_to_array($2, ' '))) AS own FROM audit_probe a JOIN audit_events e ON a.key LIKE '%' || e.id::text WHERE a.tbl = 'audit_events' GROUP BY a.tx) x ON x.tx = p.tx
		WHERE p.n > $1::text::bigint AND p.tbl <> 'audit_events' ORDER BY p.n`, since, strings.Join(ownKeys, " ")) {
		cols := strings.Split(r[5], ",")
		own := func(c string) bool { return r[0] == "~" && slices.Contains(byPeople, r[1]+"."+c) }
		may := func(name string) bool { return unrecorded[name] != "" || r[4] == "system" && byServer[name] != "" }
		if may(r[1]) && !slices.ContainsFunc(cols, own) || r[0] == "~" && !slices.ContainsFunc(cols, func(c string) bool { return c != "" && !may(r[1]+"."+c) }) {
			continue
		}
		row := auditRow{op: r[0], table: r[1], name: r[2], key: r[3], tx: r[10]}
		if err := errors.Join(json.Unmarshal([]byte(r[11]), &row.was), json.Unmarshal([]byte(r[12]), &row.now)); err != nil {
			e.t.Fatal(err)
		}
		switch {
		case r[8] != "true":
			silent = append(silent, fmt.Sprintf("%s (%s) at %s for %q, beside %s", row, r[5], r[6], r[4], e.during(r[9])))
			continue
		case r[7] == "true" && (r[1] == "secrets" || r[1] == "data_keys"):
			continue
		}
		id := row.op + row.table + "|" + row.key
		if i, ok := at[id]; ok { // one row may change twice
			rows[i].now = row.now
			continue
		}
		at[id] = len(rows)
		rows = append(rows, row)
	}
	slices.SortStableFunc(rows, func(a, b auditRow) int { return strings.Compare(a.String(), b.String()) })
	return silent, rows
}

// during is the step that ran when the probe was there.
func (e *auditEnv) during(n string) string {
	at, _ := strconv.Atoi(n)
	what := "the start"
	for _, s := range e.steps {
		if s.from < at {
			what = s.name
		}
	}
	return what
}

// begin is a mark at which the step of this name begins.
func (e *auditEnv) begin(name string) (mark, last string) {
	mark = e.mark()
	n, _ := strconv.Atoi(mark)
	e.steps = append(e.steps, auditBegin{n, name})
	return mark, e.last()
}

type auditBegin struct {
	from int
	name string
}

// entries is the log since a time in microseconds: action, kind:id, version, actor, token, address, request, subject, whether its diff says something, the diff, and the transaction. Without the keys that the server makes for
// itself, which may fall into any request, but with them if keys is true: a command makes none by the way.
func (e *auditEnv) entries(since string, keys bool) [][]string {
	skip := strings.Join(ownKeys, " ")
	if keys {
		skip = ""
	}
	return storetest.QueryRows(e.t, e.db.SuperURL, `SELECT action, coalesce(resource_kind, '') || ':' || coalesce(resource_id, ''), coalesce(subject_version::text, ''), actor_kind, coalesce(actor_id::text, ''), coalesce(token_id::text, ''),
		coalesce(host(ip), ''), coalesce(request_id, ''), coalesce(subject_id::text, ''), coalesce(diff::text NOT IN ('null', '[]', '{}', '""'), false)::text, coalesce(diff::text, 'null'), coalesce((SELECT a.tx::text FROM audit_probe a WHERE a.tbl = 'audit_events' AND a.key LIKE '%' || audit_events.id::text), '') FROM audit_events WHERE NOT (actor_kind = 'system' AND action = ANY (string_to_array($2, ' '))) AND (extract(epoch FROM at) * 1e6)::bigint > $1::text::bigint AND action NOT LIKE '%.refused' ORDER BY at`, since, skip)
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
	if x.kind != "" {
		hdr = append(hdr, "Content-Type", x.kind)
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
	if x.file != "" {
		x.kind = "application/yaml"
	}
	args, body := e.fill(x.args), e.fill(x.body)
	nothing := func(what string, status int, answer []byte, least, most int, mark, last string) {
		t.Helper()
		if status < least || status > most {
			e.errorf("%s, %s: %d %s, want %d to %d", name, what, status, answer, least, most)
		}
		if got := e.entries(last, false); len(got) > 0 {
			e.errorf("%s, %s: left the entries %v", name, what, got)
		}
		if silent, rows := e.changed(mark); len(silent)+len(rows) > 0 {
			e.errorf("%s, %s: changed %q and, without an entry, %q", name, what, rows, silent)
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
		mark, last := e.begin(name + ", " + what)
		code, _, b := e.ask(x, who, args, body, tag)
		nothing(what, code, b, least, most, mark, last)
	}
	if !strings.Contains(x.route, "/me/") && !strings.Contains(x.route, " /auth/") && !x.private && e.who.kind != "local" {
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

	mark, last := e.begin(name)
	code, h, b := e.ask(x, e.who, args, body, e.tagOf(x))
	if code < 200 || code > 299 {
		t.Fatalf("%s: %d %s", name, code, b) // what comes after it needs it
	}
	for k, where := range x.save {
		if strings.HasPrefix(where, "SELECT ") {
			e.vars[k] = storetest.QueryString(t, e.db.SuperURL, e.fill(where))
			continue
		}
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
	for _, r := range e.entries(last, false) {
		e.all[r[0]] = true
		got = append(got, strings.TrimSpace(r[0]+" "+r[1]+" "+r[2]))
		if e.left[x.route] == nil {
			e.left[x.route] = map[string]bool{}
		}
		e.left[x.route][r[0]] = true
		if who := e.who; r[3] != who.kind || r[4] != who.id || r[5] != who.token || r[6] != who.address || r[7] != h.Get("X-Request-Id") {
			e.errorf("%s: %s is by %v, want %s %s %s %s %s", name, r[0], r[3:8], who.kind, who.id, who.token, who.address, h.Get("X-Request-Id"))
		}
		e.subject(name, r)
		if want := !slices.Contains(noDiff, r[0]); (r[9] == "true") != want && (!x.same || strings.HasPrefix(r[0], "secret.")) {
			e.errorf("%s: %s has a diff: %s", name, r[0], r[9])
		}
	}
	for _, w := range x.want {
		want = append(want, e.fill(w))
	}
	if !slices.EqualFunc(got, want, entryIs) {
		e.errorf("%s left\n%q, want\n%q", name, got, want)
	}
	e.rows(name, mark, x.rows, e.entries(last, false))
}

// rows holds what a step or a command changed against the rows that it says and the entries that it left, which are all in one transaction.
func (e *auditEnv) rows(name, mark, rows string, entries [][]string) {
	e.t.Helper()
	silent, got := e.changed(mark)
	if os.Getenv("DASH_AUDIT_ROWS_OUT") == "1" && len(got)+len(entries) > 0 {
		e.t.Logf("%s changes %q", name, got)
		for _, en := range entries {
			e.t.Logf("	and says %s %s %.2000s", en[0], en[1], en[10])
		}
	}
	want := strings.Fields(e.fill(rows))
	slices.SortStableFunc(want, func(a, b string) int { return cmp.Compare(strings.Count(a, "*"), strings.Count(b, "*")) }) // whoever has a name first
	left, missing := slices.Clone(got), []string{}
	for _, x := range want {
		maybe, some := strings.CutSuffix(x, "?")
		if some {
			left = slices.DeleteFunc(left, func(g auditRow) bool { return g.is(maybe) })
		} else if i := slices.IndexFunc(left, func(g auditRow) bool { return g.is(x) }); i >= 0 {
			left = slices.Delete(left, i, i+1)
		} else {
			missing = append(missing, x)
		}
	}
	if len(silent)+len(left)+len(missing) > 0 {
		e.errorf("%s changed more than it says: %q, without an entry: %q, and not: %q", name, left, silent, missing)
	}
	txs := map[string]bool{}
	for _, g := range got {
		txs[g.tx] = true
	}
	for _, en := range entries {
		txs[en[11]] = true
	}
	if len(txs) > 1 {
		e.errorf("%s is in %d transactions, so a part of it can be left: %q and %q", name, len(txs), got, entries)
	}
	(&auditDone{e: e, name: name, rows: got, entries: entries}).told()
}

// subject: of the kinds whose uid can pass on, the entry has the id of the thing that had it then.
func (e *auditEnv) subject(name string, r []string) {
	kind, uid, _ := strings.Cut(r[1], ":")
	table := map[string]string{"board": "boards", "folder": "folders", "contact_point": "contact_points", "saved_query": "saved_queries"}[kind]
	if (table != "") != (r[8] != "") {
		e.errorf("%s: %s %s has the subject %q", name, r[0], r[1], r[8])
	}
	if table == "" {
		return
	}
	now := storetest.QueryString(e.t, e.db.SuperURL, "SELECT coalesce((SELECT uid FROM "+table+" WHERE id = $1::text::uuid), 'gone')", r[8])
	if free := strings.HasSuffix(r[0], ".uid.free"); (now == uid) == free && e.seen[r[1]] != r[8] {
		e.errorf("%s: %s %s is of %s", name, r[0], r[1], now)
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

// auditAsk is what a route that only reads is asked so that it does its work. Without a query it gets the tenant; "?" is none. kind is the type of a body that isn't JSON.
type auditAsk struct{ args, query, body, kind string }

// unanswered is the routes that only read and can't answer 2xx here.
var unanswered = map[string]string{
	"GET " + api + "/alerting/feed":     "a WebSocket, which a plain request can't open",
	"GET /a/{uid}/{fp}/{win}":           "it reads the rule and sends the browser on to a page, which a server without the client doesn't have",
	"GET " + api + "/alerting/state-at": "it needs hours of history that was kept",
}

// auditReads is how those are asked that need more than the tenant.
func auditReads() map[string]auditAsk {
	const span, lines, traces = `"from":$hour,"to":$now`, `"query":"{app=\"checkout\"}",`, `"query":"{ nestedSetParent < 0 }",`
	const split = `,"split":{"scope":"resource","key":"service.name"}`
	const draft = `"draft":{"kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],"condition":{"ref":"A"},"interval":"1m"}`
	post := func(path, body string) (string, auditAsk) {
		return "POST " + api + path, auditAsk{body: "{" + body + "}"}
	}
	out := map[string]auditAsk{}
	for path, body := range map[string]string{
		"/query/promql/range": `"query":"up","width_px":60,` + span, "/query/promql/instant": `"query":"up","at":$now`,
		"/query/logql/range": lines + `"width_px":60,"limit":10,` + span, "/query/logql/volume": lines + `"width_px":60,` + span, "/query/logql/patterns": lines + span,
		"/query/logql/fields": lines + span, "/query/logql/field-values": lines + `"field":"status",` + span, "/query/logql/compare": lines + `"from":$quarter,"to":$now`,
		"/query/logql/places": `"label":"app",` + span, "/query/logql/begin": span, "/query/traceql/range": traces + `"width_px":60,"limit":20,` + span,
		"/variables/values": `"lang":"promql","query":"label_values(up, job)",` + span,
		"/lists/names":      `"lang":"promql","what":"metrics",` + span, "/lists/values": `"lang":"promql","of":{"name":"job"},` + span,
		"/prom/lists": `"want":"names",` + span, "/prom/label-heads": `"labels":["job"],` + span, "/prom/values": `"contains":"checkout",` + span, "/prom/facets": `"metric":"http_requests_total","label":"job",` + span,
		"/prom/joins": `"metric":"http_requests_total","with":{"metric":"app_build_info"},` + span, "/prom/previews": `"names":["http_requests_total"],` + span,
		"/traces/splits": traces + span, "/traces/groups": `"query":"{ }","by":[{"scope":"resource","key":"service.name"}],` + span,
		"/traces/compare": traces + `"of":"requests","selection":{` + span + `,"min_ns":1000000000,"max_ns":10000000000},` + span,
		"/traces/held":    `"trace_ids":["$trace"]` + split + `,` + span, "/traces/held/range": traces + `"slices":12` + split + `,` + span, "/traces/calls": traces + `"traces":1000` + split + `,` + span,
		"/audit/check": ``, "/redaction-policy/test": `"values":[{"key":"k","value":"v"}]`, "/board-imports/lookup": `"keys":["$hash"]`,
		"/alerting/rules/preview": draft + `,` + span, "/alerting/backtest": draft + `,"ownerTeam":"sre",` + span, "/alerting/backtest/context": `"ownerTeam":"sre","title":"Rule","severity":"SEV3","series":[{"labels":{"job":"api"}}],` + span,
		"/alerting/silences/preview": `"scope":{"rules":["r-$w"]},"schedule":{"minutes":60}`, "/alerting/routing/simulate": `"labels":{"team":"sre"}`,
		"/alerting/routing/destinations": `"rule":{"uid":"r-$w","title":"Rule","severity":"SEV3","labels":{}}`, "/alerting/templates/preview": `"kind":"webhook"`,
		"/alerting/preview": `"rule":{"uid":"r-$w"},"firing":{"backtest":{"labels":{"job":"api"},"startMs":$hour}}`,
	} {
		route, ask := post(path, body)
		out[route] = ask
	}
	const all = "?tenant=default&from=$hour&to=$late"
	for path, ask := range map[string]auditAsk{
		"/alerting/boards/{uid}/overlays": {query: "?from=$hour&to=$late"}, "/alerting/events": {query: "?from=$hour"}, "/alerting/explore/overlays": {query: all + "&hash=sha256:$hash"}, "/alerting/state-at": {query: "?t=$late"},
		"/alerting/events/{rule}/{instance}/{at}": {args: "fire-$w $instance $late", query: "?"}, "/alerting/events/{rule}/{instance}/{at}/series": {args: "fire-$w $instance $late", query: "?from=$hour&to=$late"},
		"/alerting/jobs/{job}/attempts": {args: "$job", query: "?"}, "/alerting/notification-templates/{name}": {args: "k$w"}, "/alerting/rule-filter-options": {query: "?field=team"}, "/alerting/rules/{uid}/instances/{instance}": {args: "fire-$w $instance"},
		"/alerting/rules/{uid}/links/{board}/{panel}/drift": {args: "r-$w l-$w p"}, "/annotations": {query: "?from=$hour&to=$late"}, "/audit/{id}": {args: "$entry"}, "/boards/{uid}/import": {args: "m-$w"}, "/saved-queries/{uid}": {args: "k-$w"},
		"/logs/label/{name}/values": {args: "app", query: all}, "/logs/labels": {query: all}, "/logs/series": {query: all + "&match=%7Bapp%3D%22checkout%22%7D"},
		"/prom/label/{name}/values": {args: "job", query: all}, "/prom/labels": {query: all}, "/prom/series": {query: all + "&match=up"}, "/prom/start": {query: "?tenant=default&want=metrics"},
		"/traces/tag/{tag}/values": {args: "span.attempt", query: all}, "/traces/trace/{id}": {args: "$trace"}, "/me/tokens": {query: "?"}, "/tokens": {query: "?"}, "/service-accounts": {query: "?"},
	} {
		out["GET "+api+path] = ask
	}
	out["GET /a/{uid}/{fp}/{win}"] = auditAsk{args: "fire-$w 00000000000000a1 hjamc.hjap9", query: "?"}
	out["POST "+api+"/csp-report"] = auditAsk{body: `{"csp-report":{"effective-directive":"style-src-elem","disposition":"report","blocked-uri":"data","document-uri":"http://x/t/demo/admin"}}`, kind: "application/csp-report"}
	return out
}

// auditFake answers what the guide's PulsusDB doesn't.
func auditFake() http.Handler {
	next := guideLines(guideFake())
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		answer := ""
		switch {
		case r.URL.Path == "/api/logs/v1/patterns":
			answer = `{"status":"success","data":[]}`
		case strings.HasPrefix(r.FormValue("query"), "sum by (level, detected_level) (count_over_time("):
			answer = `{"status":"success","data":{"resultType":"matrix","result":[]}}`
		default:
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, answer)
	})
}

// reading: what only reads, and the preferences that nobody else sees, does its work, leaves no entry and changes nothing.
func (e *auditEnv) reading() {
	asks := auditReads()
	e.vars["late"], e.vars["entry"] = fmt.Sprint(time.Now().UnixMilli()), e.last()
	e.vars["job"] = storetest.QueryString(e.t, e.db.SuperURL, "SELECT job_id::text FROM notification_job_log ORDER BY at LIMIT 1")
	first := map[string]string{"boards": "l-$w", "folders": "f-$w", "rules": "r-$w", "contact-points": "cp-${w}1", "silences": "s-$w", "incidents": "$incident", "service-accounts": "$account", "starred-boards": "l-$w", "recent-boards": "l-$w"}
	for _, route := range operations(e.t) {
		x := auditRoutes[route]
		if len(x.changes) > 0 {
			continue
		}
		ask := asks[route]
		if ask.args == "" {
			var args []string
			for _, part := range regexp.MustCompile(`([\w-]+)/\{\w+\}|\{\w+\}`).FindAllStringSubmatch(route, -1) {
				args = append(args, cmp.Or(first[part[1]], "1"))
			}
			ask.args = strings.Join(args, " ")
		}
		mark, last := e.begin(route)
		code, _, b := e.ask(auditStep{route: route, query: strings.TrimSuffix(cmp.Or(ask.query, "?tenant=default"), "?"), kind: ask.kind}, e.who, e.fill(ask.args), e.fill(ask.body), "")
		if why := unanswered[route]; (code > 399) != (why != "") { // a link answers by sending on
			e.errorf("%s: %d %.300s, and unanswered says %q", route, code, b, why)
		}
		if got := e.entries(last, false); len(got) > 0 {
			e.errorf("%s left the entries %v", route, got)
		}
		e.rows(route, mark, "", nil)
	}
}

// command is a change without the API: with a log that takes no entry it fails and leaves nothing, else it leaves these entries of the system, which have no address, token or request.
func (e *auditEnv) command(name string, want func() []string, rows string, run func() error) {
	t := e.t
	t.Helper()
	if want != nil {
		storetest.Exec(t, e.db.SuperURL, "INSERT INTO audit_refuse VALUES (1)")
		mark, last := e.begin(name + ", while no entry can be written")
		err := run()
		if got := e.entries(last, true); err == nil || len(got) > 0 {
			e.errorf("%s, while no entry can be written: %v, and left the entries %v", name, err, got)
		}
		e.rows(name+", while no entry can be written", mark, "", nil)
		storetest.Exec(t, e.db.SuperURL, "DELETE FROM audit_refuse")
	}
	mark, last := e.begin(name)
	if err := run(); err != nil {
		e.errorf("%s: %v", name, err)
	}
	var got, wanted []string
	for _, r := range e.entries(last, true) {
		got = append(got, r[0]+" "+r[1])
		if e.all[r[0]] = true; strings.Join(r[3:8], "") != "system" {
			e.errorf("%s: %s is by %q", name, r[0], r[3:8])
		}
	}
	if want != nil {
		wanted = want()
	}
	if !slices.EqualFunc(got, wanted, entryIs) {
		e.errorf("%s left\n%q, want\n%q", name, got, wanted)
	}
	e.rows(name, mark, rows, e.entries(last, true))
}

// auditCLI is a command that is run, with what it reads, and the entries and rows that it leaves.
type auditCLI struct {
	cfg, args, stdin string
	want             []string
	rows             string
}

// commands is every one of auditCommands but serve, and audit check, which runs while the log is as it was written.
func (e *auditEnv) commands(kek string) {
	t := e.t
	next, key := kekFile(t, t.TempDir(), "next")
	ring, err := secrets.NewKeyring(key, nil)
	if err != nil {
		t.Fatal(err)
	}
	e.vars["next"] = ring.CurrentID()
	yml := "postgres:\n  app_url_ref: env:PG_APP\n  maint_url_ref: env:PG_MAINT\nkek:\n  provider: file\n  key_ref: file:" + next + "\n"
	both, lost := writeConfig(t, yml+"  extra_key_refs: [\"file:"+kek+"\"]\n"), writeConfig(t, strings.Replace(yml, next, kek, 1))
	for _, x := range []auditCLI{
		{e.cfg, "users add --email cmd@example.org --name Cam --role viewer --password-stdin", benPass, []string{"user.create user:$cmd"}, "+user_passwords:$cmd +users:$cmd"},
		{e.cfg, "users set-role --email cmd@example.org --role editor", "", []string{"user.update user:$cmd"}, "~users:$cmd(role)"},
		{e.cfg, "users set-password --email cmd@example.org --password-stdin", benPass + " 2", []string{"user.password_reset user:$cmd"}, "~user_passwords:$cmd(hash) ~users:$cmd"},
		{e.cfg, "users unlock --email cmd@example.org", "", []string{"user.unlock user:$cmd"}, ""},
		{e.cfg, "service-accounts add --name cmd --role viewer", "", []string{"service_account.create service_account:$robot"}, "+service_accounts:$robot"},
		{e.cfg, "service-accounts set-role --name cmd --role editor", "", []string{"service_account.update service_account:$robot"}, "~service_accounts:$robot(role)"},
		{e.cfg, "service-accounts disable --name cmd", "", []string{"service_account.update service_account:$robot"}, "~service_accounts:$robot(active)"},
		{e.cfg, "service-accounts enable --name cmd", "", []string{"service_account.update service_account:$robot"}, "~service_accounts:$robot(active)"},
		{e.cfg, "tokens add --service-account cmd --name made --role viewer", "", []string{"token.create token:$made"}, "+api_tokens:$made"},
		{e.cfg, "tokens revoke --id $made", "", []string{"token.revoke token:$made"}, "~api_tokens:$made(revoked_at)"},
		{e.cfg, "sign-in off --confirm default", "", []string{"sign_in.off organisation:$org"}, "-sessions:$admin -sessions:$account ~install_state:(sign_in_since)"},
		{e.cfg, "sign-in on --yes --despite-warnings", "", []string{"sign_in.on organisation:$org"}, "~install_state:(sign_in_since)"},
		{both, "secrets rewrap", "", []string{"secret.kek_rewrap data_key:$next"}, "~data_keys:$key(kek_ref)"},
		{both, "secrets check --grace 1s", "", nil, ""},
		{lost, "secrets recover --lost-kek $next", "", []string{"secret.dek_retire data_key:$key"}, "~data_keys:$key(retired_at)"},
		{e.cfg, "migrate", "", nil, ""},
		{e.cfg, "users list", "", nil, ""},
		{e.cfg, "service-accounts list", "", nil, ""},
		{e.cfg, "tokens list", "", nil, ""},
		{e.cfg, "sign-in status", "", nil, ""},
		{e.cfg, "config check", "", nil, ""},
		{"", "version", "", nil, ""},
	} {
		e.cli(x)
	}
}

// cli runs a command.
func (e *auditEnv) cli(x auditCLI) {
	t := e.t
	t.Helper()
	env := append(slices.Clone(e.env), "PG_MAINT="+e.db.MaintURL)
	now := func() { // who and what the database has now
		for k, sql := range map[string]string{"cmd": "SELECT id::text FROM users WHERE email = 'cmd@example.org'", "robot": "SELECT id::text FROM service_accounts WHERE name = 'cmd'", "made": "SELECT id::text FROM api_tokens WHERE name = 'made'", "key": "SELECT id::text FROM data_keys"} {
			e.vars[k] = "none"
			if rows := storetest.QueryRows(t, e.db.SuperURL, sql); len(rows) > 0 {
				e.vars[k] = rows[0][0]
			}
		}
	}
	now()
	name := strings.Join(strings.Fields(x.args)[:min(2, len(strings.Fields(x.args)))], " ")
	if e.did[name] = true; !slices.Equal(auditCommands[name].changes, slices.Collect(func(yield func(string) bool) {
		for _, w := range x.want {
			if a, _, _ := strings.Cut(w, " "); !yield(a) {
				return
			}
		}
	})) {
		e.errorf("%s: auditCommands has %v, and this %v", name, auditCommands[name], x.want)
	}
	args := strings.Fields(e.fill(x.args))
	var want func() []string
	if x.want != nil {
		want = func() (out []string) {
			now()
			for _, w := range x.want {
				out = append(out, e.fill(w))
			}
			return out
		}
	}
	e.command(x.args, want, x.rows, func() error {
		var r result
		if x.cfg == "" {
			r = runCLI(t, itestCtx(t), env, args...)
		} else {
			r = cli(t, x.cfg, env, nil, x.stdin+"\n", args...)
		}
		if r.code != 0 {
			return fmt.Errorf("exit %d %s %s", r.code, r.stdout, r.stderr)
		}
		return nil
	})
}

// execBeside runs sql, all of it or nothing, beside servers that work on the same tables. A function or trigger that comes or goes locks its table whole, so
// it may end in a deadlock with them (40P01) or wait for too long (55P03): then it is tried again, five times in all. Any other error fails the test at once.
func execBeside(t *testing.T, dsn, sql string) {
	t.Helper()
	const tries = 5
	for try := 1; ; try++ {
		code, message := storetest.ExecErr(t, dsn, sql)
		if code == "" {
			return
		}
		if code != "40P01" && code != "55P03" || try == tries {
			t.Fatalf("%s: SQLSTATE %s %s (try %d of %d)", sql, code, message, try, tries)
		}
		t.Logf("SQLSTATE %s %s: once more", code, message)
		time.Sleep(time.Duration(try) * 200 * time.Millisecond)
	}
}

// TestExecBeside: what is refused for a lock is tried again once the lock is gone, whole and once.
func TestExecBeside(t *testing.T) {
	db := storetest.NewDB(t, storetest.Clusters(t)[0])
	storetest.Exec(t, db.SuperURL, "CREATE TABLE beside (n int)")
	release := storetest.InTx(t, db.SuperURL, "LOCK TABLE beside")
	done := make(chan struct{})
	go func() {
		defer close(done)
		time.Sleep(300 * time.Millisecond)
		release()
	}()
	execBeside(t, db.SuperURL, "CREATE TABLE beside_too (); SET LOCAL lock_timeout = '100ms'; INSERT INTO beside VALUES (1)")
	<-done
	if n := storetest.QueryString(t, db.SuperURL, "SELECT count(*)::text FROM beside"); n != "1" {
		t.Errorf("%s rows, want 1", n)
	}
}

// would says whether the test tells, with these words, of something that is done on purpose behind a step's back, by SQL that is put in and then undone.
func (e *auditEnv) would(what, tells, sql, undo string, do func()) {
	e.t.Helper()
	told, before := "", e.errorf
	e.errorf = func(format string, args ...any) { told += fmt.Sprintf(format, args...) + "\n" }
	execBeside(e.t, e.db.SuperURL, sql)
	do()
	execBeside(e.t, e.db.SuperURL, undo)
	if e.errorf = before; !strings.Contains(told, e.fill(tells)) {
		e.t.Errorf("nobody would be told of %s, but:\n%s", what, told)
	}
}

// watched is what reviewers got past this test with, each of which it has to tell.
func (e *auditEnv) watched(viewer auditCaller) {
	users := api + "/users"
	rename := auditStep{route: "PATCH " + users + "/{id}", args: "$account", etag: users + "#$account", body: `{"name":"Kim $n","password":"` + benPass + `"}`, want: []string{"user.update user:$account"}, rows: "~users:$account(display_name)"}
	e.vars["account"] = storetest.QueryString(e.t, e.db.SuperURL, "SELECT id::text FROM users WHERE email = 'viewer@example.org'")
	step := func(n string) func() { return func() { e.vars["n"] = n; e.run(rename, viewer) } }
	const on = " FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION audit_mutant()"
	fn := func(body string) string {
		return "CREATE FUNCTION audit_mutant() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$ BEGIN " + body + " RETURN NEW; END $$;"
	}
	const undo = "DROP FUNCTION audit_mutant() CASCADE"
	step("one")() // as it is nothing is told, or the test has failed by now
	e.would("another user who is changed beside the first", "~users:$user(display_name)", fn("UPDATE users SET display_name = display_name || '!' WHERE email LIKE 'kim%' AND id <> NEW.id;")+"CREATE TRIGGER audit_mutant AFTER UPDATE ON users"+on, undo, step("two"))
	e.would("an entry that says nothing", "user.update has a diff: false", fn("NEW.diff := '[]';")+"CREATE TRIGGER audit_mutant BEFORE INSERT ON audit_events"+on, undo, step("three"))
	e.would("an entry of somebody else", "left\n", fn("NEW.resource_id := NEW.actor_id::text;")+"CREATE TRIGGER audit_mutant BEFORE INSERT ON audit_events"+on, undo, step("four"))
	e.would("an incident that a request changes without an entry", "~incidents:", "SELECT 1", "DELETE FROM audit_probe WHERE tbl = 'incidents' AND viewer = '00000000-0000-0000-0000-000000000001'", func() {
		mark, _ := e.begin("an incident by hand")
		storetest.Exec(e.t, e.db.SuperURL, "DO $$ BEGIN PERFORM set_config('pulsus.viewer', '00000000-0000-0000-0000-000000000001', true); UPDATE incidents SET last_activity_at = last_activity_at + interval '1 second'; END $$")
		e.rows("an incident by hand", mark, "", nil)
	})
	e.would("a rename that also gives another role", "(display_name,role): no entry tells of role, which was viewer and is editor", fn("NEW.role := 'editor';")+"CREATE TRIGGER audit_mutant BEFORE UPDATE ON users"+on,
		undo+"; SET LOCAL session_replication_role = replica; UPDATE users SET role = 'viewer' WHERE id = '"+e.vars["account"]+"'", step("five"))
	e.would("a diff with more than was changed", "says that role is", fn(`NEW.diff := '{"name": true, "role": ["viewer", "admin"]}';`)+"CREATE TRIGGER audit_mutant BEFORE INSERT ON audit_events"+on, undo, step("six"))
	e.would("a diff with a made-up title", "says that title is made up, and it is Seven", fn(`NEW.diff := '[{"op": "replace", "path": "/title", "value": "made up"}]';`)+"CREATE TRIGGER audit_mutant BEFORE INSERT ON audit_events"+on, undo, func() {
		const saved = api + "/saved-queries"
		e.run(auditStep{route: "PATCH " + saved + "/{uid}", args: "k-$w", etag: saved + "/k-$w", body: `{"title":"Seven"}`, want: []string{"saved_query.update saved_query:k-$w"}, rows: "~saved_queries:k-$w(title)"}, viewer)
	})
	e.would("a move of a board that also changes its title", "its title is Board!, and its newest version says Board", fn("NEW.title := NEW.title || '!';")+"CREATE TRIGGER audit_mutant BEFORE UPDATE OF folder_id ON boards"+on, undo, func() {
		e.run(auditStep{route: "PUT " + api + "/boards/{uid}/folder", args: "m-$w", body: `{"folder":"g-$w"}`, want: []string{"board.move board:m-$w"}, rows: "+board_events:m-$w ~boards:m-$w(folder_id)"}, viewer)
	})
	entry := func(action string) string {
		return `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash) SELECT org_id, 13, max(at) + interval '1 microsecond', gen_random_uuid(), 'system', '` + action + `', sha256('x') FROM audit_events GROUP BY org_id;`
	}
	const renamed = "UPDATE users SET display_name = display_name || '.' WHERE email = 'viewer@example.org'"
	byHand := func(sql ...string) func() {
		return func() {
			mark, last := e.begin("something by hand")
			for _, x := range sql {
				storetest.Exec(e.t, e.db.SuperURL, x)
			}
			e.rows("something by hand", mark, "", e.entries(last, false))
		}
	}
	e.would("somebody who is changed while the server makes a key", "~users:$account(display_name)", "SELECT 1", "SELECT 1", byHand(entry("secret.set")+renamed))
	e.would("a change in two transactions", "is in 2 transactions", "SELECT 1", "SELECT 1", byHand(entry("user.update")+renamed, entry("user.update")+renamed))
	e.would("a key that a command makes by the way", "secret.set", "SELECT 1", "SELECT 1", func() {
		e.command("a command by hand", nil, "", func() error { storetest.Exec(e.t, e.db.SuperURL, entry("secret.set")); return nil })
	})
	e.would("who takes an incident without an entry, in the server's name", "(acked_by)", "SELECT 1", "DELETE FROM audit_probe WHERE tbl = 'incidents' AND viewer = 'system' AND cols = '{acked_by}'",
		byHand("DO $$ BEGIN PERFORM set_config('pulsus.viewer', 'system', true); UPDATE incidents SET acked_by = gen_random_uuid(); END $$"))
	// The server's own keys and a session that goes on may fall into any step.
	mark, last := e.begin("the server's own")
	storetest.Exec(e.t, e.db.SuperURL, entry("secret.set")+`UPDATE sessions SET idle_expires_at = idle_expires_at + interval '1 second'`)
	if got := e.entries(last, false); len(got) > 0 {
		e.errorf("the server's own key counts as an entry of the step beside it: %v", got)
	}
	e.rows("the server's own", mark, "", nil)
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
		{route: "POST " + folders, body: `{"uid":"f-$w","title":"Folder $w","parent":"root"}`, want: []string{"folder.create folder:f-$w"}, rows: "+folders:f-$w"},
		{route: "POST " + folders, body: `{"uid":"g-$w","title":"Other $w","parent":"root"}`, want: []string{"folder.create folder:g-$w"}, rows: "+folders:g-$w"},
		{route: "PATCH " + folders + "/{uid}", args: "f-$w", etag: folders + "/f-$w", body: `{"title":"Renamed $w"}`, want: []string{"folder.rename folder:f-$w"}, rows: "~folders:f-$w(title)"},
		{route: "PATCH " + folders + "/{uid}", args: "g-$w", etag: folders + "/g-$w", body: `{"parent":"f-$w"}`, want: []string{"folder.move folder:g-$w"}, rows: "~folders:g-$w(parent_id)"},
		{route: "PATCH " + folders + "/{uid}", args: "g-$w", etag: folders + "/g-$w", body: `{"title":"Both $w","parent":"root"}`, want: []string{"folder.rename folder:g-$w", "folder.move folder:g-$w"}, rows: "~folders:g-$w(parent_id,title)"},
		{route: "PATCH " + folders + "/{uid}", args: "g-$w", etag: folders + "/g-$w", body: `{"parent":"f-$w"}`, want: []string{"folder.move folder:g-$w"}, rows: "~folders:g-$w(parent_id)"},
		{route: "POST " + boards, body: `{"uid":"m-$w","spec":` + auditPane + `,"import":{"key":"uid:$w","hash":"$hash","name":"a.json","converter":1,"report":{"panels":[]}}}`, want: []string{"board.create board:m-$w 1"}, rows: "+board_imports:m-$w +board_versions:m-$w +boards:m-$w"},
		{route: "POST " + boards, body: `{"uid":"b-$w","spec":` + auditPane + `,"folder":"g-$w"}`, want: []string{"board.create board:b-$w 1"}, rows: "+board_versions:b-$w +boards:b-$w"},
		{route: "PUT " + boards + "/{uid}", args: "b-$w", etag: boards + "/b-$w", body: `{"spec":{"title":"Changed","panels":[],"sections":[]}}`, want: []string{"board.update board:b-$w 2"}, rows: "+board_versions:b-$w ~boards:b-$w"},
		{route: "POST " + boards + "/{uid}/versions/{n}/restore", args: "b-$w 1", etag: boards + "/b-$w", body: `{"message":"back"}`, want: []string{"board.restore board:b-$w 3"}, rows: "+board_versions:b-$w ~boards:b-$w"},
		{route: "PUT " + boards + "/{uid}/folder", args: "b-$w", body: `{"folder":"f-$w"}`, want: []string{"board.move board:b-$w"}, rows: "+board_events:b-$w ~boards:b-$w(folder_id)"},
		{route: "DELETE " + boards + "/{uid}", args: "b-$w", etag: boards + "/b-$w", want: []string{"board.delete board:b-$w"}, rows: "+board_events:b-$w ~boards:b-$w(deleted_at)"},
		{route: "POST " + api + "/deleted-boards/{uid}/restore", args: "b-$w", body: `{}`, want: []string{"board.undelete board:b-$w"}, rows: "+board_events:b-$w ~boards:b-$w(deleted_at)"},
		{route: "DELETE " + boards + "/{uid}", args: "b-$w", etag: boards + "/b-$w", save: map[string]string{"gone": "SELECT id::text FROM boards WHERE uid = 'b-$w'"}, want: []string{"board.delete board:b-$w"}, rows: "+board_events:b-$w ~boards:b-$w(deleted_at)"},
		{route: "POST " + boards, body: `{"uid":"b-$w","spec":` + auditPane + `,"folder":"g-$w"}`, want: []string{"board.uid.free board:b-$w", "board.create board:b-$w 1"}, rows: "+board_versions:b-$w +boards:b-$w ~boards:b-$w(uid)"},
		{route: "DELETE " + folders + "/{uid}", args: "f-$w", etag: folders + "/f-$w", want: []string{"folder.delete folder:f-$w"}, rows: "~boards:$gone(folder_id) ~folders:f-$w(deleted_at) ~folders:g-$w(parent_id)"},
		{route: "POST " + folders, body: `{"uid":"f-$w","title":"Again $w","parent":"root"}`, want: []string{"folder.uid.free folder:f-$w", "folder.create folder:f-$w"}, rows: "+folders:f-$w ~folders:f-$w(uid)"},

		{route: "POST " + saved, body: `{"uid":"q-$w","title":"Query $w","area":"shared","spec":` + auditSave + `}`, want: []string{"saved_query.create saved_query:q-$w"}, rows: "+saved_queries:q-$w"},
		{route: "PATCH " + saved + "/{uid}", args: "q-$w", etag: saved + "/q-$w", body: `{"title":"Other $w"}`, want: []string{"saved_query.update saved_query:q-$w"}, rows: "~saved_queries:q-$w(title)"},
		{route: "POST " + saved, body: `{"uid":"k-$w","title":"Kept $w","area":"shared","spec":` + auditSave + `}`, want: []string{"saved_query.create saved_query:k-$w"}, rows: "+saved_queries:k-$w"},
		{route: "DELETE " + saved + "/{uid}", args: "q-$w", etag: saved + "/q-$w", want: []string{"saved_query.delete saved_query:q-$w"}, rows: "-saved_queries:q-$w"},
		{route: "POST " + api + "/annotations", body: `{"at":$now,"kind":"deploy","text":"$w"}`, save: map[string]string{"note": "id"}, want: []string{"annotation.create annotation:$note"}, rows: "+annotations:$note"},
		{route: "DELETE " + api + "/annotations/{id}", args: "$note", want: []string{"annotation.delete annotation:$note"}, rows: "-annotations:$note"},

		{route: "POST " + boards, body: `{"uid":"l-$w","spec":` + auditPane + `}`, want: []string{"board.create board:l-$w 1"}, rows: "+board_versions:l-$w +boards:l-$w"},
		{route: "POST " + rules, query: "?paused=true", body: `{"uid":"r-$w","spec":` + auditRule + `}`, want: []string{"alert_rule.create alert_rule:r-$w"}, rows: "+alert_rule_versions:r-$w +alert_rules:r-$w +rule_pause_spans:r-$w"},
		{route: "POST " + rules + "/{uid}/resume", args: "r-$w", etag: rules + "/r-$w", want: []string{"alert_rule.resume alert_rule:r-$w"}, rows: "~alert_rules:r-$w(paused) ~rule_pause_spans:r-$w"},
		{route: "POST " + rules + "/{uid}/pause", args: "r-$w", etag: rules + "/r-$w", want: []string{"alert_rule.pause alert_rule:r-$w"}, rows: "+rule_pause_spans:r-$w ~alert_rules:r-$w(paused)"},
		{route: "PUT " + rules + "/{uid}", args: "r-$w", etag: rules + "/r-$w", body: `{"spec":` + strings.Replace(auditRule, "0.5", "0.6", 1) + `}`, want: []string{"alert_rule.update alert_rule:r-$w"}, rows: "+alert_rule_versions:r-$w ~alert_rules:r-$w"},
		{route: "POST " + rules + "/{uid}/links", args: "r-$w", etag: rules + "/r-$w", body: `{"board":"l-$w","panel":"p","refs":["A"]}`, want: []string{"alert_rule.pin alert_rule:r-$w"}, rows: "+alert_rule_links:r-$w +alert_rule_versions:r-$w ~alert_rules:r-$w"},
		{route: "PUT " + boards + "/{uid}", args: "l-$w", etag: boards + "/l-$w", body: `{"spec":` + strings.Replace(auditPane, `"text":"up"`, `"text":"up > 0"`, 1) + `}`, want: []string{"board.update board:l-$w 2"}, rows: "+board_versions:l-$w ~alert_rule_links:r-$w ~boards:l-$w"},
		{route: "POST " + rules + "/{uid}/links/{board}/{panel}/resync", args: "r-$w l-$w p", etag: rules + "/r-$w", body: `{}`, want: []string{"alert_rule.resync alert_rule:r-$w"}, rows: "+alert_rule_links:r-$w +alert_rule_versions:r-$w -alert_rule_links:r-$w ~alert_rules:r-$w"},
		{route: "DELETE " + rules + "/{uid}/links/{board}/{panel}", args: "r-$w l-$w p", etag: rules + "/r-$w", want: []string{"alert_rule.detach alert_rule:r-$w"}, rows: "+alert_rule_versions:r-$w -alert_rule_links:r-$w ~alert_rules:r-$w"},
		{route: "POST " + rules + "/{uid}/links", args: "r-$w", etag: rules + "/r-$w", body: `{"board":"l-$w","newPanel":true}`, want: []string{"board.update board:l-$w 3", "alert_rule.pin alert_rule:r-$w"}, rows: "+alert_rule_links:r-$w +alert_rule_versions:r-$w +board_versions:l-$w ~alert_rules:r-$w ~boards:l-$w"},
		{route: "POST " + rules + "/batch", body: `{"rules":[{"spec":` + strings.Replace(auditRule, "Rule", "First", 1) + `},{"spec":` + strings.Replace(auditRule, "Rule", "Second", 1) + `}]}`,
			want: []string{"alert_rule.create alert_rule:*", "alert_rule.create alert_rule:*"}, rows: "+alert_rule_versions:* +alert_rule_versions:* +alert_rules:* +alert_rules:*"},
		{route: "DELETE " + rules + "/{uid}", args: "r-$w", etag: rules + "/r-$w", want: []string{"alert_rule.delete alert_rule:r-$w"}, rows: "-alert_rule_links:r-$w ~alert_rules:r-$w(deleted_at) ~rule_pause_spans:r-$w?"},
		{route: "POST " + rules, body: `{"uid":"r-$w","spec":` + auditRule + `}`, want: []string{"alert_rule.restore alert_rule:r-$w"}, rows: "+alert_rule_deletions:r-$w +alert_rule_versions:r-$w ~alert_rules:r-$w(deleted_at,paused) ~alert_instances:r-$w?"},
		{route: "POST " + rules + "/{uid}/links", args: "r-$w", etag: rules + "/r-$w", body: `{"board":"l-$w","panel":"p","refs":["A"]}`, want: []string{"alert_rule.pin alert_rule:r-$w"}, rows: "+alert_rule_links:r-$w +alert_rule_versions:r-$w ~alert_rules:r-$w"},
		{route: "POST " + rules + "/import", file: rules + "/export", was: "Rule $w", is: "Imported $w", want: []string{"alert_rule.import.update alert_rule:r-$w"}, rows: "+alert_rule_links:r-$w +alert_rule_versions:r-$w -alert_rule_links:r-$w ~alert_rules:r-$w"},
		{route: "POST " + rules + "/import", file: rules + "/export", was: "r-$w", is: "i-$w", want: []string{"alert_rule.import.create alert_rule:i-$w"}, rows: "+alert_rule_links:i-$w +alert_rule_versions:i-$w +alert_rules:i-$w +rule_pause_spans:i-$w"},
		{route: "DELETE " + rules + "/{uid}", args: "i-$w", etag: rules + "/i-$w", want: []string{"alert_rule.delete alert_rule:i-$w"}, rows: "-alert_rule_links:i-$w ~alert_rules:i-$w(deleted_at) ~rule_pause_spans:i-$w"},
		{route: "POST " + rules + "/import", file: rules + "/export", was: "r-$w", is: "i-$w", same: true, want: []string{"alert_rule.import.restore alert_rule:i-$w"}, rows: "+alert_rule_deletions:i-$w +alert_rule_links:i-$w +alert_rule_versions:i-$w +rule_pause_spans:i-$w ~alert_rules:i-$w(deleted_at) ~alert_instances:i-$w?"},
		{route: "POST " + rules + "/import", file: rules + "/export", was: "Imported $w", is: "Twice $w", want: []string{"alert_rule.import.update alert_rule:i-$w", "alert_rule.import.update alert_rule:r-$w"}, rows: "+alert_rule_links:i-$w +alert_rule_links:r-$w +alert_rule_versions:i-$w +alert_rule_versions:r-$w -alert_rule_links:i-$w -alert_rule_links:r-$w ~alert_rules:i-$w ~alert_rules:r-$w"},
		// In a folder, and back at the top as any rule that is made anew.
		{route: "POST " + rules + "/import", file: rules + "/export", was: "\"r-$w\"\n  folder: \"root\"", is: "\"n-$w\"\n  folder: \"g-$w\"", want: []string{"alert_rule.import.create alert_rule:n-$w"}, rows: "+alert_rule_links:n-$w +alert_rule_versions:n-$w +alert_rules:n-$w +rule_pause_spans:n-$w"},
		{route: "DELETE " + rules + "/{uid}", args: "n-$w", etag: rules + "/n-$w", want: []string{"alert_rule.delete alert_rule:n-$w"}, rows: "-alert_rule_links:n-$w ~alert_rules:n-$w(deleted_at) ~rule_pause_spans:n-$w"},
		{route: "POST " + rules, query: "?paused=true", body: `{"uid":"n-$w","spec":` + auditRule + `}`, want: []string{"alert_rule.restore alert_rule:n-$w"}, rows: "+alert_rule_deletions:n-$w +alert_rule_versions:n-$w +rule_pause_spans:n-$w ~alert_rules:n-$w(deleted_at,folder_id)"},

		{route: "POST " + points, body: hook("1", ""), want: []string{"secret.set secret:*", "contact_point.create contact_point:cp-${w}1"}, rows: "+contact_points:cp-${w}1 +data_keys:*? +notify_integration_hosts:cp-${w}1 +secrets:cp-${w}1 ~contact_points:cp-${w}1(integrations)"},
		{route: "POST " + points, body: hook("2", "$default"), want: []string{"secret.set secret:*", "contact_point.create contact_point:cp-${w}2"}, rows: "+contact_points:cp-${w}2 +notify_integration_hosts:cp-${w}2 +notify_route_state:? +secrets:cp-${w}2 ~contact_points:cp-${w}2(integrations) ~notify_route_state:?"},
		{route: "PUT " + points + "/{uid}", args: "cp-${w}1", etag: points + "/cp-${w}1", body: hook("1", ""), same: true, want: []string{"secret.replace secret:*", "contact_point.update contact_point:cp-${w}1"}, rows: "~contact_points:cp-${w}1 ~notify_integration_hosts:cp-${w}1 ~secrets:cp-${w}1(ciphertext)"},
		{route: "PUT " + points + "/{uid}", args: "cp-${w}1", etag: points + "/cp-${w}1", body: strings.Replace(hook("1", ""), `"uid":"hook"`, `"uid":"other"`, 1), want: []string{"secret.delete secret:*", "secret.set secret:*", "contact_point.update contact_point:cp-${w}1"}, rows: "+notify_integration_hosts:cp-${w}1 +secrets:cp-${w}1 -notify_integration_hosts:cp-${w}1 -secrets:cp-${w}1 ~contact_points:cp-${w}1(integrations)"},
		{route: "POST " + points + "/{uid}/roles/{role}", args: "cp-${w}1 default", body: `{"from":"$holder"}`, want: []string{"contact_point.update contact_point:$holder", "contact_point.update contact_point:cp-${w}1"}, rows: "~contact_points:cp-${w}1(is_default) ~contact_points:$holder(is_default) ~notify_integration_hosts:cp-${w}1 ~notify_integration_hosts:$holder ~notify_route_state:"},
		{route: "POST " + points + "/{uid}/integrations/{integration}/test", args: "cp-${w}1 other", want: []string{"contact_point.test contact_point:cp-${w}1"}, rows: "+delivery_jobs:cp-${w}1"},
		{route: "DELETE " + points + "/{uid}", args: "cp-${w}2", etag: points + "/cp-${w}2", want: []string{"secret.delete secret:*", "contact_point.delete contact_point:cp-${w}2"}, rows: "-secrets:cp-${w}2 ~contact_points:cp-${w}2(deleted_at)"},
		{route: "POST " + points, body: hook("2", ""), want: []string{"secret.set secret:*", "contact_point.uid.free contact_point:cp-${w}2", "contact_point.create contact_point:cp-${w}2"}, rows: "+contact_points:cp-${w}2 +notify_integration_hosts:cp-${w}2 +secrets:cp-${w}2 ~contact_points:cp-${w}2(integrations) ~contact_points:cp-${w}2(uid)"},
		{route: "POST " + templates, body: `{"name":"t$w","body":"{{ define \"t$w\" }}a{{ end }}"}`, want: []string{"notification_template.create notification_template:t$w"}, rows: "+notification_templates:t$w"},
		{route: "PUT " + templates + "/{name}", args: "t$w", etag: templates + "/t$w", body: `{"body":"{{ define \"t$w\" }}b{{ end }}"}`, want: []string{"notification_template.update notification_template:t$w"}, rows: "~notification_templates:t$w(body)"},
		{route: "POST " + templates, body: `{"name":"k$w","body":"{{ define \"k$w\" }}a{{ end }}"}`, want: []string{"notification_template.create notification_template:k$w"}, rows: "+notification_templates:k$w"},
		{route: "DELETE " + templates + "/{name}", args: "t$w", etag: templates + "/t$w", want: []string{"notification_template.delete notification_template:t$w"}, rows: "-notification_templates:t$w"},
		{route: "PUT " + api + "/alerting/notification-policy", etag: api + "/alerting/notification-policy", body: `{"receiver":"cp-${w}1","groupWait":"1s"}`, want: []string{"notification_policy.$first notification_policy:$org"}, rows: "+notification_policies:"},
		{route: "POST " + api + "/alerting/notification-policy/import", etag: api + "/alerting/notification-policy", file: api + "/alerting/notification-policy/export", was: "group_wait: 1s", is: "group_wait: 2s", want: []string{"notification_policy.import notification_policy:$org"}, rows: "+notification_policies:"},
		{route: "POST " + silences, body: `{"uid":"s-$w","scope":{"rules":["r-$w"]},"schedule":{"minutes":60},"reason":"work"}`, want: []string{"silence.create silence:s-$w"}, rows: "+silence_windows:s-$w +silences:s-$w"},
		{route: "PUT " + silences + "/{uid}", args: "s-$w", etag: silences + "/s-$w", body: `{"scope":{"rules":["r-$w"]},"schedule":{"minutes":90},"reason":"more work"}`, want: []string{"silence.update silence:s-$w"}, rows: "~silence_windows:s-$w ~silences:s-$w(last_end,reason,schedule)"},
		{route: "POST " + silences + "/{uid}/extend", args: "s-$w", etag: silences + "/s-$w", body: `{"minutes":30}`, want: []string{"silence.extend silence:s-$w"}, rows: "~silence_windows:s-$w ~silences:s-$w(last_end,schedule)"},
		{route: "POST " + silences + "/{uid}/end", args: "s-$w", etag: silences + "/s-$w", body: `{"which":"all"}`, want: []string{"silence.end silence:s-$w"}, rows: "~silence_windows:s-$w ~silences:s-$w(ended_at,last_end)"},
		{route: "POST " + silences, body: `{"uid":"w-$w","scope":{"rules":["r-$w"]},"schedule":{"minutes":60},"reason":"work"}`, want: []string{"silence.create silence:w-$w"}, rows: "+silence_windows:w-$w +silences:w-$w"},
		{route: "POST " + silences + "/{uid}/end", args: "w-$w", etag: silences + "/w-$w", body: `{"which":"window"}`, want: []string{"silence.end silence:w-$w"}, rows: "~silence_windows:w-$w ~silences:w-$w(ended_at,last_end)"},
		{route: "PUT " + api + "/redaction-policy", etag: api + "/redaction-policy", body: `{"schemaVersion":1,"protectedKeys":["k$w"]}`, want: []string{"redaction_policy.$first redaction_policy:$org"}, rows: "$redacted"},
		{route: "PUT " + api + "/retention/{domain}", args: "alert_history", body: `{"class":$class}`, want: []string{"retention_policy.update retention_policy:alert_history"}, rows: "+retention_policies:alert_history? ~retention_policies:alert_history(rclass)"},
		{route: "GET " + api + "/audit/export", query: "?format=jsonl&from=$now", want: []string{"audit.export organisation:$org"}, rows: ""},
	}
}

// auditRoles is the roles of contact points that only one has: given by a save, and moved.
func auditRoles() []auditStep {
	const points = api + "/alerting/contact-points"
	save := func(more string) string {
		return `{"uid":"cp-p1","name":"On call p1"` + more + `,"integrations":[{"uid":"other","kind":"webhook","settings":{"url":{"value":"$hook/x"}}}]}`
	}
	return []auditStep{
		{route: "PUT " + points + "/{uid}", args: "cp-p1", etag: points + "/cp-p1", body: save(`,"isFallback":true`), want: []string{"secret.replace secret:*", "contact_point.update contact_point:cp-p1"}, rows: "~contact_points:cp-p1(is_fallback) ~notify_integration_hosts:cp-p1 ~secrets:cp-p1(ciphertext)"},
		{route: "POST " + points + "/{uid}/roles/{role}", args: "cp-p2 fallback", body: `{"from":"cp-p1"}`, want: []string{"contact_point.update contact_point:cp-p1", "contact_point.update contact_point:cp-p2"}, rows: "~contact_points:cp-p1(is_fallback) ~contact_points:cp-p2(is_fallback) ~notify_integration_hosts:cp-p1 ~notify_integration_hosts:cp-p2"},
		{route: "PUT " + points + "/{uid}", args: "cp-p1", etag: points + "/cp-p1", body: save(`,"isHeartbeat":true`), want: []string{"secret.replace secret:*", "contact_point.update contact_point:cp-p1"}, rows: "~contact_points:cp-p1(is_heartbeat) ~notify_integration_hosts:cp-p1 ~secrets:cp-p1(ciphertext)"},
		{route: "POST " + points + "/{uid}/roles/{role}", args: "cp-t1 heartbeat", body: `{"from":"cp-p1"}`, want: []string{"contact_point.update contact_point:cp-p1", "contact_point.update contact_point:cp-t1"}, rows: "~contact_points:cp-p1(is_heartbeat) ~contact_points:cp-t1(is_heartbeat) ~notify_integration_hosts:cp-p1 ~notify_integration_hosts:cp-t1"},
	}
}

// auditLocal is what somebody does while there is no sign-in.
func auditLocal() []auditStep {
	const boards = api + "/boards"
	return []auditStep{
		{route: "POST " + api + "/folders", body: `{"uid":"f-$w","title":"Folder $w","parent":"root"}`, want: []string{"folder.create folder:f-$w"}, rows: "+folders:f-$w"},
		{route: "POST " + boards, body: `{"uid":"b-$w","spec":` + auditPane + `,"folder":"f-$w"}`, want: []string{"board.create board:b-$w 1"}, rows: "+board_versions:b-$w +boards:b-$w"},
		{route: "PUT " + boards + "/{uid}", args: "b-$w", etag: boards + "/b-$w", body: `{"spec":{"title":"Changed","panels":[],"sections":[]}}`, want: []string{"board.update board:b-$w 2"}, rows: "+board_versions:b-$w ~boards:b-$w"},
		{route: "DELETE " + boards + "/{uid}", args: "b-$w", etag: boards + "/b-$w", want: []string{"board.delete board:b-$w"}, rows: "+board_events:b-$w ~boards:b-$w(deleted_at)"},
		{route: "POST " + api + "/alerting/rules", query: "?paused=true", body: `{"uid":"r-$w","spec":` + auditRule + `}`, want: []string{"alert_rule.create alert_rule:r-$w"}, rows: "+alert_rule_versions:r-$w +alert_rules:r-$w +rule_pause_spans:r-$w"},
	}
}

// auditAlerts is what is done to an alert that fires and its incident.
func auditAlerts() []auditStep {
	const alert, incident = api + "/alerting/rules/{uid}/instances/{instance}/", api + "/alerting/incidents/{id}/"
	return []auditStep{
		{route: "POST " + alert + "ack", args: "fire-$w $instance", want: []string{"alert.ack alert_instance:fire-$w/$instance"}, rows: "+alert_ack_log:fire-$w +alert_ack_seq:? ~alert_ack_seq:? +alert_events:fire-$w +alert_transitions:fire-$w ~alert_instances:fire-$w(acked_at)"},
		{route: "POST " + alert + "unack", args: "fire-$w $instance", want: []string{"alert.unack alert_instance:fire-$w/$instance"}, rows: "+alert_ack_log:fire-$w +alert_events:fire-$w +alert_transitions:fire-$w +alert_ack_seq:? ~alert_ack_seq:? ~alert_instances:fire-$w(acked_at)"},
		{route: "POST " + incident + "ack", args: "$incident", want: []string{"incident.ack incident:$incident"}, rows: "~incidents:$incident(acked_at,acked_by)"},
		{route: "POST " + incident + "unack", args: "$incident", want: []string{"incident.unack incident:$incident"}, rows: "~incidents:$incident(acked_at,acked_by,unacked_at)"},
		{route: "POST " + incident + "resolve", args: "$incident", want: []string{"incident.resolve incident:$incident"}, rows: "~alert_instances:fire-$w ~incident_alerts:fire-$w ~incidents:$incident(resolved_at,resolved_by,status)"},
	}
}

// auditPeople is what no token may: users, accounts, tokens and passwords.
func auditPeople() []auditStep {
	const users, accounts, own = api + "/users", api + "/service-accounts", `"password":"` + benPass + `"`
	return []auditStep{
		{route: "POST " + users, body: `{"email":"$mail","name":"Kim","role":"editor",` + own + `}`, save: map[string]string{"user": "user.id", "temporary": "temporaryPassword"}, want: []string{"user.create user:$user"}, rows: "+user_passwords:$user +users:$user"},
		{route: "PATCH " + users + "/{id}", args: "$user", etag: users + "#$user", body: `{"name":"Kim Lee"}`, want: []string{"user.update user:$user"}, rows: "~users:$user(display_name)"},
		{route: "PATCH " + users + "/{id}", args: "$user", etag: users + "#$user", body: `{"role":"responder",` + own + `}`, want: []string{"user.update user:$user"}, rows: "~users:$user(role)"},
		{route: "PATCH " + users + "/{id}", args: "$user", etag: users + "#$user", body: `{"role":"editor",` + own + `}`, want: []string{"user.update user:$user"}, rows: "~users:$user(role)"},
		{route: "POST " + users + "/{id}/password", args: "$user", etag: users + "#$user", body: "{" + own + "}", save: map[string]string{"temporary": "temporaryPassword"}, want: []string{"user.password_reset user:$user"}, rows: "~user_passwords:$user(hash,temporary_until) ~users:$user"},
		{route: "POST " + accounts, body: `{"name":"robot $mail","role":"viewer"}`, save: map[string]string{"account": "id"}, want: []string{"service_account.create service_account:$account"}, rows: "+service_accounts:$account"},
		{route: "PATCH " + accounts + "/{id}", args: "$account", etag: accounts + "/$account", body: `{"name":"other $mail"}`, want: []string{"service_account.update service_account:$account"}, rows: "~service_accounts:$account(name)"},
		{route: "POST " + accounts + "/{id}/tokens", args: "$account", body: `{"name":"x","role":"viewer",` + own + `}`, save: map[string]string{"token": "token.id"}, want: []string{"token.create token:$token"}, rows: "+api_tokens:$token"},
		{route: "DELETE " + api + "/tokens/{id}", args: "$token", want: []string{"token.revoke token:$token"}, rows: "~api_tokens:$token(revoked_at)"},
		{route: "POST " + api + "/me/tokens", body: `{"name":"x","role":"viewer",` + own + `}`, save: map[string]string{"token": "token.id"}, want: []string{"token.create token:$token"}, rows: "+api_tokens:$token"},
		{route: "DELETE " + api + "/me/tokens/{id}", args: "$token", want: []string{"token.revoke token:$token"}, rows: "~api_tokens:$token(revoked_at)"},
	}
}

// auditPersonal is what a person does in their Personal area, recorded as what is done in Shared (ADR-0106).
func auditPersonal() []auditStep {
	const boards, folders, saved = api + "/boards", api + "/folders", api + "/saved-queries"
	return []auditStep{
		{route: "POST " + folders, body: `{"uid":"pf-$w","title":"Mine","parent":"personal"}`, want: []string{"folder.create folder:pf-$w"}, rows: "+folders:pf-$w +folders:*"},
		{route: "PATCH " + folders + "/{uid}", args: "pf-$w", etag: folders + "/pf-$w", body: `{"title":"Mine too"}`, want: []string{"folder.rename folder:pf-$w"}, rows: "~folders:pf-$w(title)"},
		{route: "POST " + boards, body: `{"uid":"pb-$w","spec":` + auditPane + `,"folder":"personal"}`, want: []string{"board.create board:pb-$w 1"}, rows: "+board_versions:pb-$w +boards:pb-$w"},
		{route: "PUT " + boards + "/{uid}", args: "pb-$w", etag: boards + "/pb-$w", body: `{"spec":{"title":"Changed","panels":[],"sections":[]}}`, want: []string{"board.update board:pb-$w 2"}, rows: "+board_versions:pb-$w ~boards:pb-$w"},
		{route: "POST " + boards + "/{uid}/versions/{n}/restore", args: "pb-$w 1", etag: boards + "/pb-$w", body: `{}`, want: []string{"board.restore board:pb-$w 3"}, rows: "+board_versions:pb-$w ~boards:pb-$w"},
		{route: "PUT " + boards + "/{uid}/folder", args: "pb-$w", body: `{"folder":"pf-$w"}`, want: []string{"board.move board:pb-$w"}, rows: "+board_events:pb-$w ~boards:pb-$w(folder_id)"},
		{route: "DELETE " + boards + "/{uid}", args: "pb-$w", etag: boards + "/pb-$w", want: []string{"board.delete board:pb-$w"}, rows: "+board_events:pb-$w ~boards:pb-$w(deleted_at)"},
		{route: "POST " + api + "/deleted-boards/{uid}/restore", args: "pb-$w", body: `{}`, want: []string{"board.undelete board:pb-$w"}, rows: "+board_events:pb-$w ~boards:pb-$w(deleted_at)"},
		{route: "DELETE " + folders + "/{uid}", args: "pf-$w", etag: folders + "/pf-$w", want: []string{"folder.delete folder:pf-$w"}, rows: "+board_events:pb-$w ~boards:pb-$w(folder_id) ~folders:pf-$w(deleted_at)"},
		{route: "POST " + saved, body: `{"uid":"pq-$w","title":"Mine","area":"personal","spec":` + auditSave + `}`, want: []string{"saved_query.create saved_query:pq-$w"}, rows: "+saved_queries:pq-$w"},
		{route: "PATCH " + saved + "/{uid}", args: "pq-$w", etag: saved + "/pq-$w", body: `{"title":"Mine too"}`, want: []string{"saved_query.update saved_query:pq-$w"}, rows: "~saved_queries:pq-$w(title)"},
		{route: "DELETE " + saved + "/{uid}", args: "pq-$w", etag: saved + "/pq-$w", want: []string{"saved_query.delete saved_query:pq-$w"}, rows: "-saved_queries:pq-$w"},
		// To Shared and back.
		{route: "POST " + folders, body: `{"uid":"sf-$w","title":"Moves","parent":"personal"}`, want: []string{"folder.create folder:sf-$w"}, rows: "+folders:sf-$w"},
		{route: "POST " + boards, body: `{"uid":"sb-$w","spec":` + auditPane + `,"folder":"personal"}`, want: []string{"board.create board:sb-$w 1"}, rows: "+board_versions:sb-$w +boards:sb-$w"},
		{route: "PUT " + boards + "/{uid}/folder", args: "sb-$w", body: `{"folder":"root","shares":1}`, want: []string{"board.move board:sb-$w"}, rows: "+board_events:sb-$w ~boards:sb-$w(folder_id)"},
		{route: "PUT " + boards + "/{uid}/folder", args: "sb-$w", body: `{"folder":"personal","confirm":true}`, want: []string{"board.move board:sb-$w"}, rows: "+board_events:sb-$w ~boards:sb-$w(folder_id)"},
		{route: "PATCH " + folders + "/{uid}", args: "sf-$w", etag: folders + "/sf-$w", body: `{"parent":"root","shares":0}`, want: []string{"folder.move folder:sf-$w"}, rows: "~folders:sf-$w(owner_id,parent_id)"},
		{route: "PATCH " + folders + "/{uid}", args: "sf-$w", etag: folders + "/sf-$w", body: `{"parent":"personal","confirm":true}`, want: []string{"folder.move folder:sf-$w"}, rows: "~folders:sf-$w(owner_id,parent_id)"},
		{route: "POST " + saved, body: `{"uid":"sq-$w","title":"Moves","area":"personal","spec":` + auditSave + `}`, want: []string{"saved_query.create saved_query:sq-$w"}, rows: "+saved_queries:sq-$w"},
		{route: "PATCH " + saved + "/{uid}", args: "sq-$w", etag: saved + "/sq-$w", body: `{"area":"shared"}`, want: []string{"saved_query.update saved_query:sq-$w"}, rows: "~saved_queries:sq-$w(owner_id)"},
		{route: "PATCH " + saved + "/{uid}", args: "sq-$w", etag: saved + "/sq-$w", body: `{"area":"personal"}`, want: []string{"saved_query.update saved_query:sq-$w"}, rows: "~saved_queries:sq-$w(owner_id)"},
		{route: "POST " + boards, body: `{"uid":"left-$w","spec":` + auditPane + `,"folder":"personal"}`, save: map[string]string{"home": "SELECT id::text FROM folders WHERE owner_id = '$user' AND managed_by = 'system'"}, want: []string{"board.create board:left-$w 1"}, rows: "+board_versions:left-$w +boards:left-$w"},
	}
}

// itest:audit-every-change (ENT-017, T11-017): every route of auditRoutes that changes something does it over HTTP, as a person and with a token, and leaves exactly its entries: who, with which token, from where, by which request, about what.
// Nothing is changed without one, whatever a transaction touches; and what is refused or fails, also because no entry can be written, leaves neither.
func TestAuditEveryChange(t *testing.T) {
	c := storetest.Clusters(t)[0]
	db := storetest.NewDB(t, c) // one version of PostgreSQL will do, as for the guide
	hook := notifytest.NewReceiver(t)
	kek, _ := kekFile(t, t.TempDir(), "kek")
	fake := httptest.NewServer(auditFake())
	defer fake.Close()
	lines := filepath.Join(t.TempDir(), "audit.log")
	seed := "log:\n  audit: " + lines + "\ndatasource:\n  url: " + fake.URL + "\nserver:\n  trusted_proxies: [127.0.0.1/32]\nkek:\n  provider: file\n  key_ref: file:" + kek + "\n"
	cfg, env := dbConfig(t, db, seed)
	if r := migrateCLI(t, cfg, env); r.code != 0 {
		t.Fatalf("migrate: %d %s", r.code, r.stderr)
	}
	if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_events"); n != 0 {
		t.Errorf("the first migrate left %d entries; the docs say that it leaves none", n)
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
	e := &auditEnv{t: t, db: db, cfg: cfg, env: env, vars: map[string]string{"hook": hook.URL, "title": "Board", "now": fmt.Sprint(time.Now().UnixMilli()), "hour": fmt.Sprint(time.Now().UnixMilli() - 3_600_000), "quarter": fmt.Sprint(time.Now().UnixMilli() - 900_000), "hash": strings.Repeat("0a", 32)}, left: map[string]map[string]bool{}, all: map[string]bool{}, seen: map[string]string{}, did: map[string]bool{}, errorf: t.Errorf}
	e.columns()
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
	e.vars["org"], e.vars["w"] = org, "l"
	for _, x := range auditLocal() {
		e.who = auditCaller{name: "anybody without sign-in", kind: "local", id: core.LocalPrincipalID.String(), address: "192.0.2.50"}
		e.run(x, e.who)
	}
	if r := cli(t, cfg, env, nil, "", "sign-in", "on", "--yes"); r.code != 0 {
		t.Fatalf("sign-in on: %d %s %s", r.code, r.stdout, r.stderr)
	}
	waitUntil(t, 5*time.Second, "sign-in", func() bool { code, _, _ := do(t, e.s, "GET", api+"/version", nil); return code == 401 })
	id := func(sql string) string { return storetest.QueryString(t, db.SuperURL, sql) }
	person := auditCaller{name: "a person", kind: "user", id: id("SELECT id::text FROM users WHERE email = 'admin@example.org'"), address: "192.0.2.10", hdr: []string{"Cookie", signInAt(t, e.s.addr, "admin@example.org")}}
	e.vars["admin"] = person.id
	viewer := auditCaller{name: "a viewer", address: "192.0.2.30", hdr: []string{"Cookie", signInAt(t, e.s.addr, "viewer@example.org")}}
	account := id("SELECT id::text FROM service_accounts")
	token := auditCaller{name: "a token", kind: "service_account", id: account, token: id("SELECT id::text FROM api_tokens"), address: "192.0.2.20", hdr: []string{"Authorization", "Bearer " + secret, "X-Pulsus-User", account}}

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
		e.run(auditStep{route: "POST " + api + "/alerting/rules", body: `{"uid":"fire-$w","spec":` + strings.NewReplacer("Rule", "Firing", "1m", "30s").Replace(auditRule) + `}`, want: []string{"alert_rule.create alert_rule:fire-$w"}, rows: "+alert_rule_versions:fire-$w +alert_rules:fire-$w"}, viewer)
	}
	as("p")
	e.vars["first"], e.vars["class"], e.vars["default"], e.vars["holder"], e.vars["redacted"] = "create", "6", `,"isDefault":true`, "cp-p2", "+redaction_policies:"
	all(person, auditSteps())
	// How long the log itself is kept, which no token may change: longer, and back, which has to be confirmed.
	all(person, []auditStep{{route: "PUT " + api + "/retention/{domain}", args: "audit", body: `{"class":25}`, want: []string{"retention_policy.update retention_policy:audit"}, rows: "+retention_policies:audit ~retention_policies:audit(rclass)"}})
	_, _, ask := do(t, e.s, "PUT", api+"/retention/audit", []byte(`{"class":13}`), person.hdr...)
	if m := regexp.MustCompile(`"confirm":"([^"]+)"`).FindSubmatch(ask); m != nil {
		e.vars["confirm"] = string(m[1])
	}
	all(person, []auditStep{{route: "PUT " + api + "/retention/{domain}", args: "audit", body: `{"class":13,"confirm":"$confirm"}`, want: []string{"retention_policy.update retention_policy:audit"}, rows: "~retention_policies:audit(rclass)"}})
	as("t")
	e.vars["first"], e.vars["class"], e.vars["default"], e.vars["holder"], e.vars["redacted"] = "update", "25", "", "cp-p1", "~redaction_policies:(doc,version)"
	all(token, auditSteps())
	all(person, auditRoles())

	_, _, found := do(t, e.s, "POST", api+"/query/traceql/range?tenant=default", []byte(e.fill(`{"query":"{ nestedSetParent < 0 }","from":$hour,"to":$now,"width_px":60,"limit":1}`)), person.hdr...)
	if m := regexp.MustCompile(`"trace_id":"(\w+)"`).FindSubmatch(found); m != nil {
		e.vars["trace"] = string(m[1])
	}
	// Two people who leave, each with a board of their own.
	for _, w := range []string{"1", "2"} { // one's boards are shared, the other's deleted
		as(w)
		e.vars["mail"] = "kim" + w + "@example.org"
		all(person, auditPeople())
		leaver := auditCaller{name: "a new person", kind: "user", id: e.vars["user"], address: "192.0.2.4" + w}
		all(leaver, []auditStep{{route: "POST /auth/password", body: `{"email":"$mail","password":"$temporary","new_password":"` + adaPass + ` new"}`, want: []string{"user.password_change user:$user", "session.open user:$user"}, rows: "+known_devices:$user +sessions:$user ~user_passwords:$user(hash,temporary_until) ~users:$user"}})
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
		all(leaver, []auditStep{{route: "POST /auth/password/change", body: `{"current":"` + adaPass + ` new","new":"` + adaPass + ` newer"}`, want: []string{"user.password_change user:$user"}, rows: "+known_devices:$user +sessions:$user -sessions:$user -sessions:$user ~user_passwords:$user(hash) ~users:$user"}})
		signIn(adaPass + " newer")
		all(leaver, []auditStep{{route: "POST /auth/logout", body: `{"everywhere":true}`, want: []string{"session.close user:$user"}, rows: "-sessions:$user -sessions:$user"}})
		all(person, []auditStep{
			{route: "PATCH " + api + "/users/{id}", args: "$user", etag: api + "/users#$user", body: `{"active":false}`, want: []string{"user.update user:$user"}, rows: "-known_devices:$user -known_devices:$user -known_devices:$user -known_devices:$user ~users:$user(active)"},
			map[string]auditStep{
				"1": {route: "POST " + api + "/users/{id}/boards/share", args: "$user", etag: api + "/users#$user", want: []string{"user.boards_share user:$user"},
					rows: "+board_events:left-$w +board_events:pb-$w +board_events:sb-$w ~boards:left-$w ~boards:pb-$w ~folders:pf-$w(owner_id) ~folders:sf-$w(owner_id) ~folders:$home(owner_id,parent_id,title) ~users:$user"},
				"2": {route: "DELETE " + api + "/users/{id}/boards", args: "$user", etag: api + "/users#$user", want: []string{"user.boards_delete user:$user"}, rows: "~boards:left-$w(deleted_at) ~boards:pb-$w(deleted_at) ~boards:sb-$w(deleted_at) ~folders:sf-$w(deleted_at) ~users:$user"},
			}[w],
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
	e.cli(auditCLI{e.cfg, "audit check", "", nil, ""}) // before what comes next breaks the log
	e.copied(lines)
	e.watched(viewer)
	e.commands(kek)
	// The server's own work: what was kept of the alert history under the earlier class goes, and refused attempts are summed up when it stops.
	app, err := store.Open(itestCtx(t), db.AppURL, 4)
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	e.command("the daily purge", func() []string { return []string{"retention_policy.converge retention_policy:alert_history"} }, "~retention_policies:alert_history", func() error {
		r, err := retention.New(app, nil, nil).Converge(store.WithSystem(itestCtx(t)))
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
	if silent, _ := e.changed(begin); len(silent) > 0 {
		t.Errorf("changed without an entry, by whatever: %q", silent)
	}
	for c := range auditCommands {
		if !e.did[c] && c != "serve" {
			t.Errorf("the command %s wasn't run", c)
		}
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
