package dispatch

import (
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

var t0 = time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)

// ruleS is a second rule beside ruleR.
var ruleS = uuid.MustParse("22222222-2222-2222-2222-222222222222")

func at(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }

func tp(s int) *time.Time {
	v := at(s)
	return &v
}

func ep(k [24]byte, state string, start int, end *time.Time, ev int64) Episode {
	return Episode{Member: Member{Key: k, State: state, Start: at(start)}, Labels: map[string]string{"job": "a"}, End: end, EventID: ev,
		Origin: at(start)}
}

func evt(id int64, k [24]byte, state string, s int) Event {
	return Event{ID: id, Key: k, State: state, At: at(s), Labels: map[string]string{"job": "a"}, Visible: at(s)}
}

func unseen(ev Event, state string) Event {
	ev.Unseen = state
	return ev
}

func left(e Episode, unseen string) Episode {
	e.Unseen = unseen
	return e
}

// TestWindowUnseen: what a deadline tells of an alert that was told and then ended unseen: nothing, while it stays so; that it fires, when it
// does again, and not that it ended before; and its end when it was seen fine.
func TestWindowUnseen(t *testing.T) {
	a := key(ruleR, 1)
	first := ep(a, "firing", 0, tp(5), 3)
	last := Last{Found: true, Seq: 1, Firing: []Member{first.Member}, SentAt: at(0)}
	again := ep(a, "firing", 10, nil, 4)
	for name, c := range map[string]struct {
		eps                            []Episode
		w                              int
		carried, left, active, resolve int
		want                           Decision
	}{
		"open":                          {[]Episode{left(first, unseenOpen)}, 20, 1, 1, 0, 0, Decision{}},
		"fine":                          {[]Episode{left(first, unseenFine)}, 20, 0, 0, 0, 1, Decision{Send: true, Reason: "all_resolved", Status: "resolved"}},
		"firing again":                  {[]Episode{left(first, unseenBack), again}, 20, 0, 0, 1, 0, Decision{Send: true, Reason: "new_alerts", Status: "firing"}},
		"firing again after the time":   {[]Episode{left(first, unseenBack), again}, 8, 1, 1, 0, 0, Decision{}},
		"firing again in another group": {[]Episode{left(first, unseenBack)}, 20, 0, 0, 0, 1, Decision{Send: true, Reason: "all_resolved", Status: "resolved"}},
		"an error":                      {[]Episode{left(first, unseenOpen), ep(a, "error", 10, nil, 4)}, 20, 0, 0, 1, 0, Decision{Send: true, Reason: "new_alerts", Status: "firing"}},
	} {
		win := WindowRouted(c.eps, last, at(c.w), nil, 0, nil, nil)
		if len(win.Carried) != c.carried || len(win.Left) != c.left || len(win.Active) != c.active || len(win.Resolved) != c.resolve {
			t.Errorf("%s: %+v", name, win)
		}
		if got := DecideRouted(last, win, at(c.w), time.Hour, true); got != c.want {
			t.Errorf("%s: %+v, want %+v", name, got, c.want)
		}
		if name == "fine" && !win.Resolved[0].End.Equal(at(20)) {
			t.Errorf("it ended at %v, want by the deadline", win.Resolved[0].End)
		}
	}
}

