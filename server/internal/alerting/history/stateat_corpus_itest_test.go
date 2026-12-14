//go:build itest

package history_test

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The state-at corpus (#666 §5): on day D (the clock's yesterday), 1 min ticks from 11:48 to
// 12:46. R1 (SEV2, rule label team=a, for 0) has A (host=a), B, F, G and H; R2 has C (host=a, the
// same series as A), R3 D (deleted 12:30), R4 E (deleted 12:20); every rule is created D − 4 d.
// Times are on R1's grid: "hh:mm" is R1's tick then, an action "at hh:mm" happens 30 s after it
// (between that tick and the next) and a read "at hh:mm" 15 s after it.
//
//	A  firing 12:05; with errors, R1's query fails from 12:24 (a data error row), Error at 12:25
//	B  firing 12:10; R1 edited at 12:21 (SEV1, team=b): rule carries at 12:22; edited at 12:40 (SEV3)
//	C  firing 12:15 (R2), D firing 12:12 (R3), E firing 12:05 (R4)
//	F  firing before 11:50, resolved 12:00, normal 12:15 (absent from then), evicted 12:30, firing 12:40
//	G  firing 12:16; ack at 12:18, unack at 12:22, ack at 12:24
//	H  firing 12:17; ack at 12:19
//
// The scripted query failure is rule-wide, so it moves every R1 instance to Error from 12:25:
// only TestStateAtErrorSides runs the corpus with it (the others assert states after 12:24).
type corpus struct {
	e   *henv
	d   time.Time
	ids [5]uuid.UUID
	uid [5]string
}

// tk is rule r's tick at D hh:mm.
func (c *corpus) tk(r, hh, mm int) time.Time {
	return tickOf(c.ids[r], time.Minute, c.d.Add(time.Duration(hh)*time.Hour+time.Duration(mm)*time.Minute+59999*time.Millisecond))
}

// at is R1's tick at D hh:mm plus d.
func (c *corpus) at(hh, mm int, d time.Duration) time.Time { return c.tk(1, hh, mm).Add(d) }

// read is the corpus's read time "at hh:mm": R1's tick then plus 15 s.
func (c *corpus) read(hh, mm int) time.Time { return c.at(hh, mm, 15*time.Second) }

func buildCorpus(t *testing.T, cl storetest.Cluster, errors bool) *corpus {
	t.Helper()
	e := newHEnv(t, cl)
	c := &corpus{e: e, d: dayD()}
	e.clock.Set(c.d.Add(11*time.Hour + 40*time.Minute))
	titles := []string{"", "R1", "R2", "R3", "R4"}
	for r := 1; r <= 4; r++ {
		var labels map[string]string
		if r == 1 {
			labels = map[string]string{"team": "a"}
		}
		c.ids[r], c.uid[r] = e.createRule(t, ruleSpec(titles[r], "1m", "SEV2", "", labels))
		e.setCreated(t, c.ids[r], c.d.Add(-4*24*time.Hour))
	}
	e.seedCoverage(t, c.d.Add(-4*24*time.Hour), c.d.Add(11*time.Hour+48*time.Minute), c.ids[1:]...)
	from := func(r, hh, mm int) func(time.Time) bool {
		return func(at time.Time) bool { return !at.Before(c.tk(r, hh, mm)) }
	}
	b2f := func(b bool) float64 {
		if b {
			return 1
		}
		return 0
	}
	sc := &script{}
	sc.set(c.ids[1], func(at time.Time) (map[string]float64, bool) {
		if errors && from(1, 12, 24)(at) {
			return nil, true
		}
		v := map[string]float64{"a": b2f(from(1, 12, 5)(at)), "b": b2f(from(1, 12, 10)(at)), "g": b2f(from(1, 12, 16)(at)),
			"h": b2f(from(1, 12, 17)(at))}
		switch {
		case !from(1, 12, 0)(at):
			v["f"] = 1
		case !from(1, 12, 15)(at):
			v["f"] = 0
		case from(1, 12, 40)(at):
			v["f"] = 1
		}
		return v, false
	})
	sc.set(c.ids[2], func(at time.Time) (map[string]float64, bool) {
		return map[string]float64{"a": b2f(from(2, 12, 15)(at))}, false
	})
	sc.set(c.ids[3], func(at time.Time) (map[string]float64, bool) {
		return map[string]float64{"d": b2f(from(3, 12, 12)(at))}, false
	})
	sc.set(c.ids[4], func(at time.Time) (map[string]float64, bool) {
		return map[string]float64{"e": b2f(from(4, 12, 5)(at))}, false
	})
	e.startEval(t, sc.source())
	live := []uuid.UUID{c.ids[1], c.ids[2], c.ids[3], c.ids[4]}
	drop := func(id uuid.UUID) { live = slices.DeleteFunc(live, func(x uuid.UUID) bool { return x == id }) }
	for m := 11*60 + 48; m <= 12*60+46; m++ {
		hh, mm := m/60, m%60
		e.stepAt(t, c.d.Add(time.Duration(m)*time.Minute+59999*time.Millisecond), time.Minute, live...)
		act := c.at(hh, mm, 30*time.Second)
		switch m {
		case 12*60 + 18:
			e.ackAt(t, c.uid[1], "g", true, act)
		case 12*60 + 19:
			e.ackAt(t, c.uid[1], "h", true, act)
		case 12*60 + 20:
			e.deleteAt(t, c.ids[4], c.uid[4], act)
			drop(c.ids[4])
		case 12*60 + 21:
			e.editRule(t, c.ids[1], c.uid[1], ruleSpec("R1", "1m", "SEV1", "", map[string]string{"team": "b"}), act)
		case 12*60 + 22:
			e.ackAt(t, c.uid[1], "g", false, act)
		case 12*60 + 24:
			e.ackAt(t, c.uid[1], "g", true, act)
		case 12*60 + 30:
			e.deleteAt(t, c.ids[3], c.uid[3], act)
			drop(c.ids[3])
		case 12*60 + 40:
			e.editRule(t, c.ids[1], c.uid[1], ruleSpec("R1", "1m", "SEV3", "", map[string]string{"team": "b"}), act)
		}
	}
	// The edits reached their next ticks: a rule carry of version 2 at 12:22 per live R1 instance.
	if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM alert_transition_carries WHERE rule_id = $1 AND reason = 'rule' AND rule_version = 2 AND at = $2",
		c.ids[1], c.tk(1, 12, 22)); n < 4 {
		t.Fatalf("%d rule carries of version 2 at 12:22, want one per live R1 instance (A, B, G, H)", n)
	}
	return c
}

