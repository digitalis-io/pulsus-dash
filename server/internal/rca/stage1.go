// Package rca is T15's deterministic stage 1 (#706, T15 §4.2, ADR-0082). For an incident it ranks
// the candidate origins among the anomalous entities of its scope (no model call, T15-001), and
// writes the top one as an incident origin result, fenced on the alerting leader, for the grouper
// to fold (ADR-0081). This file is the pure part: the scope, the ranking, the units and the inputs
// hash.
package rca

import (
	"cmp"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"math"
	"slices"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
)

// EngineVersion names the ranking and the units; it is part of every inputs hash, so a new
// version runs every incident again.
const EngineVersion = "s1-v2"

// Stage 1's bounds (T15-002, T15-003, T15-005).
const (
	// MaxDepth is the farthest hop of the scope's search.
	MaxDepth = 4
	// MaxScope is the most entities in a scope.
	MaxScope = 500
	// MaxVisited bounds the entities the scope's search may see.
	MaxVisited = 10000
	// OnsetSlack is how much earlier than a candidate an entity it explains may start.
	OnsetSlack = 30 * time.Second
	// TimeScale is the time term's decay.
	TimeScale = 60 * time.Second
	// Before and After bound the onsets read around an incident: from its opening minus Before to
	// the later of its opening plus After and its last onset.
	Before = 60 * time.Minute
	After  = 5 * time.Minute
	// Budget is a run's deadline; no write starts after WriteFrom.
	Budget    = 5 * time.Second
	WriteFrom = 3 * time.Second
	// SweepBudget bounds one leader pass's sweep: the organisation list, the pool waits and every
	// organisation's page (code review r1 #2).
	SweepBudget = 2 * time.Second
)

// sweepCleanup bounds a sweep page's rollback (code review r2 #2).
const sweepCleanup = 500 * time.Millisecond

// maxKey is the longest entity key stage 1 reads (incident_origin_results.entity_key).
const maxKey = 256

// maxUnit is the longest unit (incident_origin_results.unit).
const maxUnit = 200

// onsetLayout is a unit's onset: UTC, milliseconds.
const onsetLayout = "2006-01-02T15:04:05.000Z"

// validKey is a key stage 1 can name: 1 to 256 characters.
func validKey(k string) bool {
	n := utf8.RuneCountInString(k)
	return n >= 1 && n <= maxKey
}

// Scope is an incident's scope (T15-003): its own entities (sorted, unique; a key empty or over
// 256 characters dropped), then a breadth-first search over g from them, one hop at a time, each
// hop's new entities in key order, to MaxDepth hops and MaxScope entities; capped reports a scope
// cut by MaxScope or a search stopped after MaxVisited entities. edges are g's edges among the
// scope, each (a, b) with a < b, sorted. g nil is the own entities only.
func Scope(own []string, g incidents.Graph) (scope []string, edges [][2]string, capped bool) {
	for _, k := range own {
		if validKey(k) {
			scope = append(scope, k)
		}
	}
	slices.Sort(scope)
	scope = slices.Compact(scope)
	if len(scope) > MaxScope {
		scope, capped = scope[:MaxScope], true
	}
	if g == nil {
		return scope, nil, capped
	}
	in := make(map[string]bool, len(scope))
	for _, k := range scope {
		in[k] = true
	}
	seen := len(scope)
	frontier := slices.Clone(scope)
search:
	for depth := 1; depth <= MaxDepth && len(frontier) > 0 && !capped; depth++ {
		var next []string
		fresh := map[string]bool{}
		for _, x := range frontier {
			for _, y := range g.Neighbours(x) {
				if in[y] || fresh[y] || !validKey(y) {
					continue
				}
				fresh[y] = true
				if seen++; seen > MaxVisited {
					capped = true
					break search
				}
				next = append(next, y)
			}
		}
		slices.Sort(next)
		for _, y := range next {
			if len(scope) == MaxScope {
				capped = true
				break
			}
			scope = append(scope, y)
			in[y] = true
		}
		frontier = next
	}
	for _, x := range scope {
		for _, y := range g.Neighbours(x) {
			if x < y && in[y] {
				edges = append(edges, [2]string{x, y})
			}
		}
	}
	slices.SortFunc(edges, compareEdge)
	return scope, slices.Compact(edges), capped
}

func compareEdge(a, b [2]string) int {
	if c := cmp.Compare(a[0], b[0]); c != 0 {
		return c
	}
	return cmp.Compare(a[1], b[1])
}

// Candidate is one ranked origin candidate: its entity and onset, its time term, its cover (the
// share of the anomalous entities it explains), its score and the entities it explains (sorted).
type Candidate struct {
	Entity             string
	Onset              time.Time
	Time, Cover, Score float64
	Explained          []string
}

