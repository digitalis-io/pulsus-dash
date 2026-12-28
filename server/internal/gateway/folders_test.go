package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// fakeFolders is a scripted core.Folders. err, when set, is returned by every method.
type fakeFolders struct {
	calls  []string
	del    core.FolderDelete
	err    error
	board  core.Board
	tree   core.BoardTree
	change core.FolderChange
	move   core.BoardMove
}

func (f *fakeFolders) Tree(context.Context, *core.RequestCtx) (core.BoardTree, error) {
	f.calls = append(f.calls, "tree")
	return f.tree, f.err
}

func (f *fakeFolders) CreateFolder(_ context.Context, _ *core.RequestCtx, title, parent string) (core.Folder, error) {
	f.calls = append(f.calls, "create "+title+" in "+parent)
	return core.Folder{UID: "f1", Title: title, Parent: parent}, f.err
}

func (f *fakeFolders) CreateFolderAs(ctx context.Context, rc *core.RequestCtx, title, parent, uid string) (core.Folder, error) {
	got, err := f.CreateFolder(ctx, rc, title, parent)
	if uid != "" {
		f.calls = append(f.calls, "as "+uid)
		got.UID = uid
	}
	return got, err
}

func (f *fakeFolders) GetFolder(_ context.Context, _ *core.RequestCtx, uid string) (core.Folder, error) {
	f.calls = append(f.calls, "get "+uid)
	return core.Folder{UID: uid, Title: "Kafka", Parent: "root", ETag: "00000000000000ab"}, f.err
}

func (f *fakeFolders) CreateBoardAs(ctx context.Context, rc *core.RequestCtx, spec []byte, folder, uid string) (core.Board, error) {
	f.calls = append(f.calls, "as "+uid)
	return f.CreateBoardIn(ctx, rc, spec, folder)
}

func (f *fakeFolders) UpdateFolder(_ context.Context, _ *core.RequestCtx, uid string, c core.FolderChange) (core.Folder, error) {
	f.calls, f.change = append(f.calls, "update "+uid), c
	return core.Folder{UID: uid, Title: "Kafka", Parent: "root"}, f.err
}

func (f *fakeFolders) DeleteFolder(_ context.Context, _ *core.RequestCtx, uid string, d core.FolderDelete) (core.FolderDeleted, error) {
	f.calls, f.del = append(f.calls, "delete "+uid), d
	return core.FolderDeleted{Parent: "root", Boards: 2, Folders: 1}, f.err
}

func (f *fakeFolders) MoveBoard(_ context.Context, _ *core.RequestCtx, uid string, m core.BoardMove) error {
	f.calls, f.move = append(f.calls, "move "+uid+" to "+m.Folder), m
	return f.err
}

func (f *fakeFolders) CreateBoardIn(_ context.Context, _ *core.RequestCtx, _ []byte, folder string) (core.Board, error) {
	f.calls = append(f.calls, "board in "+folder)
	return f.board, f.err
}

const (
	foldersPath = "/api/dash/v1/folders"
	treePath    = "/api/dash/v1/board-tree"
)

func folderServer(f *fakeFolders) http.Handler {
	d := Deps{Probe: &fakeProbe{version: 1}, SchemaLatest: 1, Boards: &fakeBoards{board: sampleBoard(1, 1)}, Org: testOrg}
	if f != nil {
		d.Folders = f
	}
	return New(d)
}

