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
	"strings"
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
//   - an alert that a deadline found silenced isn't told as ended in the group that it left before it was told in the one where it is;
//   - an alert is told again only when a silence covered it since;
//   - an alert that a contact point was told ends there once, and never without having been told;
//   - an alert that was muted at a deadline and still fires is told within 6 s of the end of the mute, or within 5 minutes when a pause
//     or an inhibition held it back too, and at the end of a run every alert that fires was told;
//   - a message is marked to go after those of new alerts (after_mute) only when each alert that it tells for the first time was silenced since it
//     began, and each end in it is of an alert that it tells too;
//   - the end of an alert that a silence held back isn't told in the group that it left while the message that tells it where it is waits its turn;
//   - what a webhook hears last of an alert is true, in whatever order the messages after a silence are sent, singly or in digests;
//   - nobody ever gets news that is older than what was already sent to it about the group (ADR-0086 §10), of every kind that keeps an order;
//   - the marks that people see are those of the pods that run and of the silences that cover them now, after every pass;
//   - when all is over nothing is left open, and no mark is outside a window of its silence or beside another of the same.
//
// In every fourth run, and in most of those with digests, the messages after a silence wait for some steps, in others none does, or none is ever sent. In those with digests every message
// also waits for one of a few send tokens, and may be tried in vain (modelWorker).
//
// DASH_SILENCE_RUNS sets the runs per version of PostgreSQL (150), DASH_SILENCE_FIRST the first seed (0, a multiple of 5); a failure
// names its seed, and the environment of five seeds that it belongs to.
func TestSilenceNeverLoses(t *testing.T) { neverLoses(t, modelKinds, 0, 150) }

// TestSilenceNeverLosesFound: runs that once found a fault: two changes of the state between two deadlines; an alert that ended and began anew elsewhere, whose
// message was put behind those of new alerts; a digest after a silence that was sent before an older one with the page of the alert that it says is over; an end that was told while the message
// to another group waited in a digest on its way; one that was told so under a leader whose clock is behind, at a deadline in a state of the alert that was over by its events and of which no group had a copy;
// marks of an alert twice at one time, when under such a leader a state took the place of the one before.
func TestSilenceNeverLosesFound(t *testing.T) {
	t.Setenv("DASH_SILENCE_RUNS", "")
	t.Setenv("DASH_SILENCE_FIRST", "")
	neverLoses(t, foundKinds, 91310, 5)
	neverLoses(t, foundKinds, 70285, 5)
	neverLoses(t, digestKinds, 2020, 5)
	neverLoses(t, digestKinds, 2685, 5)
	neverLoses(t, digestKinds, 900175, 5)
	neverLoses(t, modelKinds, 125, 5)
}

// TestSilenceNeverLosesMoves: the same where alerts move between groups, by their state and by the policy, that are decided once a minute:
// so the end of a mute comes between the deadlines of both.
func TestSilenceNeverLosesMoves(t *testing.T) { neverLoses(t, moveKinds, 0, 60) }

// TestSilenceNeverLosesDigests: the same with rate limits, so the messages after a silence and those of new alerts wait in digests.
func TestSilenceNeverLosesDigests(t *testing.T) { neverLoses(t, digestKinds, 0, 80) }

func neverLoses(t *testing.T, kinds []modelKind, from, runs int) {
	for name, v := range map[string]*int{"DASH_SILENCE_RUNS": &runs, "DASH_SILENCE_FIRST": &from} {
		if n, err := strconv.Atoi(os.Getenv(name)); err == nil {
			*v = n
		}
	}
	const perEnv = 5
	for _, c := range storetest.Clusters(t) {
		for first := from; first < from+runs; first += perEnv {
			t.Run(fmt.Sprintf("%s/%d", c.Name, first), func(t *testing.T) {
				t.Parallel()
				m := newSilenceModel(t, c, kinds[first/perEnv%len(kinds)])
				for seed := first; seed < min(first+perEnv, from+runs); seed++ {
					if m.run(t, uint64(seed)); t.Failed() { //nolint:gosec // small
						return
					}
				}
			})
		}
	}
}

// modelKind is a way to route: the interim route or a policy, with a route by state, an inhibition by nodes, moves by the policy.
type modelKind struct {
	interim, byState, nodes, moves bool
	interval                       time.Duration
	limited                        bool   // one message in 40 s, so there are digests
	noWaits                        bool   // as the runs were before some messages waited
	hook                           string // the kind of the other integration, webhook if empty
}

