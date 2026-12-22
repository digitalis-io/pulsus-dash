//go:build itest

package dispatch

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The rate-limit itests (#633). Admission runs on the leader's clock and the send log on the
// Postgres clock, so these tests run the dispatcher on the wall clock (clock.Real) and scale the
// plan's 60-second intervals down to W; every other number is the plan's.

// W is the itests' limit interval: the plan's 60 s.
const W = 3 * time.Second

// Wsec is W in whole seconds (the API's intervalSeconds).
const Wsec = int(W / time.Second)

// slack is the tolerance of a window check on arrival times: a send arrives after its token.
const slack = 300 * time.Millisecond

// activate sets the deployment's rate limits active (every limit test starts active, with no
// non-capable history).
func (e *henv) activate(t *testing.T) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_activation SET state = 'active', since = now(), last_noncapable_at = NULL")
}

// limit sets the contact point's integration limit to count per secs.
func (e *henv) limit(t *testing.T, cp uuid.UUID, count, secs int) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET delivery = delivery || jsonb_build_object('rateLimit',
		jsonb_build_object('count', $2::int, 'intervalSeconds', $3::int)) WHERE id = $1`, cp, count, secs)
}

// host records the integration's destination host at the contact point's current version, as a
// save does.
func (e *henv) host(t *testing.T, cp uuid.UUID, uid, host string) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notify_integration_hosts (org_id, contact_point_id, integration_uid, host, cp_version, updated_at)
		SELECT org_id, id, $2, $3, version, now() FROM contact_points WHERE id = $1
		ON CONFLICT (org_id, contact_point_id, integration_uid) DO UPDATE SET host = EXCLUDED.host, cp_version = EXCLUDED.cp_version`, cp, uid, host)
}

// addHook adds a webhook integration uid posting to url to the contact point, with its own url
// secret.
func (e *henv) addHook(t *testing.T, org core.OrgID, cp uuid.UUID, uid, url string) {
	t.Helper()
	var in secrets.Input
	b, _ := json.Marshal(map[string]string{"value": url})
	if err := json.Unmarshal(b, &in); err != nil {
		t.Fatal(err)
	}
	err := e.db.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.ExecForTest(ctx, "SELECT 1 FROM contact_points WHERE org_id = $1 AND id = $2 FOR UPDATE", uuid.UUID(org), cp); err != nil {
			return err
		}
		refs, err := e.sec.ApplyAll(ctx, tx, core.LocalActor(), secrets.OwnerRow{Table: "contact_points", ID: cp},
			map[string]secrets.Input{uid + ".url": in})
		if err != nil {
			return err
		}
		integ, _ := json.Marshal(map[string]any{"uid": uid, "kind": "webhook", "disabled": false,
			"settings": map[string]any{"url": map[string]string{"ref": refs[uid+".url"].String()}}})
		return tx.ExecForTest(ctx, "UPDATE contact_points SET integrations = integrations || jsonb_build_array($3::text::jsonb) WHERE org_id = $1 AND id = $2",
			uuid.UUID(org), cp, string(integ))
	})
	if err != nil {
		t.Fatalf("add hook: %v", err)
	}
}

// limitDispatcher is a dispatcher on the env's clock with the itests' timings and host limits.
func (e *henv) limitDispatcher(t *testing.T, hosts map[string]RateLimit, lifetime time.Duration) (*Dispatcher, *prometheus.Registry) {
	t.Helper()
	reg := prometheus.NewRegistry()
	if lifetime == 0 {
		lifetime = 24 * time.Hour
	}
	d, err := New(Options{DB: e.db, Clock: e.clock.Now, PublicURL: "https://dash.example.test", JobLifetime: lifetime, Timing: tt,
		HostLimits: hosts, Logger: e.logger, Registerer: reg, Budget: passBudget})
	if err != nil {
		t.Fatal(err)
	}
	return d, reg
}

// withHosts sets the worker's host limits.
func withHosts(hosts map[string]RateLimit) func(*envOptions) {
	return func(o *envOptions) {
		prev := o.worker
		o.worker = func(w *notify.Options) {
			if prev != nil {
				prev(w)
			}
			w.HostLimits = hosts
		}
	}
}

// noWorker starts the env without a delivery worker.
func noWorker(o *envOptions) { o.noWorker = true }

// run runs the dispatcher's passes every 50 ms on the wall clock until the returned stop (also run
// at the test's end).
func (e *henv) run(t *testing.T, d *Dispatcher, w writer) func() {
	t.Helper()
	e.clock.Real()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ctx.Err() == nil {
			if err := d.work(ctx, w); err != nil && ctx.Err() == nil {
				t.Errorf("pass: %v", err)
				return
			}
			select {
			case <-ctx.Done():
			case <-time.After(50 * time.Millisecond):
			}
		}
	}()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			<-done
		})
	}
	t.Cleanup(stop)
	return stop
}

