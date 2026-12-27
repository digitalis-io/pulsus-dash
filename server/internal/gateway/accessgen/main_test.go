package main

import (
	"strings"
	"testing"
)

// An operation without one declared access, or with one that means nothing, stops the generator (#60, T06-023).
func TestGenerate(t *testing.T) {
	for _, x := range []struct{ name, op, want, err string }{
		{"public", "x-access: public", `"GET /x": {public: true}`, ""},
		{"session", "x-access: session", `"GET /x": {session: true}`, ""},
		{"one", "x-permission: board.read", `"GET /x": {all: []core.Permission{"board.read"}}`, ""},
		{"two", "x-permission: alert.rule.read, alert.contact.read", `{all: []core.Permission{"alert.rule.read", "alert.contact.read"}}`, ""},
		{"any", "x-permission: alert.rule.write, x-permission-any: [alert.rule.write, board.write]", `{either: []core.Permission{"alert.rule.write", "board.write"}}`, ""},
		{"none", "tags: [x]", "", "GET /x: declares no access"},
		{"only any", "x-permission-any: [board.write]", "", "declares no access"},
		{"both", "x-access: session, x-permission: board.read", "", "declares both"},
		{"another word", "x-access: everyone", "", "neither public nor session"},
		{"a permission nobody holds", "x-permission: board.raed", "", `no role holds the permission "board.raed"`},
		{"an empty one", "x-permission: ''", "", "no role holds"},
		{"an empty list", "x-permission: board.read, x-permission-any: []", "", "an empty list"},
	} {
		op := strings.ReplaceAll(x.op, "alert.rule.read, alert.contact.read", "'alert.rule.read, alert.contact.read'")
		b, err := generate([]byte("paths: { /x: { parameters: [], get: { operationId: x, " + op + " } } }"))
		switch {
		case x.err != "":
			if err == nil || !strings.Contains(err.Error(), x.err) {
				t.Errorf("%s: %v, want %q", x.name, err, x.err)
			}
		case err != nil || !strings.Contains(string(b), x.want):
			t.Errorf("%s: %v\n%s\nwant %s", x.name, err, b, x.want)
		}
	}
}
