//go:build itest

package notify_test

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The order of a group's messages (#772): the worker over jobs of one lane. M1, M2 and M3 are messages of
// a lane in the order they were decided; "parked" is a retry an hour away.

const (
	orderSuperseded = "superseded: newer notification"
	orderStuck      = "notification could not be prepared"
	orderHeldNewer  = "waiting for a newer notification of the group in flight"
)

// cast gives each alert name one rule and one start, so that messages of a cast name the same alerts.
type cast struct {
	ids   map[string]int
	rules map[string]uuid.UUID // the rules that exist, by alert name
	start time.Time
}

func newCast() *cast {
	return &cast{ids: map[string]int{}, start: time.Now().UTC().Add(-10 * time.Minute).Truncate(time.Millisecond)}
}

func (c *cast) rule(name string) uuid.UUID {
	n, ok := c.ids[name]
	if !ok {
		n = len(c.ids) + 1
		c.ids[name] = n
	}
	if id, ok := c.rules[name]; ok {
		return id
	}
	return uuid.MustParse(fmt.Sprintf("00000000-0000-4000-8000-%012x", n))
}

// msg is a message of the alerts specs name: "B" fires, "-A" ended, "A/nodata" is A in that state, and "~A"
// still fires but is inhibited, so the message only refers to it. Every alert is SEV3 but A, which is SEV1.
func (c *cast) msg(specs ...string) notify.Notification {
	n := notify.Notification{V: 1, GroupKey: "r1|@default|{}", Status: "resolved", RouteID: "default", Reason: "first", RoutePath: []string{"default"},
		GroupLabels: map[string]string{}, CommonLabels: map[string]string{"pulsus_rule_uid": "r"}, CommonAnnotations: map[string]string{},
		PauseCheckRules: &[]uuid.UUID{}}
	for _, s := range specs {
		s, carried := strings.CutPrefix(s, "~")
		name, ended := strings.CutPrefix(s, "-")
		name, state, _ := strings.Cut(name, "/")
		if state == "" {
			state = "firing"
		}
		sev := "SEV3"
		if name == "A" {
			sev = "SEV1"
		}
		rule, start := c.rule(name), c.start
		if state != "firing" {
			start = start.Add(30 * time.Second)
		}
		fp := fmt.Sprintf("%016x", c.ids[name])
		a := notify.Alert{Status: "firing", RuleID: rule, StartsAt: start, Annotations: map[string]string{"summary": sev}, Fingerprint: fp,
			Labels: map[string]string{"alertname": name, "severity": sev, "pulsus_state": state, "pulsus_rule_uid": "r"},
			Key:    hex.EncodeToString(rule[:]) + fp}
		if carried {
			n.Carried = append(n.Carried, notify.AlertRef{Key: a.Key, State: state, StartsAt: start})
			continue
		}
		if ended {
			end := start.Add(30 * time.Second)
			a.Status, a.EndsAt = "resolved", &end
		} else {
			n.Status = "firing"
		}
		n.Alerts = append(n.Alerts, a)
	}
	for _, k := range []string{"alertname", "severity", "pulsus_state"} {
		if v := n.Alerts[0].Labels[k]; !slices.ContainsFunc(n.Alerts, func(a notify.Alert) bool { return a.Labels[k] != v }) {
			n.CommonLabels[k] = v
		}
	}
	if v := n.Alerts[0].Annotations["summary"]; !slices.ContainsFunc(n.Alerts, func(a notify.Alert) bool { return a.Annotations["summary"] != v }) {
		n.CommonAnnotations["summary"] = v
	}
	return n
}

// laneQ enqueues the messages of one lane.
type laneQ struct {
	e    *env
	cp   uuid.UUID
	name string
	*cast
}

func (e *env) laneQ(cp uuid.UUID, name string) laneQ {
	return laneQ{e: e, cp: cp, name: name, cast: newCast()}
}

func (l laneQ) key() []byte { return notify.OrderKey(l.cp, "hook", l.name) }

// add enqueues a message; mod changes its job.
func (l laneQ) add(t *testing.T, n notify.Notification, mod ...func(*notifytest.Job)) uuid.UUID {
	t.Helper()
	j := notifytest.Job{Notification: n, OrderKey: l.key()}
	for _, m := range mod {
		m(&j)
	}
	id, _ := notifytest.Enqueue(t, l.e.db, l.e.org, l.cp, j)
	return id
}

func (e *env) set(t *testing.T, id uuid.UUID, set string, args ...any) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET "+set+" WHERE id = $1", append([]any{id}, args...)...)
}

const (
	setParked = "due_at = now() + interval '1 hour'"
	setDue    = "due_at = now()"
)

// parked waits until the job waits for a retry that is more than 20 s away.
func (e *env) parked(t *testing.T, id uuid.UUID) {
	t.Helper()
	waitFor(t, 30*time.Second, "the message is parked", func() bool {
		return storetest.QueryInt(t, e.tdb.SuperURL, `SELECT count(*) FROM delivery_jobs WHERE id = $1 AND done_at IS NULL
			AND claim_expires_at IS NULL AND due_at > now() + interval '1 minute'`, id) == 1
	})
}

// wantSkipped fails unless the job was skipped for a newer one: a decision row, no health outcome.
func (e *env) wantSkipped(t *testing.T, id uuid.UUID) {
	t.Helper()
	if s := e.job(t, id); s.status != "expired" || s.lastErr != orderSuperseded {
		t.Errorf("the overtaken message is %s, %q; want expired, %q", s.status, s.lastErr, orderSuperseded)
	}
	// Its time is the job's end: an event's page finds it by that (#792).
	if n := storetest.QueryInt(t, e.tdb.SuperURL, `SELECT count(*) FROM notification_deliveries d WHERE job_id = $1 AND attempt = 0 AND status = 'expired' AND reason = 'superseded'
		AND at = (SELECT done_at FROM delivery_jobs WHERE id = d.job_id)`, id); n != 1 {
		t.Errorf("%d decision rows of the overtaken message, want 1", n)
	}
	if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM pipeline_integration_outcomes WHERE job_id = $1", id); n != 0 {
		t.Errorf("%d health outcomes of the overtaken message, want none", n)
	}
}

