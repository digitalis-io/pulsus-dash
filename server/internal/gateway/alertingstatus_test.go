package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var (
	statusOrg  = core.OrgID(uuid.MustParse("01938a3b-0000-7000-8000-0000000000aa"))
	memberA    = uuid.MustParse("01938a3b-0000-7000-8000-00000000000a")
	memberB    = uuid.MustParse("01938a3b-0000-7000-8000-00000000000b")
	statusNow  = time.UnixMilli(1_800_000_000_000).UTC()
	statusTick = statusNow.Add(-20 * time.Second)
)

// liveStatus is a snapshot whose live lease (token 7) is held by member A of two.
func liveStatus() core.AlertingStatus {
	return core.AlertingStatus{
		Lease: core.LeaseRow{Holder: memberA, Fencing: 7, AcquiredAt: statusNow.Add(-time.Hour), ExpiresAt: statusNow.Add(10 * time.Second),
			PGNow: statusNow, Live: true},
		Now: statusNow,
		Members: []core.Member{
			{Instance: memberA, Name: "host-a", Version: "1.0.0", Roles: []string{"all"}, StartedAt: statusNow.Add(-2 * time.Hour), Heartbeat: statusNow.Add(-time.Second),
				Capabilities: []string{core.CapRateLimitsV1}},
			{Instance: memberB, Name: "host-b", Version: "1.0.0", Roles: []string{"all"}, StartedAt: statusNow.Add(-time.Hour), Heartbeat: statusNow.Add(-2 * time.Second)},
		},
		Evaluation: core.EvaluationStatus{Rules: 4, Paused: 1, NeverEvaluated: 1, Instances: 9, LastEvalAt: statusTick,
			OldestEvalAt: statusNow.Add(-90 * time.Second), Since: statusNow.Truncate(time.Hour).Add(-time.Hour), Evals: 100, Errors: 2, Late: 3, Missed: 4},
		Outbox:   core.QueueStatus{Pending: 2, Oldest: statusNow.Add(-5 * time.Second)},
		Delivery: core.QueueStatus{Pending: 1, Oldest: statusNow.Add(time.Minute)},
		ContactPoints: []core.ContactPointStatus{
			{UID: "ops", Name: "Ops", IsDefault: true, Pending: 1, Outcomes: core.DeliveryOutcomes{Sends: map[string]core.OutcomeCount{
				"delivered": {N: 3, Last: statusTick}, "retrying": {N: 1, Last: statusTick.Add(-time.Minute)},
				"expired": {N: 1, Last: statusTick.Add(-2 * time.Minute)}},
				Tests: map[string]core.OutcomeCount{"expired": {N: 4, Last: statusTick}}, Unsent: 1}},
		},
		Self:        memberB,
		ClockOffset: 1500 * time.Microsecond,
		Pipeline: core.PipelineStatus{LastPassAt: statusNow.Add(-10 * time.Second), Fallback: &core.PipelineFallback{UID: "pager", Usable: true},
			Alerts: []core.PipelineAlert{{Kind: core.PipelineIntegrationFailing, Subject: "ops/hook", State: "firing", Since: statusTick,
				Delivered: map[string]string{"hook": "firing"}, Detail: map[string]string{"why": "ratio"}}}},
		RateLimits: core.RateLimitsState{State: core.LimitsActive, Since: statusNow.Add(-time.Hour)},
	}
}

func getStatus(t *testing.T, d Deps) (int, map[string]any) {
	t.Helper()
	w := httptest.NewRecorder()
	New(d).ServeHTTP(w, httptest.NewRequest(http.MethodGet, alertingStatusRoute, nil))
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("status %d body %q: %v", w.Code, w.Body.String(), err)
	}
	return w.Code, body
}

