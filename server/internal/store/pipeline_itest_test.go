//go:build itest

package store

import (
	"context"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestIntegrationHealthTrigger (ALR-069, T16-017, plan #577 §3.1): the outcome trigger on
// delivery_jobs, run as the app role, counts consecutive failures (a failed job at any attempt
// count, an expired one only after a send) and logs each outcome once; pruning the jobs loses
// neither; an unsent expiry records nothing; a delivery resets the run.
func TestIntegrationHealthTrigger(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-h")
			cp := seedContactPoint(t, d, org, "cp-h")
			n := 0
			// finish enqueues one job and ends it with status after attempt sends, as the app role.
			finish := func(status string, attempt int) uuid.UUID {
				t.Helper()
				n++
				j := newJob(cp, "health-"+strconv.Itoa(n))
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					if _, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j}); err != nil {
						return err
					}
					if err := tx.ExecForTest(ctx, "UPDATE delivery_jobs SET attempt = $2 WHERE org_id = pulsus_org() AND id = $1", j.ID, int64(attempt)); err != nil {
						return err
					}
					return tx.ExecForTest(ctx, "UPDATE delivery_jobs SET status = $2, done_at = now() WHERE org_id = pulsus_org() AND id = $1", j.ID, status)
				})
				if err != nil {
					t.Fatalf("finish %s: %v", status, err)
				}
				return j.ID
			}
			// state is the consecutive failures and the verdict over the logged outcomes.
			state := func() (int64, bool, string, int) {
				t.Helper()
				cons := storetest.QueryInt(t, db.SuperURL, `SELECT coalesce((SELECT consecutive_failures FROM pipeline_integration_health
					WHERE org_id = $1 AND contact_point_id = $2 AND integration_uid = 'hook'), -1)`, uuid.UUID(org), cp)
				var outs []core.IntegrationOutcome
				for _, r := range storetest.QueryRows(t, db.SuperURL, `SELECT outcome, (extract(epoch FROM at) * 1000)::bigint::text
					FROM pipeline_integration_outcomes WHERE org_id = $1 AND contact_point_id = $2 AND integration_uid = 'hook'`, uuid.UUID(org), cp) {
					ms, _ := strconv.ParseInt(r[1], 10, 64)
					outs = append(outs, core.IntegrationOutcome{At: time.UnixMilli(ms), Delivered: r[0] == "delivered"})
				}
				failing, why := core.IntegrationVerdict(cons, outs, time.Now())
				return cons, failing, why, len(outs)
			}
			check := func(step string, wantCons int64, wantWhy string, wantOutcomes int) {
				t.Helper()
				cons, failing, why, outs := state()
				if cons != wantCons || why != wantWhy || failing != (wantWhy != "") || outs != wantOutcomes {
					t.Errorf("%s: consecutive %d, verdict %v %q, %d outcomes; want %d, %q, %d", step, cons, failing, why, outs, wantCons, wantWhy, wantOutcomes)
				}
			}
			for range 5 {
				finish("delivered", 1)
			}
			check("5 delivered", 0, "", 5)
			finish("failed", 1)
			check("failed (attempt 1)", 1, "", 6)
			finish("failed", 1)
			check("failed again", 2, "", 7)
			finish("failed", 0) // a permanent failure before any send (a bad secret)
			check("failed (attempt 0)", 3, "consecutive", 8)
			storetest.Exec(t, db.SuperURL, "DELETE FROM delivery_jobs WHERE org_id = $1", uuid.UUID(org))
			check("jobs pruned", 3, "consecutive", 8)
			finish("failed", 1)
			check("failed after the prune", 4, "consecutive", 9)
			finish("expired", 0)
			check("expired unsent", 4, "consecutive", 9)
			finish("delivered", 1)
			check("delivered", 0, "", 10)
			// A test job never counts.
			j := newJob(cp, "a test")
			j.Kind = "test"
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				if _, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j}); err != nil {
					return err
				}
				return tx.ExecForTest(ctx, "UPDATE delivery_jobs SET status = 'failed', done_at = now() WHERE org_id = pulsus_org() AND id = $1", j.ID)
			})
			if err != nil {
				t.Fatal(err)
			}
			check("a failed test job", 0, "", 10)
		})
	}
}

