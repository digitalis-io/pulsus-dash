package incidents

import (
	"context"
	"errors"
	"math"
	"slices"
	"strings"
	"time"
)

// #707 part 1 (T16 §4.6.2): an organisation's entity graph as an immutable snapshot, and its hop
// search, equal to GraphHops over the same graph after canonicalisation.

const (
	// buildCheckEvery is how many edges BuildSnapshot processes between two ctx checks.
	buildCheckEvery = 1 << 16
	// memoEntries bounds a Hops closure's memo of balls, in entries over all its balls.
	memoEntries = 1_000_000
)

// GraphEdge is one dependency or runs-on edge between two entity keys (entity_id label values,
// canonical T12 EntityId strings in part 2). Direction is ignored.
type GraphEdge struct{ From, To string }

// GraphData is an organisation's graph as its loader read it.
type GraphData struct {
	Edges []GraphEdge
	// Aliases maps a non-canonical entity_id value to its canonical key.
	Aliases map[string]string
	// AsOf is the source's last completed refresh of the organisation, on the Postgres clock.
	AsOf time.Time
}

// ErrGraphTooLarge: the graph has more edges than the cap (checked before anything is allocated).
var ErrGraphTooLarge = errors.New("incidents: topology graph over the edge cap")

// Snapshot is an organisation's graph in compressed sparse rows: keys interned in byte order,
// every edge in both directions, each adjacency list sorted. It is immutable and shared.
type Snapshot struct {
	keys  []string         // index → key, ascending
	index map[string]int32 // key → index
	off   []int32          // len(keys)+1; the neighbours of i are adj[off[i]:off[i+1]]
	adj   []int32
	alias map[string]string
	asOf  time.Time
}