// Rank ranks every anomalous entity (the keys of onsets, each with its onset) as a candidate
// origin (T15-002). Explained(c) is a breadth-first search from c over edges (either direction)
// within the anomalous entities, entering x only when onsets[x] ≥ onsets[c] − OnsetSlack. The
// score is 0.5·exp(−(onset(c) − earliest onset)/TimeScale) + 0.5·|Explained(c)|/|anomalous|; the
// order is score descending, onset ascending, entity ascending. The result depends on the inputs'
// values only, never on their order (AI-002).
func Rank(onsets map[string]time.Time, edges [][2]string) []Candidate {
	if len(onsets) == 0 {
		return nil
	}
	adj := map[string][]string{}
	for _, e := range edges {
		a, b := e[0], e[1]
		if a == b {
			continue
		}
		if _, ok := onsets[a]; !ok {
			continue
		}
		if _, ok := onsets[b]; !ok {
			continue
		}
		adj[a] = append(adj[a], b)
		adj[b] = append(adj[b], a)
	}
	var first time.Time
	keys := make([]string, 0, len(onsets))
	for k, t := range onsets {
		keys = append(keys, k)
		if first.IsZero() || t.Before(first) {
			first = t
		}
	}
	slices.Sort(keys)
	out := make([]Candidate, 0, len(keys))
	for _, c := range keys {
		floor := onsets[c].Add(-OnsetSlack)
		seen := map[string]bool{c: true}
		queue := []string{c}
		for len(queue) > 0 {
			x := queue[0]
			queue = queue[1:]
			for _, y := range adj[x] {
				if !seen[y] && !onsets[y].Before(floor) {
					seen[y] = true
					queue = append(queue, y)
				}
			}
		}
		explained := make([]string, 0, len(seen))
		for k := range seen {
			explained = append(explained, k)
		}
		slices.Sort(explained)
		tm := math.Exp(-float64(onsets[c].Sub(first)) / float64(TimeScale))
		cover := float64(len(explained)) / float64(len(keys))
		out = append(out, Candidate{Entity: c, Onset: onsets[c], Time: tm, Cover: cover, Score: 0.5*tm + 0.5*cover, Explained: explained})
	}
	slices.SortStableFunc(out, func(a, b Candidate) int {
		if c := cmp.Compare(b.Score, a.Score); c != 0 {
			return c
		}
		if c := a.Onset.Compare(b.Onset); c != 0 {
			return c
		}
		return cmp.Compare(a.Entity, b.Entity)
	})
	return out
}

// canonicalOnsets is onsets truncated to the millisecond, the precision of the inputs hash, the
// units and the grouper's episode checks (code review r2 #4), so ranking sees what they see; ties
// within a millisecond break by the entity key.
func canonicalOnsets(onsets map[string]time.Time) map[string]time.Time {
	out := make(map[string]time.Time, len(onsets))
	for k, t := range onsets {
		out[k] = t.UTC().Truncate(time.Millisecond)
	}
	return out
}

// Unit is c's origin unit (T15-004): "e<n>:<key>@<onset>", n the key's character count and the
// onset in UTC milliseconds, when that is at most 200 characters (a key of at most 170); else
// "h:<the first 40 hex digits of sha256(key)>@<onset>". The prefixes are disjoint and the count
// makes the key's end unambiguous, so two units are equal only for one entity's one episode.
func Unit(c Candidate) string {
	at := c.Onset.UTC().Format(onsetLayout)
	u := "e" + strconv.Itoa(utf8.RuneCountInString(c.Entity)) + ":" + c.Entity + "@" + at
	if utf8.RuneCountInString(u) <= maxUnit {
		return u
	}
	sum := sha256.Sum256([]byte(c.Entity))
	return "h:" + hex.EncodeToString(sum[:])[:40] + "@" + at
}

// Inputs are what one run read: whether an input was missing (Degraded: no graph), whether the
// scope was capped, the onsets' window, the scope, its edges and the anomalous entities' onsets.
type Inputs struct {
	Degraded, Capped bool
	From, To         time.Time
	Scope            []string
	Edges            [][2]string
	Onsets           map[string]time.Time
}

// Hash is the SHA-256 of EngineVersion and the inputs in a canonical form: every string length-
// prefixed and 0-terminated, times in Unix milliseconds, the scope sorted, the edges as (a < b)
// pairs sorted, the onsets by key. Two runs with the same hash rank the same (decision B).
func (in Inputs) Hash() []byte {
	h := sha256.New()
	var buf [8]byte
	str := func(s string) {
		binary.BigEndian.PutUint64(buf[:], uint64(len(s)))
		h.Write(buf[:])
		h.Write([]byte(s))
		h.Write([]byte{0})
	}
	num := func(v int64) {
		binary.BigEndian.PutUint64(buf[:], uint64(v)) //nolint:gosec // a bit pattern, not a size
		h.Write(buf[:])
	}
	flag := func(b bool) {
		if b {
			num(1)
		} else {
			num(0)
		}
	}
	str(EngineVersion)
	flag(in.Degraded)
	flag(in.Capped)
	num(in.From.UnixMilli())
	num(in.To.UnixMilli())
	scope := slices.Clone(in.Scope)
	slices.Sort(scope)
	num(int64(len(scope)))
	for _, s := range scope {
		str(s)
	}
	edges := make([][2]string, 0, len(in.Edges))
	for _, e := range in.Edges {
		if e[1] < e[0] {
			e = [2]string{e[1], e[0]}
		}
		edges = append(edges, e)
	}
	slices.SortFunc(edges, compareEdge)
	num(int64(len(edges)))
	for _, e := range edges {
		str(e[0])
		str(e[1])
	}
	keys := make([]string, 0, len(in.Onsets))
	for k := range in.Onsets {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	num(int64(len(keys)))
	for _, k := range keys {
		str(k)
		num(in.Onsets[k].UnixMilli())
	}
	return h.Sum(nil)
}
