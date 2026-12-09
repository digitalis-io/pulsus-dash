//go:build itest

package history_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The ack itests (#640 §5): the ack and unack routes over the history service, the rows they
// write, their refusals and the episode scope of an ack.

func post(t *testing.T, h http.Handler, path string, body io.Reader) resp {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, body)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := resp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
	if len(out.raw) > 0 {
		_ = json.Unmarshal(out.raw, &out.body)
	}
	return out
}

// instanceID is the opaque id of the rule's instance whose job label is job, read from the
// instance list (every state).
func (e *henv) instanceID(t *testing.T, uid, job string) string {
	t.Helper()
	r := get(t, e.h, instancesRoute+"?state="+strings.Join(core.InstanceStates, ",")+"&rule="+uid)
	for _, it := range r.items() {
		if l, _ := it["labels"].(map[string]any); l["job"] == job {
			return it["instance"].(string)
		}
	}
	t.Fatalf("no instance %s of %s in %s", job, uid, r.raw)
	return ""
}

func ackPath(uid, inst, verb string) string {
	return rulesRoute + "/" + uid + "/instances/" + inst + "/" + verb
}

// flagsOf is the flags array of an instance body.
func flagsOf(m map[string]any) []string {
	xs, _ := m["flags"].([]any)
	out := []string{}
	for _, x := range xs {
		out = append(out, x.(string))
	}
	return out
}

// ackRows counts the rows an ack writes: log, flag transitions, flag events and ack audit events.
func (e *henv) ackRows() string {
	return e.super.String(`SELECT (SELECT count(*) FROM alert_ack_log) || ' ' ||
		(SELECT count(*) FROM alert_transitions WHERE kind = 'flag' AND actor_kind IS NOT NULL) || ' ' ||
		(SELECT count(*) FROM alert_events WHERE kind = 'flag' AND body ? 'actor') || ' ' ||
		(SELECT count(*) FROM audit_events WHERE action IN ('alert.ack', 'alert.unack'))`)
}

// TestAckUnack (ALR-020, ENT-017, T16-009, #640 §4.1): ack, ack, unack, unack of a firing instance.
// The first ack answers the instance acked by the local principal and writes one log row (seq 1),
// a flag transition (actor, fencing 0, from_since = state_since, bit 0 clear to set), a flag event
// (fencing NULL, with the actor) and an alert.ack audit event; the second writes nothing; the
// unack writes one of each (seq 2, bit 0 set to clear, alert.unack); the second unack nothing.
func TestAckUnack(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("ack"))
			since := base.Add(-5 * time.Minute)
			v := 3.5
			e.insertInstance(t, instanceRow{rule: id, hash: lh(1), labels: map[string]string{"job": "a"}, state: "firing", value: &v,
				flags: 8, since: since})
			inst := e.instanceID(t, uid, "a")

			r := post(t, e.h, ackPath(uid, inst, "ack"), nil)
			if r.status != http.StatusOK || !slices.Contains(flagsOf(r.body), "acked") || r.body["ackedBy"] != core.LocalPrincipalID.String() ||
				r.body["ackedAt"] == nil || r.body["instance"] != inst || r.body["state"] != "firing" {
				t.Fatalf("ack: %d %s, want 200 acked by the local principal", r.status, r.raw)
			}
			if got := e.ackRows(); got != "1 1 1 1" {
				t.Fatalf("after the ack: log, transitions, events, audit = %s, want 1 1 1 1", got)
			}
			if got := e.super.String("SELECT seq || ' ' || acked || ' ' || actor_kind || ' ' || actor_id FROM alert_ack_log"); got !=
				"1 true local "+core.LocalPrincipalID.String() {
				t.Errorf("log row %q, want seq 1 acked by local", got)
			}
			tr := e.super.String(`SELECT to_state || ' ' || from_state || ' ' || fencing || ' ' || flags_before || ' ' || flags_after || ' ' ||
				actor_kind || ' ' || (from_since = $1::timestamptz) || ' ' || value || ' ' || severity || ' ' || data_status FROM alert_transitions WHERE kind = 'flag'`, since)
			if tr != "firing firing 0 8 9 local true 3.5 SEV2 ok" {
				t.Errorf("transition %q, want firing firing 0 8 9 local true 3.5 SEV2 ok", tr)
			}
			ev := e.super.String(`SELECT coalesce(fencing::text, 'NULL') || ' ' || (body->'actor'->>'kind') || ' ' || (body->>'ack') || ' ' ||
				(body->>'to') || ' ' || (body->'flags')::text || ' ' || (visible_at IS NOT NULL) FROM alert_events WHERE kind = 'flag'`)
			if ev != `NULL local true firing ["flapping"] true` {
				t.Errorf("event %q, want NULL local true firing [\"flapping\"] true", ev)
			}
			au := e.super.String("SELECT resource_kind || ' ' || resource_id || ' ' || (diff->>'seq') || ' ' || (diff->>'state') || ' ' || (diff ? 'labels') FROM audit_events WHERE action = 'alert.ack'")
			if au != "alert_instance "+uid+"/"+inst+" 1 firing false" {
				t.Errorf("audit %q, want alert_instance %s/%s 1 firing false", au, uid, inst)
			}

			r = post(t, e.h, ackPath(uid, inst, "ack"), nil)
			if r.status != http.StatusOK || !slices.Contains(flagsOf(r.body), "acked") {
				t.Errorf("second ack: %d %s, want 200 acked", r.status, r.raw)
			}
			if got := e.ackRows(); got != "1 1 1 1" {
				t.Errorf("after the second ack: %s, want 1 1 1 1 (nothing written)", got)
			}

			r = post(t, e.h, ackPath(uid, inst, "unack"), nil)
			if r.status != http.StatusOK || slices.Contains(flagsOf(r.body), "acked") || r.body["ackedBy"] != nil || r.body["ackedAt"] != nil {
				t.Errorf("unack: %d %s, want 200 not acked", r.status, r.raw)
			}
			if got := e.ackRows(); got != "2 2 2 2" {
				t.Errorf("after the unack: %s, want 2 2 2 2", got)
			}
			if got := e.super.String("SELECT seq || ' ' || acked FROM alert_ack_log ORDER BY seq DESC LIMIT 1"); got != "2 false" {
				t.Errorf("unack log row %q, want 2 false", got)
			}
			if got := e.super.String("SELECT flags_before || ' ' || flags_after FROM alert_transitions WHERE kind = 'flag' ORDER BY at DESC, flags_before DESC LIMIT 1"); got != "9 8" {
				t.Errorf("unack transition flags %q, want 9 8", got)
			}
			if n := e.super.String("SELECT count(*) FROM audit_events WHERE action = 'alert.unack'"); n != "1" {
				t.Errorf("%s alert.unack audit events, want 1", n)
			}
			if got := e.super.String("SELECT flags || ' ' || (acked_by IS NULL) || ' ' || (acked_at IS NULL) || ' ' || (acked_episode IS NULL) FROM alert_instances"); got != "8 true true true" {
				t.Errorf("instance after the unack %q, want flags 8 and the ack columns cleared", got)
			}

			r = post(t, e.h, ackPath(uid, inst, "unack"), nil)
			if r.status != http.StatusOK {
				t.Errorf("second unack: %d %s, want 200", r.status, r.raw)
			}
			if got := e.ackRows(); got != "2 2 2 2" {
				t.Errorf("after the second unack: %s, want 2 2 2 2 (nothing written)", got)
			}
		})
	}
}

