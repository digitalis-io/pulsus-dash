//go:build itest

package history_test

import (
	"context"
	"encoding/hex"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

var registerOnce sync.Once

type noResolver struct{}

func (noResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
}

// startWorker runs a delivery worker over the env's pool with a loopback egress exception.
func (e *henv) startWorker(t *testing.T) {
	t.Helper()
	registerOnce.Do(func() { notify.Register(webhook.New(webhook.Options{AllowHTTP: true})) })
	eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
		Exceptions: map[core.OrgID][]netip.Prefix{e.org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{Resolver: noResolver{}})
	w, err := notify.NewWorker(notify.Options{DB: e.db, Secrets: e.sec, Egress: eg, Redaction: e.pol, Templates: templates.New(), Workers: 4,
		Poll: 200 * time.Millisecond, PublicURL: "https://dash.example.test", Version: "test", Logger: e.logger, Rand: func() float64 { return 0 }})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); w.Run(ctx) }()
	t.Cleanup(func() {
		sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = w.Shutdown(sctx)
		scancel()
		cancel()
		<-done
	})
}

// keyed is a payload alert of rule's instance hash, as the dispatcher builds it (with its key).
func keyed(rule uuid.UUID, hash [8]byte, status, state string, start time.Time, job string) notify.Alert {
	key := append(append([]byte{}, rule[:]...), hash[:]...)
	return notify.Alert{Status: status, Labels: map[string]string{"alertname": "history", "job": job, "pulsus_state": state},
		Annotations: map[string]string{}, StartsAt: start, GeneratorURL: "https://dash.example.test/alerting/rules/x",
		Fingerprint: hex.EncodeToString(hash[:]), RuleID: rule, Key: hex.EncodeToString(key)}
}

// codeReceiver answers the i-th request with codes[i] (the last repeats).
func codeReceiver(t *testing.T, codes ...int) *httptest.Server {
	t.Helper()
	var mu sync.Mutex
	n := 0
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		i := min(n, len(codes)-1)
		n++
		mu.Unlock()
		w.WriteHeader(codes[i])
	}))
	t.Cleanup(s.Close)
	return s
}

func (e *henv) waitDone(t *testing.T, job uuid.UUID) {
	t.Helper()
	end := time.Now().Add(60 * time.Second)
	for storetest.QueryString(t, e.tdb.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", job) == "pending" {
		if time.Now().After(end) {
			t.Fatalf("job %v not finished within 60 s", job)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// itest:delivery-attempt-record (TestNotificationHistory, ALR-068, T16-016): a group notification
// of two instances answered 429, 429, 200 is one delivered row per instance with 3 attempts, and
// the job's attempts are 429, 429, 200; a later notification resolves one instance, shown on that
// instance only; a test send writes no history (its attempts are 404).
func TestNotificationHistory(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(time.Now().UTC().Add(time.Minute))
			id, uid := e.createRule(t, spec("notified"))
			ha, hb := lh(1), lh(2)
			e.insertInstance(t, instanceRow{rule: id, hash: ha, labels: map[string]string{"job": "a"}, state: "firing"})
			e.insertInstance(t, instanceRow{rule: id, hash: hb, labels: map[string]string{"job": "b"}, state: "firing"})
			rcv := codeReceiver(t, 429, 429, 200)
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: "pager", Retries: 5, Hook: notifytest.Hook{URL: rcv.URL + "/hook"}})
			start := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)
			n1 := notifytest.Fixture(0)
			n1.Alerts = []notify.Alert{keyed(id, ha, "firing", "firing", start, "a"), keyed(id, hb, "firing", "firing", start, "b")}
			j1, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n1})
			e.startWorker(t)
			e.waitDone(t, j1)
			n2 := notifytest.Fixture(0)
			n2.Status, n2.Reason = "firing", "some_resolved"
			n2.Alerts = []notify.Alert{keyed(id, hb, "firing", "firing", start, "b"), keyed(id, ha, "resolved", "firing", start, "a")}
			j2, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n2})
			e.waitDone(t, j2)
			test := notifytest.Fixture(1)
			test.Alerts[0] = keyed(id, ha, "firing", "firing", start, "a")
			jt, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: test, Kind: "test"})
			e.waitDone(t, jt)

			inst := map[string]string{}
			for _, it := range pages(t, e.h, instancesRoute+"?rule="+uid) {
				l, _ := it["labels"].(map[string]any)
				inst[fmt.Sprint(l["job"])] = it["instance"].(string)
			}
			items := pages(t, e.h, rulesRoute+"/"+uid+"/notifications?limit=1")
			if len(items) != 4 {
				t.Fatalf("%d notification rows, want 4 (2 jobs × 2 alerts): %v", len(items), items)
			}
			byJob := map[string][]map[string]any{}
			for _, it := range items {
				byJob[it["job"].(string)] = append(byJob[it["job"].(string)], it)
			}
			for _, it := range byJob[j1.String()] {
				cpRef, _ := it["contactPoint"].(map[string]any)
				integ, _ := it["integration"].(map[string]any)
				if it["outcome"] != "delivered" || it["attempts"] != 3.0 || it["sentAs"] != "firing" || it["alertState"] != "firing" ||
					cpRef["name"] != "pager" || cpRef["deleted"] != false || integ["kind"] != "webhook" || it["finishedAt"] == nil {
					t.Errorf("first job row %v, want delivered after 3 attempts", it)
				}
			}
			if _, ok := byJob[jt.String()]; ok {
				t.Error("the test send has history rows")
			}
			resolvedOn := map[string]bool{}
			for _, it := range byJob[j2.String()] {
				if it["sentAs"] == "resolved" {
					resolvedOn[it["instance"].(string)] = true
				}
			}
			if len(resolvedOn) != 1 || !resolvedOn[inst["a"]] {
				t.Errorf("resolved on %v, want instance a (%s) only", resolvedOn, inst["a"])
			}
			for _, it := range pages(t, e.h, rulesRoute+"/"+uid+"/notifications?instance="+inst["b"]) {
				if it["instance"] != inst["b"] || it["sentAs"] != "firing" {
					t.Errorf("instance b filter: %v", it)
				}
			}
			att := pages(t, e.h, "/api/dash/v1/alerting/jobs/"+j1.String()+"/attempts?limit=2")
			var got []string
			for _, a := range att {
				got = append(got, fmt.Sprint(a["attempt"], ":", a["responseCode"]))
			}
			if fmt.Sprint(got) != "[1:429 2:429 3:200]" {
				t.Errorf("attempts %v, want 1:429 2:429 3:200", got)
			}
			if r := get(t, e.h, "/api/dash/v1/alerting/jobs/"+jt.String()+"/attempts"); r.status != http.StatusNotFound {
				t.Errorf("a test send's attempts: %d, want 404", r.status)
			}
			if r := get(t, e.h, "/api/dash/v1/alerting/jobs/"+uuid.NewString()+"/attempts"); r.status != http.StatusNotFound {
				t.Errorf("an unknown job's attempts: %d, want 404", r.status)
			}
			one := get(t, e.h, rulesRoute+"/"+uid+"/instances/"+inst["a"])
			last, _ := one.body["lastNotification"].(map[string]any)
			if one.status != http.StatusOK || last["job"] != j2.String() || last["sentAs"] != "resolved" {
				t.Errorf("instance a: %d lastNotification %v, want the resolving job", one.status, last)
			}
		})
	}
}

