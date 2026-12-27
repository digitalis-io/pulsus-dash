//go:build itest

package boards

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// Imported boards (#888, SRF-025).

func imported(key, report string) core.BoardImport {
	return core.BoardImport{Key: key, Name: key + ".json", Hash: [32]byte{7}, Converter: 1, Report: []byte(report)}
}

// outcome is what an import answered, in a word.
func outcome(err error) string {
	var ie *core.ImportedError
	var ee *core.ImportEditedError
	var ke *core.ImportKeyError
	var ce *core.ConflictError
	switch {
	case errors.As(err, &ke):
		return "other key"
	case errors.As(err, &ie):
		return "imported " + ie.UID
	case errors.As(err, &ee):
		return "edited"
	case errors.As(err, &ce):
		return "conflict"
	}
	return refusal(err)
}

func (e *env) importAs(t *testing.T, rc *core.RequestCtx, title, folder, key string) core.Board {
	t.Helper()
	b, err := e.svc.ImportBoard(itestCtx(t), rc, titled(t, title), folder, imported(key, `{"of":"`+title+`"}`))
	if err != nil {
		t.Fatalf("import %q into %s: %v", title, folder, err)
	}
	return b
}

func (e *env) lookupAs(t *testing.T, rc *core.RequestCtx, keys ...string) []core.ImportedBoard {
	t.Helper()
	out, err := e.svc.LookupImports(itestCtx(t), rc, keys)
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	return out
}

// reportOf is the "of" of the report the caller gets, or the error's word.
func (e *env) reportOf(t *testing.T, rc *core.RequestCtx, uid string) string {
	t.Helper()
	r, err := e.svc.ImportReport(itestCtx(t), rc, uid)
	if err != nil {
		return outcome(err)
	}
	var v struct{ Of string }
	if err := json.Unmarshal(r.Report, &v); err != nil {
		t.Fatal(err)
	}
	return v.Of
}

func forClusters(t *testing.T, f func(t *testing.T, e *env)) {
	t.Helper()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) { f(t, newEnv(t, c)) })
	}
}

// itest:board-import-record: the board, its version and its record are written together or not at all.
func TestImportRecordedWithBoard(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, u := itestCtx(t), e.someone()
		b := e.importAs(t, u, "One", core.RootFolder, "uid:a")
		rows := storetest.QueryRows(t, e.db.SuperURL, `SELECT v.source, i.version::text, i.source_key, i.source_name, i.converter::text, i.report->>'of', encode(i.source_hash, 'hex')
			FROM board_imports i JOIN board_versions v USING (org_id, board_id, version) JOIN boards b ON b.id = i.board_id WHERE b.uid = $1`, b.UID)
		if len(rows) != 1 || rows[0][0] != "import" || rows[0][1] != "1" || rows[0][2] != "uid:a" || rows[0][3] != "uid:a.json" || rows[0][4] != "1" || rows[0][5] != "One" || rows[0][6][:2] != "07" {
			t.Fatalf("record %v", rows)
		}
		r, err := e.svc.ImportReport(ctx, u, b.UID)
		if err != nil || r.Version != 1 || r.Name != "uid:a.json" || r.Converter != 1 || r.CreatedAt.IsZero() || !bytes.Contains(r.Report, []byte("One")) {
			t.Errorf("report %+v, %v", r, err)
		}
		var ve *spec.ValidationError
		if _, err := e.svc.ImportBoard(ctx, u, []byte(`{"title":""}`), core.RootFolder, imported("uid:b", `{}`)); !errors.As(err, &ve) {
			t.Errorf("a refused spec: %v", err)
		}
		// The record's own refusal (a CHECK) takes the board with it.
		bad := imported("uid:c", `[]`)
		if _, err := e.svc.ImportBoard(ctx, u, titled(t, "C"), core.RootFolder, bad); err == nil {
			t.Error("a report that is no object was taken")
		}
		if n, m := e.count(t, "boards"), e.count(t, "board_imports"); n != 1 || m != 1 {
			t.Errorf("%d boards and %d records, want 1 and 1", n, m)
		}
		// An ordinary board is of the UI and has no record.
		plain := e.boardAs(t, u, "Plain", core.RootFolder)
		if got := storetest.QueryString(t, e.db.SuperURL, "SELECT v.source FROM board_versions v JOIN boards b ON b.id = v.board_id WHERE b.uid = $1", plain); got != "ui" {
			t.Errorf("source of an ordinary board %q", got)
		}
		if got := e.reportOf(t, u, plain); got != "notFound" {
			t.Errorf("report of an ordinary board: %s", got)
		}
	})
}