func TestFolderRoutes(t *testing.T) {
	refuse := func(pointer, key string) error { return &core.FolderError{Pointer: pointer, Key: key} }
	for _, tc := range []struct {
		name, method, path, body string
		err                      error
		code                     int
		want                     string // the whole answer
		calls                    []string
	}{
		{"create", "POST", foldersPath, `{"title":"Kafka","parent":"root"}`, nil, 201, `{"uid":"f1","title":"Kafka","parent":"root"}`, []string{"create Kafka in root"}},
		{"create refused", "POST", foldersPath, `{"title":"kafka","parent":"root"}`, &core.FolderError{Pointer: "/title", Key: core.FolderTitleTaken, UID: "f9"}, 409,
			`{"error":{"code":"conflict","message":"a folder with this title is here already","hint":{"reason":"title_taken","uid":"f9"},"fields":[{"pointer":"/title","message_key":"folders.title.taken"}]}}`, []string{"create kafka in root"}},
		{"create too deep", "POST", foldersPath, `{"title":"K","parent":"f1"}`, refuse("/parent", core.FolderParentTooDeep), 400,
			`{"error":{"code":"invalid","message":"invalid request","fields":[{"pointer":"/parent","message_key":"folders.parent.tooDeep"}]}}`, []string{"create K in f1"}},
		{"create under a uid", "POST", foldersPath, `{"uid":"shop","title":"Shop","parent":"root"}`, nil, 201, `{"uid":"shop","title":"Shop","parent":"root"}`, []string{"create Shop in root", "as shop"}},
		{"create under a uid of no shape", "POST", foldersPath, `{"uid":"Shop_1","title":"Shop","parent":"root"}`, nil, 400,
			`{"error":{"code":"invalid","message":"invalid request","fields":[{"pointer":"/uid","message_key":"folders.uid.invalid"}]}}`, nil},
		{"create under an empty uid", "POST", foldersPath, `{"uid":"","title":"Shop","parent":"root"}`, nil, 400,
			`{"error":{"code":"invalid","message":"invalid request","fields":[{"pointer":"/uid","message_key":"folders.uid.invalid"}]}}`, nil},
		{"create under a taken uid", "POST", foldersPath, `{"uid":"shop","title":"Shop","parent":"root"}`, &core.UIDTakenError{UID: "shop"}, 409,
			`{"error":{"code":"conflict","message":"the uid is taken","hint":{"reason":"uid_taken","uid":"shop"}}}`, []string{"create Shop in root", "as shop"}},
		{"create under a uid taken out of sight", "POST", foldersPath, `{"uid":"shop","title":"Shop","parent":"root"}`, &core.UIDTakenError{}, 409,
			`{"error":{"code":"conflict","message":"the uid is taken","hint":{"reason":"uid_taken"}}}`, []string{"create Shop in root", "as shop"}},
		{"get", "GET", foldersPath + "/f1", "", nil, 200, `{"uid":"f1","title":"Kafka","parent":"root"}`, []string{"get f1"}},
		{"get of an unknown folder", "GET", foldersPath + "/f1", "", core.ErrFolderNotFound, 404, `{"error":{"code":"not_found","message":"folder not found"}}`, []string{"get f1"}},
		{"get of no uid", "GET", foldersPath + "/F_1", "", nil, 404, `{"error":{"code":"not_found","message":"folder not found"}}`, nil},
		{"update of a changed folder", "PATCH", foldersPath + "/f1", `{"title":"K"}`, &core.FolderConflictError{Current: core.Folder{UID: "f1", Title: "Now", Parent: "f2"}}, 409,
			`{"error":{"code":"conflict","message":"folder changed since it was read","hint":{"reason":"stale"}},"current":{"uid":"f1","title":"Now","parent":"f2"}}`, []string{"update f1"}},
		{"delete of a folder with contents", "DELETE", foldersPath + "/f1?ifEmpty=true", "", core.ErrFolderNotEmpty, 409,
			`{"error":{"code":"conflict","message":"folder is not empty","hint":{"reason":"not_empty"}}}`, []string{"delete f1"}},
		{"delete with a strange ifEmpty", "DELETE", foldersPath + "/f1?ifEmpty=perhaps", "", nil, 400, "?", nil},
		{"create without a title", "POST", foldersPath, `{"parent":"root"}`, nil, 400,
			`{"error":{"code":"invalid","message":"invalid request","fields":[{"pointer":"/title","message_key":"board.json.required"}]}}`, nil},
		{"create with an unknown key", "POST", foldersPath, `{"title":"K","parent":"root","colour":"red"}`, nil, 400,
			`{"error":{"code":"invalid","message":"invalid request","fields":[{"pointer":"/colour","message_key":"board.json.unknownKey"}]}}`, nil},
		{"create unavailable", "POST", foldersPath, `{"title":"K","parent":"root"}`, errors.New("down"), 503,
			`{"error":{"code":"unavailable","message":"configuration store unavailable"}}`, []string{"create K in root"}},
		{"update", "PATCH", foldersPath + "/f1", `{"title":"Kafka"}`, nil, 200, `{"uid":"f1","title":"Kafka","parent":"root"}`, []string{"update f1"}},
		{"update with an unknown key", "PATCH", foldersPath + "/f1", `{"Title":"Kafka"}`, nil, 400,
			`{"error":{"code":"invalid","message":"invalid request","fields":[{"pointer":"/Title","message_key":"board.json.unknownKey"}]}}`, nil},
		{"update with a null", "PATCH", foldersPath + "/f1", `{"parent":null}`, nil, 400,
			`{"error":{"code":"invalid","message":"invalid request","fields":[{"pointer":"/parent","message_key":"board.json.null"}]}}`, nil},
		{"update of an unknown folder", "PATCH", foldersPath + "/f1", `{"title":"K"}`, core.ErrFolderNotFound, 404,
			`{"error":{"code":"not_found","message":"folder not found"}}`, []string{"update f1"}},
		{"update of no uid", "PATCH", foldersPath + "/F_1", `{"title":"K"}`, nil, 404, `{"error":{"code":"not_found","message":"folder not found"}}`, nil},
		{"delete", "DELETE", foldersPath + "/f1", "", nil, 200, `{"parent":"root","boards":2,"folders":1}`, []string{"delete f1"}},
		{"delete with a clash", "DELETE", foldersPath + "/f1", "", &core.FolderError{Key: core.FolderDeleteNameTaken, Title: "Production"}, 400,
			`{"error":{"code":"invalid","message":"invalid request","hint":{"title":"Production"},"fields":[{"pointer":"","message_key":"folders.delete.nameTaken"}]}}`, []string{"delete f1"}},
		{"delete of an unknown folder", "DELETE", foldersPath + "/f1", "", core.ErrFolderNotFound, 404, `{"error":{"code":"not_found","message":"folder not found"}}`, []string{"delete f1"}},
		{"move", "PUT", boardsPath + "/b1/folder", `{"folder":"f1"}`, nil, 204, "", []string{"move b1 to f1"}},
		{"move to no folder", "PUT", boardsPath + "/b1/folder", `{"folder":"no\u0000"}`, nil, 400,
			`{"error":{"code":"invalid","message":"invalid request","fields":[{"pointer":"/folder","message_key":"boards.folder.unknown"}]}}`, nil},
		{"move of an unknown board", "PUT", boardsPath + "/b1/folder", `{"folder":"f1"}`, core.ErrNotFound, 404, `{"error":{"code":"not_found","message":"board not found"}}`, []string{"move b1 to f1"}},
		{"move with trailing data", "PUT", boardsPath + "/b1/folder", `{"folder":"f1"}x`, nil, 400,
			`{"error":{"code":"invalid","message":"invalid request","fields":[{"pointer":"","message_key":"board.json.invalid"}]}}`, nil},
		{"empty tree", "GET", treePath, "", nil, 200, `{"folders":[],"boards":[],"truncated":false,"private":false}`, []string{"tree"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeFolders{err: tc.err}
			var body []byte
			if tc.body != "" {
				body = []byte(tc.body)
			}
			r := call(t, folderServer(f), tc.method, tc.path, body)
			if tc.want == "?" && r.code == tc.code {
				return
			}
			if r.code != tc.code || (tc.want == "") != (len(r.raw) == 0) || (tc.want != "" && !jsonEqual(t, r.raw, []byte(tc.want))) {
				t.Errorf("%d %s, want %d %s", r.code, r.raw, tc.code, tc.want)
			}
			if !slices.Equal(f.calls, tc.calls) {
				t.Errorf("calls %q, want %q", f.calls, tc.calls)
			}
		})
	}
	t.Run("tree", func(t *testing.T) {
		f := &fakeFolders{tree: core.BoardTree{Folders: []core.Folder{{UID: "f1", Title: "Kafka", Parent: "root"}},
			Boards: []core.TreeBoard{{UID: "b1", Title: "Lag", Folder: "f1"}}, Truncated: true}}
		r := call(t, folderServer(f), http.MethodGet, treePath, nil)
		if r.code != 200 || !jsonEqual(t, r.raw, []byte(`{"folders":[{"uid":"f1","title":"Kafka","parent":"root"}],"boards":[{"uid":"b1","title":"Lag","folder":"f1"}],"truncated":true,"private":false}`)) {
			t.Errorf("tree = %d %s", r.code, r.raw)
		}
	})
	t.Run("If-Match and ifEmpty", func(t *testing.T) {
		f := &fakeFolders{}
		send := func(method, path, body, ifMatch string) *httptest.ResponseRecorder {
			req := httptest.NewRequest(method, path, strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			if ifMatch != "" {
				req.Header.Set("If-Match", ifMatch)
			}
			w := httptest.NewRecorder()
			folderServer(f).ServeHTTP(w, req)
			return w
		}
		if tag := send("GET", foldersPath+"/f1", "", "").Header().Get("ETag"); tag != `"00000000000000ab"` {
			t.Errorf("ETag %s", tag)
		}
		if w := send("PATCH", foldersPath+"/f1", `{"title":"K"}`, `"00000000000000ab"`); w.Code != 200 || f.change.IfMatch != "00000000000000ab" {
			t.Errorf("patch: %d, asked with %q", w.Code, f.change.IfMatch)
		}
		if w := send("DELETE", foldersPath+"/f1?ifEmpty=true", "", `"00000000000000ab"`); w.Code != 200 || f.del != (core.FolderDelete{IfMatch: "00000000000000ab", IfEmpty: true}) {
			t.Errorf("delete: %d, asked with %+v", w.Code, f.del)
		}
		if w := send("DELETE", foldersPath+"/f1", "", ""); w.Code != 200 || f.del != (core.FolderDelete{}) {
			t.Errorf("a plain delete: %d, asked with %+v", w.Code, f.del)
		}
		n := len(f.calls)
		for _, bad := range []string{`*`, `"1"`, `W/"00000000000000ab"`, `00000000000000ab`, `"00000000000000ab", "00000000000000ac"`} {
			for _, method := range []string{"PATCH", "DELETE"} {
				if w := send(method, foldersPath+"/f1", `{"title":"K"}`, bad); w.Code != 400 {
					t.Errorf("%s with If-Match %s = %d, want 400", method, bad, w.Code)
				}
			}
		}
		if len(f.calls) != n {
			t.Errorf("a bad If-Match reached the service: %v", f.calls[n:])
		}
	})
	t.Run("update passes only what is sent", func(t *testing.T) {
		f := &fakeFolders{}
		call(t, folderServer(f), http.MethodPatch, foldersPath+"/f1", []byte(`{"parent":"f2"}`))
		if f.change.Title != nil || f.change.Parent == nil || *f.change.Parent != "f2" {
			t.Errorf("change %+v", f.change)
		}
	})
	t.Run("too large", func(t *testing.T) {
		big := append([]byte(`{"title":"`), slices.Repeat([]byte("x"), maxRequestBody)...)
		r := call(t, folderServer(&fakeFolders{}), http.MethodPatch, foldersPath+"/f1", append(big, `"}`...))
		if r.code != http.StatusRequestEntityTooLarge {
			t.Errorf("%d, want 413", r.code)
		}
	})
	t.Run("no service", func(t *testing.T) {
		for _, x := range [][3]string{{"GET", treePath, ""}, {"POST", foldersPath, `{"title":"K","parent":"root"}`}, {"PATCH", foldersPath + "/f1", `{"title":"K"}`},
			{"DELETE", foldersPath + "/f1", ""}, {"PUT", boardsPath + "/b1/folder", `{"folder":"f1"}`}, {"POST", boardsPath, `{"spec":{},"folder":"f1"}`}} {
			if r := call(t, folderServer(nil), x[0], x[1], []byte(x[2])); r.code != 503 {
				t.Errorf("%s %s = %d, want 503", x[0], x[1], r.code)
			}
		}
	})
}

func TestCreateBoardFolder(t *testing.T) {
	const spec = `"spec":{"title":"T","panels":[],"sections":[]}`
	for _, tc := range []struct {
		body  string
		err   error
		code  int
		field string
		calls []string
	}{
		{`{` + spec + `}`, nil, 201, "", nil},
		{`{` + spec + `,"folder":"root"}`, nil, 201, "", nil},
		{`{` + spec + `,"folder":"f1"}`, nil, 201, "", []string{"board in f1"}},
		{`{` + spec + `,"folder":"f1"}`, &core.FolderError{Pointer: "/folder", Key: core.BoardFolderUnknown}, 400, "/folder boards.folder.unknown", []string{"board in f1"}},
		{`{` + spec + `,"folder":"F 1"}`, nil, 400, "/folder boards.folder.unknown", nil},
		{`{` + spec + `,"folder":7}`, nil, 400, "/folder board.json.type", nil},
	} {
		f := &fakeFolders{err: tc.err, board: sampleBoard(1, 1)}
		r := call(t, folderServer(f), http.MethodPost, boardsPath, []byte(tc.body))
		e, _ := r.body["error"].(map[string]any)
		field := ""
		if fs, _ := e["fields"].([]any); len(fs) > 0 {
			m, _ := fs[0].(map[string]any)
			field = m["pointer"].(string) + " " + m["message_key"].(string)
		}
		if r.code != tc.code || field != tc.field || !slices.Equal(f.calls, tc.calls) {
			t.Errorf("%s = %d %q calls %q, want %d %q %q", tc.body, r.code, field, f.calls, tc.code, tc.field, tc.calls)
		}
	}
}

// T11-019
func TestManagedFolderRefused(t *testing.T) {
	h := folderServer(&fakeFolders{err: core.ErrFolderManaged})
	for _, x := range [][2]string{{"PATCH", `{"title":"K"}`}, {"PATCH", `{"parent":"root"}`}, {"DELETE", ""}} {
		r := call(t, h, x[0], foldersPath+"/f1", []byte(x[1]))
		if r.code != http.StatusConflict || !jsonEqual(t, r.raw, []byte(`{"error":{"code":"conflict","message":"folder is managed from its source","hint":{"reason":"managed"}}}`)) {
			t.Errorf("%s %s = %d %s", x[0], x[1], r.code, r.raw)
		}
	}
}
