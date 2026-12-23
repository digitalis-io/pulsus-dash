//go:build itest

package history_test

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// refRow is one stored row as the reference reads it: an evaluator transition (src 0) or a carry
// (src 1) with the values the state at a time is made of.
type refRow struct {
	src                     int
	at                      time.Time
	id                      string
	state, data             string
	since                   time.Time
	flags                   int
	active, fired, resolved *time.Time
	labels                  map[string]string
}

// refHuman is one ack or unack row.
type refHuman struct {
	at, fromSince time.Time
	acked         bool
	actor         string
}

// refData is everything the reference reads, every row of every time.
type refData struct {
	rows   map[string][]refRow   // by labels_hash
	humans map[string][]refHuman // by labels_hash
	heads  []struct {
		at  time.Time
		sev string
	}
	hours []time.Time
}

func tsOrNil(s string) *time.Time {
	if s == "" {
		return nil
	}
	v := mustTime(s)
	return &v
}

func mustTime(s string) time.Time {
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		panic(err)
	}
	return time.UnixMicro(n).UTC()
}

const usOf = "(extract(epoch FROM %s) * 1000000)::bigint::text"

func us(col string) string { return fmt.Sprintf("coalesce("+usOf+", '')", col) }

func loadRef(t *testing.T, e *henv, rule uuid.UUID) *refData {
	t.Helper()
	d := &refData{rows: map[string][]refRow{}, humans: map[string][]refHuman{}}
	scan := func(src int, sql string) {
		for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, sql, rule) {
			var labels map[string]string
			_ = json.Unmarshal([]byte(r[11]), &labels)
			flags, _ := strconv.Atoi(r[6])
			d.rows[r[0]] = append(d.rows[r[0]], refRow{src: src, at: mustTime(r[1]), id: r[2], state: r[3], data: r[4], since: mustTime(r[5]),
				flags: flags, active: tsOrNil(r[7]), fired: tsOrNil(r[8]), resolved: tsOrNil(r[9]), labels: labels})
			_ = r[10]
		}
	}
	scan(0, `SELECT encode(labels_hash, 'hex'), `+us("at")+`, id::text, to_state, data_status, `+us("state_since")+`, flags_after::text, `+
		us("active_at")+`, `+us("fired_at")+`, `+us("resolved_at")+`, '', labels::text FROM alert_transitions WHERE rule_id = $1 AND actor_kind IS NULL`)
	scan(1, `SELECT encode(labels_hash, 'hex'), `+us("at")+`, id::text, state, data_status, `+us("state_since")+`, flags::text, `+
		us("active_at")+`, `+us("fired_at")+`, `+us("resolved_at")+`, '', labels::text FROM alert_transition_carries WHERE rule_id = $1`)
	for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, `SELECT encode(labels_hash, 'hex'), `+us("at")+`, `+us("from_since")+`,
		(flags_after & 1 = 1)::text, actor_id::text FROM alert_transitions WHERE rule_id = $1 AND actor_kind IS NOT NULL`, rule) {
		d.humans[r[0]] = append(d.humans[r[0]], refHuman{at: mustTime(r[1]), fromSince: mustTime(r[2]), acked: r[3] == "true", actor: r[4]})
	}
	for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, `SELECT `+us("created_at")+`, coalesce(spec->>'severity', '') FROM alert_rule_versions
		WHERE rule_id = $1 ORDER BY version`, rule) {
		d.heads = append(d.heads, struct {
			at  time.Time
			sev string
		}{mustTime(r[0]), r[1]})
	}
	for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, `SELECT `+us("hour")+` FROM alert_replay_hours ORDER BY hour`) {
		d.hours = append(d.hours, mustTime(r[0]))
	}
	return d
}

// gap is the reference's gap rule: the longest run of [t − 48 h, t] no replay hour covers (an hour
// row covers [hour, hour + 1 h); the window's edges count) is over 21 h.
func (d *refData) gap(at time.Time) bool {
	lo := at.Add(-core.StateAtLookback)
	cur, longest := lo, time.Duration(0)
	for _, h := range d.hours {
		if !h.Add(time.Hour).After(lo) || h.After(at) {
			continue
		}
		if h.After(cur) {
			longest = max(longest, h.Sub(cur))
		}
		if e := h.Add(time.Hour); e.After(cur) {
			cur = e
		}
	}
	if at.After(cur) {
		longest = max(longest, at.Sub(cur))
	}
	return longest > core.StateAtMaxGap
}

