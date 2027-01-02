package spec

import (
	"bytes"
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"unicode/utf8"
)

// What changed between two versions of a board (SRF-023, ADR-0104), as facts that a client puts into words. The patch of the
// audit log goes by place, so that the first of ten panels removed reads as nine changed; these go by panel.

// ChangesVersion is the number of the rules of Changes. It goes up with every change of them: facts stored under another number are
// worked out again when they are read.
const ChangesVersion = 2

// What a Change is about, and what happened to it.
const (
	ChangeTitle    = "title"
	ChangePanel    = "panel"
	ChangeSection  = "section"
	ChangeVariable = "variable"
	ChangeLayout   = "layout"
	ChangeTime     = "time"
	ChangeRefresh  = "refresh"
	ChangeZone     = "zone"
	ChangeTags     = "tags"
	ChangeOther    = "other"

	DidAdd    = "added"
	DidRemove = "removed"
	DidChange = "changed"
)

// The parts of a panel, in the order a Change has them.
const (
	partTitle       = "title"
	partQuery       = "query"
	partKind        = "kind"
	partLook        = "look"
	partThresholds  = "thresholds"
	partFields      = "fields"
	partOptions     = "options"
	partDescription = "description"
	partStep        = "step"
	partSection     = "section"
	// Of a section and of the variables.
	partOpen  = "open"
	partOrder = "order"
)

// changesMax is how many facts a version keeps, and changeTextMax the code points of a text in one.
const (
	changesMax    = 50
	changeTextMax = 80
)

// Change is one fact. All but What and Did are left out when empty, and the texts have at most 80 code points.
type Change struct {
	What string `json:"what"`
	Did  string `json:"did"`
	// ID is the panel's or section's in the newer board, in the older one when it was removed, or the name of the variable; Was its id in the older one if that was another.
	// Without Parts it is all that changed of a panel or section, and no news: whoever reads the facts of several saves follows it by that.
	ID  string `json:"id,omitempty"`
	Was string `json:"was,omitempty"`
	// Name is the title of the panel or section, or the label of the variable, else its name: in the newer board, or in the older one when it was removed.
	Name string `json:"name,omitempty"`
	// From and To are the titles, the kinds, the refreshes, the zones, or the two ends of the times with a space between.
	From string `json:"from,omitempty"`
	To   string `json:"to,omitempty"`
	// Parts are what changed of a panel: title, query, kind, look, thresholds, fields, options, description, step, section; of a section
	// title, open; of the sections or variables as a whole order.
	Parts []string `json:"parts,omitempty"`
	// N is how many panels were moved or resized, or how many tags were put on and taken off.
	N int `json:"n,omitempty"`
}

// ChangeList is the facts of one save, and how many more there are than it holds.
type ChangeList struct {
	Items []Change `json:"items"`
	More  int      `json:"more"`
}

// UnreadableChanges is all there is to say of a version when the one before can't be read: "other", with the name unreadable.
func UnreadableChanges() ChangeList {
	return ChangeList{Items: []Change{{What: ChangeOther, Did: DidChange, Name: "unreadable"}}}
}

// storedChanges is a ChangeList as a version keeps it.
type storedChanges struct {
	V     int      `json:"v"`
	Items []Change `json:"items"`
	More  int      `json:"more"`
}

// Changes is what changed from one board to another, the most telling first, at most 50 facts. More counts none that only says another id.
func Changes(from, to Board) ChangeList {
	all := AllChanges(from, to)
	n := min(len(all), changesMax)
	more := 0
	for _, c := range all[n:] {
		if !c.onlyID() {
			more++
		}
	}
	return ChangeList{Items: all[:n:n], More: more}
}

// onlyID reports whether c says no more than that a panel or section has another id.
func (c Change) onlyID() bool { return c.Was != "" && c.Parts == nil }

// Encode is l as a version keeps it: canonical JSON with the number of the rules.
func (l ChangeList) Encode() ([]byte, error) {
	items := l.Items
	if items == nil {
		items = []Change{}
	}
	return Canonical(storedChanges{V: ChangesVersion, Items: items, More: l.More})
}

// DecodeChanges reads what Encode wrote; false for none, or for facts of other rules.
func DecodeChanges(raw []byte) (ChangeList, bool) {
	var s storedChanges
	if len(raw) == 0 || json.Unmarshal(raw, &s) != nil || s.V != ChangesVersion || s.Items == nil {
		return ChangeList{}, false
	}
	return ChangeList{Items: s.Items, More: s.More}, true
}