// TestFoldTable: every row of the fold table (#601 §4.2).
func TestFoldTable(t *testing.T) {
	a := key(ruleR, 1)
	relabel := evt(5, a, "firing", 20)
	relabel.Labels = map[string]string{"job": "b"}
	cases := []struct {
		name string
		eps  []Episode
		ev   Event
		want []Episode
	}{
		{"none, inactive", nil, evt(1, a, "", 10), nil},
		{"ended, inactive", []Episode{ep(a, "firing", 0, tp(5), 2)}, evt(3, a, "", 10), []Episode{ep(a, "firing", 0, tp(5), 2)}},
		{"none, active", nil, evt(1, a, "nodata", 10), []Episode{ep(a, "nodata", 10, nil, 1)}},
		{"ended, active", []Episode{ep(a, "firing", 0, tp(5), 2)}, evt(3, a, "firing", 10),
			[]Episode{ep(a, "firing", 0, tp(5), 2), ep(a, "firing", 10, nil, 3)}},
		{"open, same state", []Episode{ep(a, "firing", 0, nil, 2)}, relabel,
			[]Episode{{Member: Member{Key: a, State: "firing", Start: at(0)}, Labels: map[string]string{"job": "b"}, EventID: 5, Origin: at(0)}}},
		{"open, other state", []Episode{ep(a, "firing", 0, nil, 2)}, evt(3, a, "error", 10),
			[]Episode{ep(a, "firing", 0, tp(10), 3), ep(a, "error", 10, nil, 3)}},
		{"open, inactive", []Episode{ep(a, "firing", 0, nil, 2)}, evt(3, a, "", 10), []Episode{ep(a, "firing", 0, tp(10), 3)}},
		{"replayed event", []Episode{ep(a, "firing", 0, nil, 4)}, evt(4, a, "", 10), []Episode{ep(a, "firing", 0, nil, 4)}},
		{"ended without a message", []Episode{ep(a, "firing", 0, tp(5), 2), ep(a, "nodata", 6, nil, 3)}, unseen(evt(4, a, "", 10), "nodata"),
			[]Episode{ep(a, "firing", 0, tp(5), 2)}},
		{"with all of its unbroken run", []Episode{ep(a, "firing", 0, tp(2), 2), ep(a, "firing", 3, tp(6), 3), ep(a, "nodata", 6, nil, 3)},
			unseen(evt(4, a, "", 10), "nodata"), []Episode{ep(a, "firing", 0, tp(2), 2)}},
		{"a hold ends nothing", []Episode{ep(a, "nodata", 0, nil, 2)}, unseen(held(3, a, 10), "nodata"), []Episode{ep(a, "nodata", 0, nil, 3)}},
		{"nobody saw it fine: all of it stays open", []Episode{ep(a, "firing", 0, tp(5), 3), ep(a, "nodata", 5, nil, 3)}, unseen(evt(4, a, "", 10), "firing"),
			[]Episode{left(ep(a, "firing", 0, tp(5), 3), unseenOpen), left(ep(a, "nodata", 5, tp(10), 4), unseenOpen)}},
		{"and again: nothing new", []Episode{left(ep(a, "firing", 0, tp(5), 3), unseenOpen)}, unseen(evt(4, a, "", 10), "firing"),
			[]Episode{left(ep(a, "firing", 0, tp(5), 3), unseenOpen)}},
		{"then fine", []Episode{left(ep(a, "firing", 0, tp(5), 3), unseenOpen)}, evt(4, a, "", 10), []Episode{left(ep(a, "firing", 0, tp(5), 3), unseenFine)}},
		{"then pending", []Episode{left(ep(a, "firing", 0, tp(5), 3), unseenOpen)}, Event{ID: 4, Key: a, At: at(10), Pending: true},
			[]Episode{left(ep(a, "firing", 0, tp(5), 3), unseenOpen)}},
		{"then an error", []Episode{left(ep(a, "firing", 0, tp(5), 3), unseenOpen)}, evt(4, a, "error", 10),
			[]Episode{left(ep(a, "firing", 0, tp(5), 3), unseenOpen), ep(a, "error", 10, nil, 4)}},
		{"then firing", []Episode{left(ep(a, "firing", 0, tp(5), 3), unseenOpen)}, evt(4, a, "firing", 10),
			[]Episode{left(ep(a, "firing", 0, tp(5), 3), unseenBack), ep(a, "firing", 10, nil, 4)}},
		{"and unseen again", []Episode{left(ep(a, "firing", 0, tp(5), 3), unseenBack), ep(a, "firing", 10, nil, 4)}, unseen(evt(5, a, "", 20), "firing"),
			[]Episode{left(ep(a, "firing", 0, tp(5), 3), unseenOpen), left(ep(a, "firing", 10, tp(20), 5), unseenOpen)}},
		{"older event", []Episode{ep(a, "firing", 0, nil, 4)}, evt(3, a, "error", 10), []Episode{ep(a, "firing", 0, nil, 4)}},
	}
	for _, c := range cases {
		got := Fold(c.eps, c.ev)
		if len(got)+len(c.want) > 0 && !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s:\n got %+v\nwant %+v", c.name, got, c.want)
		}
	}
	// Fold is pure: the input is never changed.
	in := []Episode{ep(a, "firing", 0, nil, 2)}
	_ = Fold(in, evt(3, a, "", 10))
	if in[0].End != nil || in[0].EventID != 2 {
		t.Errorf("Fold changed its input: %+v", in[0])
	}
}

