package spec

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"
)

// parsed is a board of the current version.
func parsed(t *testing.T, raw string) Board {
	t.Helper()
	b, err := ParseNewBoard([]byte(raw))
	if err != nil {
		var ve *ValidationError
		_ = errors.As(err, &ve)
		t.Fatalf("%v: %v", err, ve.Fields)
	}
	return b
}

// shopBoard is a board with a line panel above two sections, a variable and every setting.
const shopBoard = `{"title":"Shop","time":{"from":"now-1h","to":"now"},"refresh":"30s","timeZone":"browser","tags":["shop","team"],
	"variables":[{"name":"country","label":"Country","kind":"custom","values":["de","jp"],"multi":false,"includeAll":false,"sort":"none"},{"name":"host","label":"","kind":"constant","values":["a"]}],
	"panels":[{"id":"cpu","title":"CPU Usage","grid":{"x":0,"y":0,"w":6,"h":4},"query":{"lang":"promql","text":"rate(cpu[5m])"},"vis":{"kind":"line"}}],
	"sections":[{"id":"pay","title":"Payments","collapsed":false,"panels":[
		{"id":"lat","title":"Latency","grid":{"x":0,"y":0,"w":6,"h":4},"query":{"lang":"promql","text":"rate(lat[5m])"},"vis":{"kind":"line"}},
		{"id":"err","title":"Errors","grid":{"x":6,"y":0,"w":6,"h":4},"query":{"lang":"promql","text":"rate(err[5m])"},"vis":{"kind":"line"}}]},
	{"id":"hosts","title":"Hosts","collapsed":true,"panels":[]}]}`

func sp(s string) *string { return &s }