// AllChanges is Changes without the cut, for a comparison that shows every changed panel. It is never nil.
//
// Panels are paired by their id over all grids and sections, and those left over by title and kind where both boards have one such panel; variables
// by name, so that one with another name is one removed and one added. Sections are paired by title and panels, by id and title, by title, and last by id alone: an
// import gives them their ids by place, which are others once one before them is gone. The title comes first, then what is gone, what is new, what was changed, the
// settings, and the places of the panels: a panel whose place alone changed counts in the one fact about those. Last comes what only has another id.
func AllChanges(from, to Board) []Change {
	var d differ
	if from.Title != to.Title {
		d.add(Change{What: ChangeTitle, Did: DidChange, From: from.Title, To: to.Title})
	}
	d.sections(from.Sections, to.Sections)
	d.panels(placed(from), placed(to))
	d.variables(from.Variables, to.Variables)
	d.setting(ChangeTime, rangeText(from.Time), rangeText(to.Time))
	d.setting(ChangeRefresh, deref(from.Refresh), deref(to.Refresh))
	d.setting(ChangeZone, deref(from.TimeZone), deref(to.TimeZone))
	d.tags(from.Tags, to.Tags)
	if d.moved > 0 {
		d.add(Change{What: ChangeLayout, Did: DidChange, N: d.moved})
	}
	if len(d.out) == 0 && !alike(from, to) {
		d.add(Change{What: ChangeOther, Did: DidChange})
	}
	d.out = append(d.out, d.ids...)
	if d.out == nil {
		return []Change{}
	}
	return d.out
}

// differ collects the facts.
type differ struct {
	out []Change
	// ids are the facts that only say another id.
	ids []Change
	// sectionOf is the id in the newer board of a section of the older one that is in both.
	sectionOf map[string]string
	moved     int
}

func (d *differ) add(c Change) {
	c.Name, c.From, c.To = cut(c.Name), cut(c.From), cut(c.To)
	if c.onlyID() {
		d.ids = append(d.ids, c)
		return
	}
	d.out = append(d.out, c)
}

