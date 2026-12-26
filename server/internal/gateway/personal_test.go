package gateway

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The members of the Personal area (#879): confirm, the answer that asks for it, private and personal.
func TestPersonalMembers(t *testing.T) {
	ask := &core.MoveConfirmError{Boards: 12, Links: core.RuleCount{Count: 3, Hidden: true}, Filed: core.RuleCount{Count: 2}}
	const asked = `{"error":{"code":"conflict","message":"the move needs to be confirmed","hint":{"reason":"confirm"}},"boards":12,"links":{"count":3,"hidden":true},"filed":{"count":2,"hidden":false}}`
	for _, x := range []struct {
		method, path, body string
		err                error
		code               int
		want               string
		confirm            bool
	}{
		{"PATCH", foldersPath + "/f1", `{"parent":"personal"}`, ask, 409, asked, false},
		{"PUT", boardsPath + "/b1/folder", `{"folder":"personal"}`, ask, 409, asked, false},
		{"PATCH", foldersPath + "/f1", `{"parent":"personal","confirm":true}`, nil, 200, `{"uid":"f1","title":"Kafka","parent":"root"}`, true},
		{"PUT", boardsPath + "/b1/folder", `{"folder":"personal","confirm":true}`, nil, 204, "", true},
		{"PUT", boardsPath + "/b1/folder", `{"folder":"personal","confirm":false}`, nil, 204, "", false},
		{"PUT", boardsPath + "/b1/folder", `{"folder":"personal","confirm":"yes"}`, nil, 400,
			`{"error":{"code":"invalid","message":"invalid request","fields":[{"pointer":"/confirm","message_key":"board.json.type"}]}}`, false},
	} {
		f := &fakeFolders{err: x.err}
		r := call(t, folderServer(f), x.method, x.path, []byte(x.body))
		if r.code != x.code || (x.want == "") != (len(r.raw) == 0) || (x.want != "" && !jsonEqual(t, r.raw, []byte(x.want))) {
			t.Errorf("%s %s = %d %s, want %d %s", x.method, x.body, r.code, r.raw, x.code, x.want)
		}
		if got := f.change.Confirm || f.move.Confirm; got != x.confirm {
			t.Errorf("%s %s: confirm %v, want %v", x.method, x.body, got, x.confirm)
		}
	}
	f := &fakeFolders{tree: core.BoardTree{Private: true}}
	if r := call(t, folderServer(f), http.MethodGet, treePath, nil); r.body["private"] != true {
		t.Errorf("tree %s, want private", r.raw)
	}
	for _, x := range []struct {
		personal bool
		want     any
	}{{true, true}, {false, nil}} {
		refs := toAPIRefs([]core.BoardRef{{UID: "b1", Title: "Lag", Personal: x.personal}}, false)
		m := asMap(t, refs.Items[0])
		if m["personal"] != x.want {
			t.Errorf("a ref with Personal %v is %v", x.personal, m)
		}
	}
}

func asMap(t *testing.T, v any) map[string]any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	m := map[string]any{}
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	return m
}