// itest:board-import-as-sent: a report comes back as it was sent; a short number is not written out (review r1, 1 and 2).
func TestImportReportAsSent(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		u := e.someone()
		sent := `{"a":[` + strings.Repeat("1e-16383,1e308,", 5000) + `1e-99999],"b":"<é>"}`
		b, err := e.svc.ImportBoard(itestCtx(t), u, titled(t, "One"), core.RootFolder, imported("uid:a", sent))
		if err != nil {
			t.Fatal(err)
		}
		r, err := e.svc.ImportReport(itestCtx(t), u, b.UID)
		if err != nil || string(r.Report) != sent {
			t.Errorf("%d bytes for the %d sent, %v", len(r.Report), len(sent), err)
		}
	})
}

// itest:board-import-again.
func TestSecondImportRefused(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, u := itestCtx(t), e.someone()
		b := e.importAs(t, u, "One", core.RootFolder, "uid:a")
		again := func(folder string, again bool) (core.Board, string) {
			i := imported("uid:a", `{}`)
			i.Again = again
			got, err := e.svc.ImportBoard(ctx, u, titled(t, "Two"), folder, i)
			return got, outcome(err)
		}
		if _, got := again(core.RootFolder, false); got != "imported "+b.UID {
			t.Errorf("a second import: %s", got)
		}
		if n := e.count(t, "boards"); n != 1 {
			t.Errorf("%d boards after a refusal", n)
		}
		two, got := again(core.RootFolder, true)
		if got != "" {
			t.Fatalf("again: %s", got)
		}
		if _, got := again(core.PersonalFolder, false); got != "" {
			t.Errorf("the other area: %s", got)
		}
		for _, uid := range []string{b.UID, two.UID} {
			if err := e.svc.DeleteBoard(ctx, u, uid, 1); err != nil {
				t.Fatal(err)
			}
		}
		if _, got := again(core.RootFolder, false); got != "" {
			t.Errorf("after the delete: %s", got)
		}
	})
}

// itest:board-import-race: of imports of one key at once, one makes the board.
func TestImportsAtOnce(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		e.boardAs(t, e.someone(), "Root exists", core.RootFolder)
		const n = 6
		got := make([]string, n)
		var wg sync.WaitGroup
		for k := range n {
			rc := e.someone()
			wg.Go(func() {
				_, err := e.svc.ImportBoard(itestCtx(t), rc, titled(t, "One"), core.RootFolder, imported("uid:a", `{}`))
				got[k] = outcome(err)
			})
		}
		wg.Wait()
		made, refused := 0, 0
		for _, g := range got {
			switch {
			case g == "":
				made++
			case len(g) > 9 && g[:9] == "imported ":
				refused++
			}
		}
		if made != 1 || refused != n-1 {
			t.Errorf("answers %v", got)
		}
	})
}

// itest:board-import-replace.
func TestReplaceImported(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, u := itestCtx(t), e.someone()
		b := e.importAs(t, u, "One", core.RootFolder, "uid:a")
		replace := func(uid string, etag int64, title string) (core.SaveResult, string) {
			r, err := e.svc.ReplaceImport(ctx, u, uid, etag, titled(t, title), "", imported("uid:a", `{"of":"`+title+`"}`))
			return r, outcome(err)
		}
		records := func() int64 { return e.count(t, "board_imports") }
		r, got := replace(b.UID, 1, "Two")
		if got != "" || !r.Changed || r.Board.Version != 2 || r.Board.ETag != 2 || records() != 2 || e.reportOf(t, u, b.UID) != "Two" {
			t.Fatalf("replace: %s %+v, %d records, report %s", got, r, records(), e.reportOf(t, u, b.UID))
		}
		// The same spec: no version and no record (B4).
		if r, got := replace(b.UID, 2, "Two"); got != "" || r.Changed || r.Board.Version != 2 || records() != 2 {
			t.Errorf("an unchanged replace: %s %+v, %d records", got, r, records())
		}
		if l := e.lookupAs(t, u, "uid:a"); len(l) != 1 || l[0].Edited || l[0].ETag != 2 || l[0].Title != "Two" || l[0].Folder != core.RootFolder || l[0].Converter != 1 || l[0].Hash[0] != 7 {
			t.Errorf("lookup %+v", l)
		}
		// Edited between the read and the write: a stale ETag wins over everything.
		if _, err := e.svc.SaveBoard(ctx, u, b.UID, 2, titled(t, "Mine"), ""); err != nil {
			t.Fatal(err)
		}
		if _, got := replace(b.UID, 2, "Three"); got != "conflict" {
			t.Errorf("a stale replace: %s", got)
		}
		if _, got := replace(b.UID, 3, "Three"); got != "edited" {
			t.Errorf("the replace of an edited board: %s", got)
		}
		if l := e.lookupAs(t, u, "uid:a"); len(l) != 1 || !l[0].Edited {
			t.Errorf("lookup of an edited board %+v", l)
		}
		// The record of another source board (review r1, 3): neither with a new spec, nor with the same.
		other := e.importAs(t, u, "Other", core.RootFolder, "uid:b")
		for _, title := range []string{"Three", "Other"} {
			if _, got := replace(other.UID, 1, title); got != "other key" {
				t.Errorf("a replace with another key: %s", got)
			}
		}
		if l := e.lookupAs(t, u, "uid:a", "uid:b"); len(l) != 2 || l[1].UID != other.UID || l[1].Edited || records() != 3 {
			t.Errorf("after another key %+v, %d records", l, records())
		}
		plain := e.boardAs(t, u, "Plain", core.RootFolder)
		if _, got := replace(plain, 1, "Three"); got != "edited" {
			t.Errorf("the replace of a board that was never imported: %s", got)
		}
		if h, err := e.svc.GetBoard(ctx, u, b.UID); err != nil || h.Title != "Mine" || h.Version != 3 || records() != 3 {
			t.Errorf("after the refusals %q version %d, %d records", h.Title, h.Version, records())
		}
	})
}

