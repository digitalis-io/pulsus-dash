package dispatch

import (
	"reflect"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

func held(id int64, k [24]byte, s int) Event {
	e := evt(id, k, "", s)
	e.Hold = true
	return e
}

// TestFoldPaused (#616): a move to paused holds the fingerprint's episodes as they are (an open
// one stays open, so a resume into the same state is the same identity and is not sent again); a
// move out of paused folds as any event.
func TestFoldPaused(t *testing.T) {
	a := key(ruleR, 1)
	cases := []struct {
		name string
		eps  []Episode
		evs  []Event
		want []Episode
	}{
		{"open, paused", []Episode{ep(a, "firing", 0, nil, 2)}, []Event{held(3, a, 10)}, []Episode{ep(a, "firing", 0, nil, 3)}},
		{"none, paused", nil, []Event{held(3, a, 10)}, nil},
		{"ended, paused", []Episode{ep(a, "firing", 0, tp(5), 2)}, []Event{held(3, a, 10)}, []Episode{ep(a, "firing", 0, tp(5), 2)}},
		{"paused, resumed firing", []Episode{ep(a, "firing", 0, nil, 2)}, []Event{held(3, a, 10), evt(4, a, "firing", 40)},
			[]Episode{ep(a, "firing", 0, nil, 4)}},
		{"paused, resumed normal", []Episode{ep(a, "firing", 0, nil, 2)}, []Event{held(3, a, 10), evt(4, a, "", 40)},
			[]Episode{ep(a, "firing", 0, tp(40), 4)}},
		{"paused, resumed nodata", []Episode{ep(a, "firing", 0, nil, 2)}, []Event{held(3, a, 10), evt(4, a, "nodata", 40)},
			[]Episode{ep(a, "firing", 0, tp(40), 4), ep(a, "nodata", 40, nil, 4)}},
		{"replayed pause", []Episode{ep(a, "firing", 0, nil, 4)}, []Event{held(3, a, 10)}, []Episode{ep(a, "firing", 0, nil, 4)}},
	}
	for _, c := range cases {
		got := c.eps
		for _, ev := range c.evs {
			got = Fold(got, ev)
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s:\n got %+v\nwant %+v", c.name, got, c.want)
		}
	}
}

// TestParseEventPaused (#616): an event to paused is a hold, never active; one from paused is
// read by its target.
func TestParseEventPaused(t *testing.T) {
	mk := func(from, to string) store.DispatchEvent {
		return store.DispatchEvent{ID: 7, Rule: ruleR, HasRule: true, LabelsHash: [8]byte{7: 1}, Kind: "transition", Visible: at(11),
			Body: []byte(`{"v":1,"rule":"r","ruleId":"` + ruleR.String() + `","version":1,"placeholder":false,"labels":{"job":"a"},` +
				`"from":"` + from + `","to":"` + to + `","flags":[],"data":"ok","t":"2026-12-03T12:00:10.000Z","value":null,"severity":"SEV2","notify":true}`)}
	}
	for _, c := range []struct {
		from, to, state string
		hold            bool
	}{{"firing", "paused", "", true}, {"nodata", "paused", "", true}, {"paused", "firing", "firing", false}, {"paused", "normal", "", false}} {
		ev, ok, err := parseEvent(mk(c.from, c.to))
		if err != nil || !ok || ev.State != c.state || ev.Hold != c.hold {
			t.Errorf("%s→%s: %+v ok %v err %v, want state %q hold %v", c.from, c.to, ev, ok, err, c.state, c.hold)
		}
	}
}
