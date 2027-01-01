package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// stepsAt is stepsBody for another time.
func stepsAt(of, more string, from, to int64) string {
	b := stepsBody(of, more)
	b = strings.Replace(b, fmt.Sprintf(`"from":%d`, listFrom), fmt.Sprintf(`"from":%d`, from), 1)
	return strings.Replace(b, fmt.Sprintf(`"to":%d`, listTo), fmt.Sprintf(`"to":%d`, to), 1)
}

func (v *listVisit) stepValuesAt(of, more string, from, to int64) api.ListValuesResponse {
	v.t.Helper()
	return getJSON[api.ListValuesResponse](v.t, v.ask(context.Background(), listValuesPath, stepsAt(of, more, from, to)))
}

// answer has the source say this to everything.
func (s *stepSource) answer(status int, body string) {
	s.answers(func(w http.ResponseWriter, _ *http.Request) bool {
		if status != 200 {
			http.Error(w, body, status)
		} else {
			writeJSONBody(w, body)
		}
		return true
	})
}

func (s *stepSource) well() {
	s.answers(func(http.ResponseWriter, *http.Request) bool { return false })
}

const hour = int64(3_600_000)

// A page that ends at its bytes has a next one, however few entries there are.
func TestListsTracesLongValues(t *testing.T) {
	s, v := newStepSource(t)
	var all []string
	for i := range 90 {
		all = append(all, fmt.Sprintf(`{"type":"string","value":"%s%d"}`, strings.Repeat("x", 4000), i))
	}
	s.answer(200, `{"tagValues":[`+strings.Join(all, ",")+`]}`)
	seen, next := map[string]bool{}, ""
	for range 5 {
		l := v.stepValues("span.n1", next)
		for _, x := range l.Items {
			seen[x.Value] = true
		}
		if l.Next == nil {
			break
		}
		next = `,"after":"` + *l.Next + `"`
	}
	if len(seen) != 90 {
		t.Errorf("%d of 90", len(seen))
	}
}

// Every value that the list has is found by its name, a number too, and what no query can name isn't said to be missing.
func TestListsTracesOnlyNumbers(t *testing.T) {
	s, v := newStepSource(t)
	for _, c := range []struct{ text, sent, typ, answer, want string }{
		{"1735689600000000000", "1735689600000000000", "intValue", `"1735689600000000000"`, "all - exact 1"},
		{"1e21", "1000000000000000000000", "doubleValue", "1e21", "all - exact 1"},
		{"1000000000000000000000", "1000000000000000000000.0", "doubleValue", "1e21", "all - exact 1"},
		{"0.00001234567890123456", "0.00001234567890123456", "doubleValue", "0.00001234567890123456", "all - exact 1"},
		{"-2.5e-7", "-0.00000025", "doubleValue", "-2.5e-7", "all - exact 1"},
		{"true", "true", "boolValue", "true", "all - exact 1"},
		{"NaN", "", "", "", "some - at_least 0"},
		{"007", "", "", "", "all - exact 0"},
	} {
		sent := ""
		s.answers(func(w http.ResponseWriter, r *http.Request) bool {
			if sent = r.Form.Get("q"); c.sent != "" && strings.Contains(sent, " = "+c.sent+")") {
				writeJSONBody(w, `{"series":[`+series(3, fmt.Sprintf(`{"key":"span.n9","value":{%q:%s}}`, c.typ, c.answer))+`]}`)
			} else {
				writeJSONBody(w, `{"series":[]}`)
			}
			return true
		})
		l := v.stepValues("span.n9", allSteps+`,"only":["`+c.text+`"]`)
		if stateOf(l) != c.want || c.sent != "" && (len(l.Items) != 1 || l.Items[0].Value != c.text || l.Items[0].Count.N != 3) {
			t.Errorf("%s: %s %+v, by %s", c.text, stateOf(l), l.Items, sent)
		}
	}
}