// TestParseEvent: an event is active in s when it moves to firing, nodata or error, whatever its
// flags; heartbeat and meta events carry no fingerprint.
func TestParseEvent(t *testing.T) {
	body := func(to, flags string) []byte {
		return []byte(`{"v":1,"rule":"r","ruleId":"` + ruleR.String() + `","version":1,"placeholder":false,"labels":{"job":"a"},` +
			`"from":"pending","to":"` + to + `","flags":` + flags + `,"data":"ok","t":"2026-12-03T12:00:10.000Z","value":1,"severity":"SEV2","notify":true}`)
	}
	ev := store.DispatchEvent{ID: 7, Rule: ruleR, HasRule: true, LabelsHash: [8]byte{7: 1}, Kind: "transition", Visible: at(11)}
	for _, c := range []struct {
		to, flags, want string
	}{
		{"firing", `[]`, "firing"}, {"nodata", `[]`, "nodata"}, {"error", `["flapping"]`, "error"},
		{"firing", `["silenced"]`, "firing"}, {"firing", `["maintenance"]`, "firing"}, {"resolved", `[]`, ""}, {"normal", `[]`, ""},
		{"pending", `[]`, ""},
	} {
		ev.Body = body(c.to, c.flags)
		got, ok, err := parseEvent(ev)
		if err != nil || !ok {
			t.Fatalf("%s %s: ok %v err %v", c.to, c.flags, ok, err)
		}
		if got.State != c.want || got.ID != 7 || got.Key != key(ruleR, 1) || !got.At.Equal(at(10)) || !got.Visible.Equal(at(11)) ||
			got.Labels["job"] != "a" {
			t.Errorf("%s %s: %+v, want state %q", c.to, c.flags, got, c.want)
		}
	}
	if _, ok, err := parseEvent(store.DispatchEvent{ID: 8, Kind: "heartbeat", Body: []byte(`{}`)}); ok || err != nil {
		t.Errorf("heartbeat: ok %v err %v, want not a fingerprint", ok, err)
	}
}

func members(eps []Episode) []Member {
	out := make([]Member, 0, len(eps))
	for _, e := range eps {
		out = append(out, e.Member)
	}
	return out
}

var tm = Timing{GroupWait: 10 * time.Second, GroupInterval: 5 * time.Minute, RepeatInterval: 4 * time.Hour}

