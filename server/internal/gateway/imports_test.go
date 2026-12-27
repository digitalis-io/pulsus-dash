package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// fakeImports is a scripted core.BoardImports.
type fakeImports struct {
	calls  []string
	err    error
	got    core.BoardImport
	keys   []string
	board  core.Board
	record core.ImportRecord
}

func (f *fakeImports) ImportBoard(_ context.Context, _ *core.RequestCtx, _ []byte, folder string, i core.BoardImport) (core.Board, error) {
	f.calls, f.got = append(f.calls, "import into "+folder), i
	return f.board, f.err
}

func (f *fakeImports) ReplaceImport(_ context.Context, _ *core.RequestCtx, uid string, _ int64, _ []byte, _ string, i core.BoardImport) (core.SaveResult, error) {
	f.calls, f.got = append(f.calls, "replace "+uid), i
	return core.SaveResult{Board: f.board, Changed: true}, f.err
}

func (f *fakeImports) LookupImports(_ context.Context, _ *core.RequestCtx, keys []string) ([]core.ImportedBoard, error) {
	f.calls, f.keys = append(f.calls, "lookup"), keys
	return []core.ImportedBoard{{Key: "uid:a", Hash: make([]byte, 32), Converter: 1, UID: "b1", Title: "One", Folder: "root", ETag: 4, Edited: true}}, f.err
}

func (f *fakeImports) ImportReport(_ context.Context, _ *core.RequestCtx, uid string) (core.ImportRecord, error) {
	f.calls = append(f.calls, "report "+uid)
	return f.record, f.err
}

const lookupPath = "/api/dash/v1/board-imports/lookup"

func importServer(f *fakeImports) http.Handler {
	d := Deps{Probe: &fakeProbe{version: 1}, SchemaLatest: 1, Boards: &fakeBoards{board: sampleBoard(1, 1)}, Org: testOrg}
	if f != nil {
		d.BoardImports = f
	}
	return New(d)
}

func fieldList(r resp) string {
	e, _ := r.body["error"].(map[string]any)
	fields, _ := e["fields"].([]any)
	var out []string
	for _, x := range fields {
		m, _ := x.(map[string]any)
		out = append(out, m["pointer"].(string)+" "+m["message_key"].(string))
	}
	return strings.Join(out, "; ")
}

func importBody(over map[string]any) []byte {
	i := map[string]any{"key": "uid:a", "hash": strings.Repeat("0a", 32), "name": "a.json", "converter": 1, "report": map[string]any{"panels": []any{}}}
	for k, v := range over {
		if v == nil {
			delete(i, k)
		} else {
			i[k] = v
		}
	}
	b, _ := json.Marshal(map[string]any{"spec": map[string]any{"title": "T", "panels": []any{}, "sections": []any{}}, "import": i})
	return b
}

func TestImportRoutes(t *testing.T) {
	at := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, method, path, body string
		err                      error
		code                     int
		want                     string // part of the answer
		calls                    []string
	}{
		{"create", "POST", boardsPath, string(importBody(nil)), nil, 201, `"uid":"abc"`, []string{"import into root"}},
		{"create again", "POST", boardsPath, string(importBody(map[string]any{"again": true})), nil, 201, `"uid":"abc"`, []string{"import into root"}},
		{"imported", "POST", boardsPath, string(importBody(nil)), &core.ImportedError{UID: "b1"}, 409, `{"error":{"code":"conflict","hint":{"reason":"imported","uid":"b1"},`, []string{"import into root"}},
		{"replace", "PUT", boardsPath + "/b1", string(importBody(nil)), nil, 200, `"changed":true`, []string{"replace b1"}},
		{"edited", "PUT", boardsPath + "/b1", string(importBody(nil)), &core.ImportEditedError{Current: sampleBoard(3, 3)}, 409, `"hint":{"reason":"edited"}`, []string{"replace b1"}},
		{"another key", "PUT", boardsPath + "/b1", string(importBody(nil)), &core.ImportKeyError{}, 400, `"fields":[{"message_key":"imports.key.other","pointer":"/import/key"}]`, []string{"replace b1"}},
		{"a replace has no again", "PUT", boardsPath + "/b1", string(importBody(map[string]any{"again": true})), nil, 400, `/import/again`, nil},
		{"lookup", "POST", lookupPath, `{"keys":["uid:a","uid:b"]}`, nil, 200,
			`{"items":[{"converter":1,"edited":true,"etag":"4","folder":"root","hash":"` + strings.Repeat("00", 32) + `","key":"uid:a","title":"One","uid":"b1"}]}`, []string{"lookup"}},
		{"lookup with another member", "POST", lookupPath, `{"keys":["a"],"q":1}`, nil, 400, `"pointer":"/q"`, nil},
		{"report", "GET", boardsPath + "/b1/import", "", nil, 200, `{"converter":1,"created_at":"2026-12-27T10:00:00Z","name":"a.json","report":{"x":1},"version":2}`, []string{"report b1"}},
		{"no record", "GET", boardsPath + "/b1/import", "", core.ErrNotFound, 404, `{"error":{"code":"not_found","message":"board not found"}}`, []string{"report b1"}},
		{"no such uid", "GET", boardsPath + "/B_1/import", "", nil, 404, `{"error":{"code":"not_found","message":"board not found"}}`, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeImports{err: tc.err, board: sampleBoard(1, 1), record: core.ImportRecord{Version: 2, Name: "a.json", Converter: 1, CreatedAt: at, Report: []byte(`{"x":1}`)}}
			var body []byte
			if tc.body != "" {
				body = []byte(tc.body)
			}
			r := call(t, importServer(f), tc.method, tc.path, body, "If-Match", `"1"`)
			sorted, _ := json.Marshal(r.body)
			if r.code != tc.code || !strings.Contains(string(sorted), tc.want) || !slices.Equal(f.calls, tc.calls) {
				t.Errorf("%d %s, calls %q", r.code, sorted, f.calls)
			}
			if r.code < 300 && len(tc.calls) == 1 && strings.HasPrefix(tc.calls[0], "import") &&
				(f.got.Key != "uid:a" || f.got.Hash[31] != 10 || f.got.Name != "a.json" || f.got.Converter != 1 || string(f.got.Report) != `{"panels":[]}` || f.got.Again != (tc.name == "create again")) {
				t.Errorf("import %+v", f.got)
			}
		})
	}
	for _, x := range [][3]string{{"POST", boardsPath, string(importBody(nil))}, {"PUT", boardsPath + "/b1", string(importBody(nil))}, {"POST", lookupPath, `{"keys":["a"]}`}, {"GET", boardsPath + "/b1/import", ""}} {
		if r := call(t, importServer(nil), x[0], x[1], []byte(x[2]), "If-Match", `"1"`); r.code != 503 {
			t.Errorf("without the service %s %s = %d", x[0], x[1], r.code)
		}
	}
}

