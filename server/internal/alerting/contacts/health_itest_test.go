//go:build itest

package contacts_test

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestContactPointHealthReason (#615): GET answers the health over the last hour with the
// refusal reason of the newest finished row, and that GET body is still a valid PUT body that
// changes nothing.
func TestContactPointHealthReason(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/pager")}))
			g := e.do(t, http.MethodGet, cpRoute+"/pager", "")
			if h, _ := g.body["health"].(map[string]any); g.status != http.StatusOK || h == nil || h["reason"] != nil || h["windowSeconds"] != float64(3600) ||
				h["state"] != "unknown" {
				t.Fatalf("GET before any delivery: %d %s, want health without a reason", g.status, g.raw)
			}
			id := storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = 'pager'")
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path,
				contact_point_id, attempt, status, reason, error_class, fencing)
				VALUES ($1, 13, now() - interval '2 minutes', $2, '\x00', 'default', '{default}', $3::uuid, 1, 'failed', 'denied_cidr', 'internal', 1)`,
				uuid.UUID(e.org), uuid.New(), id)
			g = e.do(t, http.MethodGet, cpRoute+"/pager", "")
			h, _ := g.body["health"].(map[string]any)
			if h["reason"] != "denied_cidr" || h["reasonAt"] == nil || h["failed"] != float64(1) || h["state"] != "failing" {
				t.Fatalf("GET after a refusal: %s, want health reason denied_cidr", g.raw)
			}
			p := e.do(t, http.MethodPut, cpRoute+"/pager", string(g.raw), "If-Match", `"1"`)
			if p.status != http.StatusOK || p.body["changed"] != false {
				t.Fatalf("PUT of the GET body: %d %s, want 200 unchanged", p.status, p.raw)
			}
		})
	}
}

// finished is n notifications of integration uid that ended ago ago.
type finished struct {
	n          int
	uid, kind  string
	status     string // delivered, failed or expired
	last, prev string // last_error at the end, and before it
	class      string // the last attempt's, with code; "" writes no attempt row
	code       int64
	ago        time.Duration
	test       bool // a test send
}

// finish ends notifications of contact point cp of org as the worker's statements leave them, so the
// outcome trigger counts them.
func (e *env) finish(t *testing.T, org core.OrgID, cp string, f finished) {
	t.Helper()
	id := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE org_id = $1 AND uid = $2", uuid.UUID(org), cp))
	jobs := make([]store.NewDeliveryJob, 0, max(f.n, 1))
	for range max(f.n, 1) {
		kind := "notification"
		if f.test {
			kind = "test"
		}
		j := store.NewDeliveryJob{ID: uuid.New(), ContactPointID: id, IntegrationUID: f.uid, IntegrationKind: f.kind, Kind: kind, MaxAttempts: 6,
			TimeoutMs: 10000, Lifetime: 24 * time.Hour, Fencing: 1, Payload: []byte(`{"v":1}`)}
		copy(j.IdemKey[:], j.ID[:])
		jobs = append(jobs, j)
	}
	if err := e.db.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		_, err := tx.EnqueueDeliveryJobs(ctx, jobs)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	attempt := 0
	if f.class != "" || f.status == "delivered" {
		attempt = 1
	}
	for _, j := range jobs {
		if f.class != "" {
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id,
				attempt, status, error_class, error, response_code, job_id, fencing)
				VALUES ($1, 13, now(), gen_random_uuid(), '\x00', 'default', '{}', $2, 1, 'failed', $3, $4, nullif($5::bigint, 0), $6, 1)`,
				uuid.UUID(org), id, f.class, f.last, f.code, j.ID)
		}
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET attempt = $2, last_error = nullif($3, '') WHERE id = $1", j.ID, attempt, f.prev)
		storetest.Exec(t, e.tdb.SuperURL, `UPDATE delivery_jobs SET status = $2, last_error = nullif($3, ''), done_at = now() - make_interval(secs => $4) WHERE id = $1`,
			j.ID, f.status, f.last, f.ago.Seconds())
	}
}