// unit:board-changes (SRF-023, ADR-0104): each fact.
func TestChanges(t *testing.T) {
	lat := func(b *Board) *Panel { return &b.Sections[0].Panels[0] }
	f := 30.0
	for _, c := range []struct {
		name string
		do   func(b *Board)
		want string
	}{
		{"nothing", func(*Board) {}, `[]`},
		{"an empty list is none", func(b *Board) { lat(b).Queries = []PanelQueryRef{} }, `[]`},
		{"the title", func(b *Board) { b.Title = "Checkout" }, `[{"what":"title","did":"changed","from":"Shop","to":"Checkout"}]`},
		{"a query", func(b *Board) { b.Panels[0].Query = &Query{Lang: "promql", Text: "x"} },
			`[{"what":"panel","did":"changed","id":"cpu","name":"CPU Usage","parts":["query"]}]`},
		{"one query as the first of two", func(b *Board) {
			q := b.Panels[0].Query
			b.Panels[0].Query, b.Panels[0].Queries = nil, []PanelQueryRef{{Ref: "A", Lang: q.Lang, Text: q.Text}, {Ref: "B", Lang: q.Lang, Text: "up"}}
		}, `[{"what":"panel","did":"changed","id":"cpu","name":"CPU Usage","parts":["query"]}]`},
		{"thresholds and look", func(b *Board) {
			lat(b).Vis.Thresholds = &Thresholds{Direction: "above", Steps: []ThresholdStep{{Value: 400, State: "degraded"}}}
			lat(b).Vis.Options = &Options{FillOpacity: &f}
		}, `[{"what":"panel","did":"changed","id":"lat","name":"Latency","parts":["look","thresholds"]}]`},
		{"the kind", func(b *Board) { lat(b).Vis.Kind = "table"; lat(b).Query.Text = "y" },
			`[{"what":"panel","did":"changed","id":"lat","name":"Latency","from":"line","to":"table","parts":["query","kind"]}]`},
		{"a panel's title", func(b *Board) { lat(b).Title = "Time"; lat(b).Description = sp("How long") },
			`[{"what":"panel","did":"changed","id":"lat","name":"Time","from":"Latency","to":"Time","parts":["title","description"]}]`},
		{"its title and its kind: a fact for each, as both say from and to", func(b *Board) { lat(b).Title = "Time"; lat(b).Vis.Kind = "table" },
			`[{"what":"panel","did":"changed","id":"lat","name":"Time","from":"Latency","to":"Time","parts":["title"]},
			  {"what":"panel","did":"changed","id":"lat","name":"Time","from":"line","to":"table","parts":["kind"]}]`},
		{"the steps", func(b *Board) { lat(b).MinStep = sp("1m"); lat(b).Query.DataInterval = sp("30s") },
			`[{"what":"panel","did":"changed","id":"lat","name":"Latency","parts":["step"]}]`},
		{"only places", func(b *Board) { lat(b).Grid.W = 4; b.Sections[0].Panels[1].Grid.X = 4 }, `[{"what":"layout","did":"changed","n":2}]`},
		{"a place beside a query", func(b *Board) { lat(b).Grid.W = 4; lat(b).Query.Text = "y" },
			`[{"what":"panel","did":"changed","id":"lat","name":"Latency","parts":["query"]},{"what":"layout","did":"changed","n":1}]`},
		{"into another section: its new place says nothing", func(b *Board) {
			p := *lat(b)
			p.Grid = Grid{X: 3, Y: 0, W: 3, H: 3}
			b.Sections[0].Panels, b.Sections[1].Panels = b.Sections[0].Panels[1:], []Panel{p}
		}, `[{"what":"panel","did":"changed","id":"lat","name":"Latency","parts":["section"]}]`},
		{"a panel more, one less", func(b *Board) { p := *lat(b); p.ID, p.Title = "new", "New"; *lat(b) = p },
			`[{"what":"panel","did":"removed","id":"lat","name":"Latency"},{"what":"panel","did":"added","id":"new","name":"New"}]`},
		{"another id, the same title and kind", func(b *Board) { lat(b).ID = "p-9"; lat(b).Query.Text = "y" },
			`[{"what":"panel","did":"changed","id":"p-9","was":"lat","name":"Latency","parts":["query"]}]`},
		{"sections", func(b *Board) {
			b.Sections[0].Title, b.Sections[0].Collapsed = "Pay", true
			b.Sections[1] = Section{ID: "new", Title: "New"}
		}, `[{"what":"section","did":"removed","id":"hosts","name":"Hosts"},{"what":"section","did":"added","id":"new","name":"New"},
			{"what":"section","did":"changed","id":"pay","name":"Pay","from":"Payments","to":"Pay","parts":["title","open"]}]`},
		{"the order of the sections", func(b *Board) { slices.Reverse(b.Sections) }, `[{"what":"section","did":"changed","parts":["order"]}]`},
		{"a section and its panels", func(b *Board) { b.Sections = b.Sections[1:] },
			`[{"what":"section","did":"removed","id":"pay","name":"Payments"},{"what":"panel","did":"removed","id":"lat","name":"Latency"},{"what":"panel","did":"removed","id":"err","name":"Errors"}]`},
		{"variables", func(b *Board) {
			b.Variables = []Variable{{Name: "country", Label: "Land", Kind: "custom", Values: []string{"de"}}, {Name: "zone", Kind: "constant", Values: []string{"a"}}}
		}, `[{"what":"variable","did":"removed","id":"host","name":"host"},{"what":"variable","did":"added","id":"zone","name":"zone"},{"what":"variable","did":"changed","id":"country","name":"Land"}]`},
		{"the order of the variables", func(b *Board) { slices.Reverse(b.Variables) }, `[{"what":"variable","did":"changed","parts":["order"]}]`},
		{"the settings", func(b *Board) {
			b.Time.From, b.Refresh, b.TimeZone = "now-6h", nil, sp("UTC")
			b.Tags = []string{"shop", "a", "b"}
		},
			`[{"what":"time","did":"changed","from":"now-1h now","to":"now-6h now"},{"what":"refresh","did":"removed","from":"30s"},
			  {"what":"zone","did":"changed","from":"browser","to":"UTC"},{"what":"tags","did":"changed","n":3}]`},
		{"no time", func(b *Board) { b.Time = nil }, `[{"what":"time","did":"removed","from":"now-1h now"}]`},
		{"tags put on", func(b *Board) { b.Tags = append(b.Tags, "x") }, `[{"what":"tags","did":"added","n":1}]`},
		{"tags taken off", func(b *Board) { b.Tags = nil }, `[{"what":"tags","did":"removed","n":2}]`},
		{"tags in another order", func(b *Board) { slices.Reverse(b.Tags) }, `[{"what":"tags","did":"changed"}]`},
		{"no rule says why", func(b *Board) { slices.Reverse(b.Sections[0].Panels) }, `[{"what":"other","did":"changed"}]`},
		{"only other ids", func(b *Board) { lat(b).ID = "p-9" }, `[{"what":"other","did":"changed"},{"what":"panel","did":"changed","id":"p-9","was":"lat","name":"Latency"}]`},
		{"another id and another place", func(b *Board) { lat(b).ID = "p-9"; lat(b).Grid.W = 4 },
			`[{"what":"layout","did":"changed","n":1},{"what":"panel","did":"changed","id":"p-9","was":"lat","name":"Latency"}]`},
		{"a section's other id", func(b *Board) { b.Sections[1].ID = "s-9"; b.Title = "Checkout" },
			`[{"what":"title","did":"changed","from":"Shop","to":"Checkout"},{"what":"section","did":"changed","id":"s-9","was":"hosts","name":"Hosts"}]`},
		{"the most telling first", func(b *Board) {
			b.Title, b.Tags = "Checkout", nil
			b.Panels[0].Vis.Legend = &Legend{Mode: "hidden"}
			b.Panels[0].Grid.H = 5
			b.Sections[0].Panels[1].Query.Text = "y"
			b.Sections[0].Panels = b.Sections[0].Panels[1:]
			b.Variables = b.Variables[:1]
		}, `[{"what":"title","did":"changed","from":"Shop","to":"Checkout"},{"what":"panel","did":"removed","id":"lat","name":"Latency"},
			{"what":"panel","did":"changed","id":"err","name":"Errors","parts":["query"]},{"what":"panel","did":"changed","id":"cpu","name":"CPU Usage","parts":["look"]},
			{"what":"variable","did":"removed","id":"host","name":"host"},{"what":"tags","did":"removed","n":2},{"what":"layout","did":"changed","n":1}]`},
	} {
		from, to := parsed(t, shopBoard), parsed(t, shopBoard)
		c.do(&to)
		got := Changes(from, to)
		var want []Change
		if err := json.Unmarshal([]byte(c.want), &want); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if got.More != 0 || len(got.Items) != len(want) || len(want) > 0 && !reflect.DeepEqual(got.Items, want) {
			g, _ := json.Marshal(got)
			t.Errorf("%s:\n got %s\nwant %s", c.name, g, c.want)
		}
	}
}

