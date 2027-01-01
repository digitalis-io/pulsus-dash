package store

import (
	"bytes"
	"crypto/sha256"
	"strconv"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Checking a stored entry's hash (T11-017, docs/server/audit-log.md#entries-of-the-old-form).

// AuditMatch is what a stored hash says of its entry.
type AuditMatch int

// The matches. Of an old entry that isn't what was hashed nobody can tell why, if it has a number: that may have been sent in another spelling than the database gives back.
const (
	AuditMatches AuditMatch = iota
	AuditDiffers
	AuditUnclear
)

// A search for spellings ends after so many, or so many bytes that were hashed.
const (
	maxSpellings     = 4096
	maxSpellingBytes = 32 << 20
	maxNumbers       = 20_000 // different ones, for each of which the other spellings are worked out
)

// AuditMatchOf says whether a stored entry has the stored hash.
func AuditMatchOf(hash, prev []byte, org core.OrgID, ev core.AuditEvent) (AuditMatch, error) {
	if AuditNewForm(hash) {
		h, err := AuditHash(prev, org, ev)
		if err != nil || !bytes.Equal(h[:], hash) {
			return AuditDiffers, err
		}
		return AuditMatches, nil
	}
	canon, err := auditCanon(org, ev)
	if err != nil {
		return AuditDiffers, err
	}
	s := spellings{prev: prev, canon: canon, hash: hash}
	if s.try(nil) {
		return AuditMatches, nil
	}
	if ev.Diff != nil {
		s.find()
	}
	switch {
	case len(s.numbers) == 0:
		return AuditDiffers, nil
	case s.search():
		return AuditMatches, nil
	}
	return AuditUnclear, nil
}

// number is a number of the diff: where it stands in the canonical entry, how else it could have been sent, and which of those each writer of writers would have sent, "" for as it stands.
type number struct {
	from, to int
	text     string
	others   []string
	by       []string
}

type spellings struct {
	prev, canon, hash []byte
	numbers           []number
	tooMany           bool // numbers, to look for their spellings
	tries, bytes      int
}

// try says whether the entry has the hash with the numbers that pick gives: "" leaves one as it stands.
func (s *spellings) try(pick func(i int) string) bool {
	s.tries++
	s.bytes += len(s.canon) + 32*len(s.numbers) // each number costs as well
	h := sha256.New()
	h.Write(s.prev)
	done := 0
	for i := range s.numbers {
		if text := pick(i); text != "" {
			h.Write(s.canon[done:s.numbers[i].from])
			h.Write([]byte(text))
			done = s.numbers[i].to
		}
	}
	h.Write(s.canon[done:])
	return bytes.Equal(h.Sum(nil), s.hash)
}

func (s *spellings) over() bool { return s.tries >= maxSpellings || s.bytes >= maxSpellingBytes }

// find finds the numbers of the diff. In canonical JSON a member's name can't stand inside a text, as its quotes would be escaped there.
func (s *spellings) find() {
	const name = `"diff":`
	known := make(map[string]number)
	for i, depth := bytes.Index(s.canon, []byte(name))+len(name), 0; i < len(s.canon); i++ {
		switch c := s.canon[i]; {
		case c == '"':
			for i++; s.canon[i] != '"'; i++ {
				if s.canon[i] == '\\' {
					i++
				}
			}
		case c == '[' || c == '{':
			depth++
		case c == ']' || c == '}':
			depth--
		case c == '-' || c >= '0' && c <= '9':
			to := i + 1
			for bytes.IndexByte([]byte("0123456789.eE+-"), s.canon[to]) >= 0 {
				to++
			}
			text := string(s.canon[i:to])
			n, ok := known[text]
			if !ok {
				if len(known) == maxNumbers {
					s.tooMany = true
					return
				}
				n = spelled(text)
				known[text] = n
			}
			n.from, n.to = i, to
			s.numbers = append(s.numbers, n)
			i = to - 1
		}
		if depth == 0 { // the diff is over
			return
		}
	}
}

// search tries what is likely first: one writer's spelling of all numbers; one number in any spelling, wherever it stands or in one place; then any of them together.
func (s *spellings) search() bool {
	if s.tooMany {
		return false
	}
	for w := range writers {
		if s.over() {
			return false
		}
		if s.try(func(i int) string { return s.numbers[i].by[w] }) {
			return true
		}
	}
	var texts []number // each once
	seen := make(map[string]int)
	var places []int // that have another spelling
	for i, n := range s.numbers {
		if len(n.others) == 0 {
			continue
		}
		places = append(places, i)
		if _, ok := seen[n.text]; !ok {
			seen[n.text] = len(texts)
			texts = append(texts, n)
		}
	}
	for _, n := range texts {
		for _, o := range n.others {
			if s.over() {
				return false
			}
			if s.try(func(i int) string {
				if s.numbers[i].text == n.text {
					return o
				}
				return ""
			}) {
				return true
			}
		}
	}
	for _, p := range places {
		for _, o := range s.numbers[p].others {
			if s.over() {
				return false
			}
			if s.try(func(i int) string {
				if i == p {
					return o
				}
				return ""
			}) {
				return true
			}
		}
	}
	// What the server took from the database itself stands as it is, beside what was sent.
	if first := firstWriter(s.numbers, places); len(first) <= 10 {
		for set := range 1 << len(first) {
			if s.over() {
				return false
			}
			if s.try(func(i int) string {
				for bit, p := range first {
					if p == i && set&(1<<bit) != 0 {
						return s.numbers[i].by[0]
					}
				}
				return ""
			}) {
				return true
			}
		}
	}
	// Every combination, each number the same wherever it stands.
	chosen := make([]int, len(texts))
	for !s.over() {
		i := 0
		for ; i < len(chosen); i++ {
			if chosen[i]++; chosen[i] <= len(texts[i].others) {
				break
			}
			chosen[i] = 0
		}
		if i == len(chosen) {
			return false
		}
		if s.try(func(i int) string {
			if t, ok := seen[s.numbers[i].text]; ok && chosen[t] > 0 {
				return texts[t].others[chosen[t]-1]
			}
			return ""
		}) {
			return true
		}
	}
	return false
}

// firstWriter is the places whose number the first writer would have sent otherwise.
func firstWriter(numbers []number, places []int) []int {
	var out []int
	for _, p := range places {
		if numbers[p].by[0] != "" {
			out = append(out, p)
		}
	}
	return out
}

// writer is how an encoder writes numbers: with an exponent below and from a power of ten, and in which form.
type writer struct {
	below, from int // e < below or e >= from
	form        form
	minus       bool // it writes -0
}

// form is how an exponent is written: its letter, the sign of a positive one, its digits at least, and the mantissa with ".0" if it is whole, or as a whole number.
type form struct {
	letter, plus string
	digits       int
	point, whole bool
}

var writers = func() []writer {
	out := []writer{
		{below: -6, from: 21, form: form{letter: "e", plus: "+", digits: 1}},              // Go and JavaScript
		{below: -4, from: 16, form: form{letter: "e", plus: "+", digits: 2}},              // Python
		{below: -5, from: 16, form: form{letter: "e", digits: 1}},                         // Rust
		{below: -3, from: 7, form: form{letter: "E", digits: 1, point: true}},             // Java
		{below: -6, from: 21, form: form{letter: "e", plus: "+", digits: 1}, minus: true}, // Go, with -0
	}
	for _, f := range forms {
		out = append(out, writer{below: -2, from: 3, form: f}) // by hand
	}
	return out
}()

var forms = func() []form {
	var out []form
	for _, letter := range []string{"e", "E"} {
		for _, plus := range []string{"", "+"} {
			for digits := 1; digits <= 2; digits++ {
				out = append(out, form{letter: letter, plus: plus, digits: digits}, form{letter: letter, plus: plus, digits: digits, point: true}, form{letter: letter, plus: plus, digits: digits, whole: true})
			}
		}
	}
	return out
}()

// spelled is how else a number that the database gives back could have been sent: each of these is stored as that.
func spelled(text string) number {
	n := number{text: text, by: make([]string, len(writers))}
	add := func(s string) bool {
		if s == text || asStored(s) != text {
			return false
		}
		for _, o := range n.others {
			if o == s {
				return true
			}
		}
		n.others = append(n.others, s)
		return true
	}
	digits := strings.Trim(strings.Replace(strings.TrimPrefix(text, "-"), ".", "", 1), "0")
	if digits == "" {
		if add("-" + text) {
			for w, x := range writers {
				if x.minus {
					n.by[w] = "-" + text
				}
			}
		}
		return n
	}
	sign := ""
	if text[0] == '-' {
		sign = "-"
	}
	whole, frac, _ := strings.Cut(strings.TrimPrefix(text, "-"), ".")
	exp := len(whole) - 1 // of the first digit that isn't 0
	if whole == "0" {
		exp = -1 - (len(frac) - len(strings.TrimLeft(frac, "0")))
	}
	for w, x := range writers {
		if exp < x.below || exp >= x.from {
			if s := sign + x.form.write(digits, exp); add(s) {
				n.by[w] = s
			}
		}
	}
	if exp != 0 {
		for _, f := range forms {
			add(sign + f.write(digits, exp))
		}
	}
	return n
}

// write is the number of these digits whose first one stands at 10^exp.
func (f form) write(digits string, exp int) string {
	mantissa := digits[:1]
	switch {
	case f.whole:
		mantissa, exp = digits, exp-len(digits)+1
	case len(digits) > 1:
		mantissa += "." + digits[1:]
	case f.point:
		mantissa += ".0"
	}
	sign, e := f.plus, exp
	if exp < 0 {
		sign, e = "-", -exp
	}
	out := strconv.Itoa(e)
	return mantissa + f.letter + sign + strings.Repeat("0", max(0, f.digits-len(out))) + out
}

// asStored is a JSON number as jsonb gives it back: without an exponent, with the decimals that it was sent with, and no -0.
func asStored(s string) string {
	sign := ""
	if strings.HasPrefix(s, "-") {
		sign, s = "-", s[1:]
	}
	exp := 0
	if i := strings.IndexAny(s, "eE"); i >= 0 {
		exp, _ = strconv.Atoi(s[i+1:])
		s = s[:i]
	}
	whole, frac, _ := strings.Cut(s, ".")
	digits, scale := whole+frac, len(frac)-exp
	if scale < 0 {
		digits, scale = digits+strings.Repeat("0", -scale), 0
	}
	if len(digits) <= scale {
		digits = strings.Repeat("0", scale-len(digits)+1) + digits
	}
	whole, frac = strings.TrimLeft(digits[:len(digits)-scale], "0"), digits[len(digits)-scale:]
	if whole == "" {
		whole = "0"
	}
	if strings.Trim(whole+frac, "0") == "" {
		sign = ""
	}
	if frac != "" {
		frac = "." + frac
	}
	return sign + whole + frac
}