// weekJSON is health.week of a GET.
type weekJSON struct {
	Since        *int64
	Sent, Failed int64
	LastFailure  *failureJSON
	Integrations []struct {
		UID          string
		Sent, Failed int64
		LastFailed   bool
		LastFailure  *failureJSON
	}
}

type failureJSON struct {
	At                               int64
	Integration, Kind, Class, Reason string
	Status                           *int64
}

func weekOf(t *testing.T, r resp) weekJSON {
	t.Helper()
	var b struct {
		Health struct{ Week *weekJSON }
	}
	if err := json.Unmarshal(r.raw, &b); err != nil || r.status != http.StatusOK {
		t.Fatalf("GET: %d %v %s", r.status, err, r.raw)
	}
	if b.Health.Week == nil {
		t.Errorf("GET without a week: %s", r.raw)
		return weekJSON{}
	}
	return *b.Health.Week
}

// marks are the integrations GET marks and the ones the list does, for contact point uid.
func (e *env) marks(t *testing.T, uid string) (get, list string) {
	t.Helper()
	var g []string
	for _, i := range weekOf(t, e.do(t, http.MethodGet, cpRoute+"/"+uid, "")).Integrations {
		if i.LastFailed {
			g = append(g, i.UID)
		}
	}
	var l struct {
		Items []struct {
			UID        string
			LastFailed []string
		}
	}
	r := e.do(t, http.MethodGet, cpRoute, "")
	if err := json.Unmarshal(r.raw, &l); err != nil {
		t.Fatal(err)
	}
	for _, i := range l.Items {
		if i.UID == uid {
			list = strings.Join(i.LastFailed, ",")
		}
	}
	return strings.Join(g, ","), list
}

const http429 = "send failed: HTTP 429"

func slackHook(uid string) map[string]any {
	return map[string]any{"uid": uid, "kind": "slack", "settings": map[string]any{"url": value("https://hook.example.test/services/" + uid)}}
}

