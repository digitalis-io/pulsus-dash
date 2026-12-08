package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestStatusRateLimits (#633 §3.3): the status carries the rate-limit activation (pending as
// pending_upgrade, its since in ms, the non-capable members and the deployment's digest backlog)
// and each member's capabilities ([] for an older binary); a contact point's read view carries
// limitsState.
func TestStatusRateLimits(t *testing.T) {
	st := liveStatus()
	st.Members[0].Capabilities = []string{core.CapRateLimitsV1}
	st.RateLimits = core.RateLimitsState{State: core.LimitsPendingUpgrade, Since: statusNow.Add(-time.Minute), NonCapable: 1, OpenDigests: 2,
		PendingDigestJobs: 3}
	d := Deps{Org: statusOrg, AlertingStatus: func(context.Context, core.OrgID) (core.AlertingStatus, error) { return st, nil }}
	code, b := getStatus(t, d)
	if code != http.StatusOK {
		t.Fatalf("status %d", code)
	}
	got, _ := json.Marshal(b["rateLimits"])
	if want := `{"nonCapableMembers":1,"openDigests":2,"pendingDigestJobs":3,"since":1799999940000,"state":"pending_upgrade"}`; string(got) != want {
		t.Errorf("rateLimits %s, want %s", got, want)
	}
	members, _ := b["members"].([]any)
	if len(members) != 2 {
		t.Fatalf("members %v", members)
	}
	caps := func(i int) string {
		m, _ := members[i].(map[string]any)
		c, _ := json.Marshal(m["capabilities"])
		return string(c)
	}
	if caps(0) != `["rate_limits_v1"]` || caps(1) != `[]` {
		t.Errorf("capabilities %s and %s, want [\"rate_limits_v1\"] and []", caps(0), caps(1))
	}
	cp, _ := json.Marshal(toCPJSON(core.ContactPoint{UID: "ops", Name: "Ops", LimitsState: core.LimitsPendingUpgrade,
		Delivery: core.ContactPointDelivery{Retries: 5, TimeoutSeconds: 10, SendResolved: true, RateLimit: &core.ContactPointRateLimit{Count: 30, IntervalSeconds: 60}}}))
	for _, want := range []string{`"limitsState":"pending_upgrade"`, `"rateLimit":{"count":30,"intervalSeconds":60}`} {
		if !strings.Contains(string(cp), want) {
			t.Errorf("contact point %s, want %s", cp, want)
		}
	}
}
