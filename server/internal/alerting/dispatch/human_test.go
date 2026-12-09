package dispatch

import (
	"maps"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// TestParseHumanEvent (#640 §4.5): an ack or unack event (a body with actor) is consumed, never
// folded: parseEvent reports it as no fingerprint event, without an error.
func TestParseHumanEvent(t *testing.T) {
	body := []byte(`{"v":1,"rule":"r","ruleId":"` + ruleR.String() + `","version":1,"placeholder":false,"labels":{"job":"a"},` +
		`"from":"firing","to":"firing","flags":[],"data":"ok","t":"2026-12-03T12:00:10.000Z","value":1,"severity":"SEV2",` +
		`"actor":{"kind":"local","id":"00000000-0000-0000-0000-000000000001"},"ack":true}`)
	ev := store.DispatchEvent{ID: 9, Rule: ruleR, HasRule: true, LabelsHash: [8]byte{7: 1}, Kind: "flag", Visible: at(11), Body: body}
	if _, ok, err := parseEvent(ev); ok || err != nil {
		t.Errorf("an ack event: ok %v err %v, want not folded and no error", ok, err)
	}
}

// TestFoldHumanEventOld (#640 §4.5, the rollout): a schema-22 dispatcher reads an ack event as an
// active event in the open episode's state with its labels; Fold moves only the episode's event
// id, so its decisions are unchanged.
func TestFoldHumanEventOld(t *testing.T) {
	labels := map[string]string{"job": "a"}
	eps := []Episode{{Member: Member{Key: key(ruleR, 1), State: stateFiring, Start: at(0)}, Labels: labels, EventID: 4, Origin: at(1)}}
	ev := Event{ID: 9, Key: key(ruleR, 1), State: stateFiring, At: at(20), Labels: maps.Clone(labels), Visible: at(21)}
	out := Fold(eps, ev)
	if len(out) != 1 || out[0].EventID != 9 || out[0].Member != eps[0].Member || out[0].End != nil || !maps.Equal(out[0].Labels, labels) ||
		!out[0].Origin.Equal(eps[0].Origin) {
		t.Errorf("Fold of an ack event %+v, want only the event id moved to 9 from %+v", out, eps)
	}
}