// The patch of the same save says that nine panels changed; the facts say that one went. So does a newer board schema alone: nothing.
func TestChangesFirstOfTen(t *testing.T) {
	ten := func() Board {
		b := Board{Title: "Ten"}
		for i := range 10 {
			b.Panels = append(b.Panels, Panel{ID: fmt.Sprint("p-", i), Title: fmt.Sprint("Panel ", i), Grid: Grid{X: 0, Y: 4 * i, W: 12, H: 4},
				Query: &Query{Lang: "promql", Text: fmt.Sprint("m", i)}, Vis: Vis{Kind: "line"}})
		}
		return b
	}
	from, to := ten(), ten()
	to.Panels = to.Panels[1:]
	want := []Change{{What: ChangePanel, Did: DidRemove, ID: "p-0", Name: "Panel 0"}}
	if got := Changes(from, to).Items; !reflect.DeepEqual(got, want) {
		t.Errorf("%+v, want %+v", got, want)
	}
	old, err := DecodeBoard(fixture(t, "v1-full.json"), 1)
	if err != nil {
		t.Fatal(err)
	}
	now, err := DecodeBoard(fixture(t, "v1-full.json"), BoardSchemaVersion)
	if err != nil {
		t.Fatal(err)
	}
	if got := Changes(old, now); len(got.Items) != 0 {
		t.Errorf("another schema alone: %+v", got)
	}
}

// At most 50 facts are kept, of 80 code points each, and the number of the rest; those of a comparison are all there.
func TestChangesCut(t *testing.T) {
	from, to := Board{Title: "a"}, Board{Title: "a"}
	long := strings.Repeat("é", 200)
	for i := range 80 {
		to.Panels = append(to.Panels, Panel{ID: fmt.Sprint("p-", i), Title: long, Vis: Vis{Kind: "line"}})
	}
	got := Changes(from, to)
	if len(got.Items) != 50 || got.More != 30 {
		t.Fatalf("%d facts and %d more, want 50 and 30", len(got.Items), got.More)
	}
	if n := utf8.RuneCountInString(got.Items[0].Name); n != 80 || !strings.HasSuffix(got.Items[0].Name, "é…") {
		t.Errorf("a name of %d code points: %q", n, got.Items[0].Name)
	}
	if n := len(AllChanges(from, to)); n != 80 {
		t.Errorf("%d facts of a comparison, want 80", n)
	}
	raw, err := got.Encode()
	if err != nil {
		t.Fatal(err)
	}
	back, ok := DecodeChanges(raw)
	if !ok || !reflect.DeepEqual(back, got) || !strings.Contains(string(raw), `"v":2`) {
		t.Errorf("read back %v %+v of %s", ok, back, raw)
	}
	for _, bad := range []string{"", "null", "{}", `{"v":1,"items":[],"more":0}`, `{"v":`} {
		if l, ok := DecodeChanges([]byte(bad)); ok {
			t.Errorf("%q is read as %+v", bad, l)
		}
	}
	// What only got another id doesn't count as left out.
	from, to = Board{Title: "a"}, Board{Title: "a"}
	for i := range 80 {
		p := Panel{ID: fmt.Sprint("p-", i), Title: fmt.Sprint(i), Vis: Vis{Kind: "line"}}
		from.Panels = append(from.Panels, p)
		p.ID = fmt.Sprint("q-", i)
		to.Panels = append(to.Panels, p)
	}
	if got := Changes(from, to); len(got.Items) != 50 || got.Items[0].What != ChangeOther || got.More != 0 {
		t.Errorf("80 other ids: %d facts, the first %+v, and %d more", len(got.Items), got.Items[0], got.More)
	}
	// None is a list too: a save that says nothing is told from a version without facts.
	if raw, err := Changes(from, from).Encode(); err != nil || string(raw) != `{"items":[],"more":0,"v":2}` {
		t.Errorf("no change is kept as %s, %v", raw, err)
	}
}