// tryRow is one notification_deliveries row of a job: attempt 0 is a decision, not a send.
type tryRow struct {
	attempt              int64
	status, class, error string
	code                 int64
	reason               string
}

// ending is how a test ends a job: what the job already held, its rows, and the last update.
type ending struct {
	uid, kind, status, last, prev   string
	attempt, lost, notSent, tokens  int64
	tokenClass, tokenReason, before string // before: the token class a failed request left earlier
	rows                            []tryRow
	job                             string // delivery_jobs.kind, "" = notification
	payload                         string
	ago                             time.Duration
	lane                            int64
	hold                            func() // called inside the ending transaction
}

// end enqueues a job of cp and ends it as e says, all as the app role.
func end(t *testing.T, d *Db, org core.OrgID, cp uuid.UUID, e ending) uuid.UUID {
	t.Helper()
	j := newJob(cp, uuid.NewString())
	if e.uid != "" {
		j.IntegrationUID = e.uid
	}
	if e.kind != "" {
		j.IntegrationKind = e.kind
	}
	if e.job != "" {
		j.Kind = e.job
	}
	if e.payload != "" {
		j.Payload = []byte(e.payload)
	}
	err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		_, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j})
		return err
	})
	if err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		if err := tx.ExecForTest(ctx, `UPDATE delivery_jobs SET attempt = $2, lost_resends = $3, not_sent_attempts = $4, last_error = nullif($5, ''),
			token_class = nullif($6, ''), order_key = CASE WHEN $7::bigint > 0 THEN '\x01'::bytea END, order_seq = nullif($7::bigint, 0)
			WHERE org_id = pulsus_org() AND id = $1`, j.ID, e.attempt, e.lost, e.notSent, e.prev, e.before, e.lane); err != nil {
			return err
		}
		for _, r := range e.rows {
			if err := tx.ExecForTest(ctx, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id,
				attempt, status, error_class, error, response_code, reason, job_id, fencing)
				VALUES (pulsus_org(), 13, now(), gen_random_uuid(), '\x00', 'default', '{}', $1, $2, $3, nullif($4, ''), nullif($5, ''), nullif($6::bigint, 0),
				nullif($7, ''), $8, 1)`, cp, r.attempt, r.status, r.class, r.error, r.code, r.reason, j.ID); err != nil {
				return err
			}
		}
		if err := tx.ExecForTest(ctx, `UPDATE delivery_jobs SET status = $2, last_error = nullif($3, ''), done_at = now() - make_interval(secs => $4),
			token_attempts = token_attempts + $5, token_class = coalesce(nullif($6, ''), token_class), token_reason = nullif($7, '')
			WHERE org_id = pulsus_org() AND id = $1`, j.ID, e.status, e.last, e.ago.Seconds(), e.tokens, e.tokenClass, e.tokenReason); err != nil {
			return err
		}
		if e.hold != nil {
			e.hold()
		}
		return nil
	})
	if err != nil {
		t.Fatalf("end %+v: %v", e, err)
	}
	return j.ID
}

const (
	tNotSent   = "not sent within delivery lifetime"
	tBeyond    = "retry-after beyond delivery lifetime"
	tPaused    = "rule paused"
	tNewer     = "superseded: newer notification"
	tMoved     = "superseded: receiver changed"
	tHTTP429   = "send failed: HTTP 429"
	tTokenBad  = "send failed: token endpoint answered HTTP 401 (invalid_client)"
	tTokenDown = "send failed: token endpoint unreachable (token_timeout)" // #nosec G101 -- an error text
)

func try429(attempt int64, status string) tryRow {
	return tryRow{attempt: attempt, status: status, class: "http_status", error: tHTTP429, code: 429}
}

// TestHourCountsTrigger (#765 §4.1, T16-016): the outcome trigger counts each finished
// notification once in its hour, one row per case; the run of failures stays as migration 41
// counted it, and a paused rule's message changes nothing.
func TestHourCountsTrigger(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-counts")
			counts := func(cp uuid.UUID) string {
				return storetest.QueryString(t, db.SuperURL, `SELECT coalesce(sum(sent), 0) || ' ' || coalesce(sum(failed), 0) FROM notification_hour_counts
					WHERE org_id = $1 AND contact_point_id = $2`, uuid.UUID(org), cp)
			}
			health := func(cp uuid.UUID) string {
				return storetest.QueryString(t, db.SuperURL, `SELECT coalesce((SELECT consecutive_failures || ' ' || last_failed FROM pipeline_integration_health
					WHERE org_id = $1 AND contact_point_id = $2 AND integration_uid = 'hook'), 'none')`, uuid.UUID(org), cp)
			}
			failed := ending{status: "failed", last: tHTTP429, attempt: 1, rows: []tryRow{try429(1, "failed")}}
			for i, x := range []struct {
				name           string
				ends           []ending
				counts, health string
			}{
				{"delivered at once", []ending{{status: "delivered", attempt: 1}}, "1 0", "0 false"},
				{"delivered after retries", []ending{{status: "delivered", attempt: 3, prev: tHTTP429, rows: []tryRow{try429(1, "rate_limited"),
					try429(2, "rate_limited"), {attempt: 3, status: "delivered", code: 200}}}}, "1 0", "0 false"},
				{"out of retries", []ending{failed}, "0 1", "1 true"},
				{"not sent within its lifetime", []ending{{status: "expired", last: tNotSent}}, "0 1", "0 true"},
				{"retry past the lifetime", []ending{{status: "expired", last: tBeyond, attempt: 1, rows: []tryRow{try429(1, "rate_limited")}}}, "0 1", "1 true"},
				{"paused rule", []ending{{status: "expired", last: tNotSent, prev: tPaused}}, "0 0", "none"},
				{"paused rule after a failed message", []ending{failed, {status: "expired", last: tNotSent, prev: tPaused}}, "0 1", "1 true"},
				{"paused rule after a delivery", []ending{{status: "delivered", attempt: 1}, {status: "expired", last: tNotSent, prev: tPaused}}, "1 0", "0 false"},
				{"disabled", []ending{{status: "failed", last: "integration disabled"}}, "0 1", "1 false"},
				{"removed after a failure", []ending{failed, {status: "failed", last: "integration removed"}}, "0 2", "2 true"},
				{"kind changed", []ending{{status: "failed", last: "integration kind changed"}}, "0 1", "1 false"},
				{"contact point deleted", []ending{{status: "failed", last: "contact point deleted"}}, "0 1", "1 false"},
				{"a digest", []ending{{status: "delivered", attempt: 1, payload: `{"v":1,"digest":{"members":[{},{},{}]}}`}}, "1 0", "0 false"},
				{"a test", []ending{{status: "failed", attempt: 1, job: "test"}, {status: "delivered", attempt: 1, job: "test"}}, "0 0", "none"},
				{"replaced", []ending{{status: "expired", last: tNewer}, {status: "expired", last: tMoved, attempt: 1}}, "0 0", "none"},
				// The kinds whose latest message wins (#754, #756): only the newer message counts.
				{"replaced, pagerduty", []ending{{kind: "pagerduty", status: "expired", last: tNewer}, {kind: "pagerduty", status: "delivered", attempt: 1}}, "1 0", "0 false"},
				{"replaced, incidentio", []ending{{kind: "incidentio", status: "expired", last: tNewer}, {kind: "incidentio", status: "delivered", attempt: 1}}, "1 0", "0 false"},
				{"replaced after a failed try", []ending{{status: "expired", last: tNewer, attempt: 1, lane: 1, rows: []tryRow{try429(1, "rate_limited")}}}, "0 1", "1 true"},
				// An edit's end leaves a mark as it was, but renews none that aged out or was another kind's (review r2 #3).
				{"disabled 8 days after a failure", []ending{{status: "failed", last: tHTTP429, attempt: 1, ago: 8 * 24 * time.Hour, rows: []tryRow{try429(1, "failed")}},
					{status: "failed", last: "integration disabled"}}, "0 2", "2 false"},
				{"disabled as another kind", []ending{failed, {kind: "slack", status: "failed", last: "integration disabled"}}, "0 2", "2 false"},
				{"a delivery clears the mark", []ending{failed, {status: "delivered", attempt: 1}}, "1 1", "0 false"},
			} {
				cp := seedContactPoint(t, d, org, "cp-"+strconv.Itoa(i))
				for _, e := range x.ends {
					end(t, d, org, cp, e)
				}
				if got := counts(cp); got != x.counts {
					t.Errorf("%s: sent, failed = %s, want %s", x.name, got, x.counts)
				}
				if got := health(cp); got != x.health {
					t.Errorf("%s: run and mark %q, want %q", x.name, got, x.health)
				}
			}

			// The paused message leaves an earlier 429 as the latest failure.
			cp := seedContactPoint(t, d, org, "cp-kept")
			f := failed
			f.ago = time.Minute
			end(t, d, org, cp, f)
			before := storetest.QueryString(t, db.SuperURL, "SELECT row_to_json(h)::text FROM pipeline_integration_health h WHERE contact_point_id = $1", cp)
			end(t, d, org, cp, ending{status: "expired", last: tNotSent, prev: tPaused})
			if after := storetest.QueryString(t, db.SuperURL, "SELECT row_to_json(h)::text FROM pipeline_integration_health h WHERE contact_point_id = $1", cp); after != before {
				t.Errorf("a paused rule's expiry changed the health row: %s, was %s", after, before)
			}

			// Two workers finish at once: the second waits for the first's row, and both count.
			cp = seedContactPoint(t, d, org, "cp-two")
			held, second := make(chan struct{}), make(chan struct{})
			go func() {
				defer close(second)
				<-held
				end(t, d, org, cp, ending{status: "delivered", attempt: 1})
			}()
			end(t, d, org, cp, ending{status: "delivered", attempt: 1, hold: func() { close(held); time.Sleep(500 * time.Millisecond) }})
			<-second
			if got := counts(cp); got != "2 0" {
				t.Errorf("two at once: sent, failed = %s, want 2 0", got)
			}
			// The hour is the one of done_at, in UTC.
			if bad := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM notification_hour_counts WHERE hour <> date_trunc('hour', hour, 'UTC')"); bad != 0 {
				t.Errorf("%d rows do not start an hour", bad)
			}
		})
	}
}

// TestLastFailureCause (#765 §3.1): the latest failure's class, status and reason by cause, and an
// older failure that finishes later replaces nothing.
func TestLastFailureCause(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-cause")
			last := func(cp uuid.UUID) string {
				return storetest.QueryString(t, db.SuperURL, `SELECT coalesce((SELECT concat_ws('|', last_failed_kind, last_failed_class,
					coalesce(last_failed_status::text, '-'), coalesce(last_failed_reason, '-')) FROM pipeline_integration_health
					WHERE org_id = $1 AND contact_point_id = $2), 'none')`, uuid.UUID(org), cp)
			}
			for i, x := range []struct {
				name string
				e    ending
				want string
			}{
				{"a failed token request", ending{status: "failed", last: tTokenBad, tokens: 1, // #nosec G101 -- a class and a reason
					tokenClass: "oauth2_token", tokenReason: "invalid_client"}, "webhook|oauth2_token|-|invalid_client"},
				{"a token request after an attempt", ending{status: "expired", last: tBeyond, attempt: 1, tokens: 1, tokenClass: "internal", tokenReason: "cluster_cidr",
					rows: []tryRow{try429(1, "rate_limited")}}, "webhook|internal|-|cluster_cidr"},
				{"expired while the token endpoint was down", ending{status: "expired", last: tNotSent, prev: tTokenDown, before: "oauth2_token"},
					"webhook|oauth2_token|-|-"},
				{"secret store", ending{status: "expired", last: tNotSent, prev: "secret store unavailable"}, "webhook|not_sent|-|secret store unavailable"},
				{"redaction policy", ending{status: "expired", last: tNotSent, prev: "redaction policy unavailable"}, "webhook|not_sent|-|redaction policy unavailable"},
				{"stuck", ending{status: "expired", last: tNotSent, prev: "notification could not be prepared"}, "webhook|not_sent|-|notification could not be prepared"},
				{"a lost attempt", ending{status: "expired", last: tBeyond, attempt: 1, lost: 1, rows: []tryRow{{attempt: 1, status: "unknown", class: "lost",
					error: "claim expired; outcome unknown"}}}, "webhook|unknown|-|outcome_unknown"},
				{"an attempt in flight", ending{status: "expired", last: tBeyond, attempt: 1, rows: []tryRow{{attempt: 1, status: "in_flight"}}},
					"webhook|unknown|-|outcome_unknown"},
				{"a 429 past the lifetime", ending{status: "expired", last: tBeyond, attempt: 2, rows: []tryRow{{attempt: 1, status: "retrying", class: "timeout",
					error: "send failed: timeout"}, try429(2, "rate_limited")}}, "webhook|http_status|429|-"},
				{"refused by the egress policy", ending{status: "failed", last: "send failed: internal", attempt: 1, rows: []tryRow{{attempt: 1, status: "failed",
					class: "internal", error: "send failed: internal", reason: "denied_cidr"}}}, "webhook|internal|-|denied_cidr"},
				{"a heartbeat expired after its mark", ending{status: "expired", last: tNotSent, attempt: 1, rows: []tryRow{{attempt: 1, status: "expired",
					error: tNotSent}}}, "webhook|not_sent|-|" + tNotSent},
				{"a lost attempt, then an unusable secret", ending{status: "failed", last: "secret not usable", attempt: 1, lost: 1, rows: []tryRow{{attempt: 1,
					status: "unknown", class: "lost", error: "claim expired; outcome unknown"}}}, "webhook|not_sent|-|secret not usable"},
				{"a 500, then disabled", ending{kind: "slack", status: "failed", last: "integration disabled", attempt: 1, rows: []tryRow{{attempt: 1, status: "retrying",
					class: "http_status", error: "send failed: HTTP 500", code: 500}}}, "slack|not_sent|-|integration disabled"},
				{"a 500, a token expired before the wire, then replaced", ending{status: "expired", last: tNewer, attempt: 2, notSent: 1, rows: []tryRow{
					{attempt: 1, status: "retrying", class: "http_status", error: "send failed: HTTP 500", code: 500},
					{attempt: 2, status: "retrying", class: "not_sent", error: "not sent: access token expiring"}}}, "webhook|http_status|500|-"},
				{"delivered", ending{status: "delivered", attempt: 1}, "-|-"},
			} {
				cp := seedContactPoint(t, d, org, "cause-"+strconv.Itoa(i))
				end(t, d, org, cp, x.e)
				if got := last(cp); got != x.want {
					t.Errorf("%s: %s, want %s", x.name, got, x.want)
				}
			}
			cp := seedContactPoint(t, d, org, "cause-order")
			end(t, d, org, cp, ending{status: "failed", last: tHTTP429, attempt: 1, rows: []tryRow{try429(1, "failed")}, ago: time.Minute})
			end(t, d, org, cp, ending{status: "failed", last: "secret not usable", ago: time.Hour})
			if got := last(cp); got != "webhook|http_status|429|-" {
				t.Errorf("after an older failure: %s, want the newer 429", got)
			}
		})
	}
}

// TestHourCountsUpgrade (#765 §4.2, T11-012): from schema 42, a contact point's counts start at the
// migration; earlier failures are neither counted nor marked.
func TestHourCountsUpgrade(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{Seed: testSeed, FS: storetest.AheadFS(t, 42)}.BindDefaultsForTest()); err != nil {
				t.Fatal(err)
			}
			d := openApp(t, db)
			d.BindDefaultsForTest() // the schema has no pulsus_bind_org of this release yet
			org := newOrg(t, db, "org-up")
			cp := seedContactPoint(t, d, org, "cp-up")
			storetest.Exec(t, db.SuperURL, "UPDATE contact_points SET created_at = now() - interval '30 days'")
			failed := ending{status: "failed", last: tHTTP429, attempt: 1, rows: []tryRow{try429(1, "failed")}}
			// This release's enqueue names a column that schema 42 doesn't have.
			storetest.Exec(t, db.SuperURL, "ALTER TABLE delivery_jobs ADD COLUMN after_mute boolean NOT NULL DEFAULT false")
			end(t, d, org, cp, failed)
			end(t, d, org, cp, failed)
			storetest.Exec(t, db.SuperURL, "ALTER TABLE delivery_jobs DROP COLUMN after_mute")
			start := storetest.QueryString(t, db.SuperURL, "SELECT clock_timestamp()::text")
			if _, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{Seed: testSeed}); err != nil {
				t.Fatal(err)
			}
			state := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT concat_ws(' ', c.counts_since BETWEEN $1::timestamptz AND clock_timestamp(), h.consecutive_failures,
					h.last_failed, coalesce(h.last_failed_at::text, '-'), (SELECT coalesce(sum(failed), 0) FROM notification_hour_counts))
					FROM contact_points c JOIN pipeline_integration_health h ON h.contact_point_id = c.id`, start)
			}
			if got := state(); got != "t 2 f - 0" {
				t.Errorf("after the upgrade: %s, want counts from the migration's time, a run of 2, no mark, nothing counted", got)
			}
			end(t, d, org, cp, failed)
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT sum(failed)::bigint FROM notification_hour_counts"); n != 1 {
				t.Errorf("%d failures counted after the upgrade, want 1", n)
			}
		})
	}
}