// Every 5 s there is a regular deadline in every step, every minute most ends of a mute come between two.
var modelKinds = []modelKind{{interim: true, interval: 5 * time.Second}, {nodes: true, interval: 5 * time.Second}, {byState: true, interval: 5 * time.Second},
	{byState: true, nodes: true, moves: true, interval: 5 * time.Second}, {interim: true, interval: time.Minute}, {byState: true, interval: time.Minute}}

// foundKinds are the kinds as they were when the runs of TestSilenceNeverLosesFound found their faults.
var foundKinds = func() (out []modelKind) {
	for _, k := range modelKinds {
		k.noWaits = true
		out = append(out, k)
	}
	return out
}()

var moveKinds = []modelKind{{byState: true, moves: true, interval: time.Minute}, {moves: true, interval: time.Minute},
	{byState: true, nodes: true, moves: true, interval: time.Minute}}

// digestKinds have a limit of one message in 40 s, so most messages to a webhook, and to each other kind whose messages keep their order, go into digests, and wait for send tokens.
var digestKinds = []modelKind{{byState: true, interval: 5 * time.Second, limited: true}, {byState: true, interval: time.Minute, limited: true, hook: "slack"},
	{interim: true, interval: time.Minute, limited: true, hook: "email"}, {byState: true, moves: true, interval: time.Minute, limited: true, hook: "teams"},
	{interim: true, interval: 5 * time.Second, limited: true, hook: "push"}}

func (k modelKind) timing() Timing {
	return Timing{GroupWait: time.Second, GroupInterval: k.interval, RepeatInterval: 10 * time.Minute}
}

// tree is one of the policies of the kind.
func (k modelKind) tree(v int) string {
	routes, more := "", ""
	if k.byState {
		routes = byState
	}
	if v%2 == 1 {
		routes = `{"name":"moved","matchers":[{"name":"pod","op":"=","value":"shop-1"}],"receiver":"second"}`
	}
	if k.nodes {
		more = nodeMutes
	}
	return silTree(k.timing(), routes, more)
}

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
	kind   modelKind
	count  int
	sils   map[string]*modelSilence
	pods   map[byte]string // the state, "" when over
	nodes  map[byte]bool
	paused bool
	since  time.Time // of the pause
	last   string    // when the latest decision was made that was read
	seen   map[string]bool
	open   map[string]map[byte]bool // by contact point, the pods that the webhook was told and that have not ended there
	says   map[string]map[byte]string
	at     map[string]map[byte]time.Time // when it was told last
	pages  map[string]bool               // open incidents by thread
	podOf  map[string]byte
	cps    map[string]string
	trace  []string
	past   []modelStep
	worker modelWorker
	// quietSince is since when a silence covers the running pod without a break, by the database's clock; owed the pods that a deadline
	// found so, and the last time they were; settled when the deadlines of a leader before, whose clock was ahead, are over.
	quietSince, owed map[byte]time.Time
	free             map[byte]time.Time // since when nothing holds an owed one back
	was              map[byte]string    // the state then
	covered          map[byte]time.Time // when a pass last found it silenced
	slow             map[byte]bool      // a pause or a node held it back too: it is told within 5 minutes
	settled          time.Time
	// inPage are the pods that an incident lists, by thread. mutedSince is since when a silence covers the pod without a break, in whatever
	// state; heldBack the pods that every group had a deadline for meanwhile, until somebody is told that they fire; steady since when the
	// pod is in its state.
	inPage             map[string]map[byte]bool
	mutedSince, steady map[byte]time.Time
	heldBack           map[byte]bool
	began, over        map[byte]time.Time // since when the pod runs, in whatever state, and when it ended last by the leader's clock
}

// modelStep is the state from a time of the database on.
type modelStep struct {
	at    time.Time
	pods  map[byte]string
	nodes map[byte]bool
}

const modelPods = 4

