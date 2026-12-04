package overlays

import "testing"

// TestRuleState (§4.2 Rule state, ALR-091 precedence).
func TestRuleState(t *testing.T) {
	cases := []struct {
		name   string
		paused bool
		rows   []CountRow
		want   string
		counts Counts
	}{
		{"none", false, nil, StateNormal, Counts{}},
		{"resolved is normal", false, []CountRow{{"resolved", 0, 2}, {"normal", 0, 3}}, StateNormal, Counts{Total: 5}},
		{"paused wins", true, []CountRow{{"firing", 0, 1}}, StatePaused, Counts{Total: 1, Firing: 1}},
		{"firing over error", false, []CountRow{{"error", 0, 1}, {"firing", 0, 1}}, StateFiring, Counts{Total: 2, Firing: 1, Error: 1}},
		{"error over nodata", false, []CountRow{{"nodata", 0, 1}, {"error", 0, 1}}, StateError, Counts{Total: 2, NoData: 1, Error: 1}},
		{"nodata over pending", false, []CountRow{{"pending", 0, 1}, {"nodata", 0, 1}}, StateNoData, Counts{Total: 2, Pending: 1, NoData: 1}},
		{"pending over silenced", false, []CountRow{{"firing", 2, 1}, {"pending", 0, 1}}, StatePending,
			Counts{Total: 2, Silenced: 1, Pending: 1}},
		{"silenced over maintenance", false, []CountRow{{"firing", 4, 1}, {"firing", 2, 2}}, StateSilenced,
			Counts{Total: 3, Silenced: 2, Maintenance: 1}},
		{"silenced and in maintenance is silenced", false, []CountRow{{"firing", 6, 1}}, StateSilenced, Counts{Total: 1, Silenced: 1}},
		{"maintenance", false, []CountRow{{"firing", 4, 1}, {"normal", 0, 1}}, StateMaintenance, Counts{Total: 2, Maintenance: 1}},
	}
	for _, c := range cases {
		var got Counts
		for _, r := range c.rows {
			AddCounts(&got, r)
		}
		if got != c.counts {
			t.Errorf("%s: counts %+v, want %+v", c.name, got, c.counts)
		}
		if s := RuleState(c.paused, got); s != c.want {
			t.Errorf("%s: state %q, want %q", c.name, s, c.want)
		}
	}
}
