//go:build itest

package dispatch

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"math"
	mrand "math/rand/v2"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestNobodyHearsAnUnseenEnd (itest:data-gone-random, T16-003): random runs of a rule with one or three series, whose values are bad, fine or NaN, which
// have no data (some of them counts of log lines, which are 0 then), and whose queries fail, with checks that never ran, while the rule is paused, edited, deleted and restored, silences begin and end, the contact
// point is edited and leaders change. The states are those of the evaluator's core, the messages those of the dispatcher. A model that knows only
// what the checks found, and the messages, says what must be so:
//
//   - nobody is told that an alert is over, by a message or by the end of its incident, before a check found it fine, unless the rule was deleted;
//   - what was told and wasn't seen fine has its incident open, and never a second one beside it;
//   - what five checks in a row found bad fires, so no alert is lost;
//   - a rule that doesn't tell of missing data never does;
//   - once things stand still, each alert that runs was told as it is, and each that is fine as over;
//   - what never comes back is forgotten here after 7 days, and nothing is closed outside; and when all is fine, nothing is left open.
//
// DASH_GONE_RUNS sets the runs per version of PostgreSQL (60), DASH_GONE_FIRST the first seed, a multiple of 5.
func TestNobodyHearsAnUnseenEnd(t *testing.T) { unseenRuns(t, 0, 60, true) }

// TestNobodyHearsAnUnseenEndFound: the runs that found a fault: an alert without data, seen fine at last, was told once more as open by a deadline between
// the two; and an Error that people were told of was over without a word, since the rule had stopped telling of the missing data before it, or had been
// deleted and restored meanwhile. They knew no NaN.
func TestNobodyHearsAnUnseenEndFound(t *testing.T) {
	t.Setenv("DASH_GONE_RUNS", "")
	t.Setenv("DASH_GONE_FIRST", "")
	unseenRuns(t, 145, 5, false)
	unseenRuns(t, 230, 5, false)
	unseenRuns(t, 7040, 5, false)
}

func unseenRuns(t *testing.T, from, runs int, nan bool) {
	for name, v := range map[string]*int{"DASH_GONE_RUNS": &runs, "DASH_GONE_FIRST": &from} {
		if n, err := strconv.Atoi(os.Getenv(name)); err == nil {
			*v = n
		}
	}
	const perEnv = 5
	for _, c := range storetest.Clusters(t) {
		for first := from; first < from+runs; first += perEnv {
			t.Run(fmt.Sprintf("%s/%d", c.Name, first), func(t *testing.T) {
				t.Parallel()
				m := &goneModel{silEnv: newSilEnv(t, c, silOptions{interim: first/perEnv%2 == 0, env: []func(*envOptions){noWorker}}), sils: map[string]time.Time{}, nan: nan}
				for seed := first; seed < min(first+perEnv, from+runs); seed++ {
					m.run(t, uint64(seed)) //nolint:gosec // small
				}
			})
		}
	}
}

// gonePod is a series as the model knows it.
type gonePod struct {
	st alertcore.InstanceState
	// now is what its next check finds: b a bad value, f a fine one, q NaN, n none.
	now byte
	bad int // the checks in a row that found it bad
	// unfine: it fired, and no check found it fine since, whether the rule was deleted or not: then NaN is like no data.
	unfine bool
	// burns: it fired, and no check found it fine since. lost: NoData was entered, and no check found a value since.
	burns, lost bool
	told        bool      // while it burns, somebody was told
	lostAt      time.Time // when it was lost last: what a deadline a little before says may be late
	says        string    // the state that the webhook was told last, "" when over
}

type goneModel struct {
	*silEnv
	seed            uint64
	rule            alertcore.CoreRule
	pods            []*gonePod
	failing, paused bool
	nan             bool // now and then a series answers NaN in place of no data
	deleted         bool // until the next check
	sils            map[string]time.Time
	count           int
	jobs            int
	pages           map[string]map[int]bool // the pods of each open incident
	trace           []string
}

func (m *goneModel) logf(format string, a ...any) {
	m.trace = append(m.trace, fmt.Sprintf("%7.1f min: ", m.clock.Now().Sub(m.t0).Minutes())+fmt.Sprintf(format, a...))
}