// expect is the reference's state at t: per key the newest evaluator row or carry at or before t
// (every row, no window); its state when not normal, the head's severity at t, and the ack of the
// newest human row of the episode at or before t.
func (d *refData) expect(at time.Time) map[string]map[string]any {
	sev := ""
	for _, h := range d.heads {
		if !h.at.After(at) {
			sev = h.sev
		}
	}
	out := map[string]map[string]any{}
	for key, rows := range d.rows {
		var open *refRow
		for i := range rows {
			r := &rows[i]
			if r.at.After(at) {
				continue
			}
			if open == nil || r.at.After(open.at) || (r.at.Equal(open.at) && (r.src > open.src || (r.src == open.src && r.id > open.id))) {
				open = r
			}
		}
		if open == nil || open.state == "normal" {
			continue
		}
		flags := open.flags &^ 1
		var ack *refHuman
		for i := range d.humans[key] {
			h := &d.humans[key][i]
			if !h.at.After(at) && h.fromSince.Equal(open.since) && (ack == nil || h.at.After(ack.at)) {
				ack = h
			}
		}
		row := map[string]any{"state": open.state, "since": open.since.UnixMilli(), "dataStatus": open.data, "severity": sev,
			"host": open.labels["host"], "team": open.labels["team"]}
		for k, v := range map[string]*time.Time{"activeAt": open.active, "firedAt": open.fired, "resolvedAt": open.resolved} {
			if v != nil {
				row[k] = v.UnixMilli()
			}
		}
		if ack != nil && ack.acked && slices.Contains([]string{"firing", "nodata", "error"}, open.state) {
			flags |= 1
			row["ackedBy"], row["ackedAt"] = ack.actor, ack.at.UnixMilli()
		}
		row["flags"] = flagList(flags)
		out[fmt.Sprint(open.labels["host"])] = row
	}
	return out
}

func flagList(f int) string {
	var out []string
	for i, n := range core.InstanceFlags {
		if f&(1<<i) != 0 {
			out = append(out, n)
		}
	}
	return strings.Join(out, ",")
}

// apiRow is an answered row in the reference's form.
func apiRow(r map[string]any) map[string]any {
	l, _ := r["labels"].(map[string]any)
	out := map[string]any{"state": r["state"], "since": int64(r["since"].(float64)), "dataStatus": r["dataStatus"], "severity": r["severity"],
		"host": fmt.Sprint(l["host"]), "team": fmt.Sprint(l["team"])}
	for _, k := range []string{"activeAt", "firedAt", "resolvedAt", "ackedAt"} {
		if v, ok := r[k].(float64); ok {
			out[k] = int64(v)
		}
	}
	if v, ok := r["ackedBy"].(string); ok {
		out["ackedBy"] = v
	}
	out["flags"] = strings.Join(flagsOf(r), ",")
	return out
}

