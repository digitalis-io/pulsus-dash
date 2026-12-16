package main

import (
	"crypto/sha256"
	"encoding/binary"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
)

// The input and the expected firings of chaos:leader-kill (#591 §3.3): a pure function of (rule,
// series, tick), and every firing it implies with its outbox key, built from bytes here and never
// from the evaluator's helpers.

// chaosIv is the chaos rules' interval: the minimum rule interval.
const chaosIv = 30 * time.Second

// chaosValue is rule n's series i at grid index k: 0 before s0, else 1 when (k+n+i) mod 4 < 2.
func chaosValue(n, i int, k, s0 int64) float64 {
	if k < s0 {
		return 0
	}
	if (k+int64(n)+int64(i))%4 < 2 {
		return 1
	}
	return 0
}

// chaosFiring is one expected transition to firing.
type chaosFiring struct {
	Rule   uuid.UUID
	Series string // "s<i>"
	LH     [8]byte
	From   string // "normal" | "resolved"
	TickMs int64  // scheduled time
}

// expectedFirings is every firing of rule (input n, series s0…s<series−1>) at grid index g in
// [s0, e], by its outbox key.
// The first firing of a series is from normal, every later one from resolved: Resolved is held
// 15 min (T16-002) and a run is shorter.
func expectedFirings(org core.OrgID, rule uuid.UUID, n, series int, s0, e int64) map[[32]byte]chaosFiring {
	off := eval.OffsetOf(rule, chaosIv).Milliseconds()
	out := map[[32]byte]chaosFiring{}
	for i := range series {
		name := "s" + strconv.Itoa(i)
		lh := chaosLH(name)
		from := "normal"
		for g := s0; g <= e; g++ {
			if chaosValue(n, i, g, s0) != 1 || chaosValue(n, i, g-1, s0) != 0 {
				continue
			}
			tickMs := g*chaosIv.Milliseconds() + off
			b := make([]byte, 0, 2+16+16+8+1+len(from)+1+len("firing")+8)
			b = append(b, "t1"...)
			b = append(b, org[:]...)
			b = append(b, rule[:]...)
			b = append(b, lh[:]...)
			b = append(b, byte(len(from))) //nolint:gosec // state names are under 16 bytes
			b = append(b, from...)
			b = append(b, byte(len("firing")))
			b = append(b, "firing"...)
			b = binary.BigEndian.AppendUint64(b, uint64(tickMs)) //nolint:gosec // a positive ms count
			out[sha256.Sum256(b)] = chaosFiring{Rule: rule, Series: name, LH: lh, From: from, TickMs: tickMs}
			from = "resolved"
		}
	}
	return out
}

// chaosLH is BE64(keyhash.Labels({series="s<i>"})).
func chaosLH(series string) [8]byte {
	var lh [8]byte
	binary.BigEndian.PutUint64(lh[:], keyhash.Labels([]keyhash.Label{{Name: "series", Value: series}}))
	return lh
}

// TestChaosExpectedFirings checks the expected set of rule 0, two series, s0 10 and e 17: each
// firing's tick and from, and its key from the literal layout of ADR-0073 §4.
func TestChaosExpectedFirings(t *testing.T) {
	org := core.OrgID(uuid.MustParse("0b6a40f1-6a3e-4c55-9d1f-0c4b8e4b9a01"))
	rule := uuid.MustParse("7d3e2c1b-5a4f-4e3d-8c2b-1a0f9e8d7c6b")
	off := eval.OffsetOf(rule, chaosIv).Milliseconds()
	got := expectedFirings(org, rule, 0, 2, 10, 17)
	type want struct {
		series string
		k      int64
		from   string
	}
	wants := []want{{"s1", 11, "normal"}, {"s1", 15, "resolved"}, {"s0", 12, "normal"}, {"s0", 16, "resolved"}}
	if len(got) != len(wants) {
		t.Errorf("%d firings, want %d: %+v", len(got), len(wants), got)
	}
	for _, w := range wants {
		tickMs := w.k*30_000 + off
		lh := chaosLH(w.series)
		// "t1" ‖ org ‖ rule ‖ lh ‖ len(from) ‖ from ‖ len("firing") ‖ "firing" ‖ BE64(tick ms)
		b := []byte("t1")
		b = append(b, org[:]...)
		b = append(b, rule[:]...)
		b = append(b, lh[:]...)
		if w.from == "normal" {
			b = append(b, 0x06, 'n', 'o', 'r', 'm', 'a', 'l')
		} else {
			b = append(b, 0x08, 'r', 'e', 's', 'o', 'l', 'v', 'e', 'd')
		}
		b = append(b, 0x06, 'f', 'i', 'r', 'i', 'n', 'g')
		b = binary.BigEndian.AppendUint64(b, uint64(tickMs)) //nolint:gosec // a positive ms count
		key := sha256.Sum256(b)
		f, ok := got[key]
		if !ok {
			t.Errorf("%s k %d (%s): no firing with key %x", w.series, w.k, w.from, key)
			continue
		}
		if f != (chaosFiring{Rule: rule, Series: w.series, LH: lh, From: w.from, TickMs: tickMs}) {
			t.Errorf("%s k %d: firing %+v, want rule %s from %s tick %d", w.series, w.k, f, rule, w.from, tickMs)
		}
	}
	// The input: 0 before s0, then the 4-tick pattern.
	for k, want := range map[int64]float64{9: 0, 10: 0, 11: 0, 12: 1, 13: 1, 14: 0, 15: 0, 16: 1} {
		if v := chaosValue(0, 0, k, 10); v != want {
			t.Errorf("chaosValue(0, 0, %d, 10) = %v, want %v", k, v, want)
		}
	}
}
