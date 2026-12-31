//go:build itest

package dispatch

import (
	"context"
	"fmt"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestSilenceDeadlineBench (bench:silence-deadline): 2,000 rules in a group each, with five firing alerts. What a deadline costs without
// a silence and with 200 active ones of every kind that cover none of its alerts: at most 5 ms more at p95. Then everything is
// silenced and the silence ends: every group is told again within 90 s of passes, 500 ms apart. Runs only with DASH_BENCH=1.
func TestSilenceDeadlineBench(t *testing.T) {
	if os.Getenv("DASH_BENCH") != "1" {
		t.Skip("bench:silence-deadline runs with DASH_BENCH=1")
	}
	const rules, alerts, silences = 2000, 5, 200
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			x := newSilEnv(t, c, silOptions{env: []func(*envOptions){func(o *envOptions) { o.noWorker = true }}})
			for i := range rules {
				r := x.ruleT(t, x.org, fmt.Sprintf("bench-%04d", i), fmt.Sprintf("Bench%04d", i))
				for n := range byte(alerts) {
					x.emitL(t, x.org, r, n+1, "firing", x.at(0), map[string]string{"app": fmt.Sprintf("app-%04d", i), "node": fmt.Sprintf("n%d", n), "zone": "a"})
				}
			}
			for x.n(t, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL", uuid.UUID(x.org)) > 0 {
				x.pass(t, 0)
			}
			x.pass(t, 1)
			// flushAll decides every group's next deadline and returns the times, sorted.
			flushAll := func(s int) []time.Duration {
				x.clock.Set(x.at(s))
				var took []time.Duration
				for {
					due, err := x.d.due(itestCtx(t), x.org, nil, farFuture)
					if err != nil {
						t.Fatal(err)
					}
					if len(due) == 0 {
						slices.Sort(took)
						return took
					}
					for _, gh := range due {
						start := time.Now()
						if _, err := x.d.flush(itestCtx(t), x.w, x.org, gh); err != nil {
							t.Fatal(err)
						}
						took = append(took, time.Since(start))
					}
				}
			}
			at := func(d []time.Duration, q float64) time.Duration { return d[int(float64(len(d)-1)*q)] }
			flushAll(61) // warm
			none := flushAll(121)
			for i := range silences {
				scope := []string{fmt.Sprintf(`{"rules":["other-%d"]}`, i), fmt.Sprintf(`{"folders":["f-%d"]}`, i), fmt.Sprintf(`{"boards":["b-%d"]}`, i),
					fmt.Sprintf(`{"conditions":[{"label":"zone","op":"isNot","values":["a"]},{"label":"node","op":"startsWith","values":["x%d"]}]}`, i)}[i%4]
				x.silence(t, fmt.Sprintf("s-%d", i), scope, 0, 100000)
			}
			flushAll(181)
			many := flushAll(241)
			for name, d := range map[string][]time.Duration{"no silence": none, "200 silences": many} {
				t.Logf("bench:silence-deadline: %s: %d deadlines, p50 %v, p95 %v, max %v", name, len(d), at(d, 0.5), at(d, 0.95), d[len(d)-1])
			}
			if more := at(many, 0.95) - at(none, 0.95); more > 5*time.Millisecond {
				t.Errorf("bench:silence-deadline MISS: %v more at p95 with %d silences > 5ms", more, silences)
			}

			x.silence(t, "all", `{"everything":true}`, 250, 340)
			flushAll(301)
			x.clock.Set(x.at(342)) // before the next regular deadlines, so that looks decide
			x.d.o.Budget = defaultBudget
			var passes int
			var longest time.Duration
			for told := 0; told < rules && passes < 1000; passes++ {
				start := time.Now()
				if err := x.d.work(context.Background(), x.w); err != nil {
					t.Fatal(err)
				}
				longest = max(longest, time.Since(start))
				told = x.n(t, "SELECT count(*) FROM nflog WHERE org_id = $1 AND reason = 'unmuted'", uuid.UUID(x.org))
			}
			all := time.Duration(passes) * max(500*time.Millisecond, longest)
			t.Logf("bench:silence-deadline: the end of a silence on %d firing groups: %d passes, the longest %v: all told in at most %v", rules, passes, longest, all)
			if all > 90*time.Second {
				t.Errorf("bench:silence-deadline MISS: all told in %v > 90s", all)
			}
		})
	}
}
