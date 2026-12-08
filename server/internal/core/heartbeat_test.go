package core_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
)

// TestHeartbeatBudget (#645 §3.2, §3.3): the budget per delivery poll, the organisation's offset
// and keys, and the payload of a heartbeat send.
func TestHeartbeatBudget(t *testing.T) {
	for _, tc := range []struct {
		poll time.Duration
		e    time.Duration
	}{{200 * time.Millisecond, 1300 * time.Millisecond}, {2 * time.Second, 3400 * time.Millisecond}, {10 * time.Second, 13 * time.Second}} {
		b := core.NewHeartbeatBudget(tc.poll)
		if b.E != tc.e || b.W != tc.e+5*time.Second || b.P != 60*time.Second-tc.e-5*time.Second {
			t.Errorf("poll %v: budget %+v, want E %v, W %v, P %v", tc.poll, b, tc.e, tc.e+5*time.Second, 60*time.Second-tc.e-5*time.Second)
		}
	}
	orgs := []core.OrgID{core.OrgID(uuid.MustParse("00000000-0000-0000-0000-0000000000a1")),
		core.OrgID(uuid.MustParse("00000000-0000-0000-0000-0000000000a2")), core.OrgID(uuid.MustParse("0b3c1f7e-1111-4a2b-9c3d-123456789abc"))}
	tick := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	cp1, cp2 := uuid.MustParse("00000000-0000-0000-0000-0000000000c1"), uuid.MustParse("00000000-0000-0000-0000-0000000000c2")
	keys := map[[32]byte]string{}
	add := func(k [32]byte, what string) {
		t.Helper()
		if k == ([32]byte{}) {
			t.Errorf("%s: zero key", what)
		}
		if prev, ok := keys[k]; ok {
			t.Errorf("%s: same key as %s", what, prev)
		}
		keys[k] = what
	}
	ids := map[uuid.UUID]bool{}
	for i, org := range orgs {
		off := core.HeartbeatOffset(org)
		if off < 0 || off >= 30*time.Second || off%time.Millisecond != 0 {
			t.Errorf("org %d: offset %v outside [0, 30 s) or not whole ms", i, off)
		}
		var want uint64
		h := sha256.Sum256(append([]byte("hb1o"), org[:]...))
		for _, b := range h[:8] {
			want = want<<8 | uint64(b)
		}
		if off != time.Duration(want%30000)*time.Millisecond {
			t.Errorf("org %d: offset %v, want %v", i, off, time.Duration(want%30000)*time.Millisecond)
		}
		id := core.HeartbeatRuleID(org)
		if id == (uuid.UUID{}) || ids[id] || id != core.HeartbeatRuleID(org) {
			t.Errorf("org %d: rule id %v zero, repeated or unstable", i, id)
		}
		ids[id] = true
		add(core.HeartbeatEventKey(org, tick), "event tick")
		add(core.HeartbeatEventKey(org, tick.Add(30*time.Second)), "event next tick")
		for _, cp := range []uuid.UUID{cp1, cp2} {
			for _, uid := range []string{"hook", "hook2"} {
				add(core.HeartbeatJobKey(org, cp, uid, tick), "job "+cp.String()+uid)
				add(core.HeartbeatJobKey(org, cp, uid, tick.Add(51600*time.Millisecond)), "job next "+cp.String()+uid)
			}
		}
		fp := sha256.Sum256(append([]byte("hb1"), org[:]...))
		if got := core.HeartbeatFingerprint(org); got != hex.EncodeToString(fp[:8]) {
			t.Errorf("org %d: fingerprint %q, want %q", i, got, hex.EncodeToString(fp[:8]))
		}
	}

	target := tick.Add(12 * time.Second)
	n := model.HeartbeatNotification(orgs[0], tick, target)
	if n.V != 1 || n.GroupKey != "@heartbeat" || n.RouteID != "@heartbeat" || len(n.RoutePath) != 1 || n.RoutePath[0] != "@heartbeat" ||
		n.Status != "firing" || n.Reason != "heartbeat" || n.GroupLabels["alertname"] != "Watchdog" || len(n.GroupLabels) != 1 {
		t.Errorf("payload header %+v", n)
	}
	if n.PauseCheckRules != nil || n.Thread != "" || len(n.Alerts) != 1 {
		t.Fatalf("payload %+v: want no pause check, no thread, one alert", n)
	}
	a := n.Alerts[0]
	wantLabels := map[string]string{"alertname": "Watchdog", "pulsus_system": "heartbeat", "severity": "none", "pulsus_state": "firing"}
	if len(a.Labels) != len(wantLabels) {
		t.Errorf("labels %v, want %v", a.Labels, wantLabels)
	}
	for k, v := range wantLabels {
		if a.Labels[k] != v {
			t.Errorf("label %s = %q, want %q", k, a.Labels[k], v)
		}
	}
	if a.Annotations["summary"] == "" || a.Annotations["tick"] != tick.Format(time.RFC3339Nano) || a.Annotations["target"] != target.Format(time.RFC3339Nano) {
		t.Errorf("annotations %v", a.Annotations)
	}
	if a.Status != "firing" || !a.StartsAt.Equal(target) || a.Key != "" || a.RuleID != (uuid.UUID{}) || a.HeldRuleID != nil ||
		a.Fingerprint != core.HeartbeatFingerprint(orgs[0]) {
		t.Errorf("alert %+v", a)
	}
	b, err := json.Marshal(n)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	_ = json.Unmarshal(b, &raw)
	for _, k := range []string{"pauseCheckRules", "thread"} {
		if _, ok := raw[k]; ok {
			t.Errorf("payload JSON has %s: %s", k, b)
		}
	}
}
