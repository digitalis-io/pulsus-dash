//go:build itest

package dispatch

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	dto "github.com/prometheus/client_model/go"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The routing itests' helpers (#575): policies saved through the service, events with chosen
// series labels, and a fake receiver over the jobs that deduplicates nothing and tracks the open
// firings per (receiver, groupKey, fingerprint).

// rc is the itests' request context of org.
func rcOf(org core.OrgID) *core.RequestCtx {
	return &core.RequestCtx{Org: org, Actor: core.LocalActor(), RequestID: "itest"}
}

// head is the organisation's head policy version (0 before the first save).
func (e *henv) head(t *testing.T, org core.OrgID) int64 {
	t.Helper()
	v, err := e.pol.Get(itestCtx(t), rcOf(org))
	if err != nil {
		t.Fatalf("policy get: %v", err)
	}
	return v.Version
}

// put saves tree as the organisation's next policy version and returns it.
func (e *henv) put(t *testing.T, org core.OrgID, tree string) int64 {
	t.Helper()
	res, err := e.pol.Save(itestCtx(t), rcOf(org), e.head(t, org), []byte(tree))
	if err != nil {
		t.Fatalf("policy save: %v", err)
	}
	return res.View.Version
}

// routedVersion is dispatch_state.policy_version (0 without a row).
func (e *henv) routedVersion(org core.OrgID) int64 {
	v, _ := strconv.ParseInt(e.q("SELECT coalesce((SELECT policy_version FROM dispatch_state WHERE org_id = $1), 0)::text", uuid.UUID(org)), 10, 64)
	return v
}

// route saves tree and runs one pass at the clock, which switches to it (nothing is pending).
func (e *henv) route(t *testing.T, d *Dispatcher, w writer, org core.OrgID, tree string) int64 {
	t.Helper()
	v := e.put(t, org, tree)
	d.mu.Lock()
	d.orgs = nil // the organisation may be new: re-read the list
	d.mu.Unlock()
	e.pass(t, d, w)
	if got := e.routedVersion(org); got != v {
		t.Fatalf("routed version %d after the pass, want %d", got, v)
	}
	return v
}

// emitL writes one outbox event of rule's series lh with the given series labels.
func (e *henv) emitL(t *testing.T, org core.OrgID, rule uuid.UUID, lh byte, to string, at time.Time, labels map[string]string) int64 {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"v": 1, "rule": "r", "ruleId": rule.String(), "version": 1, "placeholder": false,
		"labels": labels, "from": "pending", "to": to, "flags": []string{}, "data": "ok",
		"t": at.UTC().Format("2006-01-02T15:04:05.000Z"), "value": 1, "severity": "SEV2", "notify": true})
	idem := make([]byte, 32)
	_, _ = rand.Read(idem)
	id := e.super.String(`INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
		VALUES ($1, $2, $3, 'transition', $4, 1, $5::jsonb, $6) RETURNING id::text`, uuid.UUID(org), rule, lhBytes(lh), idem, string(body), at)
	n, err := strconv.ParseInt(id, 10, 64)
	if err != nil {
		t.Fatalf("emit: %q", id)
	}
	return n
}

// ruleT inserts a rule whose title (alertname) is title, without a severity.
func (e *henv) ruleT(t *testing.T, org core.OrgID, uid, title string) uuid.UUID {
	t.Helper()
	return e.rule(t, org, uid, map[string]any{"title": title, "severity": ""})
}

// cpUIDOf maps contact point ids to uids.
func (e *henv) cpUIDs(t *testing.T) map[string]string {
	t.Helper()
	rows, err := e.super.Rows("SELECT id::text, uid FROM contact_points")
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, r := range rows {
		out[r[0]] = r[1]
	}
	return out
}

// fp is the routed wire fingerprint of rule's series lh.
func fp(rule uuid.UUID, lh byte) string {
	var h [8]byte
	h[7] = lh
	return policy.Fingerprint(rule, h)
}

// legacyFP is the default route's fingerprint of series lh (16 hex of the labels hash).
func legacyFP(lh byte) string { return fmt.Sprintf("%016x", lh) }

// sentJob is a job as the fake receiver sees it: the contact point's uid and the payload.
type sentJob struct {
	CP string
	N  jobPayload
}

type jobPayload struct {
	GroupKey  string
	Reason    string
	Status    string
	RouteID   string
	Firing    []string // fingerprints
	Resolved  []string
	EndsAt    map[string]time.Time
	Labels    map[string]map[string]string // by fingerprint
	GroupLbls map[string]string
}

// sent lists the organisation's notification jobs in creation order, one per integration.
func (e *henv) sent(t *testing.T, org core.OrgID) []sentJob {
	t.Helper()
	uids := e.cpUIDs(t)
	var out []sentJob
	for _, j := range e.jobs(t, org) {
		p := jobPayload{GroupKey: j.Payload.GroupKey, Reason: j.Payload.Reason, Status: j.Payload.Status, RouteID: j.Payload.RouteID,
			EndsAt: map[string]time.Time{}, Labels: map[string]map[string]string{}, GroupLbls: j.Payload.GroupLabels}
		for _, a := range j.Payload.Alerts {
			p.Labels[a.Fingerprint] = a.Labels
			if a.Status == "firing" {
				p.Firing = append(p.Firing, a.Fingerprint)
			} else {
				p.Resolved = append(p.Resolved, a.Fingerprint)
				if a.EndsAt != nil {
					p.EndsAt[a.Fingerprint] = *a.EndsAt
				}
			}
		}
		sort.Strings(p.Firing)
		sort.Strings(p.Resolved)
		out = append(out, sentJob{CP: uids[j.ContactPoint], N: p})
	}
	return out
}

