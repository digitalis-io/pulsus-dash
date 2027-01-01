package eval

import (
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
)

// TestSettles (#632 review r3 N1): a resumed rule's tick settles its pause spans only when no
// instance is Paused and none awaits damping confirmation (its last notified state, flags or data
// differ from its current ones, e.g. a damped resume that wrote history only).
func TestSettles(t *testing.T) {
	inst := func(st alertcore.InstanceState) *instance { return &instance{st: st} }
	cases := []struct {
		name  string
		insts []alertcore.InstanceState
		want  bool
	}{
		{"no instance", nil, true},
		{"resumed and notified", []alertcore.InstanceState{{State: alertcore.Firing, Notified: alertcore.Firing}}, true},
		{"defaults", []alertcore.InstanceState{{}}, true},
		{"still paused", []alertcore.InstanceState{{State: alertcore.Paused, Notified: alertcore.Paused}}, false},
		{"damped resume, notified paused", []alertcore.InstanceState{{State: alertcore.Normal, Notified: alertcore.Paused}}, false},
		{"history-only pause tick, notified firing", []alertcore.InstanceState{{State: alertcore.Normal, Notified: alertcore.Firing}}, false},
		{"flags awaiting confirmation", []alertcore.InstanceState{{State: alertcore.Firing, Notified: alertcore.Firing,
			Flags: alertcore.FlagFlapping}}, false},
		{"data awaiting confirmation", []alertcore.InstanceState{{State: alertcore.Normal, Notified: alertcore.Normal,
			Data: alertcore.DataError, NotifiedData: alertcore.DataOK}}, false},
		{"missing data, which nobody is told of", []alertcore.InstanceState{{State: alertcore.Normal, Notified: alertcore.Normal,
			Data: alertcore.DataNoData, NotifiedData: alertcore.DataOK}}, true},
		{"one of two awaiting", []alertcore.InstanceState{{State: alertcore.Normal}, {State: alertcore.Normal, Notified: alertcore.Pending}}, false},
	}
	for _, c := range cases {
		m := map[instKey]*instance{}
		for i, st := range c.insts {
			var k instKey
			k.hash[7] = byte(i + 1)
			m[k] = inst(st)
		}
		if got := settles(m); got != c.want {
			t.Errorf("%s: settles %v, want %v", c.name, got, c.want)
		}
	}
}
