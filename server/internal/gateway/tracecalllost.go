package gateway

import (
	"maps"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// Who was called by a call that nobody recorded taking (T07-039): somebody whose side is late, lost or down. Failures of another would make one that is well
// look ill, so there are two proofs, and whatever has neither is nobody's: a text with the name of who was called, or texts and a name of the step with which
// recorded calls from the same place went there.

// likeCalls are the recorded calls that steps of one name sent from one place.
type likeCalls struct {
	to   map[int32]*likeSide          // by who took them
	same map[[callOutside]int16]int32 // by all their texts who took them; -1 when several did
}

// likeSide is what the steps had that sent calls to one place.
type likeSide struct {
	n     int64
	has   [callOutside]int64
	texts [callOutside]map[int16]int64
	fine  *likeSide // those of them that didn't fail; nil in itself
}

// lostName is a name of a step at a place.
type lostName struct {
	from int32
	name uint64
}

// whose answers for the kinds of calls that nobody recorded taking who was called; and for those of which that isn't known, who it may have been.
func (c *callTally) whose() (called map[sendKind]int32, may map[sendKind][]int32) {
	like := c.likes()
	called, may = map[sendKind]int32{}, map[sendKind][]int32{}
	type wayTo struct {
		lostName
		to int32
	}
	led, lost := map[sendKind]wayTo{}, map[wayTo]int64{}
	for k, sum := range c.sent {
		if to := c.named(k); to >= 0 {
			called[k] = to
			continue
		}
		name := lostName{k.from, k.name}
		may[k] = c.mayBe(k, like[name])
		if to := c.ledTo(k, like[name]); to >= 0 {
			led[k] = wayTo{name, to}
			lost[led[k]] += sum.n
		}
	}
	// If more of these calls have no taker than have one, there may well be somebody else who is called so.
	for k, way := range led {
		if lost[way] <= like[way.lostName].to[way.to].n {
			called[k] = way.to
			delete(may, k)
		}
	}
	return called, may
}

// named is the place whose own name is in a text of the step with which nearly all recorded calls went there; -1 when there is none, or several.
func (c *callTally) named(k sendKind) int32 {
	to := int32(-1)
	for i, v := range k.texts {
		at := c.placedAt(i, v)
		if at < 0 || !sounds(c.texts[i].texts[v].Value, c.places[at].value) {
			continue
		}
		if to >= 0 && to != at || c.elsewhere(k, at) {
			return -1
		}
		to = at
	}
	return to
}

// elsewhere: a text of these calls never led to the place at, and it was seen on calls that nobody took and that didn't fail. So it isn't about what went
// wrong, and they went to somebody else.
func (c *callTally) elsewhere(k sendKind, at int32) bool {
	for i, v := range k.texts {
		if x := &c.texts[i]; v != noText && !c.ofReasons(i) && x.placed[v][at] == 0 && x.fineSent[v] {
			return true
		}
	}
	return false
}

// ledTo is where the recorded calls went that are like these, of the same name and from the same place: those with the same texts, or with the same text of an
// attribute that tells them apart. -1 when that isn't one place.
func (c *callTally) ledTo(k sendKind, like *likeCalls) int32 {
	if like == nil || c.blind || slices.Contains(k.texts[:], refusedText) {
		return -1
	}
	if to, ok := like.same[c.withoutReasons(k.texts)]; ok {
		return to
	}
	to := int32(-1)
	for i, v := range k.texts {
		at := like.by(i, v)
		if at < 0 {
			continue
		}
		if to >= 0 && to != at || c.elsewhere(k, at) || c.differs(k, like.to[at]) {
			return -1
		}
		to = at
	}
	return to
}

// differs: these calls have a text that those of side lack or the other way round, or another one where side's went nowhere else. Only where calls to others
// have the same text as side, as with a status, it may say how the call went.
func (c *callTally) differs(k sendKind, side *likeSide) bool {
	for i, v := range k.texts {
		if c.ofReasons(i) || side.texts[i][v] > 0 || v == noText && side.has[i] < side.n {
			continue
		}
		if v == noText || side.has[i] == 0 {
			return true
		}
		elsewhere := false
		for w := range side.texts[i] {
			elsewhere = elsewhere || len(c.texts[i].placed[w]) > 1
		}
		if !elsewhere {
			return true
		}
	}
	return false
}

// ofReasons: the attribute stands on steps that failed alone, also on some whose call was recorded. So it says what went wrong, not who was called.
func (c *callTally) ofReasons(k int) bool {
	return c.fine > 0 && c.texts[k].fine == 0 && c.texts[k].taken > 0
}

func (c *callTally) withoutReasons(texts [callOutside]int16) [callOutside]int16 {
	for i := range texts {
		if c.ofReasons(i) {
			texts[i] = noText
		}
	}
	return texts
}

// mayBe are those who may have been called: whoever took calls of the same name from the same place, and whoever one of the texts led to.
func (c *callTally) mayBe(k sendKind, like *likeCalls) []int32 {
	all := map[int32]bool{}
	if like != nil {
		for to := range like.to {
			all[to] = true
		}
	}
	for i, v := range k.texts {
		if at := c.placedAt(i, v); at >= 0 {
			all[at] = true
		}
	}
	return slices.Sorted(maps.Keys(all))
}

// mayBeToo are those of may who may have been called though a text of the i-th attribute names a box of its own: when no call with that text was ever
// answered, it may be a new address of somebody who has others. Not of one whose own calls lack the attribute or have its name there each time.
func (c *callTally) mayBeToo(i int, v int16, may []int32, like *likeCalls) (out []int32) {
	if like == nil || i == 0 && c.fixed || c.texts[i].fineSent[v] {
		return nil
	}
	for _, to := range may {
		side := like.to[to]
		if side == nil || side.has[i] == 0 {
			continue
		}
		for w := range side.texts[i] {
			if w < 0 || !sounds(c.texts[i].texts[w].Value, c.places[to].value) {
				out = append(out, to)
				break
			}
		}
	}
	return out
}

// mayName reports whether the text of the i-th attribute may name a box of its own, for a call of kind k of which it isn't known who was called. It may not if
// it may just as well say what went wrong, or if another text of the step led to somebody.
func (c *callTally) mayName(i int, k sendKind, like *likeCalls) bool {
	v, x := k.texts[i], &c.texts[i]
	switch {
	case v < 0:
		return false
	case i == 0 && c.fixed:
		return true
	case len(x.placed[v]) > 0: // somebody was reached with it who recorded that
		return false
	case x.fineSent[v]:
		return true
	case len(c.mayBe(k, nil)) > 0:
		return false
	case like != nil:
		if like.tells(i) {
			return true
		}
		for _, s := range like.to {
			if s.has[i] > 0 {
				return false
			}
		}
	}
	// One whose texts all led to one place, as a status does where only one answers, doesn't say whom.
	places := map[int32]bool{}
	for _, to := range x.placed {
		for at := range to {
			places[at] = true
		}
	}
	return len(x.fineSent) > 0 && len(places) != 1
}

// placedAt is where nearly all recorded calls with a text went; -1 when there is no such place.
func (c *callTally) placedAt(k int, v int16) int32 {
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

// likes puts the recorded calls together by the names that calls have which nobody took.
func (c *callTally) likes() map[lostName]*likeCalls {
	like := map[lostName]*likeCalls{}
	for k := range c.sent {
		like[lostName{k.from, k.name}] = nil
	}
	for k, n := range c.taken {
		name := lostName{k.from, k.name}
		x, asked := like[name]
		if !asked {
			continue
		}
		if x == nil {
			x = &likeCalls{to: map[int32]*likeSide{}, same: map[[callOutside]int16]int32{}}
			like[name] = x
		}
		s := x.to[k.to]
		if s == nil {
			s = &likeSide{fine: &likeSide{}}
			x.to[k.to] = s
		}
		s.add(k.texts, n)
		if k.fine {
			s.fine.add(k.texts, n)
		}
		texts := c.withoutReasons(k.texts)
		if was, ok := x.same[texts]; ok && was != k.to {
			x.same[texts] = -1
		} else {
			x.same[texts] = k.to
		}
	}
	return like
}

func (s *likeSide) add(texts [callOutside]int16, n int64) {
	s.n += n
	for i, v := range texts {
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

// tells: these calls went to several places, and the attribute says to which. Only those that didn't fail show that: else it may say how they went.
func (x *likeCalls) tells(k int) bool {
	seen, places := map[int16]int32{}, 0
	for to, s := range x.to {
		if s.fine.n == 0 {
			continue
		}
		if places++; float64(s.fine.has[k]) < callSameSide*float64(s.fine.n) {
			return false
		}
		for v := range s.fine.texts[k] {
			if was, ok := seen[v]; v < 0 || ok && was != to {
				return false
			}
			seen[v] = to
		}
	}
	return places > 1
}

// by is where these calls with the text v went, if the attribute tells that; else -1.
func (x *likeCalls) by(k int, v int16) int32 {
	if v < 0 || !x.tells(k) {
		return -1
	}
	at, places := int32(-1), 0
	for to, s := range x.to {
		if s.texts[k][v] > 0 {
			places++
		}
		if s.fine.texts[k][v] > 0 {
			at = to
		}
	}
	if places != 1 {
		return -1
	}
	return at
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
