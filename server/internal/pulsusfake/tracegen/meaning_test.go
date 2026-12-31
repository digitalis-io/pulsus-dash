package tracegen

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strconv"
	"testing"
)

type typed struct{ Type, Value string }

// attrs are the attributes of a fixture, their values as a step has them.
func attrs(t *testing.T, in map[string]typed) []Attr {
	t.Helper()
	var out []Attr
	for k, v := range in {
		var made any = v.Value
		var err error
		switch v.Type {
		case "int":
			made, err = strconv.ParseInt(v.Value, 10, 64)
		case "float":
			made, err = strconv.ParseFloat(v.Value, 64)
		case "bool":
			made, err = strconv.ParseBool(v.Value)
		}
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, Attr{k, made})
	}
	return out
}

// The client's tests have a reader of their own that says which steps a text finds, and the client's reading and
// editing of queries are judged by it. Here this source is asked the same texts about the same steps.
func TestMeaning(t *testing.T) {
	raw, err := os.ReadFile("../../../../wire/fixtures/traceql/meaning.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Traces []struct {
			ID    string
			Steps []struct {
				ID, Parent, Name, Message string
				Kind, Status              int
				Start, End                int64
				Resource, Span, Event     map[string]typed
			}
		}
		Texts []struct {
			Text    string
			Refused bool
			Sets    [][]int
			Counted *struct {
				Fn, Of string
				At     []float64
				By     []string
				Keep   int
			}
			Select []string
		}
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	var steps []*step
	for _, tr := range f.Traces {
		var own []*step
		for i, s := range tr.Steps {
			sp := &Span{ID: s.ID, Parent: s.Parent, Name: s.Name, Message: s.Message, Kind: s.Kind, Status: s.Status,
				Start: s.Start, End: s.End, Attrs: attrs(t, s.Span), Res: &Resource{Attrs: attrs(t, s.Resource)}}
			if len(s.Event) > 0 {
				sp.Events = []Event{{Attrs: attrs(t, s.Event)}}
			}
			own = append(own, &step{Span: sp, trace: tr.ID, nestedIsFirst: i == 0})
		}
		from, to := own[0].Start, own[0].End
		for _, s := range own {
			from, to = min(from, s.Start), max(to, s.End)
		}
		for _, s := range own {
			s.first, s.tStart, s.tEnd = own[0].Span, from, to
		}
		steps = append(steps, own...)
	}
	names := func(fs []field) []string {
		out := []string{}
		for _, f := range fs {
			out = append(out, f.String())
		}
		return out
	}
	for _, x := range f.Texts {
		q, err := parse(x.Text)
		if (err != nil) != x.Refused {
			t.Errorf("%q: %v, the client's tests say refused: %v", x.Text, err, x.Refused)
		}
		if err != nil || x.Refused {
			continue
		}
		sets := make([][]int, len(q.sets))
		for i, meets := range q.sets {
			sets[i] = []int{}
			for n, s := range steps {
				if meets(s) {
					sets[i] = append(sets[i], n)
				}
			}
		}
		if fmt.Sprint(sets) != fmt.Sprint(x.Sets) {
			t.Errorf("%q finds %v, the client's tests say %v", x.Text, sets, x.Sets)
		}
		if !slices.Equal(names(q.fields), x.Select) {
			t.Errorf("%q selects %q, the client's tests say %q", x.Text, names(q.fields), x.Select)
		}
		if (q.fn == "") != (x.Counted == nil) {
			t.Errorf("%q: %q, the client's tests say %+v", x.Text, q.fn, x.Counted)
		}
		if c := x.Counted; q.fn != "" && c != nil {
			of := ""
			if q.of != (field{}) {
				of = q.of.String()
			}
			if q.fn != c.Fn || of != c.Of || q.top != c.Keep || !slices.Equal(q.qs, c.At) || !slices.Equal(names(q.by), c.By) {
				t.Errorf("%q: %s %s %v %q %d, the client's tests say %+v", x.Text, q.fn, of, q.qs, names(q.by), q.top, *c)
			}
		}
	}
}