// All entries of the names that were asked for come in one answer: a key of several scopes, a text of several types.
func TestListsTracesOnlyAll(t *testing.T) {
	s, v := newStepSource(t)
	var keys, asked, values []string
	for i := range 20 {
		keys, asked = append(keys, fmt.Sprintf(`"k%d"`, i)), append(asked, fmt.Sprintf(`"%d"`, i))
		for _, typ := range []string{"string", "int", "float"} {
			values = append(values, fmt.Sprintf(`{"type":%q,"value":"%d"}`, typ, i))
		}
	}
	tags := strings.Join(keys, ",")
	s.answers(func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/tags") {
			writeJSONBody(w, `{"scopes":[{"name":"resource","tags":[`+tags+`]},{"name":"span","tags":[`+tags+`]},{"name":"event","tags":[`+tags+`]},{"name":"instrumentation","tags":[`+tags+`]}]}`)
		} else {
			writeJSONBody(w, `{"tagValues":[`+strings.Join(values, ",")+`]}`)
		}
		return true
	})
	if l := v.stepNames(`,"only":[` + tags + `]`); len(l.Items) != 80 || l.Next != nil || state(l) != "all - exact 80" {
		t.Errorf("%d names, %s", len(l.Items), state(l))
	}
	v.stepValues("span.n1", "")
	if l := v.stepValues("span.n1", `,"only":[`+strings.Join(asked, ",")+`]`); len(l.Items) != 60 || l.Next != nil {
		t.Errorf("%d values, %s", len(l.Items), stateOf(l))
	}
}

// A person ends a pause, once a minute for everybody: of a list, of a count, and of a search.
func TestListsTracesRetry(t *testing.T) {
	s, v := newStepSource(t)
	for what, more := range map[string]string{"list": "", "count": allSteps, "search": allSteps + `,"find":"v000"`, "certain ones": allSteps + `,"only":["v00001"]`} {
		of := map[string]string{"list": "span.n40", "count": "span.n41", "search": "span.n20000", "certain ones": "span.n42"}[what]
		s.answer(504, "late")
		v.stepValues(of, more)
		s.well()
		v.later(30 * time.Second)
		if l := v.stepValues(of, more); l.Reason == nil || *l.Reason != "slow" {
			t.Errorf("%s: no pause: %s", what, inShort(l))
		}
		v.later(31 * time.Second)
		s.answer(504, "late")
		v.stepValues(of, more) // twice as long a pause
		s.well()
		s.read()
		v.later(61 * time.Second)
		if l := v.stepValues(of, more+`,"retry":true`); len(l.Items) == 0 || l.Reason != nil || s.read() == 0 {
			t.Errorf("%s, by hand: %s", what, inShort(l))
		}
	}
	names := func(more string) string { return state(v.stepNames(more)) }
	s.answer(504, "late")
	names("")
	s.well()
	v.later(61 * time.Second)
	if got := names(`,"retry":true`); got != "all - exact 6" {
		t.Errorf("names: %s", got)
	}
}

// While "the last hour" moves on a late source rests, and what was late for one time isn't for another.
func TestListsTracesRestAsTimeMoves(t *testing.T) {
	s, v := newStepSource(t)
	now := v.clock.Load()
	for what, more := range map[string]string{"count": allSteps, "search": allSteps + `,"find":"abc"`, "certain ones": allSteps + `,"only":["v1"]`} {
		of := map[string]string{"count": "span.n40", "search": "span.n41", "certain ones": "span.n42"}[what]
		s.answer(504, "late")
		s.read()
		for i := range int64(10) {
			if l := v.stepValuesAt(of, more, now-hour+1000*i, now+1000*i); inShort(l) != "some slow at_least 0, source, "+fmt.Sprintf("%d-%d: -", now-hour+1000*i-listFrom, now+1000*i-listTo) {
				t.Errorf("%s: %s", what, inShort(l))
			}
		}
		if n := s.read(); n != 1 {
			t.Errorf("%s: %d reads", what, n)
		}
		s.well()
		if l := v.stepValuesAt(of, more, now-240*hour, now-239*hour); l.Listed != "all" {
			t.Errorf("%s ten days ago: %s", what, inShort(l))
		}
	}
	// Two texts that are late close the attribute, and only for that time.
	s.answer(504, "late")
	for _, text := range []string{"abc", "def"} {
		v.stepValuesAt("span.n43", allSteps+`,"find":"`+text+`"`, now-240*hour, now-239*hour)
	}
	s.well()
	s.read()
	if l := v.stepValuesAt("span.n43", allSteps+`,"find":"ghi"`, now-240*hour+1, now-239*hour+1); l.Reason == nil || *l.Reason != "slow" || s.read() != 0 {
		t.Errorf("a third text: %s", inShort(l))
	}
	if l := v.stepValuesAt("span.n43", allSteps+`,"find":"ghi"`, now-hour, now); l.Listed != "all" || s.read() != 1 {
		t.Errorf("of the last hour: %s", inShort(l))
	}
}