// symTime resolves a fixture time: "R<n> hh:mm" (rule n's tick) with an optional " +Ns".
var symTime = regexp.MustCompile(`^R([1-4]) (\d\d):(\d\d)(?: \+(\d+)s)?$`)

func (c *corpus) resolve(t *testing.T, s string) int64 {
	t.Helper()
	m := symTime.FindStringSubmatch(s)
	if m == nil {
		t.Fatalf("fixture time %q", s)
	}
	r, _ := strconv.Atoi(m[1])
	hh, _ := strconv.Atoi(m[2])
	mm, _ := strconv.Atoi(m[3])
	sec, _ := strconv.Atoi(m[4])
	return c.tk(r, hh, mm).Add(time.Duration(sec) * time.Second).UnixMilli()
}

// expected reads api/fixtures/state-at/expected.json as the rows the API answers: rule titles to
// uids, symbolic times to ms, "local" to the local principal.
func (c *corpus) expected(t *testing.T) []map[string]any {
	t.Helper()
	b, err := os.ReadFile("../../../../api/fixtures/state-at/expected.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Rows []map[string]any `json:"rows"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	byTitle := map[string]string{"R1": c.uid[1], "R2": c.uid[2], "R3": c.uid[3], "R4": c.uid[4]}
	for _, r := range doc.Rows {
		r["rule"] = byTitle[r["rule"].(string)]
		for _, k := range []string{"since", "activeAt", "firedAt", "resolvedAt", "ackedAt"} {
			if s, ok := r[k].(string); ok {
				r[k] = float64(c.resolve(t, s))
			}
		}
		if r["ackedBy"] == "local" {
			r["ackedBy"] = core.LocalPrincipalID.String()
		}
	}
	return doc.Rows
}

// sortKey is a row's (rule id, labels_hash) order key.
func (c *corpus) sortKey(r map[string]any) []byte {
	var id uuid.UUID
	for i := 1; i <= 4; i++ {
		if c.uid[i] == r["rule"] {
			id = c.ids[i]
		}
	}
	l, _ := r["labels"].(map[string]any)
	h := keyhash.Labels([]keyhash.Label{{Name: "host", Value: fmt.Sprint(l["host"])}})
	return binary.BigEndian.AppendUint64(append([]byte{}, id[:]...), h)
}

// itest:alert-replay-at-t (TestAlertReplayAtT, ALR-021): at 12:23 over every rule the answer is
// exactly A (firing, ok, SEV1, team=b, since 12:05), B (SEV1), C, D, G (not acked) and H (acked at
// 12:19), equal to api/fixtures/state-at/expected.json, in (rule id, labels_hash) order; E (its
// rule deleted at 12:20) and F (Normal) are absent; no value or lastEvalAt; Cache-Control no-store.
func TestAlertReplayAtT(t *testing.T) {
	for _, cl := range storetest.Clusters(t) {
		t.Run(cl.Name, func(t *testing.T) {
			c := buildCorpus(t, cl, false)
			r := c.e.stateAt(t, c.read(12, 23))
			got := r.rows(t)
			if r.header.Get("Cache-Control") != "no-store" || r.body["t"] != float64(c.read(12, 23).UnixMilli()) {
				t.Errorf("headers %v, t %v", r.header, r.body["t"])
			}
			for _, row := range got {
				if inst, _ := row["instance"].(string); len(inst) != 32 {
					t.Errorf("instance id %q", inst)
				}
				if _, ok := row["value"]; ok {
					t.Errorf("row has a value: %v", row)
				}
				if _, ok := row["lastEvalAt"]; ok {
					t.Errorf("row has lastEvalAt: %v", row)
				}
				delete(row, "instance")
			}
			want := c.expected(t)
			slices.SortFunc(want, func(a, b map[string]any) int { return bytes.Compare(c.sortKey(a), c.sortKey(b)) })
			gb, _ := json.Marshal(got)
			wb, _ := json.Marshal(want)
			if !bytes.Equal(gb, wb) {
				t.Errorf("rows at 12:23\n%s\nwant\n%s", gb, wb)
			}
		})
	}
}

// TestStateAtErrorSides (finding 1): A's opening row is the tick's own row, never the next's: at
// 12:23 data ok; at 12:24:30 data error and still firing since 12:05; at 12:26 state error since
// 12:25 with no activeAt or firedAt.
func TestStateAtErrorSides(t *testing.T) {
	for _, cl := range storetest.Clusters(t) {
		t.Run(cl.Name, func(t *testing.T) {
			c := buildCorpus(t, cl, true)
			a := func(at time.Time) map[string]any {
				t.Helper()
				row := hostRow(c.e.stateAt(t, at, c.uid[1]).rows(t), c.uid[1], "a")
				if row == nil {
					t.Fatalf("no A at %v", at)
				}
				return row
			}
			if r := a(c.read(12, 23)); r["state"] != "firing" || r["dataStatus"] != "ok" || !msOf(r["since"]).Equal(c.tk(1, 12, 5)) {
				t.Errorf("A at 12:23: %v, want firing ok since 12:05", r)
			}
			if r := a(c.at(12, 24, 30*time.Second)); r["state"] != "firing" || r["dataStatus"] != "error" || !msOf(r["since"]).Equal(c.tk(1, 12, 5)) ||
				!msOf(r["firedAt"]).Equal(c.tk(1, 12, 5)) {
				t.Errorf("A at 12:24:30: %v, want firing since 12:05 with data error", r)
			}
			if r := a(c.read(12, 26)); r["state"] != "error" || !msOf(r["since"]).Equal(c.tk(1, 12, 25)) || r["activeAt"] != nil || r["firedAt"] != nil {
				t.Errorf("A at 12:26: %v, want error since 12:25 without activeAt and firedAt", r)
			}
		})
	}
}

// TestStateAtRuleEdit (finding 1, r2 #2): severity is the rule head's at t, labels the opening
// row's: B at 12:20 SEV2 team=a; at 12:21:30 (after the edit, before its tick) SEV1 team=a; at
// 12:22 SEV1 team=b; at 12:45 SEV3 team=b.
func TestStateAtRuleEdit(t *testing.T) {
	for _, cl := range storetest.Clusters(t) {
		t.Run(cl.Name, func(t *testing.T) {
			c := buildCorpus(t, cl, false)
			for _, w := range []struct {
				at        time.Time
				sev, team string
			}{{c.read(12, 20), "SEV2", "a"}, {c.at(12, 21, 40*time.Second), "SEV1", "a"}, {c.read(12, 22), "SEV1", "b"}, {c.read(12, 45), "SEV3", "b"}} {
				row := hostRow(c.e.stateAt(t, w.at).rows(t), c.uid[1], "b")
				l, _ := row["labels"].(map[string]any)
				if row == nil || row["severity"] != w.sev || l["team"] != w.team {
					t.Errorf("B at %v: %v, want %s team=%s", w.at, row, w.sev, w.team)
				}
			}
		})
	}
}

// TestStateAtRuleFilter (finding 2): rule= R1 answers R1's rows (no C), R2 C, R3 D, R4 (deleted
// at 12:20) none, R1 and R2 both, an unknown uid none; all at 12:23.
func TestStateAtRuleFilter(t *testing.T) {
	for _, cl := range storetest.Clusters(t) {
		t.Run(cl.Name, func(t *testing.T) {
			c := buildCorpus(t, cl, false)
			at := c.read(12, 23)
			keys := func(uids ...string) []string {
				var out []string
				for _, r := range c.e.stateAt(t, at, uids...).rows(t) {
					l, _ := r["labels"].(map[string]any)
					title := map[any]string{c.uid[1]: "R1", c.uid[2]: "R2", c.uid[3]: "R3", c.uid[4]: "R4"}[r["rule"]]
					out = append(out, title+"/"+fmt.Sprint(l["host"]))
				}
				slices.Sort(out)
				return out
			}
			for _, w := range []struct {
				uids []string
				want []string
			}{
				{[]string{c.uid[1]}, []string{"R1/a", "R1/b", "R1/g", "R1/h"}},
				{[]string{c.uid[2]}, []string{"R2/a"}},
				{[]string{c.uid[3]}, []string{"R3/d"}},
				{[]string{c.uid[4]}, nil},
				{[]string{c.uid[1], c.uid[2]}, []string{"R1/a", "R1/b", "R1/g", "R1/h", "R2/a"}},
				{[]string{"unknown-rule"}, nil},
			} {
				if got := keys(w.uids...); !slices.Equal(got, w.want) {
					t.Errorf("rule=%v: %v, want %v", w.uids, got, w.want)
				}
			}
		})
	}
}

// TestStateAtEviction (finding 3): F at 12:10 resolved; at 12:23 and 12:35 absent (Normal, then
// evicted); at 12:45 firing since 12:40, not acked.
func TestStateAtEviction(t *testing.T) {
	for _, cl := range storetest.Clusters(t) {
		t.Run(cl.Name, func(t *testing.T) {
			c := buildCorpus(t, cl, false)
			f := func(hh, mm int) map[string]any {
				return hostRow(c.e.stateAt(t, c.read(hh, mm), c.uid[1]).rows(t), c.uid[1], "f")
			}
			if r := f(12, 10); r == nil || r["state"] != "resolved" || !msOf(r["resolvedAt"]).Equal(c.tk(1, 12, 0)) {
				t.Errorf("F at 12:10: %v, want resolved at 12:00", r)
			}
			for _, mm := range []int{23, 35} {
				if r := f(12, mm); r != nil {
					t.Errorf("F at 12:%d: %v, want absent", mm, r)
				}
			}
			if r := f(12, 45); r == nil || r["state"] != "firing" || !msOf(r["since"]).Equal(c.tk(1, 12, 40)) || r["ackedBy"] != nil ||
				slices.Contains(flagsOf(r), "acked") {
				t.Errorf("F at 12:45: %v, want firing since 12:40, not acked", r)
			}
		})
	}
}

// TestStateAtAckEpisode (the ack rule): G at 12:17 not acked; at 12:20 acked at 12:18; at 12:23 not
// acked (the unack at 12:22, after the rule carry); at 12:25 acked at 12:24.
func TestStateAtAckEpisode(t *testing.T) {
	for _, cl := range storetest.Clusters(t) {
		t.Run(cl.Name, func(t *testing.T) {
			c := buildCorpus(t, cl, false)
			for _, w := range []struct {
				hh, mm  int
				ackedAt time.Time // zero: not acked
			}{{12, 17, time.Time{}}, {12, 20, c.at(12, 18, 30*time.Second)}, {12, 23, time.Time{}}, {12, 25, c.at(12, 24, 30*time.Second)}} {
				r := hostRow(c.e.stateAt(t, c.read(w.hh, w.mm), c.uid[1]).rows(t), c.uid[1], "g")
				if r == nil {
					t.Fatalf("no G at %d:%d", w.hh, w.mm)
				}
				acked := slices.Contains(flagsOf(r), "acked")
				switch {
				case w.ackedAt.IsZero() && (acked || r["ackedBy"] != nil || r["ackedAt"] != nil):
					t.Errorf("G at %d:%d: %v, want not acked", w.hh, w.mm, r)
				case !w.ackedAt.IsZero() && (!acked || r["ackedBy"] != core.LocalPrincipalID.String() || !msOf(r["ackedAt"]).Equal(w.ackedAt)):
					t.Errorf("G at %d:%d: %v, want acked at %v by the local principal", w.hh, w.mm, r, w.ackedAt)
				}
			}
		})
	}
}