// TestWindowDecideTable: the window at W and every row of the decision table (#601 §4.4).
func TestWindowDecideTable(t *testing.T) {
	a, b := key(ruleR, 1), key(ruleR, 2)
	aSent := Member{Key: a, State: "firing", Start: at(0)}

	// last {a@t0}; b@t5 active; a ended at t3 → new_alerts, Active {b@t5}, Resolved {a@t0, ends t3}.
	eps := []Episode{ep(a, "firing", 0, tp(3), 2), ep(b, "firing", 5, nil, 3)}
	last := Last{Found: true, Seq: 1, Firing: []Member{aSent}, SentAt: at(0)}
	w := at(10)
	win := WindowAt(eps, last, w)
	if got := members(win.Active); !reflect.DeepEqual(got, []Member{{Key: b, State: "firing", Start: at(5)}}) {
		t.Errorf("Active %+v", got)
	}
	if len(win.Resolved) != 1 || win.Resolved[0].Member != aSent || win.Resolved[0].End == nil || !win.Resolved[0].End.Equal(at(3)) {
		t.Errorf("Resolved %+v, want a@t0 ended t3", win.Resolved)
	}
	if d := Decide(last, win, w, tm, true); d != (Decision{Send: true, Reason: "new_alerts", Status: "firing"}) {
		t.Errorf("decision %+v, want new_alerts", d)
	}
	// The row stores firing [b] and resolved [a].
	fj, rj := sentJSON(win.Active, nil), sentJSON(win.Resolved, nil)
	if string(fj) != `[{"k":"`+hexKey(b)+`","s":"firing","t":`+ms(5)+`}]` || string(rj) != `[{"k":"`+hexKey(a)+`","s":"firing","t":`+ms(0)+`}]` {
		t.Errorf("row firing %s resolved %s", fj, rj)
	}

	// A state change is a new identity; an episode born and ended between flushes is in neither.
	eps = []Episode{ep(a, "firing", 0, tp(4), 2), ep(a, "nodata", 4, nil, 3), ep(b, "firing", 5, tp(7), 4)}
	win = WindowAt(eps, last, w)
	if got := members(win.Active); !reflect.DeepEqual(got, []Member{{Key: a, State: "nodata", Start: at(4)}}) {
		t.Errorf("state change: Active %+v", got)
	}
	if len(win.Resolved) != 1 || win.Resolved[0].Member != aSent {
		t.Errorf("state change: Resolved %+v", win.Resolved)
	}

	none := Last{}
	one := []Episode{ep(a, "firing", 0, nil, 1)}
	rows := []struct {
		name string
		last Last
		eps  []Episode
		w    time.Time
		sr   bool
		want Decision
	}{
		{"1 no last, none active", none, nil, w, true, Decision{}},
		{"2 no last, active", none, one, w, true, Decision{Send: true, Reason: "first", Status: "firing"}},
		{"3 new", last, append([]Episode{ep(a, "firing", 0, nil, 1)}, ep(b, "firing", 5, nil, 2)), w, true,
			Decision{Send: true, Reason: "new_alerts", Status: "firing"}},
		{"4 all resolved", last, []Episode{ep(a, "firing", 0, tp(3), 1)}, w, true, Decision{Send: true, Reason: "all_resolved", Status: "resolved"}},
		{"4 all resolved, send-resolved off", last, []Episode{ep(a, "firing", 0, tp(3), 1)}, w, false,
			Decision{Send: true, Reason: "all_resolved", Status: "resolved"}},
		{"5 some resolved", Last{Found: true, Firing: []Member{aSent, {Key: b, State: "firing", Start: at(5)}}, SentAt: at(6)},
			[]Episode{ep(a, "firing", 0, nil, 1), ep(b, "firing", 5, tp(8), 2)}, w, true,
			Decision{Send: true, Reason: "some_resolved", Status: "firing"}},
		{"5 some resolved, off", Last{Found: true, Firing: []Member{aSent, {Key: b, State: "firing", Start: at(5)}}, SentAt: at(6)},
			[]Episode{ep(a, "firing", 0, nil, 1), ep(b, "firing", 5, tp(8), 2)}, w, false, Decision{}},
		{"6 repeat", last, one, at(0).Add(4 * time.Hour), true, Decision{Send: true, Reason: "repeat", Status: "firing"}},
		{"7 nothing", last, one, at(0).Add(4*time.Hour - time.Millisecond), true, Decision{}},
	}
	for _, r := range rows {
		got := Decide(r.last, WindowAt(r.eps, r.last, r.w), r.w, tm, r.sr)
		if got != r.want {
			t.Errorf("row %s: %+v, want %+v", r.name, got, r.want)
		}
	}
}

func ms(s int) string { return itoa(at(s).UnixMilli()) }