// TestStateAtMatchesReference (§4.1 invariant): seed 666, one hourly rule of 200 series over 30
// days of random answers (episodes of days), random acks and unacks, two rule edits and a 30 h
// outage; at 50 random times the answer is 422 evaluatorGap exactly where the reference's gap rule
// says, and elsewhere equals a reference computed over every stored row (the newest evaluator row
// or carry at or before t, the ack of the episode's newest human row, the head's severity at t).
func TestStateAtMatchesReference(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			const series, days = 200, 30
			// 30 days of stats need the 90-day evaluation health class.
			start := time.Now().UTC().Add(-(days*24 + 2) * time.Hour)
			h := newHourly(t, c, start)
			e := h.e
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO retention_policies (org_id, domain, rclass, changed_at) VALUES ($1, 'eval_health', 90, now())`, uuid.UUID(e.org))
			if _, err := e.db.MaintainAlertingPartitions(itestCtx(t)); err != nil {
				t.Fatal(err)
			}
			id, uid := e.createRule(t, ruleSpec("ref", "1h", "SEV2", "", map[string]string{"team": "a"}))
			e.setCreated(t, id, h.k0.Add(-4*24*time.Hour))
			h.ids, h.uid = []uuid.UUID{id}, []string{uid}
			e.seedCoverage(t, h.k0.Add(-4*24*time.Hour), h.k0, id)
			rng := rand.New(rand.NewPCG(666, 666)) //nolint:gosec // a seeded, reproducible test corpus
			var mu sync.Mutex
			value := make([]float64, series)
			for i := range value {
				value[i] = float64(rng.IntN(2))
			}
			h.sc.set(id, func(time.Time) (map[string]float64, bool) {
				mu.Lock()
				defer mu.Unlock()
				out := make(map[string]float64, series)
				for i, v := range value {
					out[fmt.Sprintf("h%03d", i)] = v
				}
				return out, false
			})
			h.start(t)
			hours := days * 24
			outage := 15 * 24
			insts := map[string]string{}
			acked := make([]bool, series) // the instance's ack is effective (this episode)
			for k := 0; k < hours; k++ {
				if k > outage && k <= outage+30 {
					continue // the outage: no tick for 30 h
				}
				mu.Lock()
				for i := range value {
					if rng.Float64() < 0.03 {
						value[i] = 1 - value[i]
						acked[i] = false // a state change: a new episode
					}
				}
				mu.Unlock()
				switch k {
				case 10 * 24:
					e.editRule(t, id, uid, ruleSpec("ref", "1h", "SEV1", "", map[string]string{"team": "b"}), h.tick(0, k-1).Add(40*time.Minute))
				case 20 * 24:
					e.editRule(t, id, uid, ruleSpec("ref", "1h", "SEV3", "", map[string]string{"team": "b"}), h.tick(0, k-1).Add(40*time.Minute))
				}
				h.step(t, k, k)
				if len(insts) == 0 {
					for _, it := range pages(t, e.h, instancesRoute+"?state="+strings.Join(core.InstanceStates, ",")+"&rule="+uid) {
						l, _ := it["labels"].(map[string]any)
						insts[fmt.Sprint(l["host"])] = it["instance"].(string)
					}
				}
				// Random acks and unacks of firing instances, 30 min after the tick.
				for i, v := range value {
					if v != 1 || rng.Float64() >= 0.004 {
						continue
					}
					host := fmt.Sprintf("h%03d", i)
					ack := !acked[i] // an ack, or an unack of an acked instance: each writes a human row
					if _, err := e.svc.SetAck(itestCtx(t), e.rc(), uid, insts[host], ack, nil); err != nil {
						t.Fatalf("ack %s: %v", host, err)
					}
					acked[i] = ack
					e.dateAck(t, uid, host, ack, h.tick(0, k).Add(30*time.Minute))
				}
			}
			// The leader stops; the reads may then reach 50 min past the last tick.
			h.n.stop()
			ref := loadRef(t, e, id)
			lo, hi := h.tick(0, 48).UnixMilli(), h.tick(0, hours-1).Add(50*time.Minute).UnixMilli()
			e.clock.Set(time.UnixMilli(hi).Add(time.Minute))
			gaps := 0
			for i := 0; i < 50; i++ {
				at := time.UnixMilli(lo + rng.Int64N(hi-lo)).UTC()
				r := e.stateAt(t, at)
				if ref.gap(at) {
					gaps++
					if r.incomplete() != core.StateAtEvaluatorGap {
						t.Errorf("at %v: %d %s, want 422 evaluatorGap (the reference's gap rule)", at, r.status, r.raw)
					}
					continue
				}
				want := ref.expect(at)
				got := map[string]map[string]any{}
				for _, row := range r.rows(t) {
					a := apiRow(row)
					got[a["host"].(string)] = a
				}
				if len(got) != len(want) {
					t.Errorf("at %v: %d rows, want %d", at, len(got), len(want))
				}
				keys := make([]string, 0, len(want))
				for k := range want {
					keys = append(keys, k)
				}
				sort.Strings(keys)
				for _, k := range keys {
					if fmt.Sprint(got[k]) != fmt.Sprint(want[k]) {
						t.Errorf("at %v, %s:\n got %v\nwant %v", at, k, got[k], want[k])
					}
				}
			}
			t.Logf("%d of 50 times inside the outage's refusal", gaps)
		})
	}
}
