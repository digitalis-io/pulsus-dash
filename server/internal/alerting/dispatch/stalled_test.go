package dispatch

import (
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// turn is one pass's leading turn: the next stalled group, the cursor moved as its attempt starts.
func turn(d *Dispatcher, org core.OrgID) ([32]byte, bool) {
	h, ok := d.nextStalled(org)
	if ok {
		d.stallCursor[org] = h
	}
	return h, ok
}

// TestStalledTurns (code review r4, r5): with an unchanged stalled set, the per-organisation
// cursor gives every stalled group a turn within as many passes as there are stalled groups;
// organisations keep their own cursors; a pass that starts no attempt does not move the cursor.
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
			h, ok := turn(d, orgO)
			if !ok {
				t.Fatal("no stalled group")
			}
			seen[h] = true
		}
		if len(seen) != len(hashes) {
			t.Errorf("round %d: %d of %d stalled groups had a turn in %d passes", round, len(seen), len(hashes), len(hashes))
		}
	}
	a, _ := d.nextStalled(orgO)
	if b, _ := d.nextStalled(orgO); a != b {
		t.Errorf("without an attempt the turn moved from %v to %v", a, b)
	}
	if h, ok := turn(d, other); !ok || h != [32]byte{5} {
		t.Errorf("the other organisation's turn %v %v, want its own group", h, ok)
	}
	delete(d.stalled, groupRef{orgO, [32]byte{6}})
	seen := map[[32]byte]bool{}
	for range 3 {
		h, _ := turn(d, orgO)
		seen[h] = true
	}
	if len(seen) != 3 {
		t.Errorf("after a group recovered, %d of 3 had a turn in 3 passes", len(seen))
	}
}