// TestAckRefusals (#640 §3.2, T16-023): an ack of a normal, pending, resolved or paused instance
// is 409 alerts.ack.notActive; a deleted rule and another rule's instance id are 404; a restricted
// scope is 403. None writes a row.
func TestAckRefusals(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("refusals"))
			other, otherUID := e.createRule(t, spec("other"))
			for i, st := range []string{"normal", "pending", "resolved", "paused"} {
				e.insertInstance(t, instanceRow{rule: id, hash: lh(uint64(i + 1)), labels: map[string]string{"job": st}, state: st})
			}
			e.insertInstance(t, instanceRow{rule: other, hash: lh(9), labels: map[string]string{"job": "x"}, state: "firing"})
			for _, st := range []string{"normal", "pending", "resolved", "paused"} {
				r := post(t, e.h, ackPath(uid, e.instanceID(t, uid, st), "ack"), nil)
				if r.status != http.StatusConflict || r.reason() != "alerts.ack.notActive" {
					t.Errorf("ack of a %s instance: %d %s, want 409 alerts.ack.notActive", st, r.status, r.raw)
				}
			}
			foreign := e.instanceID(t, otherUID, "x")
			if r := post(t, e.h, ackPath(uid, foreign, "ack"), nil); r.status != http.StatusNotFound {
				t.Errorf("another rule's instance id: %d %s, want 404", r.status, r.raw)
			}
			h := gateway.New(gateway.Deps{AlertHistory: e.svc, AlertRules: e.rules, Org: e.org, Now: e.clock.Now,
				Scope: func(core.Principal) core.DataScope {
					return core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"service": {"a"}}})
				}})
			r := post(t, h, ackPath(otherUID, foreign, "ack"), nil)
			if eb, _ := r.body["error"].(map[string]any); r.status != http.StatusForbidden || eb["code"] != "scope_denied" || r.reason() != "scope.restricted" {
				t.Errorf("restricted scope: %d %s, want 403 scope.restricted", r.status, r.raw)
			}
			e.deleteRule(t, otherUID)
			if r := post(t, e.h, ackPath(otherUID, foreign, "ack"), nil); r.status != http.StatusNotFound {
				t.Errorf("a deleted rule: %d %s, want 404", r.status, r.raw)
			}
			if got := e.ackRows(); got != "0 0 0 0" {
				t.Errorf("rows written by refusals: %s, want 0 0 0 0", got)
			}
		})
	}
}