// hookBody is what the tests read of a webhook body.
type hookBody struct {
	Status       string            `json:"status"`
	CommonLabels map[string]string `json:"commonLabels"`
	Alerts       []struct {
		Status string            `json:"status"`
		Labels map[string]string `json:"labels"`
		EndsAt time.Time         `json:"endsAt"`
	} `json:"alerts"`
}

func readHook(t *testing.T, raw []byte) hookBody {
	t.Helper()
	var b hookBody
	if err := json.Unmarshal(raw, &b); err != nil {
		t.Fatalf("%v: %s", err, raw)
	}
	return b
}

// says lists a body's alerts as cast.msg names them.
func (b hookBody) says() string {
	out := make([]string, 0, len(b.Alerts))
	for _, a := range b.Alerts {
		s := a.Labels["alertname"]
		if st := a.Labels["pulsus_state"]; st != "firing" {
			s += "/" + st
		}
		if a.Status != "firing" {
			s = "-" + s
		}
		out = append(out, s)
	}
	return strings.Join(out, " ")
}

// said lists what the receiver got, one message after the other.
func (rc *receiver) said(t *testing.T) string {
	t.Helper()
	var out []string
	for _, r := range rc.all() {
		out = append(out, readHook(t, r.body).says())
	}
	return strings.Join(out, " | ")
}

// busy answers 503 with a Retry-After of an hour.
func busy(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "3600")
	w.WriteHeader(http.StatusServiceUnavailable)
}

// busyFirst answers the first n requests busy and the others 200.
func busyFirst(n int) func(int, http.ResponseWriter, *http.Request) {
	return func(i int, w http.ResponseWriter, _ *http.Request) {
		if i < n {
			busy(w)
		}
	}
}

func (e *env) hookPoint(t *testing.T, url string) uuid.UUID {
	t.Helper()
	return notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Hook: notifytest.Hook{URL: url}})
}

// orderClusters runs fn on each server version in its own parallel env.
func orderClusters(t *testing.T, fn func(t *testing.T, e *env)) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			fn(t, newEnv(t, c))
		})
	}
}

// TestOrderBothWaiting (#772): 40 groups whose firing and resolved messages both wait when a worker with 16
// free slots starts, and every firing one is slow: no resolved message arrives first.
func TestOrderBothWaiting(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, status(http.StatusOK))
		cp := e.hookPoint(t, rc.URL)
		const lanes = 40
		first := map[uuid.UUID]bool{}
		var last []uuid.UUID
		for i := range lanes {
			l := e.laneQ(cp, fmt.Sprint("g", i))
			name := fmt.Sprint("L", i)
			first[l.add(t, l.msg(name))] = true
			last = append(last, l.add(t, l.msg("-"+name)))
		}
		e.start(t, wopts{workers: 16, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
			if p == notify.HookBeforeMark && first[info.Job] {
				time.Sleep(300 * time.Millisecond)
			}
			return true
		}})
		for _, id := range last {
			waitFor(t, time.Minute, "every resolved message", e.done(t, id))
		}
		at := map[string]int{}
		for i, r := range rc.all() {
			at[readHook(t, r.body).says()] = i + 1
		}
		wrong := 0
		for i := range lanes {
			if f, r := at[fmt.Sprint("L", i)], at[fmt.Sprint("-L", i)]; f == 0 || r == 0 || r < f {
				wrong++
			}
		}
		if wrong > 0 {
			t.Errorf("%d of %d groups did not get firing, then resolved", wrong, lanes)
		}
	})
}

// TestOrderLongWaitPasses (#772 §4.1, §4.2): the receiver asks the firing message to wait an hour, so the
// resolved one passes it; when the firing one is due again it is skipped.
func TestOrderLongWaitPasses(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, busyFirst(1))
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		w := e.start(t, wopts{})
		m1 := l.add(t, l.msg("A"))
		e.parked(t, m1)
		m2 := l.add(t, l.msg("-A"))
		waitFor(t, 30*time.Second, "the resolved message", e.done(t, m2))
		e.set(t, m1, setDue)
		waitFor(t, 30*time.Second, "the firing message ends", e.done(t, m1))
		if got := rc.said(t); got != "A | -A" {
			t.Errorf("the receiver got %q, want firing, then resolved, and no third", got)
		}
		e.wantSkipped(t, m1)
		if v := metric(t, w.reg, "dash_alerting_delivery_superseded_total", map[string]string{"kind": "newer"}); v != 1 {
			t.Errorf("superseded newer = %v, want 1", v)
		}
	})
}

// TestOrderNewerFailedKeepsOlder (#772 §4.2): a newer message that was sent but not delivered skips nothing.
func TestOrderNewerFailedKeepsOlder(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, busyFirst(2))
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		e.start(t, wopts{})
		m1 := l.add(t, l.msg("A"))
		e.parked(t, m1)
		m2 := l.add(t, l.msg("-A"))
		e.parked(t, m2)
		e.set(t, m1, setDue)
		waitFor(t, 30*time.Second, "the firing message", e.done(t, m1))
		e.set(t, m2, setDue)
		waitFor(t, 30*time.Second, "the resolved message", e.done(t, m2))
		if got := rc.said(t); got != "A | -A | A | -A" {
			t.Errorf("the receiver got %q, want firing, resolved, twice", got)
		}
	})
}