// itest:board-import-shared (IA-029): what was imported in Personal stays its author's after the move to Shared.
func TestImportSharedLater(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, u1, u2 := itestCtx(t), e.someone(), e.someone()
		b := e.importAs(t, u1, "Mine", core.PersonalFolder, "uid:a")
		if err := e.svc.MoveBoard(ctx, u1, b.UID, core.BoardMove{Folder: core.RootFolder}); err != nil {
			t.Fatal(err)
		}
		if got, l := e.reportOf(t, u2, b.UID), e.lookupAs(t, u2, "uid:a"); got != "notFound" || len(l) != 0 {
			t.Errorf("the other user: report %s, lookup %+v", got, l)
		}
		if got, l := e.reportOf(t, u1, b.UID), e.lookupAs(t, u1, "uid:a"); got != "Mine" || len(l) != 1 || l[0].Edited {
			t.Errorf("the author: report %s, lookup %+v", got, l)
		}
		// The create's refusal goes by the lookup's rule (B3).
		if _, err := e.svc.ReplaceImport(ctx, u2, b.UID, 1, titled(t, "x"), "", imported("uid:a", `{}`)); outcome(err) != "edited" {
			t.Errorf("the other user's replace: %v", err)
		}
		if _, err := e.svc.ImportBoard(ctx, u1, titled(t, "x"), core.RootFolder, imported("uid:a", `{}`)); outcome(err) != "imported "+b.UID {
			t.Errorf("the author's second import: %v", err)
		}
		if _, err := e.svc.ReplaceImport(ctx, u1, b.UID, 1, titled(t, "Shared"), "", imported("uid:a", `{"of":"Shared"}`)); err != nil {
			t.Fatal(err)
		}
		if got, l := e.reportOf(t, u2, b.UID), e.lookupAs(t, u2, "uid:a"); got != "Shared" || len(l) != 1 || l[0].Edited {
			t.Errorf("after the replace: report %s, lookup %+v", got, l)
		}
		second := e.importAs(t, u1, "Second", core.PersonalFolder, "uid:b")
		if err := e.svc.MoveBoard(ctx, u1, second.UID, core.BoardMove{Folder: core.RootFolder}); err != nil {
			t.Fatal(err)
		}
		e.importAs(t, u2, "Theirs", core.RootFolder, "uid:b")
	})
}

// itest:board-import-hidden (IA-029, T11-002).
func TestImportHidden(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, u1, u2 := itestCtx(t), e.someone(), e.someone()
		b := e.importAs(t, u1, "Mine", core.PersonalFolder, "uid:a")
		other := *u2
		other.Org = e.newOrg(t, "org-b")
		for _, rc := range []*core.RequestCtx{u2, &other} {
			if got, l := e.reportOf(t, rc, b.UID), e.lookupAs(t, rc, "uid:a"); got != e.reportOf(t, rc, "nope") || got != "notFound" || len(l) != 0 {
				t.Errorf("report %s, lookup %+v", got, l)
			}
			if _, err := e.svc.ReplaceImport(ctx, rc, b.UID, 1, titled(t, "x"), "", imported("uid:a", `{}`)); !errors.Is(err, core.ErrNotFound) {
				t.Errorf("replace: %v", err)
			}
			e.importAs(t, rc, "Theirs", core.PersonalFolder, "uid:a")
			e.importAs(t, rc, "Ours", core.RootFolder, "uid:a")
			if l := e.lookupAs(t, rc, "uid:a", "uid:none"); len(l) != 2 {
				t.Errorf("own lookup %+v", l)
			}
		}
		if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM board_imports WHERE org_id = $1", uuid.UUID(e.org)); n != 3 {
			t.Errorf("%d records in the organisation, want 3", n)
		}
	})
}
