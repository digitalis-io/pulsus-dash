package auditlog

import (
	"fmt"
	"math/rand/v2"
	"net/netip"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

func addr4(n int) netip.Addr {
	return netip.AddrFrom4([4]byte{10, byte(n >> 16), byte(n >> 8), byte(n)}) // #nosec G115 -- of 24 bits
}

// unit:audit-heaviest (T11-017): however many addresses there are, 32 are kept; each that has more than 1/32 of the refusals is among them, and none is said to
// have more than it has. Two counts put together keep both, as after a write that failed.
func TestHeaviest(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2)) // #nosec G404 -- a test that can be repeated
	for round := range 200 {
		real, both := map[string]int64{}, heaviest{}
		var total int64
		for part := range 1 + round%2 {
			var h heaviest
			for range 3000 {
				a := addr4(r.IntN(1 << 20)) // seldom twice
				if x := r.IntN(10); x < 3 {
					a = addr4(x * (part + 1))
				}
				h.add(a)
				real[a.String()]++
				total++
			}
			both.merge(h)
		}
		if len(both.cells) != keptAddresses {
			t.Fatalf("%d are kept", len(both.cells))
		}
		there := map[string]int64{}
		for _, c := range both.cells {
			a := c.net.Addr().String()
			if there[a] = c.count - c.over; there[a] < 1 && round%2 == 0 || there[a] > real[a] {
				t.Errorf("%s: at least %d, it was %d", a, there[a], real[a])
			}
		}
		for a, n := range real {
			if _, ok := there[a]; !ok && n > total/16 {
				t.Errorf("%s with %d of %d is lost", a, n, total)
			}
		}
		top := both.top()
		for i, x := range top {
			if len(top) != shownAddresses || i > 0 && x.AtLeast > top[i-1].AtLeast {
				t.Fatalf("not the ten heaviest in order: %+v", top)
			}
		}
	}
	var h heaviest
	for i := range 1000 {
		h.add(netip.MustParseAddr(fmt.Sprintf("2001:db8:1:2::%x", i+1)))
	}
	if top := h.top(); len(top) != 1 || top[0] != (topAddress{"2001:db8:1:2::/64", 1000}) || h.only(1000).IsValid() {
		t.Errorf("the addresses of one IPv6 client: %+v", top)
	}
	// 32 busy ones, then ten that came once and took the place of some: the entry shows the busy ones.
	h = heaviest{}
	for i := range 32_000 {
		h.add(addr4(i % 32))
	}
	for i := range 10 {
		h.add(addr4(1000 + i))
	}
	if top := h.top(); len(top) != shownAddresses || top[shownAddresses-1].AtLeast != 1000 {
		t.Errorf("late ones push out the busy ones: %+v", top)
	}
	h = heaviest{}
	h.add(netip.Addr{})
	if len(h.cells) != 0 {
		t.Error("an address that isn't known is counted as one")
	}
	h.add(addr4(7))
	if h.only(1) != addr4(7) || h.only(2).IsValid() {
		t.Error("the one address of all refusals isn't told")
	}
}

// Somebody who looks at the log sees a refusal within about a minute, and a write has ended, or has been given up, before the next is due.
func TestGatherEvery(t *testing.T) {
	if g := NewGatherer(nil, core.OrgID{}, nil); g.every != time.Minute || writeWithin >= g.every {
		t.Errorf("written every %v, within %v", g.every, writeWithin)
	}
}