// to lists the jobs sent to contact point uid.
func to(js []sentJob, uid string) []sentJob {
	var out []sentJob
	for _, j := range js {
		if j.CP == uid {
			out = append(out, j)
		}
	}
	return out
}

// summary is "reason[firing|resolved]" per job, for messages and exact comparisons.
func summary(js []sentJob) string {
	parts := make([]string, 0, len(js))
	for _, j := range js {
		parts = append(parts, fmt.Sprintf("%s@%s[%s|%s]", j.N.Reason, j.CP, strings.Join(j.N.Firing, ","), strings.Join(j.N.Resolved, ",")))
	}
	return strings.Join(parts, " ")
}

// fireKey names one open firing at the fake receiver.
type fireKey struct{ cp, groupKey, fp string }

// receiverState replays the jobs: a firing alert opens (cp, groupKey, fingerprint) unless it is
// open already; a resolved alert must close an open one (closed counts those that did not).
type receiverState struct {
	open      map[fireKey]bool
	unmatched []fireKey
}

func replay(js []sentJob) receiverState {
	s := receiverState{open: map[fireKey]bool{}}
	for _, j := range js {
		for _, f := range j.N.Firing {
			s.open[fireKey{j.CP, j.N.GroupKey, f}] = true
		}
		for _, f := range j.N.Resolved {
			k := fireKey{j.CP, j.N.GroupKey, f}
			if !s.open[k] {
				s.unmatched = append(s.unmatched, k)
			}
			delete(s.open, k)
		}
	}
	return s
}

// counter reads a counter (with labels lv) from reg; 0 when absent.
func counter(t *testing.T, reg *prometheus.Registry, name string, lv ...string) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != name {
			continue
		}
		for _, m := range mf.GetMetric() {
			if labelsMatch(m, lv) {
				return m.GetCounter().GetValue()
			}
		}
	}
	return 0
}

func labelsMatch(m *dto.Metric, lv []string) bool {
	for i := 0; i+1 < len(lv); i += 2 {
		found := false
		for _, l := range m.GetLabel() {
			if l.GetName() == lv[i] && l.GetValue() == lv[i+1] {
				found = true
			}
		}
		if !found {
			return false
		}
	}
	return true
}

// groupKeys lists the organisation's group keys.
func (e *henv) groupKeys(t *testing.T, org core.OrgID) []string {
	t.Helper()
	rows, err := e.super.Rows("SELECT group_key FROM notify_groups WHERE org_id = $1 ORDER BY group_key", uuid.UUID(org))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r[0])
	}
	return out
}

// nextFlush is the group's next deadline.
func (e *henv) nextFlush(t *testing.T, org core.OrgID, groupKey string) time.Time {
	t.Helper()
	s := e.q(`SELECT to_char(next_flush_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM notify_groups WHERE org_id = $1 AND group_key = $2`,
		uuid.UUID(org), groupKey)
	v, err := time.Parse("2006-01-02T15:04:05.000Z", s)
	if err != nil {
		t.Fatalf("next flush of %s: %q", groupKey, s)
	}
	return v
}

// routeIDs are the route ids of rule's series lh's open copy in the group.
func (e *henv) routeIDs(t *testing.T, org core.OrgID, groupKey string, rule uuid.UUID, lh byte) []string {
	t.Helper()
	s := e.q(`SELECT coalesce(array_to_string(a.route_ids, ','), 'NULL') FROM notify_alerts a JOIN notify_groups g
		ON g.org_id = a.org_id AND g.group_hash = a.group_hash WHERE a.org_id = $1 AND g.group_key = $2 AND a.alert_key = $3 AND a.ends_at IS NULL`,
		uuid.UUID(org), groupKey, append(rule[:], lhBytes(lh)...))
	out := strings.Split(s, ",")
	slices.Sort(out)
	return out
}

// passTimes runs passes at each offset from base.
func (e *henv) passTimes(t *testing.T, d *Dispatcher, w writer, base time.Time, offsets ...time.Duration) {
	t.Helper()
	for _, o := range offsets {
		e.passAt(t, d, w, base.Add(o))
	}
}

// withHook sets the dispatcher's itest hook.
func (d *Dispatcher) withHook(fn func(ctx context.Context, p hookPoint, reason string) error) {
	d.mu.Lock()
	d.hooks.at = fn
	d.mu.Unlock()
}

// mustCompileTree compiles the organisation's head policy.
func mustCompileTree(t *testing.T, e *henv, org core.OrgID) *policy.Compiled {
	t.Helper()
	v, err := e.pol.Get(itestCtx(t), rcOf(org))
	if err != nil {
		t.Fatal(err)
	}
	c, fe := policy.Compile(v.Tree, v.Version)
	if fe != nil {
		t.Fatalf("compile: %v", fe)
	}
	return c
}