// passesAt runs passes with the clock at at until cond holds (at most 20).
func (e *henv) passesAt(t *testing.T, d *Dispatcher, w writer, at time.Time, cond func() bool) {
	t.Helper()
	for range 20 {
		e.passAt(t, d, w, at)
		if cond() {
			return
		}
	}
	t.Fatalf("not done after 20 passes at %v", at)
}

// rules creates n rules of org named prefix-i.
func (e *henv) rules(t *testing.T, org core.OrgID, prefix string, n int) []uuid.UUID {
	t.Helper()
	out := make([]uuid.UUID, 0, n)
	for i := range n {
		out = append(out, e.rule(t, org, prefix+"-"+strconv.Itoa(i), nil))
	}
	return out
}

// fire emits a firing event of each rule's series 1 at the clock's now.
func (e *henv) fire(t *testing.T, org core.OrgID, rs ...uuid.UUID) {
	t.Helper()
	at := e.clock.Now()
	for _, r := range rs {
		e.emit(t, org, r, 1, "firing", at, time.Time{})
	}
}

// count is one integer of a superuser query.
func (e *henv) count(t *testing.T, sql string, args ...any) int {
	t.Helper()
	return e.n(t, sql, args...)
}

// coalesced counts the organisation's coalesced rows with reason (any when "").
func (e *henv) coalesced(t *testing.T, org core.OrgID, reason string) int {
	t.Helper()
	return e.count(t, `SELECT count(*) FROM notification_deliveries WHERE org_id = $1 AND status = 'coalesced' AND ($2 = '' OR reason = $2)`,
		uuid.UUID(org), reason)
}

// plainJobs counts the organisation's notification jobs that are not digest jobs.
func (e *henv) plainJobs(t *testing.T, org core.OrgID) int {
	t.Helper()
	return e.count(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND kind = 'notification' AND digest_due_at IS NULL", uuid.UUID(org))
}

// digestJobs counts the organisation's digest jobs.
func (e *henv) digestJobs(t *testing.T, org core.OrgID) int {
	t.Helper()
	return e.count(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND digest_due_at IS NOT NULL", uuid.UUID(org))
}

// windowed reports whether no window of w − slack holds more than k of the arrival times.
func windowed(ps []notifytest.Post, k int, w time.Duration) bool {
	at := make([]time.Time, 0, len(ps))
	for _, p := range ps {
		at = append(at, p.At)
	}
	slices.SortFunc(at, func(a, b time.Time) int { return a.Compare(b) })
	for i := range at {
		n := 0
		for j := i; j < len(at) && at[j].Sub(at[i]) < w-slack; j++ {
			n++
		}
		if n > k {
			return false
		}
	}
	return true
}

// hookBody is the fields of a webhook-v4 body the rate-limit tests read.
type hookBody struct {
	NotificationReason string           `json:"notificationReason"`
	Title              string           `json:"title"`
	Message            string           `json:"message"`
	TruncatedAlerts    int              `json:"truncatedAlerts"`
	Alerts             []map[string]any `json:"alerts"`
}

func bodiesOf(t *testing.T, ps []notifytest.Post) []hookBody {
	t.Helper()
	out := make([]hookBody, 0, len(ps))
	for _, p := range ps {
		var b hookBody
		if err := json.Unmarshal(p.Body, &b); err != nil {
			t.Fatalf("body %q: %v", p.Body, err)
		}
		out = append(out, b)
	}
	return out
}

// oldMember upserts a members row with the schema-21 heartbeat (no capabilities): an older binary.
func (e *henv) oldMember(t *testing.T, id uuid.UUID) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "upsert_member_v21.sql"))
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, e.tdb.AppURL, string(b), id, "old-host", []string{"all"}, "0.21.0", time.Now(), nil)
}

// oldClaim runs the schema-21 claim for org as pulsus_app and returns the job ids it claimed.
func (e *henv) oldClaim(t *testing.T, org core.OrgID) []string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "claim_v21.sql"))
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	err = e.db.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		rows, err := tx.QueryStringsForTest(ctx, string(b), uuid.New(), uuid.UUID(org), 32)
		ids = rows
		return err
	})
	if err != nil {
		t.Fatalf("old claim: %v", err)
	}
	return ids
}

// status is the organisation's rate-limit activation as the status route reads it.
func (e *henv) limitsStatus(t *testing.T, org core.OrgID) core.RateLimitsState {
	t.Helper()
	st, err := e.db.AlertingStatus(itestCtx(t), org)
	if err != nil {
		t.Fatal(err)
	}
	return st.RateLimits
}

// alertTitles is every alert of the posts as rule-series fingerprint, for exactly-once checks.
func alertFingerprints(bs []hookBody) []string {
	var out []string
	for _, b := range bs {
		for _, a := range b.Alerts {
			ls, _ := a["labels"].(map[string]any)
			name, _ := ls["alertname"].(string)
			fp, _ := a["fingerprint"].(string)
			out = append(out, name+"/"+fp)
		}
	}
	slices.Sort(out)
	return out
}