// What a list says of itself where something was left out, or had to be looked up.
func TestListsTracesSaid(t *testing.T) {
	s, v := newStepSource(t)
	if l := v.stepValues("span.n1001", `,"find":"v0000"`); l.MinFind != 3 || l.Listed != "all" {
		t.Errorf("after a search: %d letters, %s", l.MinFind, inShort(l))
	}
	values := make([]string, 1000)
	for i := range values {
		values[i] = fmt.Sprintf(`{"type":"string","value":"%d"}`, i)
	}
	values[7] = `{"type":"string","value":"` + strings.Repeat("x", 5000) + `"}`
	s.answer(200, `{"tagValues":[`+strings.Join(values, ",")+`],"truncated":true}`)
	if l := v.stepValues("span.n7", ""); stateOf(l) != "some many at_least 999" {
		t.Errorf("over 1,000, one of them long: %s", inShort(l))
	}
	s.answers(func(w http.ResponseWriter, _ *http.Request) bool {
		writeJSONBody(w, `{"series":[`+series(3, lbl("name", "stringValue", "a 199"))+`]}`)
		return true
	})
	if l := v.stepValues("name", `,"find":"199"`); inShort(l) != "all - exact 1, source, 0-0: a 199 exact 3" {
		t.Errorf("a name is a text: %s", inShort(l))
	}
}

// The values of all time are asked for without a time.
func TestListsTracesOfAllTime(t *testing.T) {
	s, v := newStepSource(t)
	s.answers(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Form.Has("start") || r.Form.Has("end") {
			t.Errorf("sent: %v", r.Form)
		}
		return false
	})
	v.stepValues("span.n40", "")
}

// Certain values without a query are one read, so that two slow ones don't add up.
func TestListsTracesOnlyIsOneRead(t *testing.T) {
	s, v := newStepSource(t)
	v.a.within, v.a.wait = 2*time.Second, 700*time.Millisecond
	s.answers(func(_ http.ResponseWriter, r *http.Request) bool {
		<-r.Context().Done()
		return true
	})
	if l := v.stepValues("span.n1001", `,"only":["v00001"]`); stateOf(l) != "some slow at_least 0" || s.read() != 1 {
		t.Errorf("a silent source: %s", inShort(l))
	}
}

// Who waits for their turn looks again at what came meanwhile.
func TestListsTracesAfterTheTurn(t *testing.T) {
	s, v := newStepSource(t)
	hold := make(chan struct{})
	s.hold.Store(hold)
	const page = allSteps + `,"page":"p","find":`
	done := make(chan api.ListValuesResponse, 2)
	ask := func(text string) { done <- v.stepValues("span.n20000", page+`"`+text+`"`) }
	go ask("v1999")
	eventually(t, "the first is read", func() bool { return s.now() == 1 })
	go ask("v19998")
	eventually(t, "the second waits", func() bool {
		p := &v.a.prom.lists.pages
		p.mu.Lock()
		defer p.mu.Unlock()
		for _, x := range p.m {
			return x.next != nil
		}
		return false
	})
	close(hold)
	a, b := <-done, <-done
	if n := []int{len(a.Items), len(b.Items)}; !slices.Contains(n, 1) || !slices.Contains(n, 10) || s.read() != 1 {
		t.Errorf("%v values", n)
	}
}

func (s *stepSource) now() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.count
}

// What the query asks of the attribute itself is left out, however it is written.
func TestListsTracesOwnConditions(t *testing.T) {
	s, v := newStepSource(t)
	var sent string
	s.answers(func(w http.ResponseWriter, r *http.Request) bool {
		sent = r.Form.Get("q")
		writeJSONBody(w, `{"series":[]}`)
		return true
	})
	for _, c := range []struct{ of, query, want string }{
		{"kind", "span:kind = server && .b = 1", "{ .b = 1 }"},
		{"name", `span:name = "a"`, "{ }"},
		{"span.a", `(span.a = 1) || (span.a = 2)`, "{ span.a != nil }"},
		{"span.a", `((span.a > 1 && span.a < 5) || span.a = ")") && .b = 1`, "{ (.b = 1) && span.a != nil }"},
		{"span.a", `1 = span.a && .b = 2`, "{ (.b = 2) && span.a != nil }"},
		{"span.a", `(span.a = 1 || .b = 1)`, "{ ((span.a = 1 || .b = 1)) && span.a != nil }"},
		{"span.a", `.a = 1`, "{ (.a = 1) && span.a != nil }"},
	} {
		q, _ := json.Marshal("{ " + c.query + " }")
		v.stepValues(c.of, `,"query":`+string(q))
		got, _, _ := strings.Cut(sent, " | count")
		if strings.Join(strings.Fields(got), "") != strings.Join(strings.Fields(c.want), "") {
			t.Errorf("%s of %s: %s", c.of, c.query, got)
		}
	}
}