// TestOrderPassingTakesEnds (#772 §4.3): in an outage "A ended, B fires" is parked and "B, C fire" passes it.
// The message that passes also tells A's end, with its true time, and so do its payload, its members and its
// preview; the one it passed is skipped.
func TestOrderPassingTakesEnds(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, busyFirst(1))
		cp := e.hookPoint(t, rc.URL)
		l := e.laneQ(cp, "g")
		e.start(t, wopts{})
		n1 := l.msg("-A", "B")
		m1 := l.add(t, n1)
		e.parked(t, m1)
		n2 := l.msg("B", "C")
		if n2.CommonLabels["severity"] != "SEV3" {
			t.Fatalf("common labels %v before the takeover", n2.CommonLabels)
		}
		m2 := l.add(t, n2)
		waitFor(t, 30*time.Second, "the second message", e.done(t, m2))
		e.set(t, m1, setDue)
		waitFor(t, 30*time.Second, "the first message ends", e.done(t, m1))
		if got := rc.said(t); got != "B -A | B C -A" {
			t.Fatalf("the receiver got %q, want the second message with A's end", got)
		}
		e.wantSkipped(t, m1)
		raw := rc.all()[1].body
		b := readHook(t, raw)
		if b.Status != "firing" || !b.Alerts[2].EndsAt.Equal(*n1.Alerts[0].EndsAt) {
			t.Errorf("status %s, A ended at %v; want firing and %v", b.Status, b.Alerts[2].EndsAt, *n1.Alerts[0].EndsAt)
		}
		if _, ok := b.CommonLabels["severity"]; ok || b.CommonLabels["pulsus_state"] != "firing" {
			t.Errorf("common labels %v, want only what all three share", b.CommonLabels)
		}
		var stored notify.Notification
		if err := json.Unmarshal([]byte(storetest.QueryString(t, e.tdb.SuperURL, "SELECT payload::text FROM delivery_jobs WHERE id = $1", m2)), &stored); err != nil {
			t.Fatal(err)
		}
		if len(stored.Alerts) != 3 || stored.Alerts[2].Key != n1.Alerts[0].Key || len(stored.CommonAnnotations) != 0 {
			t.Errorf("the stored payload has %d alerts and common annotations %v, want A's end in it", len(stored.Alerts), stored.CommonAnnotations)
		}
		if got := storetest.QueryString(t, e.tdb.SuperURL, `SELECT string_agg(sent_as || ' ' || rule_id, ', ' ORDER BY rule_id) FROM alert_notifications
			WHERE job_id = $1`, m2); got != fmt.Sprintf("resolved %s, firing %s, firing %s", l.rule("A"), l.rule("B"), l.rule("C")) {
			t.Errorf("members %s", got)
		}
		if got := e.previewOf(t, cp, m2, stored); string(got) != string(raw) {
			t.Errorf("the preview is not the message sent:\n%s\n%s", got, raw)
		}
	})
}

// previewOf is the notification preview's body of a sent job (#709).
func (e *env) previewOf(t *testing.T, cp, id uuid.UUID, n notify.Notification) []byte {
	t.Helper()
	p, err := notify.NewPreviewer(notify.PreviewOptions{Templates: templates.New(), Secrets: e.sec, PublicURL: "https://dash.example.test"})
	if err != nil {
		t.Fatal(err)
	}
	loader, err := redact.NewLoader(redact.LoaderOptions{Logger: e.logger})
	if err != nil {
		t.Fatal(err)
	}
	var key [32]byte
	raw, _ := hex.DecodeString(storetest.QueryString(t, e.tdb.SuperURL, "SELECT encode(idem_key, 'hex') FROM delivery_jobs WHERE id = $1", id))
	copy(key[:], raw)
	var out notify.PreviewContact
	err = e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		pol, err := loader.PolicyFor(ctx, e.org, tx)
		if err != nil {
			return err
		}
		out, err = p.Render(ctx, tx, pol, notify.PreviewJob{Org: e.org, ContactPointID: cp, JobID: id, N: n, SentUID: "hook", SentKey: key}, 8)
		return err
	})
	if err != nil || len(out.Outputs) != 1 {
		t.Fatalf("preview: %d outputs, %v", len(out.Outputs), err)
	}
	return out.Outputs[0].Res.Body
}

