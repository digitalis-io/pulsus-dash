package silences

import (
	"errors"
	"testing"

	"github.com/google/uuid"
)

// TestParseInput: a silence as it is sent. Its scope and schedule are given on as they are.
func TestParseInput(t *testing.T) {
	in, err := ParseInput([]byte(`{"uid":"deploy","scope":{"rules":["a"]},"schedule":{"minutes":5},"reason":"disk swap","confirmRules":3}`))
	if err != nil || in.UID == nil || *in.UID != "deploy" || string(in.Scope) != `{"rules":["a"]}` || string(in.Schedule) != `{"minutes":5}` || in.Reason == nil ||
		*in.Reason != "disk swap" || in.ConfirmRules == nil || *in.ConfirmRules != 3 {
		t.Errorf("%+v, %v", in, err)
	}
	if in, err := ParseInput([]byte(`{}`)); err != nil || in.Scope != nil || in.UID != nil {
		t.Errorf("nothing sent: %+v, %v", in, err)
	}
	for raw, want := range map[string]string{
		`[]`:                               CodeSchema,
		`{"scope":[]}`:                     CodeSchema + " /scope",
		`{"scope":"all"}`:                  CodeSchema + " /scope",
		`{"schedule":7}`:                   CodeSchema + " /schedule",
		`{"scope":null}`:                   CodeSchema,
		`{"Scope":{}}`:                     CodeSchema + " /Scope",
		`{"reason":"a","reason":"b"}`:      CodeSchema + " /reason",
		`{"scope":{"boards":["a",null]}}`:  CodeSchema,
		`{"scope":{"board":["a"]}}`:        CodeSchema + " /scope/board",
		`{"schedule":{"repeat":{"x":1}}}`:  CodeSchema + " /schedule/repeat/x",
		`{"confirmRules":1.5}`:             CodeSchema,
		`{"confirmRules":-1}`:              CodeSchema + " /confirmRules",
		`{"reason":"a\u0000b"}`:            CodeSchema,
		`{"scope":{"everything":true}} {}`: CodeSchema,
	} {
		_, err := ParseInput([]byte(raw))
		var e *Error
		if !errors.As(err, &e) || e.Error() != want {
			t.Errorf("%s: %v, want %s", raw, err, want)
		}
	}
}

// TestCoversRule: whether a silence covers a rule, whatever of it fires. In doubt it doesn't: a label that the rule doesn't set itself says nothing.
func TestCoversRule(t *testing.T) {
	rule, other := uuid.New(), uuid.New()
	a := Alert{RuleUID: "disk", FolderPath: "/shop/db/", Boards: []string{"b1"}, Labels: map[string]string{"team": "shop", "alertname": "Disk"}}
	for _, c := range []struct {
		scope string
		key   uuid.UUID
		want  bool
	}{
		{`{"everything":true}`, uuid.Nil, true},
		{`{"rules":["disk"]}`, uuid.Nil, true},
		{`{"rules":["cpu"]}`, uuid.Nil, false},
		{`{"folders":["shop"]}`, uuid.Nil, true},
		{`{"folders":["root"]}`, uuid.Nil, true},
		{`{"boards":["b2"]}`, uuid.Nil, false},
		{`{"folders":["shop"],"boards":["b2"]}`, uuid.Nil, false},
		{`{"conditions":[{"label":"team","op":"is","values":["shop"]}]}`, uuid.Nil, true},
		{`{"conditions":[{"label":"team","op":"isNot","values":["shop"]}]}`, uuid.Nil, false},
		{`{"conditions":[{"label":"server","op":"isNot","values":["x"]}]}`, uuid.Nil, false},
		{`{"alerts":[{"rule":"disk","instance":"0000000000000001"}]}`, rule, true},
		{`{"alerts":[{"rule":"cpu","instance":"0000000000000001"}]}`, other, false},
	} {
		s, err := ParseScope([]byte(c.scope))
		if err != nil {
			t.Fatal(err)
		}
		var keys []Key
		if c.key != uuid.Nil {
			keys = []Key{AlertKey(c.key, [8]byte{7: 1})}
		}
		m := s.Matcher(keys)
		if got := m.CoversRule(rule, a); got != c.want {
			t.Errorf("%s: %v, want %v", c.scope, got, c.want)
		}
		if c.want && !m.MayCoverRule(rule, a) {
			t.Errorf("%s covers the rule, but may not", c.scope)
		}
		if m.NeedsLabels() != (len(s.Conditions) > 0) || m.Reads("team") != (len(s.Conditions) > 0 && s.Conditions[0].Label == "team") {
			t.Errorf("%s: needs labels %v, reads team %v", c.scope, m.NeedsLabels(), m.Reads("team"))
		}
	}
	s, err := ParseScope([]byte(`{"rules":["disk"],"conditions":[{"label":"server","op":"is","values":["x"]}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if m := s.Matcher(nil); !m.InPlace(a) || m.Match(a) {
		t.Error("InPlace asks about the conditions, or Match doesn't")
	}
}

// TestMayCoverRule: a label that the rule doesn't set may come with a series; one that it sets is what it is.
func TestMayCoverRule(t *testing.T) {
	a := Alert{RuleUID: "disk", FolderPath: "/shop/", Labels: map[string]string{"team": "shop"}}
	for sc, want := range map[string]bool{
		`{"conditions":[{"label":"server","op":"isNot","values":["x"]}]}`:                                                       true,
		`{"conditions":[{"label":"server","op":"is","values":["x"]}]}`:                                                          true,
		`{"conditions":[{"label":"server","op":"is","values":["x"]},{"label":"team","op":"is","values":["shop"]}]}`:             true,
		`{"conditions":[{"label":"server","op":"is","values":["x"]},{"label":"team","op":"isNot","values":["shop"]}]}`:          false,
		`{"rules":["cpu"],"conditions":[{"label":"server","op":"is","values":["x"]}]}`:                                          false,
		`{"folders":["infra"],"conditions":[{"label":"server","op":"is","values":["x"]}]}`:                                      false,
		`{"alerts":[{"rule":"disk","instance":"0000000000000001"}],"conditions":[{"label":"server","op":"is","values":["x"]}]}`: false,
	} {
		if got := scope(t, sc).Matcher(nil).MayCoverRule(uuid.New(), a); got != want {
			t.Errorf("%s: %v, want %v", sc, got, want)
		}
	}
}

// TestOnlyExcludes: what is asked of the labels that the rule doesn't set.
func TestOnlyExcludes(t *testing.T) {
	a := Alert{Labels: map[string]string{"team": "shop"}}
	is, not, starts, own := `{"label":"server","op":"is","values":["x"]}`, `{"label":"site","op":"isNot","values":["x"]}`, `{"label":"server","op":"startsWith","values":["x"]}`,
		`{"label":"team","op":"is","values":["shop"]}`
	for cs, want := range map[string]bool{is: false, starts: false, not: true, is + "," + not: false, own + "," + not: true, own + "," + is: false, not + "," + starts: false} {
		if got := scope(t, `{"conditions":[`+cs+`]}`).Matcher(nil).OnlyExcludes(a); got != want {
			t.Errorf("%s: %v, want %v", cs, got, want)
		}
	}
}