// Two panels of one title and kind aren't told apart without their ids, nor is one that has become two.
func TestChangesPairs(t *testing.T) {
	p := func(id, title, kind string) Panel { return Panel{ID: id, Title: title, Vis: Vis{Kind: kind}} }
	for _, c := range []struct {
		name     string
		from, to []Panel
		want     string
	}{
		{"twice before", []Panel{p("a", "T", "line"), p("b", "T", "line")}, []Panel{p("c", "T", "line")}, "removed a, removed b, added c"},
		{"twice after", []Panel{p("a", "T", "line")}, []Panel{p("b", "T", "line"), p("c", "T", "line")}, "removed a, added b, added c"},
		{"another kind", []Panel{p("a", "T", "line")}, []Panel{p("b", "T", "stat")}, "removed a, added b"},
		{"the id wins", []Panel{p("a", "T", "line"), p("b", "U", "line")}, []Panel{p("b", "T", "line"), p("c", "U", "line")}, "removed a, added c, changed b"},
	} {
		var got []string
		for _, x := range AllChanges(Board{Title: "a", Panels: c.from}, Board{Title: "a", Panels: c.to}) {
			got = append(got, x.Did+" "+x.ID)
		}
		if s := strings.Join(got, ", "); s != c.want {
			t.Errorf("%s: %s, want %s", c.name, s, c.want)
		}
	}
}

// An import numbers the sections by their place (s1, s2, …), so that the first one removed gives each of the others the id of the one before it. Its
// title says which it is; the id alone only when the title is no help.
func TestChangesSectionsByPlace(t *testing.T) {
	// A section is written "id Title", and has one panel, whose id an import keeps.
	board := func(sections ...string) Board {
		b := Board{Title: "a"}
		for _, s := range sections {
			id, title, _ := strings.Cut(s, " ")
			b.Sections = append(b.Sections, Section{ID: id, Title: title, Panels: []Panel{{ID: "p-" + title, Title: "In " + title, Vis: Vis{Kind: "line"}}}})
		}
		return b
	}
	renamed := board("s1 A", "s2 X")
	renamed.Sections[1].Panels[0].ID, renamed.Sections[1].Panels[0].Title = "p-B", "In B"
	twice := board("s1 A", "s2 A", "s3 B")
	twice.Sections[1].Panels = nil
	// Two of a title, each with a panel of its own, and what is left when the section before them or the first of them is gone.
	same := func(from int, sections ...string) Board {
		b := board(sections...)
		for i := range b.Sections {
			if b.Sections[i].Title == "A" {
				p := &b.Sections[i].Panels[0]
				p.ID, p.Title = fmt.Sprint("p-a", from), fmt.Sprint("In A", from)
				from++
			}
		}
		return b
	}
	for _, c := range []struct {
		name     string
		from, to Board
		want     string
	}{
		{"the first removed", board("s1 A", "s2 B", "s3 C", "s4 D"), board("s1 B", "s2 C", "s3 D"), "section removed s1 A, panel removed p-A In A"},
		{"one added on top", board("s1 A", "s2 B"), board("s1 New", "s2 A", "s3 B"), "section added s1 New, panel added p-New In New"},
		{"one renamed in its place", board("s1 A", "s2 B"), renamed, "section changed s2 X title"},
		{"two of a title, one removed", twice, board("s1 A", "s2 B"), "section removed s2 A"},
		{"one before two of a title removed", same(1, "s1 X", "s2 A", "s3 A"), same(1, "s1 A", "s2 A"), "section removed s1 X, panel removed p-X In X"},
		{"the first of two of a title removed", same(1, "s1 A", "s2 A", "s3 B"), same(2, "s1 A", "s2 B"), "section removed s1 A, panel removed p-a1 In A1"},
		{"in another order", board("s1 A", "s2 B"), board("s1 B", "s2 A"), "section changed   order"},
	} {
		var got []string
		for _, x := range AllChanges(c.from, c.to) {
			if x.onlyID() {
				continue // That only its number is another is no news.
			}
			got = append(got, strings.TrimSpace(strings.Join([]string{x.What, x.Did, x.ID, x.Name, strings.Join(x.Parts, "+")}, " ")))
		}
		if s := strings.Join(got, ", "); s != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, s, c.want)
		}
	}
}