func itoa(v int64) string {
	if v == 0 {
		return "0"
	}
	var b []byte
	for v > 0 {
		b = append([]byte{byte('0' + v%10)}, b...)
		v /= 10
	}
	return string(b)
}

// TestDecideTableRouted (§4.3, R1-8, N7): the routed decision table with per-rule notify
// revisions, held members (H) and withdrawn members.
func TestDecideTableRouted(t *testing.T) {
	rA, rB := ruleR, ruleS
	a, b := key(rA, 1), key(rB, 2)
	on := func(rev int64) RuleState { return RuleState{Revision: rev, Notify: true} }
	held := RuleState{Revision: 0, Notify: true, Held: true}
	lastOf := func(sentAt int, revs map[[24]byte]int64, ms ...Episode) Last {
		l := Last{Found: true, SentAt: at(sentAt), Revs: map[[33]byte]int64{}}
		for _, e := range ms {
			l.Firing = append(l.Firing, e.Member)
			if n, ok := revs[e.Key]; ok {
				l.Revs[e.Bytes()] = n
			}
		}
		return l
	}
	n0 := map[[24]byte]int64{a: 0, b: 0}
	ea, eb := ep(a, "firing", 0, nil, 1), ep(b, "firing", 0, nil, 2)
	eaEnd, ebEnd := ep(a, "firing", 0, tp(50), 3), ep(b, "firing", 0, tp(50), 4)
	rules := func(sa, sb RuleState) map[uuid.UUID]RuleState { return map[uuid.UUID]RuleState{rA: sa, rB: sb} }
	type want struct {
		reason, status   string
		firing, resolved []Member
	}
	w := at(100)
	cases := []struct {
		name   string
		eps    []Episode
		last   Last
		rules  map[uuid.UUID]RuleState
		legacy int64
		send   bool
		want   want
	}{
		{"1 no row, nothing active", nil, Last{}, rules(on(0), on(0)), 0, true, want{}},
		{"2 no row, active", []Episode{ea}, Last{}, rules(on(0), on(0)), 0, true, want{"first", "firing", []Member{ea.Member}, nil}},
		{"3 new member", []Episode{ea, eb}, lastOf(90, n0, ea), rules(on(0), on(0)), 0, true,
			want{"new_alerts", "firing", []Member{ea.Member, eb.Member}, nil}},
		{"2 fresh member (notify off and on)", []Episode{ea}, lastOf(90, n0, ea), rules(on(2), on(0)), 0, true,
			want{"first", "firing", []Member{ea.Member}, nil}},
		{"2 fresh member, a resolution rides along", []Episode{ea, ebEnd}, lastOf(90, n0, ea, eb), rules(on(2), on(0)), 0, true,
			want{"first", "firing", []Member{ea.Member}, []Member{eb.Member}}},
		{"4 all resolved", []Episode{eaEnd}, lastOf(90, n0, ea), rules(on(0), on(0)), 0, true,
			want{"all_resolved", "resolved", nil, []Member{ea.Member}}},
		{"4 all resolved, sendResolved off", []Episode{eaEnd}, lastOf(90, n0, ea), rules(on(0), on(0)), 0, false,
			want{"all_resolved", "resolved", nil, []Member{ea.Member}}},
		{"5 some resolved", []Episode{ea, ebEnd}, lastOf(90, n0, ea, eb), rules(on(0), on(0)), 0, true,
			want{"some_resolved", "firing", []Member{ea.Member}, []Member{eb.Member}}},
		{"7 some resolved, sendResolved off", []Episode{ea, ebEnd}, lastOf(90, n0, ea, eb), rules(on(0), on(0)), 0, false, want{}},
		{"6 repeat", []Episode{ea}, lastOf(0, n0, ea), rules(on(0), on(0)), 0, true, want{"repeat", "firing", []Member{ea.Member}, nil}},
		{"7 nothing new", []Episode{ea}, lastOf(90, n0, ea), rules(on(0), on(0)), 0, true, want{}},
		{"5 H with B resolved", []Episode{ea, ebEnd}, lastOf(90, n0, ea, eb), rules(held, on(0)), 0, true,
			want{"some_resolved", "firing", []Member{ea.Member}, []Member{eb.Member}}},
		{"7 withdrawn only", nil, lastOf(90, n0, ea), rules(on(0), on(0)), 0, true, want{}},
		{"6 withdrawn held A is not in H", []Episode{eb}, lastOf(0, n0, ea, eb), rules(held, on(0)), 0, true,
			want{"repeat", "firing", []Member{eb.Member}, nil}},
		{"2 legacy member reads the group's revision", []Episode{ea}, lastOf(90, nil, ea), rules(on(3), on(0)), 1, true,
			want{"first", "firing", []Member{ea.Member}, nil}},
	}
	if len(cases) != 15 {
		t.Fatalf("%d rows, want 15", len(cases))
	}
	for _, c := range cases {
		win := WindowRouted(c.eps, c.last, w, c.rules, c.legacy, nil, nil)
		d := DecideRouted(c.last, win, w, time.Minute, c.send)
		got := want{reason: d.Reason, status: d.Status, firing: membersOf(append(append([]Episode(nil), win.Active...), win.Held...)),
			resolved: membersOf(win.Resolved)}
		if !d.Send {
			got = want{}
		}
		if len(got.firing) == 0 {
			got.firing = nil
		}
		if len(got.resolved) == 0 {
			got.resolved = nil
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s:\n got %+v\nwant %+v", c.name, got, c.want)
		}
	}
}

