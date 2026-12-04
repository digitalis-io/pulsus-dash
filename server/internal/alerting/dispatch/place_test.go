package dispatch

import (
	"reflect"
	"testing"
)

func gh(b byte) [32]byte { return [32]byte{b} }

// TestFoldPlacedTable (§4.2): an episode Fold opens joins the groups place gives; a same-tick
// restate, a label change and an end keep the copies (every copy takes Fold's result); Place keeps
// the copies of refs the new tree still routes to (their route ids refreshed), adds the refs it
// newly routes to and drops the others.
func TestFoldPlacedTable(t *testing.T) {
	a := key(ruleR, 1)
	g1 := Copy{Group: gh(1), Ref: "cp-a", RouteIDs: []string{"r1"}}
	g2 := Copy{Group: gh(2), Ref: "@default", RouteIDs: []string{"r2", "r3"}}
	calls := 0
	place := func(e Episode) []Copy {
		calls++
		if e.Labels["team"] == "b" {
			return []Copy{g2}
		}
		return []Copy{g1, g2}
	}
	open := evt(1, a, "firing", 10)
	open.Labels = map[string]string{"team": "a"}
	got := FoldPlaced(nil, open, place)
	want := []Placed{{Episode: Episode{Member: Member{Key: a, State: "firing", Start: at(10)}, Labels: map[string]string{"team": "a"}, EventID: 1,
		Origin: at(10)}, Copies: []Copy{g1, g2}}}
	if !reflect.DeepEqual(got, want) || calls != 1 {
		t.Fatalf("open: %+v (place called %d)", got, calls)
	}
	// Same tick, another state: the episode is restated in place; its copies stay.
	restate := evt(2, a, "error", 10)
	restate.Labels = map[string]string{"team": "b"}
	got = FoldPlaced(got, restate, place)
	if len(got) != 1 || got[0].State != "error" || !reflect.DeepEqual(got[0].Copies, []Copy{g1, g2}) || calls != 1 {
		t.Fatalf("same-tick restate: %+v (place called %d)", got, calls)
	}
	// A label change inside the open episode moves nothing.
	relabel := evt(3, a, "error", 20)
	relabel.Labels = map[string]string{"team": "b"}
	got = FoldPlaced(got, relabel, place)
	if len(got) != 1 || got[0].Labels["team"] != "b" || !reflect.DeepEqual(got[0].Copies, []Copy{g1, g2}) || calls != 1 {
		t.Fatalf("label change: %+v (place called %d)", got, calls)
	}
	// The resolve ends the episode: both copies carry the end.
	got = FoldPlaced(got, evt(4, a, "", 30), place)
	if len(got) != 1 || got[0].End == nil || !got[0].End.Equal(at(30)) || len(got[0].Copies) != 2 || calls != 1 {
		t.Fatalf("resolve with 2 copies: %+v", got)
	}
	// A new firing opens a new episode, placed by its own labels (team b: g2 only).
	again := evt(5, a, "firing", 40)
	again.Labels = map[string]string{"team": "b"}
	got = FoldPlaced(got, again, place)
	if len(got) != 2 || !reflect.DeepEqual(got[1].Copies, []Copy{g2}) || !reflect.DeepEqual(got[0].Copies, []Copy{g1, g2}) || calls != 2 {
		t.Fatalf("reopen: %+v (place called %d)", got, calls)
	}

	// Place at a switch.
	legacy := Copy{Group: gh(9), Ref: "@default"} // a legacy group (route ids NULL)
	cur := []Copy{g1, legacy}
	to := []Copy{
		{Group: gh(3), Ref: "@default", RouteIDs: []string{"n1"}}, // @default is held by the legacy group: kept there
		{Group: gh(4), Ref: "cp-b", RouteIDs: []string{"n2"}},     // cp-b is new: added
	}
	keep, add, drop := Place(cur, to)
	if !reflect.DeepEqual(keep, []Copy{legacy}) || !reflect.DeepEqual(add, []Copy{to[1]}) || !reflect.DeepEqual(drop, []Copy{g1}) {
		t.Errorf("place: keep %+v add %+v drop %+v", keep, add, drop)
	}
	// A kept routed copy takes the new tree's route ids for its ref.
	keep, add, drop = Place([]Copy{g1}, []Copy{{Group: gh(5), Ref: "cp-a", RouteIDs: []string{"n7"}}, {Group: gh(1), Ref: "cp-a", RouteIDs: []string{"n8"}}})
	if !reflect.DeepEqual(keep, []Copy{{Group: gh(1), Ref: "cp-a", RouteIDs: []string{"n8"}}}) || len(add) != 0 || len(drop) != 0 {
		t.Errorf("kept route ids: keep %+v add %+v drop %+v", keep, add, drop)
	}
	keep, _, _ = Place([]Copy{g1}, []Copy{{Group: gh(5), Ref: "cp-a", RouteIDs: []string{"n7", "n9"}}})
	if !reflect.DeepEqual(keep, []Copy{{Group: gh(1), Ref: "cp-a", RouteIDs: []string{"n7", "n9"}}}) {
		t.Errorf("kept in another group of the ref: %+v", keep)
	}
}