// Every member of a board has a part: a change of one that no rule knows would only be "other". This walks the types, so it fails for a member
// that is added without one.
func TestChangesCoverEveryMember(t *testing.T) {
	base := func() (Board, *Board) {
		mk := func() Board {
			return Board{Title: "a", Time: &TimeRange{From: "a", To: "b"}, Variables: []Variable{{Name: "v"}},
				Panels:   []Panel{{ID: "q", Query: &Query{}, Vis: Vis{Kind: "line", Options: &Options{}}}, {ID: "r", Queries: []PanelQueryRef{{Ref: "A"}}}},
				Sections: []Section{{ID: "s", Panels: []Panel{{ID: "t"}}}}}
		}
		a, b := mk(), mk()
		return a, &b
	}
	seen := 0
	try := func(where string, at func(*Board) reflect.Value, skip ...string) {
		n := at(second(base())).NumField()
		for i := range n {
			from, to := base()
			v := at(to)
			name := v.Type().Field(i).Name
			if slices.Contains(skip, name) {
				continue
			}
			change(t, v.Field(i), v.Field(i))
			got := Changes(from, *to)
			if len(got.Items) == 0 || slices.ContainsFunc(got.Items, func(c Change) bool { return c.What == ChangeOther }) {
				t.Errorf("%s.%s: %+v", where, name, got)
			}
			seen++
		}
	}
	val := func(p any) reflect.Value { return reflect.ValueOf(p).Elem() }
	try("Board", func(b *Board) reflect.Value { return val(b) })
	try("Variable", func(b *Board) reflect.Value { return val(&b.Variables[0]) })
	try("Section", func(b *Board) reflect.Value { return val(&b.Sections[0]) }, "ID", "Panels")
	try("Panel", func(b *Board) reflect.Value { return val(&b.Panels[0]) }, "ID")
	try("Query", func(b *Board) reflect.Value { return val(b.Panels[0].Query) })
	try("PanelQueryRef", func(b *Board) reflect.Value { return val(&b.Panels[1].Queries[0]) })
	try("Vis", func(b *Board) reflect.Value { return val(&b.Panels[0].Vis) })
	try("Options", func(b *Board) reflect.Value { return val(b.Panels[0].Vis.Options) })
	if seen < 120 {
		t.Errorf("only %d members", seen)
	}
}

func second(_ Board, b *Board) *Board { return b }

// change sets v to something else than it is.
func change(t *testing.T, v, top reflect.Value) {
	t.Helper()
	switch v.Kind() {
	case reflect.String:
		v.SetString(v.String() + "x")
	case reflect.Bool:
		v.SetBool(!v.Bool())
	case reflect.Int:
		v.SetInt(v.Int() + 1)
	case reflect.Float64:
		v.SetFloat(v.Float() + 1)
	case reflect.Pointer:
		n := reflect.New(v.Type().Elem())
		if !v.IsNil() {
			n.Elem().Set(v.Elem())
		}
		change(t, n.Elem(), top)
		v.Set(n)
	case reflect.Struct:
		if v.NumField() > 0 {
			change(t, v.Field(0), top)
		}
	case reflect.Slice:
		n := reflect.New(v.Type().Elem()).Elem()
		change(t, n, top)
		v.Set(reflect.Append(reflect.MakeSlice(v.Type(), 0, 1), n))
	default:
		t.Fatalf("a %s in %s", v.Kind(), top.Type())
	}
}

func BenchmarkChanges(b *testing.B) {
	mk := func() Board {
		out := Board{Title: "a"}
		for i := range 200 {
			out.Panels = append(out.Panels, Panel{ID: fmt.Sprint("p-", i), Title: fmt.Sprint("Panel ", i), Query: &Query{Lang: "promql", Text: "rate(x[5m])"}, Vis: Vis{Kind: "line", Options: &Options{}}})
		}
		return out
	}
	from, to := mk(), mk()
	to.Panels[100].Query.Text = "y"
	for b.Loop() {
		if len(Changes(from, to).Items) != 1 {
			b.Fatal("not one change")
		}
	}
}
