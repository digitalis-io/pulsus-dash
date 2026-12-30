package gateway

import (
	"slices"
	"time"

	logplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
)

// placesKnownFor is how long is believed what was learned about names: a place seldom gets, or loses, that many streams.
const placesKnownFor = 6 * time.Hour

// placeSearch is what the refusals of the places route have taught (T07-035): the names too big to be counted, and
// where the search for the next one stands. It is about names only, not about a time, since the database refuses a
// selector for its number of streams whatever the time range. It isn't safe for concurrent use.
//
// A refused read has a name that is too big, or only too many names together. The search halves it: a refused half is
// followed at once, and after a half that was counted the culprit has to be in the other, which isn't asked for as a
// whole. So one name is found in about log2(n) reads, and then everything else is asked for at once again. When no single
// one was to blame, no read asks for so many names any more.
type placeSearch struct {
	big   map[string]time.Time // too big on their own, and when that was seen
	hot   []string             // one of these is to blame for the last refusal
	begun int                  // names in the read that the search began with
	most  int                  // names in a read; 0: any number
	since time.Time            // of most
	from  string               // where a read of any names begins: with those that the last run didn't get to
}

// next is the read to make when left, sorted and not empty, is yet to be counted.
func (s *placeSearch) next(left []string, now time.Time) []string {
	if s.most > 0 && now.Sub(s.since) >= placesKnownFor {
		s.most = 0
	}
	var hot []string
	for _, n := range s.hot {
		if slices.Contains(left, n) {
			hot = append(hot, n)
		}
	}
	if len(hot) > 0 {
		return hot[:(len(hot)+1)/2]
	}
	at, _ := slices.BinarySearch(left, s.from)
	left = slices.Concat(left[at:], left[:at])
	s.from = left[0]
	n := logplan.FitPlaces(left)
	if s.most > 0 {
		n = min(n, s.most)
	}
	return left[:n]
}

func (s *placeSearch) hunted(group []string) bool {
	for _, n := range group {
		if !slices.Contains(s.hot, n) {
			return false
		}
	}
	return true
}

func (s *placeSearch) refused(group []string, now time.Time) {
	if len(group) == 1 {
		if s.big == nil {
			s.big = map[string]time.Time{}
		}
		s.big[group[0]] = now
		if s.hunted(group) {
			s.hot = nil
		}
		return
	}
	if !s.hunted(group) {
		s.begun = len(group)
	}
	s.hot = slices.Clone(group)
}

func (s *placeSearch) counted(group []string, now time.Time) {
	for _, n := range group {
		delete(s.big, n)
	}
	if !s.hunted(group) {
		return
	}
	s.hot = slices.DeleteFunc(s.hot, func(n string) bool { return slices.Contains(group, n) })
	if len(s.hot) == 0 {
		s.most, s.since = (s.begun+1)/2, now
	}
}

// stale is a name of names whose verdict is so old that it should be tried again, "" without one. Those of names
// that are gone are forgotten.
func (s *placeSearch) stale(names []string, now time.Time) string {
	out := ""
	for n, at := range s.big {
		switch {
		case now.Sub(at) < placesKnownFor:
		case !slices.Contains(names, n):
			delete(s.big, n)
		case out == "" || n < out:
			out = n
		}
	}
	return out
}

func (s *placeSearch) isBig(n string) bool {
	_, ok := s.big[n]
	return ok
}