// lastTry records the job as failed after its last attempt, answered with class and code (0: no answer).
func (e *env) lastTry(t *testing.T, id uuid.UUID, attempt, maxAttempts int, class string, code int, text string) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id,
		attempt, status, error_class, response_code, error, job_id, fencing)
		SELECT org_id, 13, now(), gen_random_uuid(), '\x00', 'default', '{}', contact_point_id, $2, 'failed', $3, nullif($4::bigint, 0), $5, id, 1
		FROM delivery_jobs WHERE id = $1`, id, attempt, class, code, text)
	e.set(t, id, "status = 'failed', done_at = now(), attempt = $2, max_attempts = $3, last_error = $4", attempt, maxAttempts, text)
}

// TestTakeEnds (#772 §4.3): which ends a message takes over when it is frozen, case by case. Nothing is sent:
// each run stops before its mark, and the stored payload is read. The messages before the last one are parked
// and unfrozen unless the case says otherwise.
func TestTakeEnds(t *testing.T) {
	const (
		frozen    = "body = '\\x7b7d', body_hash = sha256('\\x7b7d')"
		delivered = "status = 'delivered', done_at = now()"
	)
	type tcase struct {
		name string
		run  func(t *testing.T, e *env, l laneQ) uuid.UUID // enqueues the messages, the last one's id returned
		want string
	}
	// after is a case of the messages before, each then changed by its own set ("" none), and the last one.
	type before struct {
		msg []string
		set string
	}
	after := func(ms []before, last ...string) func(*testing.T, *env, laneQ) uuid.UUID {
		return func(t *testing.T, e *env, l laneQ) uuid.UUID {
			for _, m := range ms {
				id := l.add(t, l.msg(m.msg...))
				e.set(t, id, setParked)
				if m.set != "" {
					e.set(t, id, m.set)
				}
			}
			return l.add(t, l.msg(last...))
		}
	}
	// tried is a parked "A ended", then a message that took it over and failed after attempt of max.
	tried := func(attempt, maxAttempts int, class string, code int) func(*testing.T, *env, laneQ) uuid.UUID {
		return func(t *testing.T, e *env, l laneQ) uuid.UUID {
			e.set(t, l.add(t, l.msg("-A")), setParked)
			m2 := l.add(t, l.msg("B", "-A"))
			e.set(t, m2, frozen)
			e.lastTry(t, m2, attempt, maxAttempts, class, code, "send failed")
			return l.add(t, l.msg("B"))
		}
	}
	a, b := []string{"-A"}, []string{"-B"}
	cases := []tcase{
		{"1-previous-delivered", after([]before{{a, delivered}}, "B"), "B"},
		{"2a-refused", tried(1, 6, "http_status", 413), "B"},
		{"2b-used-up", tried(6, 6, "http_status", 503), "B -A"},
		{"3-two-unfrozen", after([]before{{a, ""}, {b, ""}}, "C"), "C -B -A"},
		{"4-frozen-with-a-taken-end", after([]before{{a, frozen}, {[]string{"B", "-A"}, frozen}}, "B"), "B -A"},
		{"4-stops-at-the-frozen-one", after([]before{{a, frozen}, {b, frozen}}, "C"), "C -B"},
		{"5-fired-again-since", after([]before{{a, ""}, {[]string{"A"}, ""}}, "B"), "B"},
		{"6-fires-here", after([]before{{a, ""}}, "A"), "A"},
		{"7-now-nodata", after([]before{{a, ""}}, "A/nodata"), "A/nodata -A"},
		{"8-before-a-delivered-restart", after([]before{{a, ""}, {[]string{"A"}, delivered}}, "B"), "B"},
		{"9-send-resolved-off", func(t *testing.T, e *env, l laneQ) uuid.UUID {
			l.cp = notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{NoSendResolved: true, Hook: notifytest.Hook{URL: "http://127.0.0.1:9"}})
			return after([]before{{a, ""}}, "B")(t, e, l)
		}, "B"},
		{"10-loaded-twice", func(t *testing.T, e *env, l laneQ) uuid.UUID {
			l.cp = notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{UID: "twice", Hook: notifytest.Hook{URL: "http://127.0.0.1:9"}})
			return after([]before{{a, ""}}, "B")(t, e, l)
		}, "B -A"},
		{"11-stuck", after([]before{{a, "last_error = '" + orderStuck + "'"}}, "B"), "B"},
		{"12-skipped", after([]before{{a, "status = 'expired', done_at = now(), last_error = '" + orderSuperseded + "'"}}, "B"), "B -A"},
		{"13-expired", after([]before{{a, ""}, {b, "status = 'expired', done_at = now(), last_error = 'not sent within delivery lifetime'"}}, "C"), "C"},
	}
	// token is a parked "A ended", then a message whose credential request failed for good with lastErr, before
	// any attempt; 401 is a last answer of the receiver that refused the token.
	token := func(lastErr string) func(*testing.T, *env, laneQ) uuid.UUID {
		return func(t *testing.T, e *env, l laneQ) uuid.UUID {
			e.set(t, l.add(t, l.msg("-A")), setParked)
			m2 := l.add(t, l.msg("B", "-A"))
			e.set(t, m2, frozen+", status = 'failed', done_at = now(), token_attempts = 6, last_error = $2", lastErr)
			return l.add(t, l.msg("B"))
		}
	}
	const usedUp = "status = 'failed', done_at = now(), last_error = 'send failed: token endpoint unreachable'"
	const refused = frozen + ", status = 'failed', done_at = now(), attempt = 1, last_error = 'send failed: receiver answered HTTP 413'"
	firing := []string{"A"}
	cases = append(cases, []tcase{
		{"15-token-endpoint-down", token("send failed: token endpoint unreachable (token_timeout)"), "B -A"},
		{"15-token-endpoint-refuses", token("send failed: token endpoint answered HTTP 400 (invalid_client)"), "B -A"},
		{"15-token-rejected", func(t *testing.T, e *env, l laneQ) uuid.UUID {
			e.set(t, l.add(t, l.msg("-A")), setParked)
			m2 := l.add(t, l.msg("B", "-A"))
			e.lastTry(t, m2, 6, 6, "http_status", 401, "send failed: receiver answered HTTP 401 (token_rejected)")
			return l.add(t, l.msg("B"))
		}, "B -A"},
		// An alert that still fires but is inhibited: no later message lists it.
		{"16-still-fires", after([]before{{firing, ""}}, "B", "~A"), "B A"},
		{"16-frozen", after([]before{{firing, ""}, {[]string{"B", "A"}, frozen}}, "C", "~A"), "C A"},
		{"16-in-a-resolved-message", after([]before{{firing, ""}}, "-B", "~A"), "A -B"},
		{"16-delivered-before", after([]before{{firing, delivered}}, "B", "~A"), "B"},
		{"16-refused", after([]before{{firing, ""}, {[]string{"B", "A"}, refused}}, "C", "~A"), "C"},
		{"16-past-a-failed-one", after([]before{{firing, ""}, {[]string{"B", "A"}, usedUp}}, "C", "~A"), "C A"},
		{"16-not-its-end", after([]before{{a, ""}, {firing, ""}}, "B", "~A"), "B A"},
		{"16-send-resolved-off", func(t *testing.T, e *env, l laneQ) uuid.UUID {
			l.cp = notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{NoSendResolved: true, Hook: notifytest.Hook{URL: "http://127.0.0.1:9"}})
			return after([]before{{[]string{"A", "-C"}, ""}}, "B", "~A")(t, e, l)
		}, "B A"},
		// A message read past was about A too, so an older end of A is no longer true.
		{"17-fired-again-in-a-failed-one", after([]before{{a, ""}, {firing, usedUp}}, "B"), "B"},
	}...)
	// The last attempt of a message that used up its attempts may still be a refusal: only one that the
	// worker would have retried is read past, as notify.Classify says.
	for _, x := range []struct {
		class secrets.SendClass
		code  int
	}{{secrets.ClassHTTPStatus, 302}, {secrets.ClassHTTPStatus, 400}, {secrets.ClassHTTPStatus, 401}, {secrets.ClassHTTPStatus, 408},
		{secrets.ClassHTTPStatus, 413}, {secrets.ClassHTTPStatus, 425}, {secrets.ClassHTTPStatus, 429}, {secrets.ClassHTTPStatus, 500},
		{secrets.ClassHTTPStatus, 599}, {secrets.ClassSMTPReply, 0}, {secrets.ClassSMTPReply, 450}, {secrets.ClassSMTPReply, 552},
		{secrets.ClassTimeout, 0}, {secrets.ClassDNS, 0}, {secrets.ClassConnectRefused, 0}, {secrets.ClassConnectionReset, 0},
		{secrets.ClassCanceled, 0}, {secrets.ClassTLS, 0}, {secrets.ClassInternal, 0}, {secrets.ClassBodyTooLarge, 0}} {
		want := "B"
		if k := notify.Classify(&secrets.SendError{Class: x.class, Status: x.code}, false).Kind; k == notify.KindRetryable || k == notify.KindRateLimited {
			want = "B -A"
		}
		cases = append(cases, tcase{fmt.Sprintf("14-only-attempt-%s-%d", x.class, x.code), tried(1, 1, string(x.class), x.code), want})
	}
	orderClusters(t, func(t *testing.T, e *env) {
		cp := e.hookPoint(t, "http://127.0.0.1:9")
		last := make([]uuid.UUID, len(cases))
		hooks := newOnJob()
		for i, tc := range cases {
			last[i] = tc.run(t, e, e.laneQ(cp, tc.name))
			if strings.HasPrefix(tc.name, "10-") {
				hooks.set(last[i])
			}
		}
		// A save between the secrets and the render makes the worker load the job twice.
		hooks.calls[notify.HookLoadTemplates] = func(n int, _ *notify.HookInfo) {
			if n == 1 {
				twice := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = 'twice'"))
				notifytest.UpdateContactPoint(t, e.db, e.sec, e.org, twice, "twice", notifytest.ContactPoint{UID: "twice", Hook: notifytest.Hook{URL: "http://127.0.0.1:9"}})
			}
		}
		e.start(t, wopts{at: func(p notify.HookPoint, info *notify.HookInfo) bool {
			return hooks.at(p, info) && p != notify.HookBeforeMark
		}})
		for i, tc := range cases {
			waitFor(t, 30*time.Second, tc.name+" to be frozen", func() bool { return len(e.job(t, last[i]).body) > 0 })
			b := readHook(t, []byte(storetest.QueryString(t, e.tdb.SuperURL, "SELECT payload::text FROM delivery_jobs WHERE id = $1", last[i])))
			fires := slices.ContainsFunc(strings.Fields(tc.want), func(s string) bool { return s[0] != '-' })
			if (b.Status == "firing") != fires {
				t.Errorf("%s: status %s", tc.name, b.Status)
			}
			if got := b.says(); got != tc.want {
				t.Errorf("%s: the message says %q, want %q", tc.name, got, tc.want)
			}
		}
		if n := hooks.count(notify.HookLoadTemplates); n != 2 {
			t.Errorf("10-loaded-twice: %d loads", n)
		}
	})
}

// TestOrderTakenHeldShown (#772 code review r2 #2): a message of one firing alert and twelve ended ones takes
// over an inhibited alert whose rule is paused. Slack and Teams list the first ones of a long message: the held
// alert, whose own page is skipped, is among them.
func TestOrderTakenHeldShown(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		e.start(t, wopts{})
		for kind, path := range map[string]string{"slack": "/services/T000/B000/x", "teams": "/workflows/x"} {
			rc := newReceiver(t, busyFirst(1))
			l := e.laneQ(notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Hook: notifytest.Hook{Kind: kind, URL: rc.URL + path}}), "g")
			l.rules = map[string]uuid.UUID{"Held rule": e.seedRule(t)}
			of := func(j *notifytest.Job) { j.IntegrationKind = kind }
			m1 := l.add(t, l.msg("Held rule"), of)
			e.parked(t, m1)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", l.rules["Held rule"])
			specs := []string{"Page", "~Held rule"}
			for i := range 12 {
				specs = append(specs, fmt.Sprint("-Ended ", i+1))
			}
			m2 := l.add(t, l.msg(specs...), of)
			waitFor(t, 30*time.Second, kind+": the message that passes", e.done(t, m2))
			body := string(rc.all()[1].body)
			if strings.Contains(body, "Ended 12") {
				t.Fatalf("%s: the message is not long enough to be cut: %s", kind, body)
			}
			if !strings.Contains(body, "Held rule") {
				t.Errorf("%s: the message does not show the held alert: %s", kind, body)
			}
		}
	})
}

// TestOrderCarriedToldOnce (#772 code review r2 #4): an inhibited alert was delivered long ago, and that message
// is pruned; a later message about it still waits. The one that passes does not tell the alert again.
func TestOrderCarriedToldOnce(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
			if i == 1 {
				busy(w)
			}
		})
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		e.start(t, wopts{})
		m0 := l.add(t, l.msg("A"))
		waitFor(t, 30*time.Second, "A's page", e.done(t, m0))
		m1 := l.add(t, l.msg("A"))
		e.parked(t, m1)
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM delivery_jobs WHERE id = $1", m0)
		m2 := l.add(t, l.msg("B", "~A"))
		waitFor(t, 30*time.Second, "B's page", e.done(t, m2))
		if got := rc.said(t); got != "A | A | B" {
			t.Errorf("the receiver got %q, want A not told again", got)
		}
	})
}

// TestOrderRefusedEnd (#772 §4.3): the receiver refuses (413) every body that names A. The refusal stops one
// message, not the later pages of the group: (i) A's own message; (ii) one that took over A's end from a
// parked message; (iii) the same when that was its only attempt. In (ii) and (iii) the parked message is due at
// once and refused as well, and B arrives before the next page (#790).
func TestOrderRefusedEnd(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		refuse := func(first int) func(int, http.ResponseWriter, *http.Request) {
			var n atomic.Int64
			return func(_ int, w http.ResponseWriter, r *http.Request) {
				switch b := r.Context().Value(bodyKey{}).([]byte); {
				case !strings.Contains(string(b), `"alertname":"A"`):
				case int(n.Add(1)) <= first:
					busy(w)
				default:
					w.WriteHeader(http.StatusRequestEntityTooLarge)
				}
			}
		}
		e.start(t, wopts{})
		rc := newBodyReceiver(t, refuse(0))
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		m1 := l.add(t, l.msg("-A"))
		waitFor(t, 30*time.Second, "A's message", e.done(t, m1))
		m2 := l.add(t, l.msg("B"))
		waitFor(t, 30*time.Second, "B's page", e.done(t, m2))
		if s := e.job(t, m2).status; s != "delivered" || rc.said(t) != "-A | B" {
			t.Errorf("(i) B's page is %s, the receiver got %q", s, rc.said(t))
		}
		for name, attempts := range map[string]int64{"(ii)": 6, "(iii)": 1} {
			rc := newBodyReceiver(t, refuse(1))
			l := e.laneQ(e.hookPoint(t, rc.URL), "g")
			m1 := l.add(t, l.msg("-A"))
			e.parked(t, m1)
			m2 := l.add(t, l.msg("B"), func(j *notifytest.Job) { j.MaxAttempts = attempts })
			waitFor(t, 30*time.Second, "the message that takes A's end", e.done(t, m2))
			if s := e.job(t, m2).status; s != "failed" {
				t.Errorf("%s the message with A's end is %s, want failed", name, s)
			}
			m3 := l.add(t, l.msg("B", "C"))
			waitFor(t, 30*time.Second, "the next page", e.done(t, m3))
			if s := e.job(t, m3).status; s != "delivered" {
				t.Errorf("%s the next page is %s, want delivered", name, s)
			}
			if got := rc.said(t); got != "-A | B -A | -A | B | B C" {
				t.Errorf("%s the receiver got %q", name, got)
			}
			if s := e.job(t, m1).status; s != "failed" {
				t.Errorf("%s A's message is %s, want failed", name, s)
			}
		}
	})
}

// bodyKey is the context key of a request's body in newBodyReceiver's answers.
type bodyKey struct{}

// newBodyReceiver is newReceiver whose answer can read the request's body.
func newBodyReceiver(t *testing.T, answer func(int, http.ResponseWriter, *http.Request)) *receiver {
	t.Helper()
	rc := &receiver{}
	rc.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		rc.mu.Lock()
		i := len(rc.reqs)
		rc.reqs = append(rc.reqs, req{at: time.Now(), header: r.Header.Clone(), body: b})
		rc.mu.Unlock()
		answer(i, w, r.WithContext(context.WithValue(r.Context(), bodyKey{}, b)))
	}))
	t.Cleanup(rc.Close)
	return rc
}

// refuseWrite makes Postgres refuse every update of the job that changes column; the result lifts it.
func (e *env) refuseWrite(t *testing.T, id uuid.UUID, column string) (lift func()) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `CREATE OR REPLACE FUNCTION itest_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'itest: refused'; END $$`)
	storetest.Exec(t, e.tdb.SuperURL, `CREATE TRIGGER itest_refuse BEFORE UPDATE ON delivery_jobs FOR EACH ROW WHEN (NEW.id = '`+id.String()+`'
		AND NEW.`+column+` IS DISTINCT FROM OLD.`+column+`) EXECUTE FUNCTION itest_refuse()`)
	return func() { storetest.Exec(t, e.tdb.SuperURL, "DROP TRIGGER itest_refuse ON delivery_jobs") }
}

// TestOrderStuckJob (#772 §4.2): a message whose body or whose mark can never be stored is parked once it is
// a minute old, and the next one goes without its end. A new one is tried on, and a drain only releases it.
func TestOrderStuckJob(t *testing.T) {
	short := func(j *notifytest.Job) { j.TimeoutMs = 1000 }
	const old = "created_at = now() - interval '2 minutes'"
	for _, column := range []string{"body", "attempt"} {
		t.Run(column, func(t *testing.T) {
			orderClusters(t, func(t *testing.T, e *env) {
				rc := newReceiver(t, status(http.StatusOK))
				l := e.laneQ(e.hookPoint(t, rc.URL), "g")
				m1 := l.add(t, l.msg("-A"), short)
				e.set(t, m1, old)
				e.refuseWrite(t, m1, column)
				m2 := l.add(t, l.msg("B"), short)
				e.start(t, wopts{})
				waitFor(t, 90*time.Second, "the next message", e.done(t, m2))
				if s := e.job(t, m1); s.status != "pending" || s.lastErr != orderStuck {
					t.Errorf("the first message is %s, %q; want pending, %q", s.status, s.lastErr, orderStuck)
				}
				if got := rc.said(t); got != "B" {
					t.Errorf("the receiver got %q, want B alone", got)
				}
			})
		})
	}
	t.Run("new", func(t *testing.T) {
		orderClusters(t, func(t *testing.T, e *env) {
			rc := newReceiver(t, status(http.StatusOK))
			l := e.laneQ(e.hookPoint(t, rc.URL), "g")
			m1 := l.add(t, l.msg("A"), short)
			lift := e.refuseWrite(t, m1, "body")
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "five claims", func() bool { return e.job(t, m1).token >= 5 })
			if s := e.job(t, m1); s.lastErr == orderStuck {
				t.Error("a new message is already stuck")
			}
			lift()
			waitFor(t, 10*time.Second, "the message, once it can be prepared", e.done(t, m1))
		})
	})
	t.Run("drain", func(t *testing.T) {
		orderClusters(t, func(t *testing.T, e *env) {
			l := e.laneQ(e.hookPoint(t, "http://127.0.0.1:9"), "g")
			m1 := l.add(t, l.msg("A"), short)
			e.set(t, m1, old+", claim_token = 10")
			loading, drained := make(chan struct{}), make(chan struct{})
			var once sync.Once
			r := e.start(t, wopts{at: func(p notify.HookPoint, _ *notify.HookInfo) bool {
				if p == notify.HookLoadTemplates {
					once.Do(func() { close(loading) })
					<-drained
				}
				return true
			}})
			<-loading
			ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
			defer cancel()
			time.AfterFunc(500*time.Millisecond, func() { close(drained) })
			_ = r.w.Shutdown(ctx)
			if n := storetest.QueryInt(t, e.tdb.SuperURL, `SELECT count(*) FROM delivery_jobs WHERE id = $1 AND claim_token = 11 AND done_at IS NULL
				AND claim_expires_at IS NULL AND due_at <= now() AND last_error IS NULL`, m1); n != 1 {
				t.Errorf("after the drain: %+v, want the claim released and nothing else", e.job(t, m1))
			}
		})
	})
}

// laneReceiver records, per group, the messages it accepted and whether two were ever open at once.
type laneReceiver struct {
	mu       sync.Mutex
	open     map[string]int
	accepted map[string][]string
	overlaps int
	n        int
}

// serve answers after hold; every third request with a 503 when flaky. Alerts are named "group#message".
func (lr *laneReceiver) serve(t *testing.T, hold time.Duration, flaky bool) *httptest.Server {
	lr.open, lr.accepted = map[string]int{}, map[string][]string{}
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var b hookBody
		if err := json.Unmarshal(raw, &b); err != nil || len(b.Alerts) == 0 {
			t.Errorf("body %s: %v", raw, err)
			return
		}
		group, msg, _ := strings.Cut(b.Alerts[0].Labels["alertname"], "#")
		lr.mu.Lock()
		lr.n++
		refuse := flaky && lr.n%3 == 0
		lr.open[group]++
		if lr.open[group] > 1 {
			lr.overlaps++
		}
		lr.mu.Unlock()
		time.Sleep(hold)
		lr.mu.Lock()
		lr.open[group]--
		if !refuse {
			lr.accepted[group] = append(lr.accepted[group], msg)
		}
		lr.mu.Unlock()
		if refuse {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	t.Cleanup(s.Close)
	return s
}

// TestOrderTwoWorkers (#772): two workers of 16 slots over 60 groups of 4 messages, every third answer a
// 503: in each group no request starts before the last one was answered, and all arrive in sequence.
func TestOrderTwoWorkers(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		var lr laneReceiver
		cp := e.hookPoint(t, lr.serve(t, 20*time.Millisecond, true).URL)
		var ids []uuid.UUID
		for i := range 60 {
			l := e.laneQ(cp, fmt.Sprint("g", i))
			for m := range 4 {
				ids = append(ids, l.add(t, l.msg(fmt.Sprintf("g%d#%d", i, m+1)), func(j *notifytest.Job) { j.MaxAttempts = 11 }))
			}
		}
		e.start(t, wopts{workers: 16})
		e.start(t, wopts{workers: 16})
		for _, id := range ids {
			waitFor(t, 2*time.Minute, "every message", e.done(t, id))
		}
		lr.mu.Lock()
		defer lr.mu.Unlock()
		if lr.overlaps > 0 {
			t.Errorf("%d requests started before the last one of their group was answered", lr.overlaps)
		}
		for i := range 60 {
			if got := strings.Join(lr.accepted[fmt.Sprint("g", i)], " "); got != "1 2 3 4" {
				t.Errorf("group %d got %s, want 1 2 3 4", i, got)
			}
		}
	})
}

// TestOrderMutualHold (#772 §4.2): a newer message passed a parked one that then falls due, so both are
// claimed. (i) The older marks first: it is held for the newer, then skipped. (ii) Both mark at once, 20
// times: never two in flight, and both end.
func TestOrderMutualHold(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		var lr laneReceiver
		cp := e.hookPoint(t, lr.serve(t, 100*time.Millisecond, false).URL)
		// both claims M1 and M2 of n groups at once, with every run stopped before its mark until its
		// channel is closed.
		type pair struct {
			m1, m2       uuid.UUID
			free1, free2 chan struct{}
		}
		both := func(t *testing.T, name string, n int) (ps []pair, stop func()) {
			t.Helper()
			ps = make([]pair, n)
			gate := map[uuid.UUID]chan struct{}{}
			for i := range ps {
				l := e.laneQ(cp, fmt.Sprint(name, i))
				p := pair{l.add(t, l.msg(fmt.Sprint(name, i, "#1"))), l.add(t, l.msg(fmt.Sprint(name, i, "#2"))), make(chan struct{}), make(chan struct{})}
				e.set(t, p.m1, setParked)
				gate[p.m1], gate[p.m2] = p.free1, p.free2
				ps[i] = p
			}
			// A failed test frees every run, or the workers never stop.
			var once sync.Once
			failed := make(chan struct{})
			free := func() { once.Do(func() { close(failed) }) }
			var waiting atomic.Int64
			var mu sync.Mutex
			seen := map[uuid.UUID]bool{}
			at := func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p != notify.HookBeforeMark {
					return true
				}
				mu.Lock()
				again := seen[info.Job]
				seen[info.Job] = true
				mu.Unlock()
				if !again {
					waiting.Add(1)
					select {
					case <-gate[info.Job]:
					case <-failed:
					}
				}
				return true
			}
			w1 := e.start(t, wopts{workers: n, at: at}) // no slot left for the older ones
			t.Cleanup(free)
			waitFor(t, 30*time.Second, "the newer messages at their marks", func() bool { return int(waiting.Load()) == n })
			for _, p := range ps {
				e.set(t, p.m1, setDue)
			}
			w2 := e.start(t, wopts{workers: n, at: at})
			t.Cleanup(free)
			waitFor(t, 30*time.Second, "the older messages at their marks", func() bool { return int(waiting.Load()) == 2*n })
			return ps, func() { w1.stop(); w2.stop() }
		}
		one, stop := both(t, "i", 1)
		p := one[0]
		close(p.free1)
		waitFor(t, 20*time.Second, "the older message is held", func() bool { return e.job(t, p.m1).lastErr == orderHeldNewer })
		close(p.free2)
		waitFor(t, 20*time.Second, "both end", func() bool { return e.done(t, p.m1)() && e.done(t, p.m2)() })
		if s := e.job(t, p.m2).status; s != "delivered" {
			t.Errorf("(i) the newer message is %s", s)
		}
		e.wantSkipped(t, p.m1)
		stop()
		ps, _ := both(t, "ii", 20)
		for _, p := range ps {
			close(p.free1)
			close(p.free2)
		}
		end := time.Now().Add(15 * time.Second)
		for _, p := range ps {
			waitFor(t, max(time.Until(end), time.Second), "both of each pair end", func() bool { return e.done(t, p.m1)() && e.done(t, p.m2)() })
			if s := e.job(t, p.m2).status; s != "delivered" {
				t.Errorf("(ii) a newer message is %s", s)
			}
		}
		lr.mu.Lock()
		defer lr.mu.Unlock()
		if lr.overlaps > 0 {
			t.Errorf("(ii) %d requests overlapped", lr.overlaps)
		}
	})
}

// TestOrderLostWorker (#772 §4.4): the worker dies after the firing message's (i) mark, (ii) send; another one
// resends it, under the same key, before the resolved one goes.
func TestOrderLostWorker(t *testing.T) {
	for _, tc := range []struct {
		name  string
		point notify.HookPoint
		want  string
	}{{"mark", notify.HookAfterMark, "A | -A"}, {"send", notify.HookAfterSend, "A | A | -A"}} {
		t.Run(tc.name, func(t *testing.T) {
			orderClusters(t, func(t *testing.T, e *env) {
				rc := newReceiver(t, status(http.StatusOK))
				l := e.laneQ(e.hookPoint(t, rc.URL), "g")
				short := func(j *notifytest.Job) { j.TimeoutMs = 1000 }
				m1 := l.add(t, l.msg("A"), short)
				m2 := l.add(t, l.msg("-A"), short)
				died := make(chan struct{})
				w1 := e.start(t, wopts{at: killAt(tc.point, 1, func() { close(died) })})
				select {
				case <-died:
				case <-time.After(20 * time.Second):
					t.Fatal("the first worker did not reach its end")
				}
				w1.kill()
				e.start(t, wopts{})
				waitFor(t, time.Minute, "both messages", func() bool { return e.done(t, m1)() && e.done(t, m2)() })
				if got := rc.said(t); got != tc.want {
					t.Errorf("the receiver got %q, want %q", got, tc.want)
				}
				if n := len(rc.keys()); n != 2 {
					t.Errorf("%d idempotency keys, want one a message", n)
				}
			})
		})
	}
}

// TestOrderOlderWorker (#772 §4.6): what a worker of an earlier release left in a lane: (i) the newer message
// delivered while the older waits, which is then skipped; (ii) the older skipped as soon as a newer one
// existed, whose end the newer one still tells.
func TestOrderOlderWorker(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, status(http.StatusOK))
		l := e.laneQ(e.hookPoint(t, rc.URL), "i")
		m1, m2 := l.add(t, l.msg("A")), l.add(t, l.msg("-A"))
		e.set(t, m2, "status = 'delivered', done_at = now()")
		e.start(t, wopts{})
		waitFor(t, 30*time.Second, "the older message ends", e.done(t, m1))
		if n := rc.count(); n != 0 {
			t.Errorf("(i) %d requests, want none", n)
		}
		e.wantSkipped(t, m1)
		l = e.laneQ(l.cp, "ii")
		m1 = l.add(t, l.msg("-A"))
		waitFor(t, 30*time.Second, "the older message", e.done(t, m1))
		e.set(t, m1, "status = 'expired', last_error = $2, done_at = now()", orderSuperseded)
		m2 = l.add(t, l.msg("B"))
		waitFor(t, 30*time.Second, "the newer message", e.done(t, m2))
		if got := rc.said(t); got != "-A | B -A" {
			t.Errorf("(ii) the receiver got %q, want A's end in the newer message", got)
		}
	})
}
