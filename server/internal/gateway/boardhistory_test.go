package gateway

import (
	"context"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// fakeHistory is a scripted core.BoardHistory.
type fakeHistory struct {
	calls   []string
	err     error
	page    core.BoardHistoryPage
	version core.BoardVersion
	diff    core.BoardDiff
	preview core.BoardRestorePreview
	saved   core.SaveResult
	deleted []core.DeletedBoard
	next    *core.DeletedBoardCursor
	back    core.BoardReturned
}

func (f *fakeHistory) PreviewBoardRestore(_ context.Context, _ *core.RequestCtx, uid string, n int64) (core.BoardRestorePreview, error) {
	f.calls = append(f.calls, fmt.Sprint("preview ", uid, " ", n))
	return f.preview, f.err
}

func (f *fakeHistory) RestoreBoardVersion(_ context.Context, _ *core.RequestCtx, uid string, n, ifMatch int64, r core.BoardRestore) (core.SaveResult, error) {
	f.calls = append(f.calls, fmt.Sprintf("restore %s %d %d %+v", uid, n, ifMatch, r))
	return f.saved, f.err
}

func (f *fakeHistory) ListDeletedBoards(_ context.Context, _ *core.RequestCtx, q core.DeletedBoardFilter) ([]core.DeletedBoard, *core.DeletedBoardCursor, error) {
	after := ""
	if q.After != nil {
		after = fmt.Sprint(" ", q.After.At.Format(time.RFC3339Nano), " ", q.After.ID)
	}
	f.calls = append(f.calls, fmt.Sprintf("deleted %q %d%s", q.Q, q.Limit, after))
	return f.deleted, f.next, f.err
}

func (f *fakeHistory) ReturnBoard(_ context.Context, _ *core.RequestCtx, uid string, r core.BoardReturn) (core.BoardReturned, error) {
	f.calls = append(f.calls, fmt.Sprintf("return %s %q %v", uid, r.Folder, r.ShowPrivate))
	return f.back, f.err
}

func (f *fakeHistory) ListBoardVersions(_ context.Context, _ *core.RequestCtx, uid string, before int64, limit int) (core.BoardHistoryPage, error) {
	f.calls = append(f.calls, fmt.Sprint("list ", uid, " ", before, " ", limit))
	return f.page, f.err
}

func (f *fakeHistory) GetBoardVersion(_ context.Context, _ *core.RequestCtx, uid string, n int64) (core.BoardVersion, error) {
	f.calls = append(f.calls, fmt.Sprint("get ", uid, " ", n))
	return f.version, f.err
}

func (f *fakeHistory) DiffBoardVersions(_ context.Context, _ *core.RequestCtx, uid string, a, b int64) (core.BoardDiff, error) {
	f.calls = append(f.calls, fmt.Sprint("diff ", uid, " ", a, " ", b))
	return f.diff, f.err
}

func historyServer(f *fakeHistory, role string) http.Handler {
	d := Deps{Probe: &fakeProbe{version: 1}, SchemaLatest: 1, Org: testOrg, Identify: func(*http.Request) (core.Principal, core.Actor) {
		return core.Principal{ID: "ada", Name: "Ada", Role: role}, core.Actor{Kind: core.ActorUser, ID: uuid.UUID{9}, Name: "Ada"}
	}}
	if f != nil {
		d.BoardHistory = f
	}
	return New(d)
}

// unit:board-history-api (SRF-023, T11-031): the reading routes: what goes to the service, each answer, and each refusal.
func TestBoardHistoryRoutes(t *testing.T) {
	at := time.Date(2027, 1, 1, 10, 0, 0, 0, time.UTC)
	ada := core.Actor{Kind: core.ActorUser, ID: uuid.UUID{9}, Name: "Ada"}
	full := core.BoardVersionInfo{Version: 3, SchemaVersion: 46, CreatedAt: at, Author: ada, Others: true, Source: "restore", Message: "note", ImportName: "shop.json", RestoredFrom: 1, Changes: []byte(`{"items":[],"more":0}`)}
	bare := core.BoardVersionInfo{Version: 2, SchemaVersion: 45, CreatedAt: at, Author: core.LocalActor(), Private: true, Others: true, Bare: true}
	f := &fakeHistory{
		page: core.BoardHistoryPage{Board: core.HistoryBoard{UID: "abc", Title: "T", Version: 3, ETag: 7, Deleted: true}, Items: []core.BoardVersionInfo{full, bare}, More: true,
			Events: []core.BoardHistoryEvent{{Kind: "move", Version: 2, At: at, Author: ada, FromArea: "personal", ToArea: "shared", To: []string{}}, {Kind: "delete", Version: 3, At: at, Author: ada, FromArea: "shared", From: []string{"Shop", "Payments"}}}},
		version: core.BoardVersion{BoardVersionInfo: full, Spec: []byte(`{"title":"T"}`)},
		diff:    core.BoardDiff{From: 1, To: 3, Changes: []byte(`{"items":[{"did":"changed","what":"title"}],"more":0}`), Patch: []byte(`[{"op":"remove","path":"/a"}]`)},
	}
	const base = boardsPath + "/abc/versions"
	const author = `{"id":"09000000-0000-0000-0000-000000000000","kind":"user","name":"Ada"}`
	const v3 = `"version":3,"schemaVersion":46,"createdAt":"2027-01-01T10:00:00Z","author":` + author + `,"private":false,"others":true,"source":"restore","message":"note","importName":"shop.json","restoredFrom":1,"changes":{"items":[],"more":0}`
	h := historyServer(f, core.RoleViewer)
	for _, x := range []struct{ path, call, want string }{
		{base, "list abc 0 50", `{"board":{"uid":"abc","title":"T","version":3,"etag":"7","deleted":true},"more":true,"items":[{` + v3 + `},
			{"version":2,"schemaVersion":45,"createdAt":"2027-01-01T10:00:00Z","author":{"kind":"local","name":"Local user"},"private":true,"others":true}],
			"events":[{"kind":"move","version":2,"at":"2027-01-01T10:00:00Z","author":` + author + `,"fromArea":"personal","toArea":"shared","to":[]},
			{"kind":"delete","version":3,"at":"2027-01-01T10:00:00Z","author":` + author + `,"fromArea":"shared","from":["Shop","Payments"]}]}`},
		{base + "?before=9&limit=200", "list abc 9 200", ""},
		{base + "?limit=1", "list abc 0 1", ""},
		{base + "/3", "get abc 3", `{` + v3 + `,"spec":{"title":"T"}}`},
		{base + "/1/diff/3", "diff abc 1 3", `{"from":1,"to":3,"changes":{"items":[{"did":"changed","what":"title"}],"more":0},"patch":[{"op":"remove","path":"/a"}]}`},
	} {
		f.calls = nil
		r := call(t, h, http.MethodGet, x.path, nil)
		if r.code != http.StatusOK || len(f.calls) != 1 || f.calls[0] != x.call {
			t.Errorf("GET %s: %d %s, asked %v, want %s", x.path, r.code, r.raw, f.calls, x.call)
		} else if x.want != "" && !jsonEqual(t, r.raw, []byte(x.want)) {
			t.Errorf("GET %s:\n%s\nwant\n%s", x.path, r.raw, x.want)
		}
	}
	f.version = core.BoardVersion{BoardVersionInfo: bare, Unreadable: core.UnreadableNewer}
	if r := call(t, h, http.MethodGet, base+"/2", nil); r.code != http.StatusOK || r.body["unreadable"] != "newer" || r.body["spec"] != nil || r.body["source"] != nil {
		t.Errorf("a version that can't be read: %d %s", r.code, r.raw)
	}
	f.page = core.BoardHistoryPage{}
	if r := call(t, h, http.MethodGet, base, nil); fmt.Sprint(r.body["items"], r.body["events"]) != "[] []" {
		t.Errorf("an empty page: %s", r.raw)
	}

	// Refused before the service hears of it.
	f.calls = nil
	for path, want := range map[string]string{
		base + "?limit=0": "400 /limit boards.limit.invalid", base + "?limit=201": "400 /limit boards.limit.invalid", base + "?before=0": "400 /before boards.before.invalid",
		base + "?limit=x": "400 /limit field.type", base + "?before=-1": "400 /before boards.before.invalid", boardsPath + "/NOPE/versions": "404 ", boardsPath + "/NOPE/versions/1": "404 ", boardsPath + "/NOPE/versions/1/diff/2": "404 ",
	} {
		if r := call(t, h, http.MethodGet, path, nil); fmt.Sprint(r.code, " ", fieldList(r)) != want || len(f.calls) != 0 {
			t.Errorf("GET %s: %d %s, asked %v, want %s", path, r.code, r.raw, f.calls, want)
		}
	}
	paths := []string{base, base + "/3", base + "/1/diff/3"}
	missing := call(t, h, http.MethodGet, boardsPath+"/NOPE/versions", nil)
	for _, x := range []struct {
		err  error
		code int
		hint string
	}{
		{core.ErrNotFound, 404, ""},
		{&core.VersionUnreadableError{Why: core.UnreadableInvalid, Version: 2}, 409, `{"reason":"version_unreadable","version":2,"why":"invalid"}`},
		{core.ErrVersionsAway, 503, `{"reason":"versions_away"}`},
		{fmt.Errorf("broken"), 503, ""},
	} {
		f.err = x.err
		for _, p := range paths {
			r := call(t, h, http.MethodGet, p, nil)
			e, _ := r.body["error"].(map[string]any)
			if r.code != x.code || x.hint != "" && !jsonEqual(t, e["hint"], []byte(x.hint)) || x.code == 404 && string(r.raw) != string(missing.raw) {
				t.Errorf("GET %s after %v: %d %s", p, x.err, r.code, r.raw)
			}
		}
	}
	if r := call(t, historyServer(nil, core.RoleAdmin), http.MethodGet, base, nil); r.code != http.StatusServiceUnavailable {
		t.Errorf("without a service: %d", r.code)
	}
	// Whoever may not read boards.
	if r := call(t, historyServer(f, ""), http.MethodGet, base, nil); r.code != http.StatusForbidden {
		t.Errorf("without a role: %d %s", r.code, r.raw)
	}
}