// TestAlertingStatusRoute (#580, T16-039): the status of the requesting organisation; the leader
// with its token and lease expiry while the lease is live, else null; isLeader only on the
// holder; the T19-019 flag; ages from the Postgres clock; 503 without a dependency or on error.
func TestAlertingStatusRoute(t *testing.T) {
	t.Run("live", func(t *testing.T) {
		var asked core.OrgID
		d := Deps{Org: statusOrg, AlertingStatus: func(_ context.Context, org core.OrgID) (core.AlertingStatus, error) {
			asked = org
			return liveStatus(), nil
		}}
		code, b := getStatus(t, d)
		if code != http.StatusOK {
			t.Fatalf("status = %d %v, want 200", code, b)
		}
		if asked != statusOrg {
			t.Errorf("asked for org %v, want %v", asked, statusOrg)
		}
		got, _ := json.Marshal(b)
		want := `{"clockOffsetMs":1.5,"contactPoints":[{"delivered1h":3,"failed1h":2,"health":"degraded","isDefault":true,"lastDeliveredAt":1799999980000,"lastFailedAt":1799999920000,"name":"Ops","pending":1,"successRatio":0.6,"uid":"ops","unsent1h":1}],"contactPointsTruncated":false,` +
			`"delivery":{"oldestAgeMs":0,"pending":1},` +
			`"evaluation":{"errors":2,"evals":100,"instances":9,"lastEvalAt":1799999980000,"late":3,"missed":4,"neverEvaluated":1,"oldestEvalAgeMs":90000,"paused":1,"rules":4,"since":1799996400000},` +
			`"leader":{"instance":"01938a3b-0000-7000-8000-00000000000a","leaseExpiresAt":1800000010000,"name":"host-a","since":1799996400000,"token":7,"version":"1.0.0"},` +
			`"members":[{"capabilities":["rate_limits_v1"],"heartbeatAt":1799999999000,"instance":"01938a3b-0000-7000-8000-00000000000a","isLeader":true,"name":"host-a","roles":["all"],"startedAt":1799992800000,"version":"1.0.0"},` +
			`{"capabilities":[],"heartbeatAt":1799999998000,"instance":"01938a3b-0000-7000-8000-00000000000b","isLeader":false,"name":"host-b","roles":["all"],"startedAt":1799996400000,"version":"1.0.0"}],` +
			`"mode":"leader","outbox":{"oldestAgeMs":5000,"pending":2},` +
			`"pipeline":{"alerts":[{"delivered":{"hook":"firing"},"detail":{"why":"ratio"},"kind":"integration_failing","resolvedAt":null,` +
			`"since":1799999980000,"state":"firing","subject":"ops/hook"}],"alertsTruncated":false,"blocked":null,` +
			`"deploymentHeartbeat":null,"fallback":{"uid":"pager","usable":true},"heartbeat":null,"lastPassAt":1799999990000,"leaderGapMs":0},"postgres":{"synchronousStandby":false},` +
			`"rateLimits":{"nonCapableMembers":0,"openDigests":0,"pendingDigestJobs":0,"since":1799996400000,"state":"active"},` +
			`"self":"01938a3b-0000-7000-8000-00000000000b","shards":1}`
		if string(got) != want {
			t.Errorf("body\n%s\nwant\n%s", got, want)
		}
	})

	t.Run("no-leader", func(t *testing.T) {
		st := liveStatus()
		st.Lease.Live = false
		st.SyncStandby = true
		st.Evaluation = core.EvaluationStatus{Since: st.Evaluation.Since}
		st.Outbox, st.ContactPoints = core.QueueStatus{}, nil
		d := Deps{Org: statusOrg, AlertingStatus: func(context.Context, core.OrgID) (core.AlertingStatus, error) { return st, nil }}
		code, b := getStatus(t, d)
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200", code)
		}
		if b["leader"] != nil {
			t.Errorf("leader = %v, want null without a live lease", b["leader"])
		}
		members, _ := b["members"].([]any)
		for _, m := range members {
			if mm, _ := m.(map[string]any); mm["isLeader"] != false {
				t.Errorf("member %v isLeader without a live lease", m)
			}
		}
		if pg, _ := b["postgres"].(map[string]any); pg["synchronousStandby"] != true {
			t.Errorf("postgres = %v, want synchronousStandby true", pg)
		}
		ev, _ := b["evaluation"].(map[string]any)
		if ev == nil || ev["lastEvalAt"] != nil || ev["oldestEvalAgeMs"] != nil {
			t.Errorf("evaluation = %v, want null lastEvalAt and oldestEvalAgeMs", ev)
		}
		if ob, _ := b["outbox"].(map[string]any); ob == nil || ob["oldestAgeMs"] != nil {
			t.Errorf("outbox = %v, want null oldestAgeMs", ob)
		}
		if cps, ok := b["contactPoints"].([]any); !ok || len(cps) != 0 {
			t.Errorf("contactPoints = %v, want []", b["contactPoints"])
		}
	})

	t.Run("holder-not-a-member", func(t *testing.T) {
		st := liveStatus()
		st.Lease.Holder = uuid.MustParse("01938a3b-0000-7000-8000-0000000000ff")
		d := Deps{Org: statusOrg, AlertingStatus: func(context.Context, core.OrgID) (core.AlertingStatus, error) { return st, nil }}
		_, b := getStatus(t, d)
		l, _ := b["leader"].(map[string]any)
		if l == nil || l["name"] != nil || l["version"] != nil || l["token"] != float64(7) {
			t.Errorf("leader = %v, want null name and version, token 7", l)
		}
	})

	for _, c := range []struct {
		name string
		d    Deps
	}{
		{"error", Deps{Org: statusOrg, AlertingStatus: func(context.Context, core.OrgID) (core.AlertingStatus, error) {
			return core.AlertingStatus{}, errors.New("down")
		}}},
		{"nil-dep", Deps{Org: statusOrg}},
		{"no-org", Deps{AlertingStatus: func(context.Context, core.OrgID) (core.AlertingStatus, error) { return liveStatus(), nil }}},
	} {
		t.Run(c.name, func(t *testing.T) {
			code, b := getStatus(t, c.d)
			e, _ := b["error"].(map[string]any)
			if code != http.StatusServiceUnavailable || e["code"] != "unavailable" {
				t.Errorf("status = %d %v, want 503 unavailable", code, b)
			}
		})
	}

	t.Run("method", func(t *testing.T) {
		w := httptest.NewRecorder()
		New(Deps{Org: statusOrg}).ServeHTTP(w, httptest.NewRequest(http.MethodPost, alertingStatusRoute, strings.NewReader("{}")))
		if w.Code != http.StatusMethodNotAllowed {
			t.Errorf("POST = %d, want 405", w.Code)
		}
	})
}

