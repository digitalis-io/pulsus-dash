//go:build itest

package dispatch

import (
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"os"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestSilenceNeverLoses (ADR-0098): random runs of alerts that fire, change their state and end, while silences are saved, extended,
// narrowed, ended and expire, rules are paused, nodes inhibit their pods, contact points are edited, policies move alerts and
// leaders change, with clocks up to 30 s off. A model that knows only the states, the silences and the messages checks them:
//
//   - no message tells an alert that is muted when it is decided;
//   - no message tells the end of an alert, and no incident closes for good, while the alert runs muted;
//   - an alert that a contact point was told ends there once, and never without having been told;
//   - at the end every alert that fires was told, those that came out of a mute since its end;
//   - when all is over nothing is left open.
//
// DASH_SILENCE_RUNS sets the runs per version of PostgreSQL (150); a failure names its seed.
func TestSilenceNeverLoses(t *testing.T) {
	runs := 150
	if n, err := strconv.Atoi(os.Getenv("DASH_SILENCE_RUNS")); err == nil {
		runs = n
	}
	const perEnv = 10
	for _, c := range storetest.Clusters(t) {
		for first := 0; first < runs; first += perEnv {
			t.Run(fmt.Sprintf("%s/%d", c.Name, first), func(t *testing.T) {
				t.Parallel()
				kind := first / perEnv % 4
				m := newSilenceModel(t, c, kind)
				for seed := first; seed < min(first+perEnv, runs); seed++ {
					if m.run(t, uint64(seed)); t.Failed() { //nolint:gosec // small
						return
					}
				}
			})
		}
	}
}

// silTimingFast has a regular deadline in every step.
var silTimingFast = Timing{GroupWait: time.Second, GroupInterval: 5 * time.Second, RepeatInterval: 10 * time.Minute}

// modelSilence is a silence as the model knows it: whom it covers, and until when, by the database's clock.
type modelSilence struct {
	pod         byte // 0: every pod
	state       string
	from, until time.Time
}

func (s modelSilence) covers(lh byte, state string, now time.Time) bool {
	return (s.pod == 0 || s.pod == lh) && (s.state == "" || s.state == state) && !s.from.After(now) && s.until.After(now)
}

type silenceModel struct {
	*silEnv
	kind   int // 0 interim; 1 one group; 2 a route by state; 3 that, with moves by the policy
	count  int
	sils   map[string]*modelSilence
	pods   map[byte]string // the state, "" when over
	nodes  map[byte]bool
	paused bool
	since  time.Time // of the pause
	seen   int
	open   map[string]map[byte]bool // by contact point, the pods that the webhook was told and that have not ended there
	says   map[string]map[byte]string
	at     map[string]map[byte]time.Time // when it was told last
	pages  map[string]bool               // open incidents by thread
	podOf  map[string]byte
	cps    map[string]string
	trace  []string
}

const modelPods = 4

func newSilenceModel(t *testing.T, c storetest.Cluster, kind int) *silenceModel {
	t.Helper()
	x := newSilEnv(t, c, silOptions{interim: kind == 0, timing: silTimingFast, tree: modelTree(kind, 0), env: []func(*envOptions){func(o *envOptions) { o.noWorker = true }}})
	m := &silenceModel{silEnv: x, kind: kind, sils: map[string]*modelSilence{}, pods: map[byte]string{}, nodes: map[byte]bool{},
		open: map[string]map[byte]bool{}, says: map[string]map[byte]string{}, at: map[string]map[byte]time.Time{}, pages: map[string]bool{},
		podOf: map[string]byte{}, cps: x.cpUIDs(t)}
	for lh := byte(1); lh <= modelPods; lh++ {
		m.podOf[x.fpOf(lh)] = lh
	}
	return m
}

// modelTree is one of the policies of a kind.
func modelTree(kind, v int) string {
	routes := ""
	if kind >= 2 {
		routes = byState
	}
	if v%2 == 1 {
		routes = `{"name":"moved","matchers":[{"name":"pod","op":"=","value":"shop-1"}],"receiver":"second"}`
	}
	return silTree(silTimingFast, routes, nodeMutes)
}

func (m *silenceModel) logf(format string, a ...any) {
	m.trace = append(m.trace, fmt.Sprintf("%6.0fs leader, %6.0fs database: ", m.clock.Now().Sub(m.t0).Seconds(), m.dbNow().Sub(m.t0).Seconds())+fmt.Sprintf(format, a...))
}

func (m *silenceModel) silencedNow(lh byte, state string) bool {
	for _, s := range m.sils {
		if s.covers(lh, state, m.dbNow()) {
			return true
		}
	}
	return false
}

// held is whether nobody may be told of the pod in the state.
func (m *silenceModel) held(lh byte, state string, nodes map[byte]bool) bool {
	return m.silencedNow(lh, state) || (m.kind != 0 && nodes[lh%2])
}

// step runs a pass now and checks what it decided; pods and nodes are as they were before the changes of this step.
func (m *silenceModel) step(t *testing.T, seed uint64, pods map[byte]string, nodes map[byte]bool) {
	t.Helper()
	m.henv.pass(t, m.d, m.w)
	fail := func(format string, a ...any) {
		t.Helper()
		for _, l := range m.trace {
			t.Log(l)
		}
		t.Fatalf("seed %d: %s", seed, fmt.Sprintf(format, a...))
	}
	// Silent throughout: it ran before this step and runs now, and nobody may be told of either.
	mutedRun := func(lh byte) bool {
		return pods[lh] != "" && m.pods[lh] != "" && m.held(lh, pods[lh], nodes) && m.held(lh, m.pods[lh], m.nodes) && m.held(lh, pods[lh], m.nodes) &&
			m.held(lh, m.pods[lh], nodes)
	}
	rows, err := m.super.Rows(`SELECT contact_point_id::text, integration_kind, payload::text FROM delivery_jobs WHERE org_id = $1 AND kind = 'notification'
		ORDER BY created_at, id OFFSET $2`, uuid.UUID(m.org), m.seen)
	if err != nil {
		t.Fatal(err)
	}
	m.seen += len(rows)
	var closed []map[byte]bool
	for _, r := range rows {
		cp, kind := m.cps[r[0]], r[1]
		var n notify.Notification
		if err := json.Unmarshal([]byte(r[2]), &n); err != nil {
			t.Fatal(err)
		}
		if kind == "pagerduty" {
			if n.Status == "firing" {
				m.pages[n.Thread] = true
			} else {
				if m.pages[n.Thread] {
					closed = append(closed, maps.Clone(m.open[cp]))
				}
				delete(m.pages, n.Thread)
			}
			continue
		}
		if m.open[cp] == nil {
			m.open[cp], m.says[cp], m.at[cp] = map[byte]bool{}, map[byte]string{}, map[byte]time.Time{}
		}
		var said string
		firing := map[byte]bool{}
		for _, a := range n.Alerts {
			said += fmt.Sprintf(" %d:%s:%s", m.podOf[a.Fingerprint], a.Labels["pulsus_state"], a.Status)
			if a.Status == "firing" {
				firing[m.podOf[a.Fingerprint]] = true
			}
		}
		m.logf("%s hears %s, %s:%s", cp, n.Reason, n.Status, said)
		for _, a := range n.Alerts {
			lh, state := m.podOf[a.Fingerprint], a.Labels["pulsus_state"]
			switch {
			case lh == 0 || a.HeldRuleID != nil:
			case a.Status == "firing":
				if m.silencedNow(lh, state) {
					fail("pod %d (%s) is told while it is silenced", lh, state)
				}
				m.open[cp][lh], m.says[cp][lh], m.at[cp][lh] = true, state, m.clock.Now()
			case mutedRun(lh):
				fail("the end of pod %d is told, which is %s and muted", lh, m.pods[lh])
			case firing[lh]:
			default:
				if !m.open[cp][lh] {
					fail("the end of pod %d is told to %s, which wasn't told that it fires", lh, cp)
				}
				delete(m.open[cp], lh)
				delete(m.says[cp], lh)
			}
		}
	}
	for _, told := range closed {
		for lh := range told {
			if len(m.pages) == 0 && mutedRun(lh) && m.kind != 3 {
				fail("the incident of pod %d, which is %s and muted, is closed", lh, m.pods[lh])
			}
		}
	}
}

func (m *silenceModel) run(t *testing.T, seed uint64) {
	t.Helper()
	r := rand.New(rand.NewPCG(seed, 98)) //nolint:gosec // reproducible scenarios, not a secret
	m.trace = nil
	pods, nodes := maps.Clone(m.pods), maps.Clone(m.nodes)
	// tick moves the time on and runs two passes: at the changes, and once the deadlines after them are due.
	tick := func() {
		t.Helper()
		m.step(t, seed, pods, nodes)
		m.clock.Add(6 * time.Second)
		m.step(t, seed, maps.Clone(m.pods), maps.Clone(m.nodes))
		m.clock.Add(time.Second)
		pods, nodes = maps.Clone(m.pods), maps.Clone(m.nodes)
	}
	emit := func(lh byte, to string) {
		if to == "" {
			to = "resolved"
		}
		m.emitL(t, m.org, m.pod, lh, to, m.clock.Now(), map[string]string{"app": "shop", "pod": fmt.Sprintf("shop-%d", lh), "node": fmt.Sprintf("n%d", lh%2)})
	}
	set := func(lh byte, to string) {
		if m.pods[lh] == to {
			return
		}
		m.logf("pod %d is %q", lh, to)
		m.pods[lh] = to
		emit(lh, to)
	}
	skew := func(d int) {
		now := m.dbNow()
		m.skew = time.Duration(d) * time.Second
		m.clock.Set(now.Add(m.skew))
	}
	resume := func() {
		m.logf("resumed")
		m.paused = false
		now := maxTime(m.clock.Now(), m.since) // the clock of this leader may be behind
		m.resumeAt(t, m.pod, now)
		for lh, st := range m.pods {
			if st != "" {
				emit(lh, st)
			}
		}
		m.settleAt(t, m.pod, now)
	}
	pick := func() (string, bool) {
		var live []string
		for uid, s := range m.sils {
			if s.until.After(m.dbNow()) {
				live = append(live, uid)
			}
		}
		if len(live) == 0 {
			return "", false
		}
		slices.Sort(live)
		return live[r.IntN(len(live))], true
	}
	for range 30 {
		m.clock.Add(time.Duration(r.IntN(20)) * time.Second)
		for range 1 + r.IntN(2) {
			switch v := r.IntN(100); {
			case v < 38:
				if !m.paused {
					set(byte(1+r.IntN(modelPods)), []string{"", "firing", "firing", "nodata", "error"}[r.IntN(5)]) //nolint:gosec // small
				}
			case v < 58:
				m.count++
				uid, now := fmt.Sprintf("s-%d", m.count), m.dbNow()
				s := &modelSilence{from: now}
				scope := podsScope
				switch r.IntN(4) {
				case 0:
					scope = `{"everything":true}`
				case 1:
					s.state = "firing"
					scope = `{"rules":["pod-not-ready"],"conditions":[{"label":"pulsus_state","op":"is","values":["firing"]}]}`
				case 2:
					s.pod = byte(1 + r.IntN(modelPods)) //nolint:gosec // small
					scope = podScope(s.pod)
				}
				if r.IntN(3) == 0 {
					s.from = now.Add(time.Duration(r.IntN(30)) * time.Second)
				}
				s.until = s.from.Add(time.Duration(1+r.IntN(90)) * time.Second)
				if err := m.trySilence(itestCtx(t), uid, scope, s.from, s.until); err != nil {
					t.Fatal(err)
				}
				m.sils[uid] = s
				m.logf("%s: %s from %.0f until %.0f", uid, scope, s.from.Sub(m.t0).Seconds(), s.until.Sub(m.t0).Seconds())
			case v < 66:
				if uid, ok := pick(); ok {
					m.logf("%s is ended", uid)
					m.end(t, uid)
					m.sils[uid].until = m.dbNow()
				}
			case v < 71:
				if uid, ok := pick(); ok {
					m.logf("%s is extended", uid)
					m.extend(t, uid, 1)
					m.sils[uid].until = m.sils[uid].until.Add(time.Minute)
				}
			case v < 75:
				if uid, ok := pick(); ok {
					m.logf("%s covers pod 1 only", uid)
					m.rescope(t, uid, podScope(1))
					m.sils[uid].pod, m.sils[uid].state = 1, ""
				}
			case v < 81:
				n := byte(r.IntN(2)) //nolint:gosec // small
				m.nodes[n] = !m.nodes[n]
				m.logf("node %d is down: %v", n, m.nodes[n])
				m.nodeIs(t, 100+n, fmt.Sprintf("n%d", n), map[bool]string{true: "firing", false: "resolved"}[m.nodes[n]], int(m.clock.Now().Sub(m.t0).Seconds()))
			case v < 85:
				m.logf("the contact point is edited")
				m.editDefault(t)
			case v < 89:
				if m.paused {
					resume()
					continue
				}
				m.logf("paused")
				m.paused, m.since = true, m.clock.Now()
				m.pauseAt(t, m.pod, m.clock.Now())
				for lh, st := range m.pods {
					if st != "" {
						emit(lh, "paused")
					}
				}
			case v < 97:
				if d := []int{0, 0, 30, -30}[r.IntN(4)]; d != 0 {
					skew(d)
				}
				m.takeOver(t)
				m.logf("a new leader, %v ahead", m.skew)
			default:
				if m.kind == 3 {
					v := r.IntN(2)
					m.logf("policy %d", v)
					m.put(t, m.org, modelTree(m.kind, v))
				}
			}
		}
		tick()
	}
	// The mutes end. Who fires was told, and who comes out of a mute was told since.
	skew(0)
	m.takeOver(t)
	if m.paused {
		resume()
	}
	for n, down := range m.nodes {
		if down {
			m.nodes[n] = false
			m.nodeIs(t, 100+n, fmt.Sprintf("n%d", n), "resolved", int(m.clock.Now().Sub(m.t0).Seconds()))
		}
	}
	for range 12 {
		tick()
	}
	marked := map[byte]bool{}
	marks, err := m.super.Rows("SELECT get_byte(alert_key, 23)::text FROM notify_alerts WHERE org_id = $1 AND muted_by IS NOT NULL AND ends_at IS NULL", uuid.UUID(m.org))
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range marks {
		n, _ := strconv.Atoi(row[0])
		marked[byte(n)] = true //nolint:gosec // a byte
	}
	over := m.clock.Now()
	for uid, s := range m.sils {
		if s.until.After(m.dbNow()) {
			m.logf("%s is ended", uid)
			m.end(t, uid)
			s.until = m.dbNow()
		}
	}
	tick()
	for lh, state := range m.pods {
		known, since := false, false
		for cp := range m.says {
			known = known || m.says[cp][lh] == state
			since = since || (m.says[cp][lh] == state && !m.at[cp][lh].Before(over))
		}
		if state != "" && (!known || marked[lh] && !since) {
			for _, l := range m.trace {
				t.Log(l)
			}
			t.Fatalf("seed %d: pod %d is %s and nobody was told (known %v, muted until now %v)", seed, lh, state, known, marked[lh])
		}
	}
	for lh := byte(1); lh <= modelPods; lh++ {
		set(lh, "")
	}
	for range 3 {
		tick()
	}
	if m.kind != 3 { // a contact point that the policy left isn't told in chat
		for cp, open := range m.open {
			if len(open) != 0 {
				for _, l := range m.trace {
					t.Log(l)
				}
				t.Fatalf("seed %d: all is over, and %s was never told the end of %v", seed, cp, open)
			}
		}
	}
	m.open, m.says, m.at = map[string]map[byte]bool{}, map[string]map[byte]string{}, map[string]map[byte]time.Time{}
	if len(m.pages) != 0 {
		for _, l := range m.trace {
			t.Log(l)
		}
		t.Fatalf("seed %d: all is over and %d incidents are open", seed, len(m.pages))
	}
	for what, sql := range map[string]string{"groups": "SELECT count(*) FROM notify_groups WHERE org_id = $1",
		"open lineages": "SELECT count(*) FROM nflog_lineages WHERE org_id = $1 AND closed_at IS NULL"} {
		if n := m.henv.n(t, sql, uuid.UUID(m.org)); n != 0 {
			t.Fatalf("seed %d: all is over and there are %d %s", seed, n, what)
		}
	}
	clear(m.sils)
}
