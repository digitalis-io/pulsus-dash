package gateway

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// unit:board-history-api (SRF-023, SRF-092): the routes that bring something back: what goes to the service, each answer, and each refusal.
func TestBoardReturnRoutes(t *testing.T) {
	at := time.Date(2027, 1, 1, 10, 0, 0, 123456000, time.UTC)
	ada := core.Actor{Kind: core.ActorUser, ID: uuid.UUID{9}, Name: "Ada"}
	head := core.Board{BoardSummary: core.BoardSummary{UID: "abc", Title: "T", Version: 4, UpdatedAt: at, UpdatedBy: ada}, ETag: 8, SchemaVersion: spec.BoardSchemaVersion, Spec: []byte(`{"title":"T"}`)}
	f := &fakeHistory{
		preview: core.BoardRestorePreview{Version: 1, Private: true, Changes: []byte(`{"items":[],"more":0}`), RulesHidden: true, Rules: []core.RestoredRule{
			{UID: "r1", Title: "Errors", State: core.StateFiring, Panel: "p", PanelTitle: "Panel", After: core.LinkUnlinked, Reason: "panelRemoved"}, {UID: "r2", Title: "Busy", State: core.StateNormal, Panel: "q", After: core.LinkDrifted}}},
		saved: core.SaveResult{Board: head, Changed: true},
		deleted: []core.DeletedBoard{{UID: "d1", Title: "One", BoardPlace: core.BoardPlace{Folder: "shop", Titles: []string{"Shop"}}, FolderGone: []string{"Shop", "Pay"}, Private: true, LinkTaken: true, LinkOpens: &core.BoardRef{UID: "x", Title: "X"}, DeletedAt: at, DeletedBy: &ada},
			{UID: "d2", Title: "Two", BoardPlace: core.BoardPlace{Folder: "personal", Personal: true}, DeletedAt: at}},
		next: &core.DeletedBoardCursor{At: at, ID: uuid.UUID{7}},
		back: core.BoardReturned{UID: "d1", Title: "One", Version: 3, ETag: 5, BoardPlace: core.BoardPlace{Folder: "root"}, Changed: true, LinkTaken: true},
	}
	h := historyServer(f, core.RoleEditor)
	const restore, dead = boardsPath + "/abc/versions/1/restore", "/api/dash/v1/deleted-boards"
	type req struct{ method, path, body, match string }
	do := func(h http.Handler, r req) resp {
		t.Helper()
		var body []byte
		if r.body != "" {
			body = []byte(r.body)
		}
		var headers []string
		if r.match != "" {
			headers = []string{"If-Match", r.match}
		}
		return call(t, h, r.method, r.path, body, headers...)
	}
	cursor := encodeDeletedCursor(*f.next)
	for _, x := range []struct {
		req
		call, want string
	}{
		{req{"GET", restore, "", ""}, "preview abc 1", `{"version":1,"same":false,"private":true,"changes":{"items":[],"more":0},"rules":{"hidden":true,"items":[
			{"uid":"r1","title":"Errors","state":"firing","panel":"p","panelTitle":"Panel","after":"unlinked","reason":"panelRemoved"},{"uid":"r2","title":"Busy","state":"normal","panel":"q","panelTitle":"","after":"drifted"}]}}`},
		{req{"POST", restore, `{}`, `"7"`}, "restore abc 1 7 {Message: ShowPrivate:false}", ""},
		{req{"POST", restore, `{"message":"why","showPrivate":true}`, `"7"`}, "restore abc 1 7 {Message:why ShowPrivate:true}", ""},
		{req{"GET", dead, "", ""}, `deleted "" 50`, `{"nextCursor":"` + cursor + `","items":[{"uid":"d1","title":"One","folder":"shop","place":["Shop"],"area":"shared","private":true,"folderGone":["Shop","Pay"],"linkTaken":true,"linkOpens":{"uid":"x","title":"X"},
			"deletedAt":"2027-01-01T10:00:00.123456Z","deletedBy":{"id":"09000000-0000-0000-0000-000000000000","kind":"user","name":"Ada"}},
			{"uid":"d2","title":"Two","folder":"personal","place":[],"area":"personal","private":false,"linkTaken":false,"deletedAt":"2027-01-01T10:00:00.123456Z"}]}`},
		{req{"GET", dead + "?q=sh%25&limit=200&cursor=" + cursor, "", ""}, `deleted "sh%" 200 2027-01-01T10:00:00.123456Z 07000000-0000-0000-0000-000000000000`, ""},
		{req{"POST", dead + "/d1/restore", `{}`, ""}, `return d1 "" false`, `{"uid":"d1","title":"One","version":3,"etag":"5","folder":"root","place":[],"changed":true,"linkTaken":true}`},
		{req{"POST", dead + "/d1/restore", `{"folder":"personal"}`, ""}, `return d1 "personal" false`, ""},
		{req{"POST", dead + "/d1/restore", `{"showPrivate":true}`, ""}, `return d1 "" true`, ""},
	} {
		f.calls = nil
		r := do(h, x.req)
		if r.code != http.StatusOK || len(f.calls) != 1 || f.calls[0] != x.call {
			t.Errorf("%v: %d %s, asked %v, want %s", x.req, r.code, r.raw, f.calls, x.call)
		} else if x.want != "" && !jsonEqual(t, r.raw, []byte(x.want)) {
			t.Errorf("%v:\n%s\nwant\n%s", x.req, r.raw, x.want)
		}
	}
	if r := do(h, req{"POST", restore, `{}`, `"7"`}); r.hdr.Get("ETag") != `"8"` || r.body["changed"] != true {
		t.Errorf("a restore: %v %s", r.hdr, r.raw)
	}
	f.next, f.deleted = nil, nil
	if r := do(h, req{"GET", dead, "", ""}); !jsonEqual(t, r.raw, []byte(`{"items":[]}`)) {
		t.Errorf("no deleted boards: %s", r.raw)
	}

	// Refused before the service hears of it.
	f.calls = nil
	for _, x := range []struct {
		req
		want string
	}{
		{req{"POST", restore, `{}`, ""}, "428 "}, {req{"POST", restore, `{}`, `W/"7"`}, "400 "}, {req{"POST", restore, `{"message":"` + strings.Repeat("a", 501) + `"}`, `"7"`}, "400 "},
		{req{"POST", restore, `{"Message":"a"}`, `"7"`}, "400 /Message board.json.unknownKey"}, {req{"POST", restore, `{"showPrivate":"yes"}`, `"7"`}, "400 /showPrivate board.json.type"},
		{req{"POST", boardsPath + "/NOPE/versions/1/restore", `{}`, `"7"`}, "404 "}, {req{"GET", boardsPath + "/NOPE/versions/1/restore", "", ""}, "404 "},
		{req{"GET", dead + "?limit=0", "", ""}, "400 /limit boards.limit.invalid"}, {req{"GET", dead + "?limit=201", "", ""}, "400 /limit boards.limit.invalid"}, {req{"GET", dead + "?q=", "", ""}, "400 /q boards.q.invalid"},
		{req{"GET", dead + "?cursor=x", "", ""}, "400 /cursor boards.cursor.invalid"}, {req{"GET", dead + "?cursor=" + cursor[:20], "", ""}, "400 /cursor boards.cursor.invalid"},
		{req{"POST", dead + "/d1/restore", `{"folder":"NOPE"}`, ""}, "400 /folder boards.folder.unknown"}, {req{"POST", dead + "/d1/restore", `{"to":"a"}`, ""}, "400 /to board.json.unknownKey"},
		{req{"POST", dead + "/NOPE/restore", `{}`, ""}, "404 "},
	} {
		if r := do(h, x.req); fmt.Sprint(r.code, " ", fieldList(r)) != x.want || len(f.calls) != 0 {
			t.Errorf("%v: %d %s, asked %v, want %s", x.req, r.code, r.raw, f.calls, x.want)
		}
	}

	all := []req{{"GET", restore, "", ""}, {"POST", restore, `{}`, `"7"`}, {"GET", dead, "", ""}, {"POST", dead + "/d1/restore", `{}`, ""}}
	missing := do(h, req{"GET", boardsPath + "/NOPE/versions", "", ""})
	for _, x := range []struct {
		err  error
		code int
		hint string
	}{
		{core.ErrNotFound, 404, ""}, {core.ErrVersionsAway, 503, `{"reason":"versions_away"}`}, {fmt.Errorf("broken"), 503, ""},
		{&core.VersionUnreadableError{Why: core.UnreadableGone, Version: 2}, 409, `{"reason":"version_unreadable","version":2,"why":"gone"}`},
		{core.ErrVersionPrivate, 409, `{"reason":"private"}`}, {core.ErrBoardNotDeleted, 409, `{"reason":"not_deleted"}`},
	} {
		f.err = x.err
		for _, q := range all {
			r := do(h, q)
			e, _ := r.body["error"].(map[string]any)
			if r.code != x.code || x.hint != "" && !jsonEqual(t, e["hint"], []byte(x.hint)) || x.code == 404 && string(r.raw) != string(missing.raw) || r.body["current"] != nil {
				t.Errorf("%v after %v: %d %s", q, x.err, r.code, r.raw)
			}
		}
	}
	f.err = &core.ConflictError{Current: head}
	if r := do(h, all[1]); r.code != http.StatusConflict || r.body["current"].(map[string]any)["etag"] != "8" {
		t.Errorf("a stale restore: %d %s", r.code, r.raw)
	}
	f.err = &spec.ValidationError{Fields: []spec.FieldError{{Pointer: "/timeZone", MessageKey: "board.timeZone.unknown"}}}
	if r := do(h, all[1]); r.code != http.StatusBadRequest || fieldList(r) != "/timeZone board.timeZone.unknown" {
		t.Errorf("a restore that no save would take: %d %s", r.code, r.raw)
	}
	f.err = &core.FolderError{Pointer: "/folder", Key: core.BoardFolderArea}
	if r := do(h, all[3]); r.code != http.StatusBadRequest || fieldList(r) != "/folder boards.folder.area" {
		t.Errorf("into the other area: %d %s", r.code, r.raw)
	}

	// Only who may edit boards; the same answer for what there is and what not.
	f.err, f.calls = nil, nil
	for _, role := range []string{core.RoleViewer, core.RoleResponder} {
		for _, q := range all {
			if r := do(historyServer(f, role), q); r.code != http.StatusForbidden {
				t.Errorf("%v as %s: %d %s", q, role, r.code, r.raw)
			}
		}
	}
	if len(f.calls) != 0 {
		t.Errorf("asked %v for people who may not edit", f.calls)
	}
	for _, q := range all {
		if r := do(historyServer(nil, core.RoleAdmin), q); r.code != http.StatusServiceUnavailable {
			t.Errorf("%v without a service: %d", q, r.code)
		}
	}
}