// TestAlertingStatusPermissionDeclared (T16-039): the operation is in the spec with
// x-permission alert.rule.read.
func TestAlertingStatusPermissionDeclared(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths map[string]map[string]struct {
			OperationID string `yaml:"operationId"`
			Permission  string `yaml:"x-permission"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	op, ok := spec.Paths[alertingStatusRoute]["get"]
	if !ok || op.OperationID != "getAlertingStatus" {
		t.Fatalf("GET %s: operation %+v (found %v), want getAlertingStatus", alertingStatusRoute, op, ok)
	}
	if op.Permission != "alert.rule.read" {
		t.Errorf("getAlertingStatus: x-permission %q, want alert.rule.read", op.Permission)
	}
}

// TestAlertingStatusTimeout (#580 code review r1 #5): a snapshot that waits (an exhausted pool, a
// lock) is cut at the route's timeout and answered 503 unavailable.
func TestAlertingStatusTimeout(t *testing.T) {
	old := statusTimeout
	statusTimeout = 50 * time.Millisecond
	t.Cleanup(func() { statusTimeout = old })
	d := Deps{Org: statusOrg, AlertingStatus: func(ctx context.Context, _ core.OrgID) (core.AlertingStatus, error) {
		<-ctx.Done()
		return core.AlertingStatus{}, ctx.Err()
	}}
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		New(d).ServeHTTP(w, httptest.NewRequest(http.MethodGet, alertingStatusRoute, nil))
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the route did not answer within 5 s of a stalled snapshot")
	}
	code := w.Code
	var b map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &b)
	e, _ := b["error"].(map[string]any)
	if code != http.StatusServiceUnavailable || e["code"] != "unavailable" {
		t.Errorf("status = %d %v, want 503 unavailable", code, b)
	}
}
