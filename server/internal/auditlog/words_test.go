package auditlog

import (
	"encoding/json"
	"os"
	"slices"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// unit:audit-sentences (ENT-019): the copy says of an entry what the page says. Both are held to wire/fixtures/audit/sentences.json, the page by client/src/pages/admin/audit/sentences.test.ts.
func TestAuditSentences(t *testing.T) {
	raw, err := os.ReadFile("../../../wire/fixtures/audit/sentences.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Action, Who, Text string
		Resource          struct{ Kind, ID, Name string }
		Values            json.RawMessage
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	named := map[string][]bool{}
	for _, c := range cases {
		v := core.AuditView{AuditEvent: core.AuditEvent{Action: c.Action, ResourceKind: c.Resource.Kind, ResourceID: c.Resource.ID, Actor: core.Actor{Kind: core.ActorUser, Name: c.Who}}, Name: c.Resource.Name, Values: c.Values}
		if c.Who == "Local user" { // the name of nobody in particular
			v.Actor = core.LocalActor()
		}
		if got := sentence(v); got != c.Text {
			t.Errorf("%s of %+v with %s:\n%s, want\n%s", c.Action, c.Resource, c.Values, got, c.Text)
		}
		named[c.Action+" "+c.Resource.Kind] = append(named[c.Action+" "+c.Resource.Kind], c.Resource.Name != "")
	}
	for _, a := range core.AuditActions {
		if of := named[a.Name+" "+a.Resource]; !slices.Contains(of, true) || !slices.Contains(of, false) {
			t.Errorf("the fixture hasn't %s of %s with a name and without", a.Name, a.Resource)
		}
	}
}