// TestWindowRoutedInhibited (#635 §5.1 W1–W8, §4.2): an inhibited active member (⊘) is neither
// Active, H nor fresh; a latest member (firing or carried) active and inhibited is carried, a
// carried member that ended is resolved and one released is sent again in Active. Repeat 4 h,
// sendResolved on.
func TestWindowRoutedInhibited(t *testing.T) {
	rA, rB := ruleR, ruleS
	a, b := key(rA, 1), key(rB, 2)
	on := RuleState{Revision: 0, Notify: true}
	held := RuleState{Revision: 0, Notify: true, Held: true}
	rules := func(sa RuleState) map[uuid.UUID]RuleState { return map[uuid.UUID]RuleState{rA: sa, rB: on} }
	ea, eb := ep(a, "firing", 0, nil, 1), ep(b, "firing", 0, nil, 2)
	eaEnd, ebEnd := ep(a, "firing", 0, tp(50), 3), ep(b, "firing", 0, tp(50), 4)
	n0 := func(ms ...Member) map[[33]byte]int64 {
		out := map[[33]byte]int64{}
		for _, m := range ms {
			out[m.Bytes()] = 0
		}
		return out
	}
	row := func(sentAt int, firing, carried []Member) Last {
		return Last{Found: true, SentAt: at(sentAt), Firing: firing, Carried: carried, Revs: n0(append(append([]Member(nil), firing...), carried...)...)}
	}
	inhib := func(ks ...[24]byte) func(Episode) bool {
		return func(e Episode) bool {
			for _, k := range ks {
				if e.Key == k {
					return true
				}
			}
			return false
		}
	}
	type want struct {
		active, held, resolved, carried []Member
		fresh                           bool
		reason, status                  string
	}
	w := at(100)
	repeat := 4 * time.Hour
	fresh := row(90, []Member{ea.Member}, nil)
	fresh.Revs[ea.Bytes()] = 7 // the rule's revision is 0 now: A is fresh
	cases := []struct {
		name  string
		eps   []Episode
		last  Last
		rules map[uuid.UUID]RuleState
		inh   func(Episode) bool
		w     time.Time
		want  want
	}{
		{"W1", []Episode{ea}, row(90, []Member{ea.Member}, nil), rules(on), inhib(a), w, want{carried: []Member{ea.Member}}},
		{"W2", []Episode{ea, ebEnd}, row(90, []Member{ea.Member, eb.Member}, nil), rules(on), inhib(a), w,
			want{resolved: []Member{eb.Member}, carried: []Member{ea.Member}, reason: "some_resolved", status: "resolved"}},
		{"W3", []Episode{eaEnd}, row(95, nil, []Member{ea.Member}), rules(on), inhib(a), w,
			want{resolved: []Member{ea.Member}, reason: "all_resolved", status: "resolved"}},
		{"W4", []Episode{ea}, Last{}, rules(on), inhib(a), w, want{}},
		{"W5", []Episode{ea}, row(90, nil, []Member{ea.Member}), rules(on), inhib(), w, want{active: []Member{ea.Member}}},
		{"W6", []Episode{ea}, row(90, nil, []Member{ea.Member}), rules(on), inhib(), at(90).Add(repeat),
			want{active: []Member{ea.Member}, reason: "repeat", status: "firing"}},
		{"W7", []Episode{ea}, row(90, []Member{ea.Member}, nil), rules(held), inhib(a), w, want{carried: []Member{ea.Member}}},
		{"W8", []Episode{ea}, fresh, rules(on), inhib(a), w, want{}},
	}
	norm := func(ms []Member) []Member {
		if len(ms) == 0 {
			return nil
		}
		return ms
	}
	for _, c := range cases {
		win := WindowRouted(c.eps, c.last, c.w, c.rules, 0, c.inh, nil)
		d := DecideRouted(c.last, win, c.w, repeat, true)
		got := want{active: norm(membersOf(win.Active)), held: norm(membersOf(win.Held)), resolved: norm(membersOf(win.Resolved)),
			carried: norm(membersOf(win.Carried)), fresh: win.Fresh}
		if d.Send {
			got.reason, got.status = d.Reason, d.Status
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s:\n got %+v\nwant %+v", c.name, got, c.want)
		}
		_ = eaEnd
	}
}

