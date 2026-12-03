package dispatch

import (
	"reflect"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

var t0 = time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)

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
		{"older event", []Episode{ep(a, "firing", 0, nil, 4)}, evt(3, a, "error", 10), []Episode{ep(a, "firing", 0, nil, 4)}},
	}
	for _, c := range cases {
		got := Fold(c.eps, c.ev)
		if !reflect.DeepEqual(got, c.want) {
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

// TestParseEvent: an event is active in s when it moves to firing, nodata or error without the
// silenced or maintenance flag; heartbeat and meta events carry no fingerprint.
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
		{"firing", `["silenced"]`, ""}, {"firing", `["maintenance"]`, ""}, {"resolved", `[]`, ""}, {"normal", `[]`, ""},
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
	fj, rj := sentJSON(win.Active), sentJSON(win.Resolved)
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