func newSilenceModel(t *testing.T, c storetest.Cluster, kind modelKind) *silenceModel {
	t.Helper()
	x := newSilEnv(t, c, silOptions{interim: kind.interim, timing: kind.timing(), tree: kind.tree(0), env: []func(*envOptions){func(o *envOptions) { o.noWorker = true }}})
	m := &silenceModel{silEnv: x, kind: kind, last: "-infinity", seen: map[string]bool{}, sils: map[string]*modelSilence{}, pods: map[byte]string{}, nodes: map[byte]bool{},
		open: map[string]map[byte]bool{}, says: map[string]map[byte]string{}, at: map[string]map[byte]time.Time{}, pages: map[string]bool{},
		podOf: map[string]byte{}, cps: x.cpUIDs(t), quietSince: map[byte]time.Time{}, owed: map[byte]time.Time{}, free: map[byte]time.Time{}, was: map[byte]string{}, covered: map[byte]time.Time{}, slow: map[byte]bool{},
		inPage: map[string]map[byte]bool{}, mutedSince: map[byte]time.Time{}, steady: map[byte]time.Time{}, heldBack: map[byte]bool{}, began: map[byte]time.Time{}, over: map[byte]time.Time{}}
	for lh := byte(1); lh <= modelPods; lh++ {
		m.podOf[x.fpOf(lh)] = lh
	}
	m.setPoints(t)
	return m
}

// setPoints gives the contact points the kind's other integration and limit.
func (m *silenceModel) setPoints(t *testing.T) {
	t.Helper()
	if m.kind.hook != "" {
		storetest.Exec(t, m.tdb.SuperURL, "UPDATE contact_points SET integrations = replace(integrations::text, '\"webhook\"', to_json($1::text)::text)::jsonb", m.kind.hook)
	}
	if m.kind.limited {
		for _, cp := range []string{"oncall", "second"} {
			m.limit(t, uuid.MustParse(m.q("SELECT id::text FROM contact_points WHERE uid = $1", cp)), 1, 40)
		}
		m.activate(t)
	}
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
	return m.silencedNow(lh, state) || (m.kind.nodes && nodes[lh%2])
}

// mutedRun is whether the pod ran in every state that a deadline decided now can go by, and nobody may be told of any.
func (m *silenceModel) mutedRun(lh byte) bool {
	from := m.dbNow().Add(-m.kind.interval - 2*time.Second)
	for _, p := range slices.Backward(m.past) {
		if p.pods[lh] == "" || !m.held(lh, p.pods[lh], p.nodes) {
			return false
		}
		if p.at.Before(from) {
			return true
		}
	}
	return false
}

// untold is whether the pod runs, was held back by a silence, and nobody was told since, nor before in the state that it is in.
func (m *silenceModel) untold(lh byte, now time.Time) bool {
	state := m.pods[lh]
	if state == "" || !m.heldBack[lh] || now.Sub(m.steady[lh]) < 6*time.Second || now.Before(m.settled) {
		return false
	}
	for cp := range m.says {
		if m.says[cp][lh] == state {
			return false
		}
	}
	return true
}

// toldNow is whether somebody was told of the pod's state at now, before what is being read: so nothing muted it for the leader, whose clock
// may be behind the start of an inhibition.
func (m *silenceModel) toldNow(lh byte, now time.Time) bool {
	for cp := range m.says {
		if m.says[cp][lh] == m.pods[lh] && m.at[cp][lh].Equal(now) {
			return true
		}
	}
	return false
}

// openMarks are the open marks of the pods, and wantOpen those that there must be.
func (m *silenceModel) openMarks(t *testing.T) string {
	t.Helper()
	return m.q(`SELECT coalesce(string_agg(v, ' ' ORDER BY v COLLATE "C"), '') FROM (SELECT get_byte(a.labels_hash, 7) || ':' || a.state || ':' || s.uid AS v FROM silenced_alerts a
		JOIN silences s ON s.org_id = a.org_id AND s.id = a.silence_id WHERE a.org_id = $1 AND a.rule_id = $2 AND a.muted_to IS NULL) x`, uuid.UUID(m.org), m.pod)
}

func (m *silenceModel) wantOpen(now time.Time) string {
	var out []string
	for lh, state := range m.pods {
		for uid, s := range m.sils {
			if state != "" && s.covers(lh, state, now) {
				out = append(out, fmt.Sprintf("%d:%s:%s", lh, state, uid))
			}
		}
	}
	slices.Sort(out)
	return strings.Join(out, " ")
}

func (m *silenceModel) fail(t *testing.T, seed uint64, format string, a ...any) {
	t.Helper()
	for _, l := range m.trace {
		t.Log(l)
	}
	t.Fatalf("seed %d, %.0f s: %s", seed, m.dbNow().Sub(m.t0).Seconds(), fmt.Sprintf(format, a...))
}