// WindowAt and Decide are the interim route's window and decision as they were before silences (ADR-0098), the measure of
// TestInterimDecidesAsBefore.

// WindowAt is the group's window at w.
func WindowAt(eps []Episode, last Last, w time.Time) Window {
	var win Window
	active := map[[33]byte]bool{}
	byID := make(map[[33]byte]*Episode, len(eps))
	for i := range eps {
		e := &eps[i]
		byID[e.Bytes()] = e
		if e.activeAt(w) {
			win.Active = append(win.Active, *e)
			active[e.Bytes()] = true
		}
	}
	for _, m := range last.Firing {
		id := m.Bytes()
		if active[id] {
			continue
		}
		if e, ok := byID[id]; ok {
			win.Resolved = append(win.Resolved, *e)
			continue
		}
		// The sent episode is gone (it never is while its identity is retained): resolve it at w.
		end := w
		win.Resolved = append(win.Resolved, Episode{Member: m, Labels: map[string]string{}, End: &end})
	}
	return win
}

// Decide is the decision table of #601 §4.4, first matching row.
func Decide(last Last, win Window, w time.Time, t Timing, sendResolved bool) Decision {
	firing := Decision{Send: true, Status: "firing"}
	switch {
	case !last.Found && len(win.Active) == 0:
		return Decision{}
	case !last.Found:
		firing.Reason = "first"
		return firing
	}
	sent := make(map[[33]byte]bool, len(last.Firing))
	for _, m := range last.Firing {
		sent[m.Bytes()] = true
	}
	for _, e := range win.Active {
		if !sent[e.Bytes()] {
			firing.Reason = "new_alerts"
			return firing
		}
	}
	switch {
	case len(win.Active) == 0 && len(last.Firing) > 0:
		return Decision{Send: true, Reason: "all_resolved", Status: "resolved"}
	case len(win.Resolved) > 0 && sendResolved:
		firing.Reason = "some_resolved"
		return firing
	case len(win.Active) > 0 && w.Sub(last.SentAt) >= t.RepeatInterval:
		firing.Reason = "repeat"
		return firing
	}
	return Decision{}
}
