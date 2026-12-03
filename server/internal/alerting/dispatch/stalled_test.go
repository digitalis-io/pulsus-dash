package dispatch

import (
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestStalledTurns (code review r4): with an unchanged stalled set, the per-organisation cursor
// gives every stalled group a turn within as many calls (passes) as there are stalled groups, and
// organisations keep their own cursors.
func TestStalledTurns(t *testing.T) {
	d := &Dispatcher{stalled: map[groupRef]bool{}, stallCursor: map[core.OrgID][32]byte{}}
	other := core.OrgID{1}
	hashes := [][32]byte{{9}, {3}, {6}, {1}}
	for _, h := range hashes {
		d.stalled[groupRef{orgO, h}] = true
	}
	d.stalled[groupRef{other, [32]byte{5}}] = true
	for round := range 3 {
		seen := map[[32]byte]bool{}
		for range len(hashes) {
			h, ok := d.nextStalled(orgO)
			if !ok {
				t.Fatal("no stalled group")
			}
			seen[h] = true
		}
		if len(seen) != len(hashes) {
			t.Errorf("round %d: %d of %d stalled groups had a turn in %d passes", round, len(seen), len(hashes), len(hashes))
		}
	}
	if h, ok := d.nextStalled(other); !ok || h != [32]byte{5} {
		t.Errorf("the other organisation's turn %v %v, want its own group", h, ok)
	}
	delete(d.stalled, groupRef{orgO, [32]byte{6}})
	seen := map[[32]byte]bool{}
	for range 3 {
		h, _ := d.nextStalled(orgO)
		seen[h] = true
	}
	if len(seen) != 3 {
		t.Errorf("after a group recovered, %d of 3 had a turn in 3 passes", len(seen))
	}
}