func TestImportBounds(t *testing.T) {
	keys := func(n int, k string) []byte {
		b, _ := json.Marshal(map[string]any{"keys": slices.Repeat([]string{k}, n)})
		return b
	}
	deep := json.RawMessage(strings.Repeat(`{"a":`, 33) + "1" + strings.Repeat("}", 33))
	big := map[string]any{"a": strings.Repeat("x", core.ImportReportMax)}
	for _, tc := range []struct {
		name, path string
		body       []byte
		want       string
	}{
		{"201 keys", lookupPath, keys(201, "a"), "/keys imports.keys.invalid"},
		{"no key", lookupPath, keys(0, "a"), "/keys imports.keys.invalid"},
		{"a long key", lookupPath, keys(1, strings.Repeat("k", 201)), "/keys/0 imports.key.invalid"},
		{"an empty key", lookupPath, []byte(`{"keys":["a",""]}`), "/keys/1 imports.key.invalid"},
		{"a NUL", lookupPath, []byte(`{"keys":["\u0000"]}`), "/keys/0 imports.key.invalid"},
		{"a large report", boardsPath, importBody(map[string]any{"report": big}), "/import/report imports.report.tooLarge"},
		{"a report that is no object", boardsPath, importBody(map[string]any{"report": []any{}}), "/import/report imports.report.invalid"},
		{"a deep report", boardsPath, importBody(map[string]any{"report": deep}), "/import/report imports.report.invalid"},
		{"a NUL in a report", boardsPath, importBody(map[string]any{"report": map[string]any{"a": "\x00"}}), "/import/report imports.report.invalid"},
		{"a number out of range", boardsPath, importBody(map[string]any{"report": json.RawMessage(`{"a":1e999}`)}), "/import/report imports.report.invalid"},
		{"no report", boardsPath, importBody(map[string]any{"report": nil}), "/import/report board.json.required"},
		{"everything", boardsPath, importBody(map[string]any{"key": "", "hash": strings.Repeat("0A", 32), "name": strings.Repeat("é", 201), "converter": 0}),
			"/import/key imports.key.invalid; /import/hash imports.hash.invalid; /import/name imports.name.invalid; /import/converter imports.converter.invalid"},
		{"a short hash", boardsPath, importBody(map[string]any{"hash": "0a"}), "/import/hash imports.hash.invalid"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeImports{}
			if r := call(t, importServer(f), "POST", tc.path, tc.body); r.code != 400 || fieldList(r) != tc.want || len(f.calls) != 0 {
				t.Errorf("%d %q, want %q; calls %q", r.code, fieldList(r), tc.want, f.calls)
			}
		})
	}
	// What a report may hold: a key and a report at their limits, and half a surrogate pair, which jsonb refuses.
	f := &fakeImports{board: sampleBoard(1, 1)}
	body := importBody(map[string]any{"key": strings.Repeat("é", 200), "report": json.RawMessage(`{"a":"\ud800"}`)})
	if r := call(t, importServer(f), "POST", boardsPath, body); r.code != 201 || string(f.got.Report) != "{\"a\":\"\ufffd\"}" {
		t.Errorf("%d %s, report %q", r.code, r.raw, f.got.Report)
	}
	// A report is kept and answered at the size it was sent with, whatever its numbers and signs (review r1, 1 and 2).
	sent := `{"a":[` + strings.Repeat("1e-16383,1e308,", 5000) + `1e-99999],"b":"` + strings.Repeat("<&>", 5000) + `"}`
	if r := call(t, importServer(f), "POST", boardsPath, []byte(strings.Replace(string(importBody(nil)), `{"panels":[]}`, sent, 1))); r.code != 201 || string(f.got.Report) != sent {
		t.Errorf("%d, %d bytes kept of %d", r.code, len(f.got.Report), len(sent))
	}
	numbers := `{"a":[` + strings.Repeat("1e-16383,1e308,", 5000) + `1e-99999]}`
	f.record = core.ImportRecord{Version: 1, Report: []byte(numbers)}
	if r := call(t, importServer(f), "GET", boardsPath+"/b1/import", nil); r.code != 200 || len(r.raw) > len(numbers)+200 {
		t.Errorf("%d, %d bytes answered of %d", r.code, len(r.raw), len(numbers))
	}
}