// cut is s in at most changeTextMax code points.
func cut(s string) string {
	if len(s) <= changeTextMax || utf8.RuneCountInString(s) <= changeTextMax {
		return s
	}
	return string([]rune(s)[:changeTextMax-1]) + "…"
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func rangeText(r *TimeRange) string {
	if r == nil {
		return ""
	}
	return r.From + " " + r.To
}

// alike reports whether a and b are the same as the spec is stored, where an empty list is often none.
func alike(a, b any) bool {
	if reflect.DeepEqual(a, b) {
		return true
	}
	x, errA := json.Marshal(a)
	y, errB := json.Marshal(b)
	return errA == nil && errB == nil && bytes.Equal(x, y)
}

// setting is the fact about one setting of the board, "" for none.
func (d *differ) setting(what, from, to string) {
	did := DidChange
	switch {
	case from == to:
		return
	case from == "":
		did = DidAdd
	case to == "":
		did = DidRemove
	}
	d.add(Change{What: what, Did: did, From: from, To: to})
}

func (d *differ) tags(from, to []string) {
	count := func(a, b []string) (n int) {
		for _, s := range a {
			if !slices.Contains(b, s) {
				n++
			}
		}
		return n
	}
	off, on := count(from, to), count(to, from)
	did := DidChange
	switch {
	case slices.Equal(from, to):
		return
	case off == 0 && on > 0:
		did = DidAdd
	case on == 0 && off > 0:
		did = DidRemove
	}
	d.add(Change{What: ChangeTags, Did: did, N: off + on})
}

// paired is a thing of both boards, by its index in each.
type paired struct{ from, to int }

// pairs finds what is in both boards by the first of the keys, then what is left by the next one, and so on: a key pairs two things when only
// one of what is left of each board has it. It returns the pairs in the order of the newer board, and the indices of what only one board has.
func pairs[T any](from, to []T, keys ...func(T) string) (both []paired, gone, added []int) {
	match := make([]int, len(to))
	for j := range match {
		match[j] = -1
	}
	taken := make([]bool, len(from))
	// once is the index of each key that one thing has, -1 for one that several have.
	once := func(m map[string]int, k string, i int) {
		if _, twice := m[k]; twice {
			i = -1
		}
		m[k] = i
	}
	for _, key := range keys {
		left, came := make(map[string]int, len(from)), make(map[string]int, len(to))
		for i, x := range from {
			if !taken[i] {
				once(left, key(x), i)
			}
		}
		for j, x := range to {
			if match[j] < 0 {
				once(came, key(x), j)
			}
		}
		for k, j := range came {
			if i, ok := left[k]; ok && i >= 0 && j >= 0 {
				match[j], taken[i] = i, true
			}
		}
	}
	for i := range from {
		if !taken[i] {
			gone = append(gone, i)
		}
	}
	for j, i := range match {
		if i < 0 {
			added = append(added, j)
		} else {
			both = append(both, paired{from: i, to: j})
		}
	}
	return both, gone, added
}

// inOrder reports whether what is in both boards comes in the same order.
func inOrder(both []paired) bool {
	return slices.IsSortedFunc(both, func(a, b paired) int { return a.from - b.from })
}

// was is the id in the older board if it is another.
func was(from, to string) string {
	if from == to {
		return ""
	}
	return from
}

func (d *differ) sections(from, to []Section) {
	id, title := func(s Section) string { return s.ID }, func(s Section) string { return s.Title }
	// Of several sections with one title the panels tell which is which.
	titlePanels := func(s Section) string {
		k := s.Title
		for _, p := range s.Panels {
			k += "\x00" + p.ID
		}
		return k
	}
	both, gone, added := pairs(from, to, titlePanels, func(s Section) string { return s.ID + "\x00" + s.Title }, title, id)
	for _, i := range gone {
		d.add(Change{What: ChangeSection, Did: DidRemove, ID: from[i].ID, Name: from[i].Title})
	}
	for _, j := range added {
		d.add(Change{What: ChangeSection, Did: DidAdd, ID: to[j].ID, Name: to[j].Title})
	}
	d.sectionOf = map[string]string{"": ""}
	for _, p := range both {
		a, b := from[p.from], to[p.to]
		d.sectionOf[a.ID] = b.ID
		c := Change{What: ChangeSection, Did: DidChange, ID: b.ID, Was: was(a.ID, b.ID), Name: b.Title}
		if a.Title != b.Title {
			c.Parts, c.From, c.To = append(c.Parts, partTitle), a.Title, b.Title
		}
		if a.Collapsed != b.Collapsed {
			c.Parts = append(c.Parts, partOpen)
		}
		if c.Parts != nil || c.Was != "" {
			d.add(c)
		}
	}
	if !inOrder(both) {
		d.add(Change{What: ChangeSection, Did: DidChange, Parts: []string{partOrder}})
	}
}

// placedPanel is a panel and the id of its section, "" above them.
type placedPanel struct {
	*Panel
	section string
}

func placed(b Board) []placedPanel {
	var out []placedPanel
	for i := range b.Panels {
		out = append(out, placedPanel{&b.Panels[i], ""})
	}
	for _, s := range b.Sections {
		for i := range s.Panels {
			out = append(out, placedPanel{&s.Panels[i], s.ID})
		}
	}
	return out
}

func (d *differ) panels(from, to []placedPanel) {
	both, gone, added := pairs(from, to, func(p placedPanel) string { return p.ID }, func(p placedPanel) string { return p.Vis.Kind + "\x00" + p.Title })
	for _, i := range gone {
		d.add(Change{What: ChangePanel, Did: DidRemove, ID: from[i].ID, Name: from[i].Title})
	}
	for _, j := range added {
		d.add(Change{What: ChangePanel, Did: DidAdd, ID: to[j].ID, Name: to[j].Title})
	}
	// What a panel asks or is comes before how it looks.
	var later []Change
	for _, p := range both {
		a, b := from[p.from], to[p.to]
		parts := panelParts(a.Panel, b.Panel)
		if now, ok := d.sectionOf[a.section]; !ok || now != b.section {
			parts = append(parts, partSection)
		} else if a.Grid != b.Grid {
			d.moved++
		}
		if len(parts) == 0 && a.ID == b.ID {
			continue
		}
		c := Change{What: ChangePanel, Did: DidChange, ID: b.ID, Was: was(a.ID, b.ID), Name: b.Title, Parts: parts}
		title, kind := slices.Contains(parts, partTitle), slices.Contains(parts, partKind)
		if title && kind {
			// Both have a from and a to, so each is a fact of its own.
			t := c
			t.Parts, t.From, t.To = []string{partTitle}, a.Title, b.Title
			d.add(t)
			c.Parts = parts[1:]
		}
		switch {
		case kind:
			c.From, c.To = a.Vis.Kind, b.Vis.Kind
		case title:
			c.From, c.To = a.Title, b.Title
		}
		if kind || title || slices.Contains(parts, partQuery) {
			d.add(c)
		} else {
			later = append(later, c)
		}
	}
	for _, c := range later {
		d.add(c)
	}
}

// asked is a query of a panel but for how its series are called and how often its data comes, which are parts of their own.
type asked struct{ ref, lang, text, rankBy string }

// queriesOf takes the queries of a panel apart. One query alone is the first of several.
func queriesOf(p *Panel) (ask []asked, names, steps []string) {
	if q := p.Query; q != nil {
		ask, names, steps = append(ask, asked{"A", q.Lang, q.Text, deref(q.RankBy)}), append(names, ""), append(steps, deref(q.DataInterval))
	}
	for _, q := range p.Queries {
		ask, names, steps = append(ask, asked{q.Ref, q.Lang, q.Text, deref(q.RankBy)}), append(names, deref(q.LegendFormat)), append(steps, deref(q.DataInterval))
	}
	return ask, names, steps
}

// panelParts is what differs between two states of a panel, but for its place.
func panelParts(a, b *Panel) []string {
	if reflect.DeepEqual(a, b) {
		return nil
	}
	askA, namesA, stepsA := queriesOf(a)
	askB, namesB, stepsB := queriesOf(b)
	asks := !slices.Equal(askA, askB)
	look, options := optionParts(a.Vis.Options, b.Vis.Options)
	var out []string
	for _, x := range []struct {
		part    string
		differs bool
	}{
		{partTitle, a.Title != b.Title},
		{partQuery, asks},
		{partKind, a.Vis.Kind != b.Vis.Kind},
		// A query more or less brings its name and its step with it: then they say nothing of their own.
		{partLook, look || len(namesA) == len(namesB) && !slices.Equal(namesA, namesB) || !alike(a.Vis.Legend, b.Vis.Legend) ||
			!alike(a.Vis.Unit, b.Vis.Unit) || deref(a.Vis.LegendFormat) != deref(b.Vis.LegendFormat) || deref(a.Vis.Shown) != deref(b.Vis.Shown) || !alike(a.Vis.Axes, b.Vis.Axes)},
		{partThresholds, !alike(a.Vis.Thresholds, b.Vis.Thresholds)},
		{partFields, !alike(a.Vis.Fields, b.Vis.Fields)},
		{partOptions, options},
		{partDescription, deref(a.Description) != deref(b.Description)},
		{partStep, deref(a.MinStep) != deref(b.MinStep) || len(stepsA) == len(stepsB) && !slices.Equal(stepsA, stepsB)},
	} {
		if x.differs {
			out = append(out, x.part)
		}
	}
	return out
}

// lookOptions are the options that say how a panel is drawn; the others say what it shows, and are its options.
var lookOptions = strings.Fields(`orientation valueLabels donut labels layout colourMode textMode graphMode size colour symbol wrap prettify minimap
	showValues rowHeight track fillOpacity gradientMode stack stackGroup drawStyle lineWidth lineStyle dash showPoints pointSize barWidth
	barAlignment lineInterpolation nulls connectBelowMs gapAboveMs bands colourBy tooltip pieStyle`)

// optionParts reports whether the look and the other options of a panel differ.
func optionParts(a, b *Options) (look, options bool) {
	if reflect.DeepEqual(a, b) {
		return false, false
	}
	if a == nil {
		a = &Options{}
	}
	if b == nil {
		b = &Options{}
	}
	x, y := reflect.ValueOf(a).Elem(), reflect.ValueOf(b).Elem()
	for i := range x.NumField() {
		if alike(x.Field(i).Interface(), y.Field(i).Interface()) {
			continue
		}
		name, _, _ := strings.Cut(x.Type().Field(i).Tag.Get("json"), ",")
		if slices.Contains(lookOptions, name) {
			look = true
		} else {
			options = true
		}
	}
	return look, options
}

func (d *differ) variables(from, to []Variable) {
	name := func(v Variable) string { return v.Name }
	label := func(v Variable) string {
		if v.Label != "" {
			return v.Label
		}
		return v.Name
	}
	both, gone, added := pairs(from, to, name)
	for _, i := range gone {
		d.add(Change{What: ChangeVariable, Did: DidRemove, ID: from[i].Name, Name: label(from[i])})
	}
	for _, j := range added {
		d.add(Change{What: ChangeVariable, Did: DidAdd, ID: to[j].Name, Name: label(to[j])})
	}
	for _, p := range both {
		if !alike(from[p.from], to[p.to]) {
			d.add(Change{What: ChangeVariable, Did: DidChange, ID: to[p.to].Name, Name: label(to[p.to])})
		}
	}
	if !inOrder(both) {
		d.add(Change{What: ChangeVariable, Did: DidChange, Parts: []string{partOrder}})
	}
}