// TestContactPointWeek (#765, ALR-060): GET counts the finished notifications of the last 7 days and
// shows the latest failure after a later delivery; an older hour is left out; since is there only
// while the counts are younger than 7 days; the GET body is a PUT body that changes nothing.
func TestContactPointWeek(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, cp{UID: "ops", Name: "Ops", Integrations: []map[string]any{slackHook("s1")}})
			// The counts begin in the transaction that creates the contact point. floor, as the API cuts the milliseconds: a cast alone
			// rounds them, up to the next second in the last half millisecond of one (#839).
			created := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT floor(extract(epoch FROM created_at) * 1000)::bigint FROM contact_points")
			if w := weekOf(t, e.do(t, http.MethodGet, cpRoute+"/ops", "")); w.Since == nil || *w.Since != created || w.Sent != 0 || w.Failed != 0 ||
				w.LastFailure != nil || len(w.Integrations) != 1 || w.Integrations[0].UID != "s1" {
				t.Errorf("a new contact point's week %+v, want 0 and 0 since its creation at %d", w, created)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET counts_since = now() - interval '8 days'")
			e.finish(t, e.org, "ops", finished{n: 211, uid: "s1", kind: "slack", status: "delivered", ago: 3 * time.Hour})
			e.finish(t, e.org, "ops", finished{uid: "s1", kind: "slack", status: "failed", last: http429, class: "http_status", code: 429, ago: 2 * time.Hour})
			e.finish(t, e.org, "ops", finished{uid: "s1", kind: "slack", status: "delivered", ago: 90 * time.Minute})
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_hour_counts (org_id, contact_point_id, hour, integration_uid, sent, failed)
				SELECT org_id, id, now() - interval '7 days 1 hour', 's1', 50, 50 FROM contact_points`)
			g := e.do(t, http.MethodGet, cpRoute+"/ops", "")
			w := weekOf(t, g)
			f := w.LastFailure
			if w.Since != nil || w.Sent != 212 || w.Failed != 1 || f == nil || f.Kind != "slack" || f.Class != "http_status" || f.Status == nil || *f.Status != 429 ||
				f.Integration != "s1" || f.Reason != "" || time.Since(time.UnixMilli(f.At)) < 119*time.Minute {
				t.Errorf("week %+v failure %+v, want 212 sent, 1 failed, the 429 two hours ago", w, f)
			}
			if len(w.Integrations) != 1 || w.Integrations[0].Sent != 212 || w.Integrations[0].Failed != 1 || w.Integrations[0].LastFailed || w.Integrations[0].LastFailure == nil {
				t.Errorf("integrations %+v, want s1 with the same numbers and no mark", w.Integrations)
			}
			p := e.do(t, http.MethodPut, cpRoute+"/ops", string(g.raw), "If-Match", `"1"`)
			if p.status != http.StatusOK || p.body["changed"] != false {
				t.Errorf("PUT of the GET body: %d %s, want 200 unchanged", p.status, p.raw)
			}
			// A replaced integration counts in the total only.
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,uid}', '\"s2\"')")
			if w := weekOf(t, e.do(t, http.MethodGet, cpRoute+"/ops", "")); w.Sent != 212 || w.LastFailure == nil || len(w.Integrations) != 1 ||
				w.Integrations[0].Sent != 0 || w.Integrations[0].LastFailure != nil {
				t.Errorf("after a replacement %+v, want the total kept and nothing for s2", w)
			}
		})
	}
}

// TestContactPointLastFailed (#765 §4.2): the mark follows the last message to finish, not an edit
// or a test, for enabled integrations and within 7 days; GET and the list agree.
func TestContactPointLastFailed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			mail := map[string]any{"uid": "m1", "kind": "email", "settings": map[string]any{"host": "mail.example.test", "port": 465, "security": "tls",
				"from": "alerts@example.test", "to": []any{"ops@example.test"}}}
			make2 := func(uid string) {
				e.create(t, cp{UID: uid, Name: uid, Integrations: []map[string]any{slackHook("s1"), mail}})
			}
			want := func(step, uid, marked string) {
				t.Helper()
				if g, l := e.marks(t, uid); g != marked || l != marked {
					t.Errorf("%s: GET marks %q, the list %q, want %q", step, g, l, marked)
				}
			}
			bad := finished{uid: "s1", kind: "slack", status: "failed", last: "send failed: HTTP 400", class: "http_status", code: 400}
			good := finished{uid: "s1", kind: "slack", status: "delivered"}

			make2("a")
			e.finish(t, e.org, "a", finished{uid: "s1", kind: "slack", status: "expired", last: "not sent within delivery lifetime", prev: "secret store unavailable"})
			want("(a) never sent", "a", "s1")
			if f := weekOf(t, e.do(t, http.MethodGet, cpRoute+"/a", "")).LastFailure; f == nil || f.Class != "not_sent" || f.Reason != "secrets_unavailable" {
				t.Errorf("(a) latest failure %+v, want not_sent, secrets_unavailable", f)
			}

			make2("b")
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,disabled}', 'true') WHERE uid = 'b'")
			e.finish(t, e.org, "b", finished{uid: "s1", kind: "slack", status: "failed", last: "integration disabled"})
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,disabled}', 'false') WHERE uid = 'b'")
			want("(b) ended by an edit", "b", "")
			if w := weekOf(t, e.do(t, http.MethodGet, cpRoute+"/b", "")); w.Failed != 1 || w.LastFailure == nil || w.LastFailure.Reason != "integration_disabled" {
				t.Errorf("(b) week %+v, want the failure counted with its reason", w)
			}

			make2("c")
			e.finish(t, e.org, "c", bad)
			want("(c) a 400", "c", "s1")
			tested := good
			tested.test = true
			e.finish(t, e.org, "c", tested)
			want("(c) then a passed test", "c", "s1")
			e.finish(t, e.org, "c", good)
			want("(c) then a delivery", "c", "")

			make2("d")
			e.finish(t, e.org, "d", bad)
			e.finish(t, e.org, "d", finished{uid: "m1", kind: "email", status: "delivered"})
			want("(d) Slack failed, email delivered", "d", "s1")
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,disabled}', 'true') WHERE uid = 'd'")
			want("(d) then Slack disabled", "d", "")

			make2("e")
			old := bad
			old.ago = 8 * 24 * time.Hour
			e.finish(t, e.org, "e", old)
			want("(e) 8 days ago", "e", "")
			if w := weekOf(t, e.do(t, http.MethodGet, cpRoute+"/e", "")); w.Failed != 0 || w.LastFailure != nil {
				t.Errorf("(e) 8 days ago: week %+v, want nothing", w)
			}
			old.ago = 7*24*time.Hour - 30*time.Minute
			e.finish(t, e.org, "e", old)
			w := weekOf(t, e.do(t, http.MethodGet, cpRoute+"/e", ""))
			g, l := e.marks(t, "e")
			if in := w.Failed == 1; w.Failed > 1 || in != (w.LastFailure != nil) || in != (g == "s1") || g != l {
				t.Errorf("(e) 6 d 23 h 30 min ago: %d failed, failure %v, marks %q and %q; want them to agree", w.Failed, w.LastFailure, g, l)
			}

			// (f) The uid of a failed Slack integration given to an email one is not its failure (review
			// r1 #3).
			make2("f")
			e.finish(t, e.org, "f", bad)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET integrations = jsonb_set(jsonb_set(integrations, '{0,uid}', '\"m0\"'), '{1,uid}', '\"s1\"') WHERE uid = 'f'")
			want("(f) another kind under the uid", "f", "")
			if w := weekOf(t, e.do(t, http.MethodGet, cpRoute+"/f", "")); w.LastFailure == nil || len(w.Integrations) != 2 || w.Integrations[1].LastFailure != nil {
				t.Errorf("(f) week %+v, want the failure in the total only", w)
			}

			// The same uid in another organisation reads its own.
			other := core.OrgID(uuid.New())
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'other', 'Other')", uuid.UUID(other))
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at)
				SELECT $1, gen_random_uuid(), uid, name, integrations, delivery, 1, now(), now() FROM contact_points WHERE uid = 'a'`, uuid.UUID(other))
			srv := httptestServer(t, e, other)
			if w := weekOf(t, e.call(t, srv, http.MethodGet, cpRoute+"/a", "")); w.Sent != 0 || w.Failed != 0 || w.LastFailure != nil || len(w.Integrations) != 2 || w.Integrations[0].LastFailed {
				t.Errorf("the other organisation reads %+v, want nothing", w)
			}
			if r := e.call(t, srv, http.MethodGet, cpRoute, ""); !strings.Contains(string(r.raw), `"lastFailed":[]`) {
				t.Errorf("the other organisation's list %s, want no mark", r.raw)
			}
		})
	}
}