// TestAckEpisodeScope (#640 §4.2, Table 3.2): an ack belongs to its episode. Fired, acked and
// resolved: the resolved instance is not acked; fired again: not acked, and a new ack writes a
// row; resolved again and then absent and idle 15 min in Normal: the row is deleted although its
// ack bit is still set.
func TestAckEpisodeScope(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			sp := spec("episodes")
			ok := "ok"
			sp.NoData = &ok // an absent series resolves, then idles in Normal
			id, uid := e.createRule(t, sp)
			var step atomic.Int64
			src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
				switch step.Load() {
				case 0, 2:
					return answer(1, "a"), nil
				case 1, 3:
					return answer(0, "a"), nil
				}
				return answer(0, "b"), nil // a is absent
			}}
			e.startEval(t, src)
			e.stepTo(t, 0, id)
			inst := e.instanceID(t, uid, "a")
			if r := post(t, e.h, ackPath(uid, inst, "ack"), nil); r.status != http.StatusOK {
				t.Fatalf("ack: %d %s", r.status, r.raw)
			}
			step.Store(1)
			e.stepTo(t, 1, id)
			r := get(t, e.h, rulesRoute+"/"+uid+"/instances/"+inst)
			if r.body["state"] != "resolved" || slices.Contains(flagsOf(r.body), "acked") || r.body["ackedBy"] != nil {
				t.Errorf("resolved: %s, want resolved and not acked", r.raw)
			}
			step.Store(2)
			e.stepTo(t, 2, id)
			r = get(t, e.h, rulesRoute+"/"+uid+"/instances/"+inst)
			if r.body["state"] != "firing" || slices.Contains(flagsOf(r.body), "acked") {
				t.Errorf("fired again: %s, want firing and not acked", r.raw)
			}
			if r := post(t, e.h, ackPath(uid, inst, "ack"), nil); r.status != http.StatusOK || !slices.Contains(flagsOf(r.body), "acked") {
				t.Errorf("ack of the new episode: %d %s, want 200 acked", r.status, r.raw)
			}
			if n := e.super.String("SELECT count(*) FROM alert_ack_log"); n != "2" {
				t.Errorf("%s log rows, want 2 (one per episode)", n)
			}
			step.Store(3)
			e.stepTo(t, 3, id)
			if bit := e.super.String("SELECT flags & 1 FROM alert_instances WHERE rule_id = $1 AND labels->>'job' = 'a'", id); bit != "1" {
				t.Fatalf("resolved again: ack bit %s, want 1 (stale)", bit)
			}
			step.Store(4)
			gone := false
			for k := 4; k <= 50 && !gone; k++ {
				e.stepTo(t, k, id)
				gone = e.super.String("SELECT count(*) FROM alert_instances WHERE rule_id = $1 AND labels->>'job' = 'a'", id) == "0"
			}
			if !gone {
				t.Logf("row: %s", e.super.String("SELECT state || ' ' || flags || ' ' || coalesce(idle_since::text, '-') || ' ' || eval_state::text FROM alert_instances WHERE rule_id = $1 AND labels->>'job' = 'a'", id))
				t.Errorf("instance a kept 46 min after it went absent, want deleted after 15 min idle in Normal (a stale ack bit does not pin it)")
			}
		})
	}
}

// TestInstanceDerivedAck (#640 §4.2): a stale ack bit (another episode) shows no ack in the
// part A reads, the list and the single instance.
func TestInstanceDerivedAck(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("derived"))
			e.insertInstance(t, instanceRow{rule: id, hash: lh(1), labels: map[string]string{"job": "stale"}, state: "firing", flags: 1})
			e.insertInstance(t, instanceRow{rule: id, hash: lh(2), labels: map[string]string{"job": "live"}, state: "firing", flags: 1})
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_instances SET acked_by = $2, acked_at = now(),
				acked_episode = CASE WHEN labels->>'job' = 'stale' THEN 7 ELSE 0 END WHERE rule_id = $1`, id, uuid.UUID(core.LocalPrincipalID))
			for _, job := range []string{"stale", "live"} {
				inst := e.instanceID(t, uid, job)
				one := get(t, e.h, rulesRoute+"/"+uid+"/instances/"+inst)
				want := job == "live"
				if slices.Contains(flagsOf(one.body), "acked") != want || (one.body["ackedBy"] != nil) != want || (one.body["ackedAt"] != nil) != want {
					t.Errorf("%s: %s, want acked %v", job, one.raw, want)
				}
			}
			for _, it := range get(t, e.h, instancesRoute).items() {
				want := it["labels"].(map[string]any)["job"] == "live"
				if slices.Contains(flagsOf(it), "acked") != want || (it["ackedBy"] != nil) != want {
					t.Errorf("list item %v: want acked %v", it, want)
				}
			}
		})
	}
}