// step runs a pass now and checks what it decided.
func (m *silenceModel) step(t *testing.T, seed uint64) {
	t.Helper()
	fail := func(format string, a ...any) {
		t.Helper()
		m.fail(t, seed, format, a...)
	}
	now := m.dbNow()
	m.past = append(m.past, modelStep{now, maps.Clone(m.pods), maps.Clone(m.nodes)})
	before := m.worker.waiting(t, m)
	m.henv.pass(t, m.d, m.w)
	if got, want := m.openMarks(t), m.wantOpen(now); got != want {
		fail("the open marks are %q, want %q", got, want)
	}
	rows := m.decided(t)
	waiting := m.worker.waiting(t, m)
	m.worker.step(t, m)
	for lh := byte(1); lh <= modelPods; lh++ {
		if state := m.pods[lh]; state != m.was[lh] || m.steady[lh].IsZero() {
			m.steady[lh] = now
		}
		if m.pods[lh] != "" && m.was[lh] == "" && m.clock.Now().After(m.over[lh]) { // else, by the clock of a leader behind the last one, it goes on from where it ended
			m.began[lh] = now
		}
	}
	var closed []map[byte]bool
	// What a decision closed is asked for once all of it was read: with an edited contact point it opens a new incident too, which lasts
	// until the silenced alerts of the old one end.
	over, decided := map[byte]bool{}, ""
	ask := func(decision string) {
		t.Helper()
		if decision == decided {
			return
		}
		for lh := range over {
			if m.untold(lh, now) {
				fail("the incident of pod %d is closed, which is %s and wasn't told anywhere since", lh, m.pods[lh])
			}
		}
		clear(over)
		decided = decision
	}
	for _, r := range rows {
		cp, kind := m.cps[r[0]], r[1]
		ask(r[3])
		var n notify.Notification
		if err := json.Unmarshal([]byte(r[2]), &n); err != nil {
			t.Fatal(err)
		}
		if kind == "pagerduty" {
			if n.Status == "firing" {
				m.pages[n.Thread] = true
				clear(over)
				if m.inPage[n.Thread] == nil {
					m.inPage[n.Thread] = map[byte]bool{}
				}
				for _, status := range []string{"resolved", "firing"} { // one that changed its state is in both
					for _, a := range n.Alerts {
						if lh := m.podOf[a.Fingerprint]; a.Status == status && status == "resolved" {
							delete(m.inPage[n.Thread], lh)
						} else if a.Status == status && lh != 0 {
							m.inPage[n.Thread][lh] = true
						}
					}
				}
			} else {
				maps.Copy(over, m.inPage[n.Thread])
				delete(m.inPage, n.Thread)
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
		for _, a := range n.Alerts { // an incident hears nothing while a silenced alert of it goes on
			if lh := m.podOf[a.Fingerprint]; a.Status != "firing" && !firing[lh] {
				delete(m.inPage[n.Thread], lh)
			}
		}
		again := n.Reason != "unmuted"
		for _, a := range n.Alerts {
			lh := m.podOf[a.Fingerprint]
			again = again || lh == 0 || a.Status == "firing" && m.covered[lh].After(m.at[cp][lh])
		}
		if !again {
			fail("%s is told again of alerts that no silence covered since", cp)
		}
		for _, a := range n.Alerts {
			lh := m.podOf[a.Fingerprint]
			isNew := a.Status == "firing" && m.says[cp][lh] == "" && m.covered[lh].Before(m.began[lh])
			if r[4] == "true" && lh != 0 && a.HeldRuleID == nil && (isNew || a.Status != "firing" && !firing[lh]) {
				fail("the message about pod %d (%s) is put behind others", lh, a.Status)
			}
		}
		for _, a := range n.Alerts {
			lh, state := m.podOf[a.Fingerprint], a.Labels["pulsus_state"]
			switch {
			case lh == 0 || a.HeldRuleID != nil:
			case a.Status == "firing":
				if m.silencedNow(lh, state) {
					fail("pod %d (%s) is told while it is silenced", lh, state)
				}
				m.open[cp][lh], m.says[cp][lh], m.at[cp][lh] = true, state, now
				if was := m.worker.tells[lh]; m.heldBack[lh] || was.cp == cp && was.state == state {
					m.worker.tells[lh] = modelTeller{cp: cp, state: state, key: r[5]}
				} else {
					delete(m.worker.tells, lh) // it moves as any other
				}
				delete(m.heldBack, lh) // from here on it moves as any other
			case m.mutedRun(lh) && !m.toldNow(lh, now):
				fail("the end of pod %d is told, which is %s and muted", lh, m.pods[lh])
			case firing[lh]:
			case m.untold(lh, now):
				fail("the end of pod %d is told to %s, which is %s and wasn't told anywhere since", lh, cp, m.pods[lh])
			case m.worker.unheard(lh, cp, m.pods[lh], before, waiting):
				fail("the end of pod %d is told to %s, which is %s, and the message that tells it to %s waits", lh, cp, m.pods[lh], m.worker.tells[lh].cp)
			default:
				if !m.open[cp][lh] {
					fail("the end of pod %d is told to %s, which wasn't told that it fires", lh, cp)
				}
				delete(m.open[cp], lh)
				delete(m.says[cp], lh)
			}
		}
	}
	ask("")
	for _, told := range closed {
		for lh := range told {
			if len(m.pages) == 0 && m.mutedRun(lh) && !m.kind.moves {
				fail("the incident of pod %d, which is %s and muted, is closed", lh, m.pods[lh])
			}
		}
	}
	// What the silences held back at a deadline is told once they don't.
	for lh := byte(1); lh <= modelPods; lh++ {
		state := m.pods[lh]
		if state == "" {
			delete(m.quietSince, lh)
			delete(m.owed, lh)
			delete(m.mutedSince, lh)
			delete(m.heldBack, lh)
			delete(m.was, lh)
			continue
		}
		if was := m.was[lh]; was != state {
			// A state that no silence covers is a new alert: it may wait for the deadline of its group. One that has a group of its own
			// is owed there if a deadline found the alert silenced before, else once one there does.
			m.was[lh] = state
			if m.kind.byState || !m.silencedNow(lh, state) {
				delete(m.quietSince, lh)
			}
			if !m.silencedNow(lh, state) {
				delete(m.owed, lh)
				delete(m.free, lh)
			}
		}
		if m.silencedNow(lh, state) {
			m.covered[lh] = now
			delete(m.free, lh)
			if m.paused { // no deadline is decided
				delete(m.quietSince, lh)
				delete(m.mutedSince, lh)
				continue
			}
			if m.quietSince[lh].IsZero() {
				m.quietSince[lh] = now
			}
			if m.mutedSince[lh].IsZero() {
				m.mutedSince[lh] = now
			}
			if now.After(m.settled) {
				if now.Sub(m.quietSince[lh]) > m.kind.interval+2*time.Second {
					m.owed[lh] = now
				}
				if now.Sub(m.mutedSince[lh]) > m.kind.interval+2*time.Second {
					m.heldBack[lh] = true
				}
			}
			continue
		}
		delete(m.quietSince, lh)
		delete(m.mutedSince, lh)
		last, ok := m.owed[lh]
		if !ok {
			continue
		}
		if m.paused || m.kind.nodes && m.nodes[lh%2] {
			m.slow[lh] = true
			delete(m.free, lh)
			continue
		}
		if now.Before(m.settled) {
			continue
		}
		within := 5 * time.Second
		if m.slow[lh] {
			within = maxLookWait + 5*time.Second
		}
		told := false
		for cp := range m.says {
			told = told || m.says[cp][lh] == state && m.at[cp][lh].After(last)
		}
		switch free := m.free[lh]; {
		case told:
			delete(m.owed, lh)
			delete(m.free, lh)
			delete(m.slow, lh)
		case free.IsZero():
			m.free[lh] = now
		case now.Sub(free) >= within:
			fail("pod %d is %s, was silenced until %.0f and nobody was told since", lh, state, last.Sub(m.t0).Seconds())
		}
	}
}

func (m *silenceModel) run(t *testing.T, seed uint64) {
	t.Helper()
	r := rand.New(rand.NewPCG(seed, 98)) //nolint:gosec // reproducible scenarios, not a secret
	m.trace, m.past = nil, nil
	m.worker = newModelWorker(seed, m.kind)
	// tick moves the time on and runs two passes: at the changes, and once the deadlines after them are due.
	tick := func() {
		t.Helper()
		m.step(t, seed)
		m.clock.Add(6 * time.Second)
		m.step(t, seed)
		m.clock.Add(time.Second)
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
		if to == "" {
			m.over[lh] = m.clock.Now()
		}
		emit(lh, to)
	}
	skew := func(d int) {
		now := m.dbNow()
		if ahead := m.skew - time.Duration(d)*time.Second; ahead > 0 {
			m.settled = now.Add(ahead + m.kind.interval + 2*time.Second)
		}
		m.skew = time.Duration(d) * time.Second
		m.clock.Set(now.Add(m.skew))
	}
	resume := func() {
		m.logf("resumed")
		m.paused = false
		clear(m.quietSince) // the deadlines from here on count
		clear(m.mutedSince)
		for lh := range m.owed { // the silence may have ended in the pause
			m.slow[lh] = true
		}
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
				s.until = s.from.Add(time.Duration(1+r.IntN(150)) * time.Second)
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
			case v < 86:
				m.logf("the contact point is edited")
				if m.kind.hook != "" { // the settings are a webhook's
					storetest.Exec(t, m.tdb.SuperURL, "UPDATE contact_points SET integrations = replace(integrations::text, to_json($1::text)::text, '\"webhook\"')::jsonb", m.kind.hook)
				}
				m.editDefault(t)
				m.setPoints(t)
			case v < 90:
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
				if m.kind.moves {
					v := r.IntN(2)
					m.logf("policy %d", v)
					m.put(t, m.org, m.kind.tree(v))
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
	for range 5 + int(2*(m.kind.interval+30*time.Second)/(7*time.Second)) {
		tick()
	}
	for uid, s := range m.sils {
		if s.until.After(m.dbNow()) {
			m.logf("%s is ended", uid)
			m.end(t, uid)
			s.until = m.dbNow()
		}
	}
	tick()
	tick()
	m.worker.all(t, m)
	m.worker.lastWord(t, m, seed)
	for lh, state := range m.pods {
		known := state == ""
		for cp := range m.says {
			known = known || m.says[cp][lh] == state
		}
		if !known {
			m.fail(t, seed, "pod %d is %s and nobody was told", lh, state)
		}
	}
	for lh := byte(1); lh <= modelPods; lh++ {
		set(lh, "")
	}
	for range 3 + int(2*m.kind.interval/(7*time.Second)) {
		tick()
	}
	m.worker.all(t, m)
	m.worker.lastWord(t, m, seed)
	if !m.kind.moves { // a contact point that the policy left isn't told in chat
		for cp, open := range m.open {
			if len(open) != 0 {
				m.fail(t, seed, "all is over, and %s was never told the end of %v", cp, open)
			}
		}
	}
	m.open, m.says, m.at = map[string]map[byte]bool{}, map[string]map[byte]string{}, map[string]map[byte]time.Time{}
	clear(m.inPage)
	if len(m.pages) != 0 {
		m.fail(t, seed, "all is over and %d incidents are open", len(m.pages))
	}
	for what, sql := range map[string]string{"groups": "SELECT count(*) FROM notify_groups WHERE org_id = $1",
		"open marks": "SELECT count(*) FROM silenced_alerts WHERE org_id = $1 AND muted_to IS NULL",
		"marks outside a window of their silence": `SELECT count(*) FROM silenced_alerts a WHERE a.org_id = $1 AND (a.muted_to <= a.muted_from OR a.muted_from < a.starts_at OR NOT EXISTS (SELECT 1
			FROM silence_windows w WHERE w.org_id = a.org_id AND w.silence_id = a.silence_id AND w.starts_at <= a.muted_from AND w.ends_at >= a.muted_to))`,
		"marks twice at one time": `SELECT count(*) FROM silenced_alerts a JOIN silenced_alerts b USING (org_id, rule_id, labels_hash, silence_id)
			WHERE a.org_id = $1 AND a.ctid <> b.ctid AND a.muted_from < b.muted_to AND b.muted_from < a.muted_to`,
		"open lineages": "SELECT count(*) FROM nflog_lineages WHERE org_id = $1 AND closed_at IS NULL"} {
		if n := m.n(t, sql, uuid.UUID(m.org)); n != 0 {
			m.fail(t, seed, "all is over and there are %d %s", n, what)
		}
	}
	clear(m.sils)
}