// BuildSnapshot interns the keys in byte order, adds each edge in both directions, drops
// self-loops, edges with an empty key and duplicates, sorts every adjacency list, and keeps the
// aliases whose key and value are non-empty and differ. It returns ErrGraphTooLarge when
// len(d.Edges) > maxEdges, and ctx.Err() at the start of each phase, every 65 536 steps of each
// pass (edges, keys, pairs, rows or aliases) and before it returns.
func BuildSnapshot(ctx context.Context, d GraphData, maxEdges int) (*Snapshot, error) {
	if len(d.Edges) > maxEdges || len(d.Edges) > math.MaxInt32/2 {
		return nil, ErrGraphTooLarge
	}
	hook, _ := ctx.Value(buildPhaseKey{}).(func(string))
	phase := func(p string) error {
		if hook != nil {
			hook(p)
		}
		return ctx.Err()
	}
	// every is ctx.Err() on every 65 536th step i of a phase.
	every := func(i int) error {
		if i%buildCheckEvery == 0 {
			return ctx.Err()
		}
		return nil
	}
	if err := phase("intern"); err != nil {
		return nil, err
	}
	// Intern in arrival order; the pairs hold arrival indices.
	index := map[string]int32{}
	var keys []string
	intern := func(k string) int32 {
		if i, ok := index[k]; ok {
			return i
		}
		i := int32(len(keys)) // #nosec G115 -- fewer than MaxInt32 keys: the edge count is checked first
		index[k] = i
		keys = append(keys, k)
		return i
	}
	pairs := make([]int32, 0, 2*len(d.Edges))
	for i, e := range d.Edges {
		if err := every(i); err != nil {
			return nil, err
		}
		if e.From == "" || e.To == "" || e.From == e.To {
			continue
		}
		pairs = append(pairs, intern(e.From), intern(e.To))
	}
	if err := phase("sort"); err != nil {
		return nil, err
	}
	// Byte order: rank[arrival] is the final index.
	n := len(keys)
	order := make([]int32, n)
	for i := range order {
		if err := every(i); err != nil {
			return nil, err
		}
		order[i] = int32(i) // #nosec G115 -- fewer than MaxInt32 keys: the edge count is checked first
	}
	slices.SortFunc(order, func(a, b int32) int { return strings.Compare(keys[a], keys[b]) })
	if err := phase("rank"); err != nil {
		return nil, err
	}
	rank := make([]int32, n)
	sorted := make([]string, n)
	for r, a := range order {
		if err := every(r); err != nil {
			return nil, err
		}
		rank[a] = int32(r) // #nosec G115 -- fewer than MaxInt32 keys: the edge count is checked first
		sorted[r] = keys[a]
		index[keys[a]] = int32(r) // #nosec G115 -- fewer than MaxInt32 keys: the edge count is checked first
	}
	for i := range pairs {
		if err := every(i); err != nil {
			return nil, err
		}
		pairs[i] = rank[pairs[i]]
	}
	if err := phase("count"); err != nil {
		return nil, err
	}
	// Rows: count, prefix sums, fill.
	off := make([]int32, n+1)
	for i, k := range pairs {
		if err := every(i); err != nil {
			return nil, err
		}
		off[k+1]++
	}
	for i := 1; i <= n; i++ {
		if err := every(i); err != nil {
			return nil, err
		}
		off[i] += off[i-1]
	}
	if err := phase("fill"); err != nil {
		return nil, err
	}
	pos := slices.Clone(off[:n])
	adj := make([]int32, len(pairs))
	for i := 0; i < len(pairs); i += 2 {
		if err := every(i / 2); err != nil {
			return nil, err
		}
		u, v := pairs[i], pairs[i+1]
		adj[pos[u]] = v
		pos[u]++
		adj[pos[v]] = u
		pos[v]++
	}
	if err := phase("rows"); err != nil {
		return nil, err
	}
	// Sort each row and drop its duplicates, compacting in place. step counts the entries handled
	// across the rows: ctx is checked every 65 536 of them, inside a large row too. A row over
	// 65 536 entries is radix sorted (its passes check ctx); a smaller one costs at most that.
	steps := 0
	step := func() error {
		if steps++; steps%buildCheckEvery == 0 {
			return ctx.Err()
		}
		return nil
	}
	var tmp []int32
	w := int32(0)
	for i := range n {
		lo, hi := off[i], off[i+1]
		row := adj[lo:hi]
		if len(row) > buildCheckEvery {
			if cap(tmp) < len(row) {
				tmp = make([]int32, len(row))
			}
			if err := radixSort(ctx, row, tmp[:len(row)], step); err != nil {
				return nil, err
			}
		} else {
			slices.Sort(row)
		}
		off[i] = w
		for j, x := range row {
			if err := step(); err != nil {
				return nil, err
			}
			if j > 0 && x == row[j-1] {
				continue
			}
			adj[w] = x
			w++
		}
	}
	off[n] = w
	if err := phase("alias"); err != nil {
		return nil, err
	}
	var alias map[string]string
	i := 0
	for k, v := range d.Aliases {
		if i++; i%buildCheckEvery == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		if k == "" || v == "" || k == v {
			continue
		}
		if alias == nil {
			alias = map[string]string{}
		}
		alias[k] = v
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return &Snapshot{keys: sorted, index: index, off: off, adj: slices.Clip(adj[:w]), alias: alias, asOf: d.AsOf}, nil
}

// radixSort sorts row (non-negative indices) ascending in four 8-bit LSD passes through tmp
// (len(row)), checking ctx between passes and calling step for every entry of every pass.
func radixSort(ctx context.Context, row, tmp []int32, step func() error) error {
	src, dst := row, tmp
	for shift := 0; shift < 32; shift += 8 {
		if err := ctx.Err(); err != nil {
			return err
		}
		var count [257]int
		for _, x := range src {
			if err := step(); err != nil {
				return err
			}
			count[(uint32(x)>>shift)&0xff+1]++ // #nosec G115 -- indices are non-negative
		}
		for b := 1; b <= 256; b++ {
			count[b] += count[b-1]
		}
		for _, x := range src {
			if err := step(); err != nil {
				return err
			}
			b := (uint32(x) >> shift) & 0xff // #nosec G115 -- indices are non-negative
			dst[count[b]] = x
			count[b]++
		}
		src, dst = dst, src
	}
	// Four passes: the result is back in row.
	return ctx.Err()
}

// Neighbours is the keys one hop from e, ascending; nil for an unknown key (incidents.Graph).
func (s *Snapshot) Neighbours(e string) []string {
	i, ok := s.index[e]
	if !ok {
		return nil
	}
	row := s.adj[s.off[i]:s.off[i+1]]
	out := make([]string, len(row))
	for j, k := range row {
		out[j] = s.keys[k]
	}
	return out
}

// Canonical is e's canonical key: its alias if it has one, else e.
func (s *Snapshot) Canonical(e string) string {
	if v, ok := s.alias[e]; ok {
		return v
	}
	return e
}

// AsOf is the source's refresh the snapshot was read at.
func (s *Snapshot) AsOf() time.Time { return s.asOf }

// Edges is the number of distinct undirected edges kept.
func (s *Snapshot) Edges() int { return len(s.adj) / 2 }

// Hops returns a closure for one visit, equal to GraphHops(s) after canonicalisation (§4.3). It is
// not safe for concurrent use (one fold uses it).
func (s *Snapshot) Hops() Hops { return s.hops(memoEntries) }

// ballKey is one key of a ball and its hop from the ball's centre.
type ballKey struct {
	k int32
	h uint8
}

// hops is Hops with a memo of at most memoCap entries over all its balls. A ball is the first
// MaxVisited keys GraphHops' breadth-first search discovers from its centre (neighbours ascending),
// each within MaxHops; the answer is the least hop of ents' keys in the ball of e. The last ball
// used is stamped in mark (gen<<2 | hop per key), so the candidates of one Enter cost a lookup each.
func (s *Snapshot) hops(memoCap int) Hops {
	var (
		mark           []uint32
		gen            uint32
		cur            int32 = -1
		memo           map[int32][]ballKey
		held           int
		ball           []ballKey
		frontier, next []int32
	)
	nextGen := func() {
		if gen == math.MaxUint32>>2 {
			clear(mark)
			gen = 0
		}
		gen++
	}
	stamp := func(c int32, b []ballKey) {
		nextGen()
		mark[c] = gen << 2
		for _, x := range b {
			mark[x.k] = gen<<2 | uint32(x.h)
		}
	}
	compute := func(c int32) []ballKey {
		nextGen()
		mark[c] = gen << 2
		ball, frontier = ball[:0], append(frontier[:0], c)
		for hop := 1; hop <= MaxHops && len(frontier) > 0; hop++ {
			next = next[:0]
			for _, x := range frontier {
				for _, y := range s.adj[s.off[x]:s.off[x+1]] {
					if mark[y]>>2 == gen {
						continue
					}
					mark[y] = gen<<2 | uint32(hop)
					ball = append(ball, ballKey{y, uint8(hop)})
					if len(ball) == MaxVisited {
						return ball
					}
					next = append(next, y)
				}
			}
			frontier, next = next, frontier
		}
		return ball
	}
	return func(e string, ents []string) int {
		e = s.Canonical(e)
		if e == "" {
			return -1
		}
		for _, x := range ents {
			if s.Canonical(x) == e {
				return 0
			}
		}
		c, ok := s.index[e]
		if !ok {
			return -1
		}
		if c != cur {
			if mark == nil {
				mark = make([]uint32, len(s.keys))
			}
			if b, ok := memo[c]; ok {
				stamp(c, b)
			} else if b := compute(c); held+len(b) <= memoCap {
				if memo == nil {
					memo = map[int32][]ballKey{}
				}
				memo[c] = slices.Clone(b)
				held += len(b)
			}
			cur = c
		}
		best := -1
		for _, x := range ents {
			k, ok := s.index[s.Canonical(x)]
			if !ok || k == c || mark[k]>>2 != gen {
				continue
			}
			if h := int(mark[k] & 3); best < 0 || h < best {
				best = h
			}
		}
		return best
	}
}

// buildPhaseKey is a context key for a func(phase string) BuildSnapshot calls at the start of each
// phase (tests).
type buildPhaseKey struct{}
