package gateway

import (
	"cmp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// Who was called by a call that nobody recorded taking (T07-039): somebody whose side is late, lost or down, if the calls that were recorded tell
// that it is that one. They must tell it: failures that are another's would make one that is well look ill.

// likeCalls are the recorded calls that steps of one name sent from one place, by who took them.
type likeCalls struct{ to map[int32]*likeSide }

// likeSide is what the steps had that sent calls to one place.
type likeSide struct {
	n     int64
	has   [callOutside]int64
	texts [callOutside]map[int16]int64
}

// covers: nearly all of them have the attribute.
func (s *likeSide) covers(k int) bool { return float64(s.has[k]) >= callSameSide*float64(s.n) }

// differs: the calls to this place have such a text, and v is none of theirs. Where there is nearly a text for each call, such as an address with a
// number of its own, a new one tells nothing.
func (s *likeSide) differs(k int, v int16) bool {
	if v == noText || 2*s.has[k] < s.n || s.texts[k][v] > 0 {
		return false
	}
	once := 0
	for _, n := range s.texts[k] {
		if n == 1 {
			once++
		}
	}
	return len(s.texts[k]) < 3 || 2*once < len(s.texts[k])
}

// lostName is a name of a step at a place.
type lostName struct {
	from int32
	name uint64
}

// placeLost answers for the kinds of calls that nobody recorded taking who was called, where that can be told.
func (c *callCount) placeLost() map[sendKind]int32 {
	names := map[lostName]bool{}
	for k := range c.sent {
		names[lostName{k.from, k.name}] = true
	}
	like, tells := c.likes(names)
	out := map[sendKind]int32{}
	// By the name alone it goes to the only one that is called so. But if more calls of that name have no taker than have one, there is somebody else.
	byName, lost := map[sendKind]int32{}, map[lostName]int64{}
	for k, sum := range c.sent {
		name := lostName{k.from, k.name}
		to, sure := c.calledBy(k, like[name], tells)
		if sure {
			out[k] = to
		} else if to >= 0 {
			byName[k] = to
			lost[name] += sum.n
		}
	}
	for k, to := range byName {
		name := lostName{k.from, k.name}
		if lost[name] <= like[name].to[to].n {
			out[k] = to
		}
	}
	return out
}

// calledBy answers who was called by the calls of kind k, of which like has the recorded ones of the same name; -1 when nobody can tell. sure: a text
// says it that tells places apart, and not the name alone.
func (c *callCount) calledBy(k sendKind, like *likeCalls, tells [callOutside]bool) (to int32, sure bool) {
	to = -1
	several := false
	for i, v := range k.texts {
		at := c.placedAt(i, v)
		if at < 0 {
			continue
		}
		if sounds(c.texts[i].texts[v].Value, c.places[at].value) {
			return at, true
		}
		if !tells[i] || like != nil && like.to[at] != nil && c.another(k, like.to[at]) {
			continue
		}
		several = several || to >= 0 && to != at
		to = at
	}
	if several {
		return -1, false
	}
	if to >= 0 {
		return to, true
	}
	if like == nil || c.blind {
		return -1, false
	}
	for at, s := range like.to {
		if c.another(k, s) {
			continue
		}
		if to >= 0 {
			return -1, false
		}
		to = at
	}
	return to, false
}

// another: something that calls of kind k have says that they went to somebody else than those of s.
func (c *callCount) another(k sendKind, s *likeSide) bool {
	for i, v := range k.texts {
		if v == noText || c.ofFailures(i) {
			continue
		}
		if s.differs(i, v) || 2*s.has[i] < s.n && s.texts[i][v] == 0 {
			return true
		}
	}
	return false
}

// placedAt is where nearly all recorded calls with a text went; -1 when there is no such place.
func (c *callCount) placedAt(k int, v int16) int32 {
	if v < 0 {
		return -1
	}
	best, most, all := int32(-1), int64(0), int64(0)
	for to, n := range c.texts[k].placed[v] {
		if all += n; n > most || n == most && to < best {
			best, most = to, n
		}
	}
	if all == 0 || float64(most) < callSameSide*float64(all) {
		return -1
	}
	return best
}

// likes puts the recorded calls together by the names that are asked for. tells are the attributes that were seen to tell places apart: calls
// of one name from one place went to several, and the text said to which.
func (c *callCount) likes(names map[lostName]bool) (like map[lostName]*likeCalls, tells [callOutside]bool) {
	kinds := make([]takenKind, 0, len(c.taken))
	for k := range c.taken {
		kinds = append(kinds, k)
	}
	slices.SortFunc(kinds, func(x, y takenKind) int {
		return cmp.Or(cmp.Compare(x.from, y.from), cmp.Compare(x.name, y.name), cmp.Compare(x.to, y.to))
	})
	like = map[lostName]*likeCalls{}
	for len(kinds) > 0 {
		name, n := lostName{kinds[0].from, kinds[0].name}, 1
		for n < len(kinds) && kinds[n].from == name.from && kinds[n].name == name.name {
			n++
		}
		several := kinds[0].to != kinds[n-1].to
		if names[name] || several {
			x := &likeCalls{to: map[int32]*likeSide{}}
			for _, k := range kinds[:n] {
				x.add(k, c.taken[k])
			}
			if names[name] {
				like[name] = x
			}
			for i := range c.names {
				tells[i] = tells[i] || several && x.tells(i)
			}
		}
		kinds = kinds[n:]
	}
	return like, tells
}

func (x *likeCalls) add(k takenKind, n int64) {
	s := x.to[k.to]
	if s == nil {
		s = &likeSide{}
		x.to[k.to] = s
	}
	s.n += n
	for i, v := range k.texts {
		if v == noText {
			continue
		}
		if s.texts[i] == nil {
			s.texts[i] = map[int16]int64{}
		}
		s.has[i] += n
		s.texts[i][v] += n
	}
}

// tells: these calls went to several places, and the attribute says to which.
func (x *likeCalls) tells(k int) bool {
	seen := map[int16]int32{}
	for to, s := range x.to {
		if !s.covers(k) {
			return false
		}
		for v := range s.texts[k] {
			if was, ok := seen[v]; v < 0 || ok && was != to {
				return false
			}
			seen[v] = to
		}
	}
	return len(x.to) > 1
}

// sounds: the text has the place's own name in it as a whole word, as an address mostly does.
func sounds(text string, place pulsusdb.TraceValue) bool {
	name := strings.ToLower(place.Value)
	if name == "" || place.Type != "string" {
		return false
	}
	word := func(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }
	for rest, before := strings.ToLower(text), ' '; ; {
		i := strings.Index(rest, name)
		if i < 0 {
			return false
		}
		if i > 0 {
			before, _ = utf8.DecodeLastRuneInString(rest[:i])
		}
		after, n := utf8.DecodeRuneInString(rest[i+len(name):])
		if !word(before) && (n == 0 || !word(after)) {
			return true
		}
		_, n = utf8.DecodeRuneInString(rest[i:])
		before, _ = utf8.DecodeRuneInString(rest[i:])
		rest = rest[i+n:]
	}
}