func (m *goneModel) fail(t *testing.T, format string, a ...any) {
	t.Helper()
	for _, l := range m.trace {
		t.Log(l)
	}
	t.Log(m.q(`SELECT coalesce(string_agg(get_byte(alert_key, 23) || ' ' || state || ' ' || starts_at::time || '-' || coalesce(ends_at::time::text, '') || ' ' || coalesce(unseen, '')
		|| ' ' || coalesce(muted_by, ''), ', ' ORDER BY alert_key, starts_at), 'no alerts') FROM notify_alerts`))
	t.Log(m.q(`SELECT string_agg(x, E'\n') FROM (SELECT window_start::time || ' ' || reason || ' ' || firing::text || ' over ' || resolved::text || ' carried ' || carried::text AS x
		FROM nflog ORDER BY sent_at DESC, seq DESC LIMIT 6) y`))
	t.Fatalf("seed %d: %s", m.seed, fmt.Sprintf(format, a...))
}

func (m *goneModel) silenced() bool {
	for _, until := range m.sils {
		if until.After(m.dbNow()) {
			return true
		}
	}
	return false
}

// emit writes the event of a record as the evaluator does.
func (m *goneModel) emit(t *testing.T, pod int, r alertcore.Transition) {
	t.Helper()
	kind := "transition"
	if r.From == r.To {
		kind = "flag"
	}
	at := time.UnixMilli(r.T).UTC()
	body, err := json.Marshal(map[string]any{"v": 1, "labels": map[string]string{"app": "shop", "pod": fmt.Sprintf("shop-%d", pod+1), "node": "n1"},
		"from": r.From, "to": r.To, "flags": r.Flags, "data": r.Data, "t": at.Format("2006-01-02T15:04:05.000Z"), "unseen": r.Unseen})
	if err != nil {
		t.Fatal(err)
	}
	idem := make([]byte, 32)
	_, _ = rand.Read(idem)
	storetest.Exec(t, m.tdb.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at) VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, $7)`,
		uuid.UUID(m.org), m.pod, lhBytes(byte(pod+1)), kind, idem, string(body), at) //nolint:gosec // small
}

// check runs a check of the rule now.
func (m *goneModel) check(t *testing.T) {
	t.Helper()
	m.deleted = false
	what, settled := "", true
	for i, p := range m.pods {
		r := map[byte]alertcore.Result{'b': {Kind: alertcore.ResultValue, Value: 1}, 'f': {Kind: alertcore.ResultValue},
			'q': {Kind: alertcore.ResultValue, Value: math.NaN()}, 'n': {Kind: alertcore.ResultNoSeries}}[p.now]
		switch {
		case m.paused:
			r = alertcore.Result{Kind: alertcore.ResultPaused}
		case m.failing:
			r = alertcore.Result{Kind: alertcore.ResultError}
		}
		var recs []alertcore.Transition
		was := p.st.State
		p.st, recs = alertcore.Step(p.st, alertcore.TickInput{T: m.clock.Now().UnixMilli(), Result: r}, m.rule)
		for _, rec := range recs {
			if rec.Outbox {
				m.emit(t, i, rec)
			}
		}
		noLines := p.now == 'n' && r.Kind == alertcore.ResultNoSeries && m.rule.Counts && !m.rule.NoDataAlert && p.unfine
		if noLines || r.Kind == alertcore.ResultValue && (p.now != 'q' || !p.unfine) {
			p.lost = false
			if p.now == 'f' || noLines {
				p.burns, p.told, p.unfine = false, false, false
			}
		}
		if p.bad++; r.Kind != alertcore.ResultValue || p.now != 'b' {
			p.bad = 0
		}
		if p.unfine = p.unfine || p.st.State == alertcore.Firing; p.bad >= 5 && p.st.State != alertcore.Firing {
			m.fail(t, "pod %d was bad in %d checks, and is %s", i+1, p.bad, p.st.State)
		}
		if !p.burns && p.st.State == alertcore.Firing {
			p.burns, p.told = true, false
		}
		if was == alertcore.NoData || p.st.State == alertcore.NoData {
			p.lostAt = m.clock.Now()
		}
		if p.lost && !m.rule.NoDataAlert && p.st.State == alertcore.Normal { // the switch is off: it is over without a word
			if p.lost = false; !p.burns {
				p.says = ""
			}
		}
		p.lost = p.lost || p.st.State == alertcore.NoData
		if p.st.State == alertcore.NoData && was != alertcore.NoData && !m.rule.NoDataAlert {
			m.fail(t, "pod %d is NoData, of which the rule doesn't tell", i+1)
		}
		settled = settled && p.st.State != alertcore.Paused && p.st.Notified == p.st.State && p.st.NotifiedFlags == p.st.Flags &&
			p.st.NotifiedData == p.st.ToldData() && p.st.NotifiedUnseen == p.st.ToldUnseen()
		what += fmt.Sprintf(" %c:%s", p.now, p.st.State)
	}
	m.logf("check%s%s%s", what, map[bool]string{true: ", the query fails"}[m.failing], map[bool]string{true: ", paused"}[m.paused])
	if settled {
		m.settleAt(t, m.pod, m.clock.Now())
	}
}

// decide runs a pass now and reads what was decided.
func (m *goneModel) decide(t *testing.T) {
	t.Helper()
	for range 100 { // the interim route decides one deadline after the other
		if m.henv.pass(t, m.d, m.w); m.n(t, "SELECT count(*) FROM notify_groups WHERE org_id = $1 AND next_flush_at <= $2", uuid.UUID(m.org), m.clock.Now()) == 0 {
			break
		}
	}
	rows, err := m.super.Rows(`SELECT integration_kind, payload::text, integration_uid FROM delivery_jobs WHERE org_id = $1 ORDER BY created_at, id OFFSET $2`, uuid.UUID(m.org), m.jobs)
	if err != nil {
		t.Fatal(err)
	}
	moved := map[int]bool{} // from the incidents that the edit of the contact point closed, to the one that follows
	for _, r := range rows {
		m.jobs++
		var n notify.Notification
		if err := json.Unmarshal([]byte(r[1]), &n); err != nil {
			t.Fatal(err)
		}
		if r[2] == "pd2" {
			continue
		}
		firing := map[int]string{}
		over := map[int]bool{}
		for _, a := range n.Alerts {
			var pod int
			_, _ = fmt.Sscanf(a.Labels["pod"], "shop-%d", &pod)
			if a.Status == "firing" {
				firing[pod-1] = a.Labels["pulsus_state"]
			} else {
				over[pod-1] = true
			}
		}
		for pod := range firing {
			delete(over, pod)
		}
		m.logf("%s: %s %s, firing %v, over %v", r[0], n.Reason, n.Status, firing, over)
		if r[0] == "pagerduty" {
			if n.Status != "firing" {
				for pod := range m.pages[n.Thread] {
					if p := m.pods[pod]; n.Reason == "retired" {
						moved[pod] = true
					} else if (p.burns || p.lost) && !m.deleted {
						m.fail(t, "the incident of pod %d is closed, which wasn't seen fine", pod+1)
					}
				}
				delete(m.pages, n.Thread)
				continue
			}
			if m.pages[n.Thread] == nil {
				if len(m.pages) > 0 {
					m.fail(t, "a second incident is opened")
				}
				m.pages[n.Thread] = moved
				moved = map[int]bool{}
			}
			for pod := range firing {
				m.pages[n.Thread][pod] = true
			}
			for pod := range over {
				delete(m.pages[n.Thread], pod)
			}
			continue
		}
		for pod, state := range firing {
			p := m.pods[pod]
			if p.says, p.told = state, true; state == "nodata" && !p.lost && m.clock.Now().Sub(p.lostAt) > 35*time.Minute {
				m.fail(t, "pod %d is told as without data, which it isn't", pod+1)
			}
		}
		for pod := range over {
			if p := m.pods[pod]; (p.burns || p.lost) && !m.deleted {
				m.fail(t, "pod %d is told as over, which wasn't seen fine", pod+1)
			}
			m.pods[pod].says = ""
			for _, page := range m.pages { // an incident hears nothing of it while others of it go on
				delete(page, pod)
			}
		}
	}
	for pod := range moved {
		if m.pods[pod].burns && !m.deleted {
			m.fail(t, "the incident of pod %d is closed for the edit of the contact point, and none follows", pod+1)
		}
	}
	for i, p := range m.pods {
		if p.burns && p.told && len(m.pages) == 0 && !m.deleted {
			m.fail(t, "pod %d burns, was told and wasn't seen fine, and no incident is open", i+1)
		}
	}
}

// wait lets the time pass, with passes at the deadlines that fall into it.
func (m *goneModel) wait(t *testing.T, d time.Duration) {
	t.Helper()
	m.clock.Add(time.Second)
	m.decide(t)
	m.clock.Add(d / 2)
	m.decide(t)
	m.clock.Add(d / 2)
	m.decide(t)
}

// still checks, after some checks in which nothing changes, that everybody knows how things are.
func (m *goneModel) still(t *testing.T) {
	t.Helper()
	for range 5 {
		m.check(t)
		m.wait(t, time.Minute)
	}
	if m.silenced() || m.paused {
		return
	}
	quiet := true
	for i, p := range m.pods {
		switch s := p.st.State; s {
		case alertcore.Firing, alertcore.NoData, alertcore.Error:
			if quiet = false; p.says != string(s) {
				m.fail(t, "pod %d is %s, and the last that was told is %q", i+1, s, p.says)
			}
		default:
			if p.now == 'f' && !m.failing && p.says != "" {
				m.fail(t, "pod %d is fine, and the last that was told is %q", i+1, p.says)
			}
			quiet = quiet && p.now == 'f'
		}
	}
	if quiet && !m.failing && len(m.pages) != 0 {
		m.fail(t, "all is fine, and %d incidents are open", len(m.pages))
	}
}

func (m *goneModel) run(t *testing.T, seed uint64) {
	t.Helper()
	r := mrand.New(mrand.NewPCG(seed, 16))    //nolint:gosec // reproducible scenarios, not a secret
	nans := mrand.New(mrand.NewPCG(seed, 17)) //nolint:gosec // as above; of its own, so that the runs that were found stay as they are
	m.seed, m.trace, m.pods, m.pages = seed, nil, nil, map[string]map[int]bool{}
	m.rule = alertcore.CoreRule{Kind: alertcore.KindThreshold, Cond: alertcore.Condition{Type: alertcore.CondThreshold, Op: alertcore.OpAbove}, IntervalMs: 60_000,
		ForMs: []int64{0, 0, 3 * 60_000}[r.IntN(3)], NoDataAlert: r.IntN(3) == 0, Damping: r.IntN(3) == 0, Error: alertcore.PolicyAlert}
	for range []int{1, 3}[r.IntN(2)] {
		m.pods = append(m.pods, &gonePod{st: alertcore.NewInstance(), now: 'f'})
	}
	m.rule.Counts = m.nan && nans.IntN(4) == 0
	m.logf("for %d min, noData alert %v, damping %v, counts lines %v", m.rule.ForMs/60_000, m.rule.NoDataAlert, m.rule.Damping, m.rule.Counts)
	resume := func() {
		m.logf("resumed")
		m.paused = false
		m.resumeAt(t, m.pod, m.clock.Now())
	}
	for range 40 {
		switch v := r.IntN(100); {
		case v < 45:
			p := m.pods[r.IntN(len(m.pods))]
			p.now = []byte{'b', 'b', 'f', 'n', 'n'}[r.IntN(5)]
		case v < 52:
			for _, p := range m.pods {
				p.now = 'n'
			}
		case v < 60:
			m.failing = !m.failing
		case v < 66:
			if m.paused {
				resume()
				break
			}
			m.logf("paused")
			m.paused = true
			m.pauseAt(t, m.pod, m.clock.Now())
		case v < 71:
			m.rule.NoDataAlert = !m.rule.NoDataAlert
			m.logf("edited: noData alert %v", m.rule.NoDataAlert)
		case v < 74:
			m.rule.ForMs = 3*60_000 - m.rule.ForMs
			m.logf("edited: for %d min", m.rule.ForMs/60_000)
		case v < 79:
			m.logf("a new leader")
			m.takeOver(t)
			for _, p := range m.pods {
				b, err := json.Marshal(p.st)
				if err != nil {
					t.Fatal(err)
				}
				p.st = alertcore.InstanceState{}
				if err := json.Unmarshal(b, &p.st); err != nil {
					t.Fatal(err)
				}
			}
		case v < 86:
			m.count++
			uid, until := fmt.Sprintf("s-%d", m.count), m.dbNow().Add(time.Duration(1+r.IntN(100))*time.Minute)
			if err := m.trySilence(itestCtx(t), uid, podsScope, m.dbNow(), until); err != nil {
				t.Fatal(err)
			}
			m.sils[uid] = until
			m.logf("silenced until %.0f min", until.Sub(m.t0).Minutes())
		case v < 89:
			m.logf("the contact point is edited")
			m.editDefault(t)
		case v < 92:
			if m.paused {
				break
			}
			m.logf("deleted")
			m.deleted = true
			storetest.Exec(t, m.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", m.pod, m.clock.Now())
			for _, p := range m.pods {
				if p.lost && !p.burns {
					p.says = "" // without data after the deletion, it is over without a word
				}
				p.burns, p.told, p.lost, p.bad = false, false, false, 0
			}
			if r.IntN(2) == 0 {
				m.wait(t, time.Minute)
			}
			m.clock.Add(time.Second)
			m.logf("restored")
			storetest.Exec(t, m.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = NULL WHERE id = $1", m.pod)
			for i, p := range m.pods {
				var recs []alertcore.Transition
				p.st, recs = alertcore.Restart(p.st, m.clock.Now().UnixMilli())
				for _, rec := range recs {
					if rec.Outbox {
						m.emit(t, i, rec)
					}
				}
			}
			m.clock.Add(time.Second)
		default:
			m.still(t)
		}
		for _, p := range m.pods {
			if m.nan && p.now == 'n' && nans.IntN(6) == 0 {
				p.now = 'q'
			}
		}
		m.check(t)
		m.wait(t, time.Duration([]int{1, 1, 1, 1, 1, 1, 1, 1, 25, 65}[r.IntN(10)])*time.Minute)
	}
	// Nothing holds anything back any more.
	m.failing = false
	if m.paused {
		resume()
	}
	m.clock.Add(100 * time.Minute)
	gone := r.IntN(3) == 0
	if gone {
		for _, p := range m.pods {
			p.now = 'n'
		}
		m.rule.NoDataAlert = false
		for range 4 {
			m.check(t)
			m.wait(t, 31*time.Minute)
		}
		open := len(m.pages)
		m.clock.Add(7 * 24 * time.Hour)
		if !m.routed { // it decides its deadlines one by one: not all of a week here
			storetest.Exec(t, m.tdb.SuperURL, "UPDATE notify_groups SET next_flush_at = greatest(next_flush_at, $1)", m.clock.Now())
		}
		for range 3 {
			m.check(t)
			m.wait(t, time.Minute)
		}
		if len(m.pages) != open {
			m.fail(t, "%d of %d incidents are open after 7 days", len(m.pages), open)
		}
		clear(m.pages) // by a person
	} else {
		for _, p := range m.pods {
			p.now = 'f'
		}
		m.still(t)
		m.still(t)
		if len(m.pages) != 0 {
			m.fail(t, "all is fine, and %d incidents are open", len(m.pages))
		}
	}
	for what, sql := range map[string]string{"groups": "SELECT count(*) FROM notify_groups WHERE org_id = $1", "alerts": "SELECT count(*) FROM notify_alerts WHERE org_id = $1",
		"open lineages": "SELECT count(*) FROM nflog_lineages WHERE org_id = $1 AND closed_at IS NULL"} {
		if n := m.n(t, sql, uuid.UUID(m.org)); n != 0 {
			m.fail(t, "all is over, for good %v, and there are %d %s", gone, n, what)
		}
	}
}
