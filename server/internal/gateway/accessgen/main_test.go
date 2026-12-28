package main

import (
	"strings"
	"testing"
)

// An operation without one declared access, or with one that means nothing, stops the generator (#60, T06-023).
func TestGenerate(t *testing.T) {
	for _, x := range []struct{ name, op, want, err string }{
		{"public", "x-access: public, security: []", `"GET /x": {public: true}`, ""},
		{"session", "x-access: session, x-token: any", `"GET /x": {session: true, token: tokenAny}`, ""},
		{"session, people's tokens", "x-access: session, x-token: user", `"GET /x": {session: true, token: tokenUser}`, ""},
		{"session, no token", "x-access: session, x-token: none, security: [{session: []}]", `"GET /x": {session: true}`, ""},
		{"session that doesn't say", "x-access: session", "", "without x-token"},
		{"another x-token", "x-access: session, x-token: all", "", "none of any, user and none"},
		{"a permission that says less", "x-permission: board.read, x-token: user", `token: tokenUser}`, ""},
		{"user.manage", "x-permission: user.manage, security: [{session: []}]", `"GET /x": {all: []core.Permission{"user.manage"}}`, ""},
		{"user.manage, none", "x-permission: user.manage, x-token: none, security: [{session: []}]", `"GET /x": {all: []core.Permission{"user.manage"}}`, ""},
		{"user.manage, any", "x-permission: user.manage, x-token: any", "", "no token manages users"},
		{"user.manage, user", "x-permission: 'board.read, user.manage', x-token: user", "", "no token manages users"},
		{"user.manage among others", "x-permission: board.read, x-permission-any: [board.read, user.manage], x-token: any", "", "no token manages users"},
		{"user.manage that offers a token", "x-permission: user.manage", "", "security is [session token], and its access says [session]"},
		{"no token, but offered", "x-access: session, x-token: none", "", "its access says [session]"},
		{"a token, not offered", "x-permission: board.read, security: [{session: []}]", "", "its access says [session token]"},
		{"both at once", "x-permission: board.read, security: [{session: [], token: []}]", "", "several at once"},
		{"public, but asks", "x-access: public, security: [{token: []}]", "", "its access says []"},
		{"public with x-token", "x-access: public, x-token: any, security: []", "", "no token is read there"},
		{"one", "x-permission: board.read", `"GET /x": {all: []core.Permission{"board.read"}, token: tokenAny}`, ""},
		{"two", "x-permission: alert.rule.read, alert.contact.read", `{all: []core.Permission{"alert.rule.read", "alert.contact.read"}, token: tokenAny}`, ""},
		{"any", "x-permission: alert.rule.write, x-permission-any: [alert.rule.write, board.write]", `{either: []core.Permission{"alert.rule.write", "board.write"}, token: tokenAny}`, ""},
		{"none", "tags: [x]", "", "GET /x: declares no access"},
		{"only any", "x-permission-any: [board.write]", "", "declares no access"},
		{"both", "x-access: session, x-permission: board.read", "", "declares both"},
		{"another word", "x-access: everyone", "", "neither public nor session"},
		{"a permission nobody holds", "x-permission: board.raed", "", `no role holds the permission "board.raed"`},
		{"an empty one", "x-permission: ''", "", "no role holds"},
		{"an empty list", "x-permission: board.read, x-permission-any: []", "", "an empty list"},
	} {
		op := strings.ReplaceAll(x.op, "alert.rule.read, alert.contact.read", "'alert.rule.read, alert.contact.read'")
		b, err := generate([]byte("{security: [{session: []}, {token: []}], paths: { /x: { parameters: [], get: { operationId: x, " + op + " } } }}"))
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
