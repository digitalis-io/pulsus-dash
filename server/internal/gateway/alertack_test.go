package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// ackHistory is a core.AlertHistory whose SetAck answers err (or an acked instance) and counts calls.
type ackHistory struct {
	core.AlertHistory
	since *time.Time
	calls int
	err   error
}

func (h *ackHistory) SetAck(_ context.Context, _ *core.RequestCtx, uid, inst string, ack bool, since *time.Time) (core.AlertInstance, error) {
	h.calls++
	h.since = since
	if h.err != nil {
		return core.AlertInstance{}, h.err
	}
	flags := []string{}
	if ack {
		flags = []string{"acked"}
	}
	return core.AlertInstance{Rule: uid, Instance: inst, State: core.StateFiring, Flags: flags, DataStatus: "ok", Labels: map[string]string{},
		Annotations: map[string]string{}}, nil
}

// TestAckRouteParse (#640 §3.2): a malformed instance id is 404, a body is 400
// alerts.ack.body.invalid, GET is 405, and the service's answers map to 200, 409
// alerts.ack.notActive, 404 and 503 with the reason.
func TestAckRouteParse(t *testing.T) {
	org := core.OrgID(uuid.MustParse("11111111-1111-1111-1111-111111111111"))
	inst := strings.Repeat("ab", 16)
	do := func(svc core.AlertHistory, method, path, body string) (int, map[string]any) {
		h := New(Deps{AlertHistory: svc, Org: org})
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	reason := func(b map[string]any) string {
		e, _ := b["error"].(map[string]any)
		if h, ok := e["hint"].(map[string]any); ok {
			s, _ := h["reason"].(string)
			return s
		}
		if fs, ok := e["fields"].([]any); ok && len(fs) == 1 {
			m, _ := fs[0].(map[string]any)
			s, _ := m["message_key"].(string)
			return s
		}
		return ""
	}
	base := "/api/dash/v1/alerting/rules/r-1/instances/"
	svc := &ackHistory{}
	if code, b := do(svc, http.MethodPost, base+inst+"/ack", ""); code != http.StatusOK || b["instance"] != inst {
		t.Errorf("ack: %d %v, want 200 with the instance", code, b)
	}
	if code, _ := do(svc, http.MethodPost, base+inst+"/unack", ""); code != http.StatusOK {
		t.Errorf("unack: %d, want 200", code)
	}
	if code, _ := do(svc, http.MethodPost, base+"XYZ/ack", ""); code != http.StatusNotFound {
		t.Errorf("bad id: %d, want 404", code)
	}
	if code, b := do(svc, http.MethodPost, base+inst+"/ack", `{"note":"x"}`); code != http.StatusBadRequest || reason(b) != "alerts.ack.body.invalid" {
		t.Errorf("a body: %d %v, want 400 alerts.ack.body.invalid", code, b)
	}
	if code, _ := do(svc, http.MethodGet, base+inst+"/ack", ""); code != http.StatusMethodNotAllowed {
		t.Errorf("GET: %d, want 405", code)
	}
	if svc.calls != 2 {
		t.Errorf("the service was called %d times, want 2 (refusals never reach it)", svc.calls)
	}
	for _, c := range []struct {
		err    error
		status int
		reason string
	}{
		{core.ErrAckNotActive, http.StatusConflict, "alerts.ack.notActive"},
		{core.ErrNotFound, http.StatusNotFound, ""},
		{core.ErrScopeDenied, http.StatusForbidden, "scope.restricted"},
		{&core.HistoryUnavailable{Reason: core.ReasonQueryTimeout}, http.StatusServiceUnavailable, core.ReasonQueryTimeout},
	} {
		code, b := do(&ackHistory{err: c.err}, http.MethodPost, base+inst+"/ack", "")
		if code != c.status || reason(b) != c.reason {
			t.Errorf("%v: %d %v, want %d %q", c.err, code, b, c.status, c.reason)
		}
	}
}