// TestAttemptsBounded (#576 §3.2): a job of 300 alerts and 40 attempts: a notification page of 50
// is at most 64 KiB and lists no attempts; the attempts come in pages of 15, 40 in all, in order.
func TestAttemptsBounded(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(time.Now().UTC().Add(time.Minute))
			id, uid := e.createRule(t, spec("bounded"))
			cp := e.contactPoint(t, "big", "big")
			at := time.Now().UTC().Add(-time.Hour).Truncate(time.Microsecond)
			hashes := make([][8]byte, 300)
			for i := range hashes {
				hashes[i] = lh(uint64(i + 1))
			}
			job := e.notification(t, id, cp, at, "delivered", hashes...)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, attempt, status,
				response_code, latency_ms, job_id, fencing)
				SELECT bootstrap_org_id, 13, $1::timestamptz + make_interval(secs => k), gen_random_uuid(), '\x00', 'default', '{default}', k,
				  CASE WHEN k = 40 THEN 'delivered' ELSE 'retrying' END, CASE WHEN k = 40 THEN 200 ELSE 503 END, 12, $2, 1
				FROM install_state, generate_series(1, 40) AS k`, at, job)
			// The operator's rows keep the exact address rule; the API gives one (#767).
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE notification_deliveries SET error_class = 'internal',
				reason = CASE attempt WHEN 1 THEN 'denied_cidr' WHEN 2 THEN 'cluster_cidr' ELSE 'host' END WHERE job_id = $1 AND attempt <= 3`, job)
			var reasons []string
			for _, a := range get(t, e.h, "/api/dash/v1/alerting/jobs/"+job.String()+"/attempts?limit=3").items() {
				reasons = append(reasons, fmt.Sprint(a["reason"]))
			}
			if fmt.Sprint(reasons) != "[denied_cidr denied_cidr host]" {
				t.Errorf("attempt reasons %v, want both address rules as denied_cidr", reasons)
			}
			r := get(t, e.h, rulesRoute+"/"+uid+"/notifications?limit=50")
			if r.status != http.StatusOK || len(r.items()) != 50 || r.next() == "" {
				t.Fatalf("%d, %d items", r.status, len(r.items()))
			}
			if len(r.raw) > 64<<10 {
				t.Errorf("a page of 50 is %d bytes, want at most 64 KiB", len(r.raw))
			}
			for _, it := range r.items() {
				if _, ok := it["attempts"].(float64); !ok {
					t.Errorf("attempts %v is not a count", it["attempts"])
				}
			}
			var nums []string
			p := "/api/dash/v1/alerting/jobs/" + job.String() + "/attempts?limit=15"
			for i := 0; ; i++ {
				a := get(t, e.h, p)
				if a.status != http.StatusOK || len(a.items()) > 15 {
					t.Fatalf("attempts page %d: %d, %d items", i, a.status, len(a.items()))
				}
				for _, it := range a.items() {
					nums = append(nums, strconv.Itoa(int(it["attempt"].(float64))))
				}
				if a.next() == "" {
					break
				}
				p = "/api/dash/v1/alerting/jobs/" + job.String() + "/attempts?limit=15&cursor=" + a.next()
			}
			if len(nums) != 40 || nums[0] != "1" || nums[39] != "40" {
				t.Errorf("attempts %v, want 1…40", nums)
			}
		})
	}
}