// TestContactPointWeekLeaksNothing (#765, ALR-062, #767): neither the URL's secret, the address it
// resolves to, the rule that refused it nor the receiver's body reaches GET, the list or the two
// tables behind them.
func TestContactPointWeekLeaksNothing(t *testing.T) {
	const path = "path-SENTINEL-0765"
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			rc := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte("SECRET-BODY"))
			})
			send := func(uid string) {
				t.Helper()
				id := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = $1", uid))
				job, _ := notifytest.Enqueue(t, e.db, e.org, id, notifytest.Job{Notification: notifytest.Fixture(1)})
				waitFor(t, 30*time.Second, "the notification to finish", func() bool {
					return e.count(t, "SELECT count(*) FROM delivery_jobs WHERE id = $1 AND done_at IS NOT NULL", job) == 1
				})
			}
			point := func(uid, url string) {
				e.create(t, cp{UID: uid, Name: uid, Integrations: []map[string]any{hook("hook", map[string]any{"url": value(url)})}})
			}
			point("cluster", "https://cluster.example.test/"+path)
			w := e.refusing(t, egress.Policy{Mode: egress.ModeOpen})
			send("cluster")
			w.stop()
			cluster := e.do(t, http.MethodGet, cpRoute+"/cluster", "")
			if f := weekOf(t, cluster).LastFailure; f == nil || f.Class != "internal" || f.Reason != "egress_address" {
				t.Errorf("a cluster address: %+v, want internal, egress_address", f)
			}
			point("answers", rc.URL+"/"+path)
			w = e.worker(t)
			send("answers")
			w.stop()
			answers := e.do(t, http.MethodGet, cpRoute+"/answers", "")
			f := weekOf(t, answers).LastFailure
			if f == nil {
				t.Fatalf("no failure after a refused answer: %s", answers.raw)
			}
			hay := [][]byte{cluster.raw, answers.raw, e.do(t, http.MethodGet, cpRoute, "").raw}
			for _, table := range []string{"pipeline_integration_health", "notification_hour_counts"} {
				for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT row_to_json(x)::text FROM "+table+" x") {
					hay = append(hay, []byte(r[0]))
				}
			}
			for _, hidden := range []string{path, "SECRET-BODY", hiddenCluster, "cluster.example.test"} {
				secretstest.AssertAbsent(t, []byte(hidden), hay...)
			}
			for _, h := range hay[:3] {
				if strings.Contains(string(h), "cluster_cidr") {
					t.Errorf("answer %s names the cluster rule", h)
				}
			}
		})
	}
}