// TestPruneHourCounts (#765 §3.2): the prune removes the bound organisation's hours that began more
// than 8 days ago, and nothing else.
func TestPruneHourCounts(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			for _, org := range []core.OrgID{a, b} {
				for _, days := range []int{7, 9} {
					storetest.Exec(t, db.SuperURL, `INSERT INTO notification_hour_counts (org_id, contact_point_id, hour, integration_uid, sent)
						VALUES ($1, gen_random_uuid(), date_trunc('hour', now() - make_interval(days => $2), 'UTC'), 'hook', 1)`, uuid.UUID(org), days)
				}
			}
			var n int64
			if err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				var err error
				n, err = tx.PruneHourCounts(ctx)
				return err
			}); err != nil || n != 1 {
				t.Errorf("PruneHourCounts = %d, %v, want 1", n, err)
			}
			left := storetest.QueryString(t, db.SuperURL, `SELECT string_agg(o.slug || ' ' || (now() - n.hour > interval '8 days'), ', ' ORDER BY o.slug, n.hour)
				FROM notification_hour_counts n JOIN orgs o ON o.id = n.org_id`)
			if left != "org-a false, org-b true, org-b false" {
				t.Errorf("left: %s, want org-a's 7-day row and both of org-b", left)
			}
		})
	}
}