// TestContactPointWeekPlan (#765 §3.2): at 100 contact points of 3 integrations with 8 days of hours
// in two organisations, the week of one contact point reads the primary key's index, at most 3 × 168 rows.
func TestContactPointWeekPlan(t *testing.T) {
	src, err := os.ReadFile("../../../queries/contactpoints.sql")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?s)-- name: ContactPointWeek :many\n(.*?);`).FindSubmatch(src)
	if m == nil {
		t.Fatal("no query ContactPointWeek")
	}
	rows := regexp.MustCompile(`Index (?:Only )?Scan (?:using|on) notification_hour_counts_pkey.*actual time=[0-9.]+ rows=([0-9]+)`)
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_hour_counts (org_id, contact_point_id, hour, integration_uid, sent)
				SELECT o, md5(o::text || p)::uuid, date_trunc('hour', now(), 'UTC') - make_interval(hours => h), 'i' || i, 1
				FROM unnest(ARRAY[$1, gen_random_uuid()]) o, generate_series(1, 100) p, generate_series(0, 191) h, generate_series(1, 3) i`, uuid.UUID(e.org))
			storetest.Exec(t, e.tdb.SuperURL, "ANALYZE notification_hour_counts")
			cp := storetest.QueryString(t, e.tdb.SuperURL, "SELECT md5($1::text || '7')::uuid::text", e.org.String())
			sql := strings.NewReplacer("$1", "'"+e.org.String()+"'::uuid", "$2", "'"+cp+"'::uuid").Replace(string(m[1]))
			b := storetest.OpenBoundTx(t, e.tdb.AppURL, e.org, "")
			defer b.Rollback()
			plan := strings.Join(b.Query("EXPLAIN (ANALYZE) "+sql), "\n")
			got := rows.FindStringSubmatch(plan)
			if got == nil || strings.Contains(plan, "Seq Scan") {
				t.Fatalf("no index scan of the primary key:\n%s", plan)
			}
			if n, _ := strconv.Atoi(got[1]); n < 501 || n > 504 {
				t.Errorf("%d rows read, want at most 504:\n%s", n, plan)
			}
		})
	}
}
