//go:build itest

package boards

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// restored is what a restore answered, in words: "4 changed", "4 same", "stale at 4", "private", "newer 2", "/pointer key".
func restored(r core.SaveResult, err error) string {
	var ce *core.ConflictError
	var ue *core.VersionUnreadableError
	var ve *spec.ValidationError
	switch {
	case err == nil && r.Changed:
		return fmt.Sprint(r.Board.Version, " changed")
	case err == nil:
		return fmt.Sprint(r.Board.Version, " same")
	case errors.As(err, &ce):
		return fmt.Sprint("stale at ", ce.Current.Version)
	case errors.As(err, &ue):
		return fmt.Sprint(ue.Why, " ", ue.Version)
	case errors.As(err, &ve):
		return ve.Fields[0].Pointer + " " + ve.Fields[0].MessageKey
	case errors.Is(err, core.ErrVersionPrivate):
		return "private"
	case errors.Is(err, core.ErrNotFound):
		return "not found"
	}
	return err.Error()
}

// written is every row that a board write makes or changes.
func (e *env) written(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, e.db.SuperURL, `SELECT md5((SELECT string_agg(b::text, ',' ORDER BY id) FROM boards b) || (SELECT string_agg(v::text, ',' ORDER BY board_id, version) FROM board_versions v)
		|| coalesce((SELECT string_agg(v::text, ',' ORDER BY id) FROM board_events v), '') || (SELECT count(*) FROM audit_events))`)
}

// between is a source of specs that runs f once it has read, outside any transaction: what others do between the two halves of a restore.
type between struct {
	versionSpecs
	f func()
}

func (s *between) Read(ctx context.Context, rc *core.RequestCtx, board uuid.UUID, versions []int64) (map[int64]store.StoredSpec, error) {
	out, err := s.versionSpecs.Read(ctx, rc, board, versions)
	if f := s.f; f != nil {
		s.f = nil
		f()
	}
	return out, err
}

// itest:versions-diff-restore, its writing half (SRF-023, ENT-022, T11-006): after three saves, restoring the first makes the fourth, equal to it.
func TestBoardRestore(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, ben := itestCtx(t), e.someone(), e.someone()
		first, err := e.svc.CreateBoardIn(ctx, ada, withQuery("Shop", "a"), core.RootFolder)
		if err != nil {
			t.Fatal(err)
		}
		b := first.UID
		e.saveAs(t, ada, b, withQuery("Shop", "a2", "b"), "")
		e.saveAs(t, ada, b, withQuery("Checkout", "a2", "b"), "")

		before := e.written(t)
		p, err := e.svc.PreviewBoardRestore(ctx, ben, b, 1)
		const facts = `{"items":[{"did":"changed","from":"Checkout","to":"Shop","what":"title"},{"did":"removed","id":"p-1","name":"Panel 1","what":"panel"},{"did":"changed","id":"p-0","name":"Panel 0","parts":["query"],"what":"panel"}],"more":0}`
		if err != nil || p.Version != 1 || p.Same || p.Private || string(p.Changes) != facts || len(p.Rules) != 0 || p.RulesHidden {
			t.Errorf("the preview: %+v %s, %v", p, p.Changes, err)
		}
		if p, err := e.svc.PreviewBoardRestore(ctx, ben, b, 3); err != nil || !p.Same || string(p.Changes) != `{"items":[],"more":0}` {
			t.Errorf("the preview of the live version: %+v, %v", p, err)
		}
		if e.written(t) != before {
			t.Error("a preview wrote something")
		}

		audits := e.count(t, "audit_events")
		res, err := e.svc.RestoreBoardVersion(ctx, ben, b, 1, 3, core.BoardRestore{Message: "it was better"})
		if got := restored(res, err); got != "4 changed" {
			t.Fatalf("restore 1: %s", got)
		}
		if res.Board.ETag != 4 || res.Board.Title != "Shop" || string(res.Board.Spec) != string(first.Spec) {
			t.Errorf("the board is %+v", res.Board)
		}
		if got := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(DISTINCT content_hash) FROM board_versions WHERE version IN (1, 4)"); got != 1 {
			t.Error("versions 1 and 4 differ")
		}
		v := e.historyAs(t, ben, b, 0, 1).Items[0]
		if v.Version != 4 || v.Source != "restore" || v.RestoredFrom != 1 || v.Message != "it was better" || v.Author.ID != ben.Actor.ID || string(v.Changes) != facts || v.Private {
			t.Errorf("version 4: %+v %s", v, v.Changes)
		}
		if n := e.count(t, "audit_events"); n != audits+1 {
			t.Errorf("%d audit events, want one more than %d", n, audits)
		}
		if got := storetest.QueryString(t, e.db.SuperURL, "SELECT action || ' ' || resource_id || ' ' || (diff::text LIKE '%Checkout%' OR diff::text LIKE '%"+`"/title"`+"%')::text FROM audit_events ORDER BY at DESC, id DESC LIMIT 1"); got != "board.restore "+b+" true" {
			t.Errorf("the audit event: %s", got)
		}
		// Undo is another restore.
		if got := restored(e.svc.RestoreBoardVersion(ctx, ben, b, 3, 4, core.BoardRestore{})); got != "5 changed" {
			t.Errorf("Undo: %s", got)
		}
		// With a token the source is the same, and in Personal the audit log has no patch.
		mine := e.boardAs(t, ada, "a", core.PersonalFolder)
		e.saveAs(t, ada, mine, titled(t, "b"), "")
		ada.Actor.Token = uuid.New()
		if got := restored(e.svc.RestoreBoardVersion(ctx, ada, mine, 1, 2, core.BoardRestore{})); got != "3 changed" {
			t.Errorf("in Personal: %s", got)
		}
		if got := storetest.QueryString(t, e.db.SuperURL, "SELECT a.action || ' ' || coalesce(a.diff::text, 'none') || ' ' || (SELECT v.source FROM board_versions v JOIN boards b ON b.id = v.board_id WHERE b.uid = $1 AND v.version = 3) FROM audit_events a WHERE a.resource_id = $1 ORDER BY a.at DESC, a.id DESC LIMIT 1", mine); !strings.HasPrefix(got, "board.restore [{") || !strings.HasSuffix(got, " restore") {
			t.Errorf("of a restore in Personal: %s", got)
		}
	})
}

// itest:board-restore-conflict (T11-005).
func TestBoardRestoreConflict(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, ben := itestCtx(t), e.someone(), e.someone()
		b := e.boardAs(t, ada, "a", core.RootFolder)
		e.saveAs(t, ada, b, titled(t, "b"), "")
		e.saveAs(t, ben, b, titled(t, "c"), "")
		do := func(n, etag int64) string {
			t.Helper()
			return restored(e.svc.RestoreBoardVersion(ctx, ada, b, n, etag, core.BoardRestore{}))
		}
		before := e.written(t)
		if got := do(1, 2); got != "stale at 3" {
			t.Errorf("a stale ETag: %s", got)
		}
		if got := do(3, 1); got != "3 same" {
			t.Errorf("the live version with a stale ETag: %s", got)
		}
		if e.written(t) != before {
			t.Error("a refused restore wrote something")
		}

		// One request sent many times at once.
		var wg sync.WaitGroup
		got := make([]string, 6)
		for i := range got {
			wg.Add(1)
			go func() {
				defer wg.Done()
				got[i] = restored(e.svc.RestoreBoardVersion(ctx, ada, b, 1, 3, core.BoardRestore{}))
			}()
		}
		wg.Wait()
		if s := strings.Join(got, ","); strings.Count(s, "4 changed") != 1 || strings.Count(s, "4 same") != 5 {
			t.Errorf("sent six times: %s", s)
		}

		// A save between reading the version and the restore.
		src := &between{versionSpecs: e.svc.specs, f: func() { e.saveAs(t, ben, b, titled(t, "d"), "") }}
		e.svc.specs = src
		if got := do(2, 4); got != "stale at 5" {
			t.Errorf("after a save meanwhile: %s", got)
		}
		// The board went out of sight meanwhile.
		src.f = func() {
			if err := e.svc.MoveBoard(ctx, ben, b, core.BoardMove{Folder: core.PersonalFolder, Confirm: true}); err != nil {
				t.Error(err)
			}
		}
		if got := do(2, 5); got != "not found" {
			t.Errorf("after Ben took the board: %s", got)
		}
		// Its uid went to another board meanwhile, which has a version of that number too.
		old, err := e.svc.CreateBoardAs(ctx, ada, titled(t, "old"), core.RootFolder, "shop")
		if err != nil {
			t.Fatal(err)
		}
		e.saveAs(t, ada, "shop", titled(t, "old 2"), "")
		src.f = func() {
			if err := e.svc.DeleteBoard(ctx, ben, "shop", old.ETag+1); err != nil {
				t.Error(err)
			}
			if _, err := e.svc.CreateBoardAs(ctx, ben, titled(t, "new"), core.RootFolder, "shop"); err != nil {
				t.Error(err)
			}
		}
		if got := restored(e.svc.RestoreBoardVersion(ctx, ada, "shop", 1, 4, core.BoardRestore{})); got != "not found" {
			t.Errorf("into another board of the uid: %s", got)
		}
		if h, err := e.svc.GetBoard(ctx, ada, "shop"); err != nil || h.Title != "new" || h.Version != 1 {
			t.Errorf("the new board is %+v, %v", h, err)
		}
	})
}

// itest:board-restore-checks: a restore is refused as a save is, and a version that can't be read names itself.
func TestBoardRestoreChecks(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, ben := itestCtx(t), e.someone(), e.someone()
		b := e.boardAs(t, ada, "1", core.RootFolder)
		for i := 2; i <= 6; i++ {
			e.saveAs(t, ada, b, titled(t, fmt.Sprint(i)), "")
		}
		set := func(n int, what string, args ...any) {
			t.Helper()
			storetest.Exec(t, e.db.SuperURL, "UPDATE board_versions SET "+what+" WHERE board_id = (SELECT id FROM boards WHERE uid = $1) AND version = $2", append([]any{b, n}, args...)...)
		}
		set(1, "schema_version = 1, spec = $3", fixture(t, "v1-minimal.json"))
		set(2, "schema_version = 9999")
		set(3, `spec = '{"title": "d", "odd": 1}'`)
		zoned, err := spec.Canonical(clockSpec(t, "Z", []string{"Gone/Zone"}))
		if err != nil {
			t.Fatal(err)
		}
		set(4, "spec = $3", zoned)
		try := func(n, etag int64) string {
			t.Helper()
			return restored(e.svc.RestoreBoardVersion(ctx, ada, b, n, etag, core.BoardRestore{}))
		}
		preview := func(n int64) string {
			t.Helper()
			_, err := e.svc.PreviewBoardRestore(ctx, ada, b, n)
			return restored(core.SaveResult{}, err)
		}
		before := e.written(t)
		for n, want := range map[int64]string{2: "newer 2", 3: "invalid 3", 4: "/panels/0/vis/options/zones/0/tz board.options.zones.invalid", 7: "not found"} {
			if got := try(n, 6); got != want {
				t.Errorf("version %d: %s, want %s", n, got, want)
			}
			if got := preview(n); n != 4 && got != want {
				t.Errorf("the preview of version %d: %s, want %s", n, got, want)
			}
		}
		if e.written(t) != before {
			t.Error("a refused restore wrote something")
		}
		// A spec of the first schema is written in today's.
		if got := try(1, 6); got != "7 changed" {
			t.Fatalf("a version of schema 1: %s", got)
		}
		if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT schema_version FROM board_versions v JOIN boards b ON b.id = v.board_id WHERE b.uid = $1 AND v.version = 7", b); n != spec.BoardSchemaVersion {
			t.Errorf("it is of schema %d", n)
		}
		// The live board itself by a newer release: nothing is written, earlier ones stay readable.
		set(7, "schema_version = 9999")
		for _, etag := range []int64{7, 1} {
			if got := try(5, etag); got != "newer 7" {
				t.Errorf("over a newer live board, ETag %d: %s", etag, got)
			}
		}
		if got := preview(5); got != "newer 7" {
			t.Errorf("the preview over a newer live board: %s", got)
		}
		if v, err := e.svc.GetBoardVersion(ctx, ada, b, 5); err != nil || v.Spec == nil {
			t.Errorf("an earlier version: %+v, %v", v, err)
		}

		// Written in Personal, restored where others can open the board: only with a word, and only by who sees it.
		mine := e.boardAs(t, ada, "secret", core.PersonalFolder)
		e.saveAs(t, ada, mine, titled(t, "ready"), "")
		if p, err := e.svc.PreviewBoardRestore(ctx, ada, mine, 1); err != nil || p.Private {
			t.Errorf("the preview in her own Personal: %+v, %v", p, err)
		}
		one := int64(1)
		if err := e.svc.MoveBoard(ctx, ada, mine, core.BoardMove{Folder: core.RootFolder, Shares: &one}); err != nil {
			t.Fatal(err)
		}
		if p, err := e.svc.PreviewBoardRestore(ctx, ada, mine, 1); err != nil || !p.Private {
			t.Errorf("the preview in Shared: %+v, %v", p, err)
		}
		before = e.written(t)
		if got := restored(e.svc.RestoreBoardVersion(ctx, ada, mine, 1, 2, core.BoardRestore{})); got != "private" {
			t.Errorf("without a word: %s", got)
		}
		for _, r := range []core.BoardRestore{{}, {ShowPrivate: true}} {
			if got := restored(e.svc.RestoreBoardVersion(ctx, ben, mine, 1, 2, r)); got != "not found" {
				t.Errorf("by Ben: %s", got)
			}
		}
		if _, err := e.svc.PreviewBoardRestore(ctx, ben, mine, 1); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("Ben's preview: %v", err)
		}
		if e.written(t) != before {
			t.Error("a refused restore of what is private wrote something")
		}
		if got := restored(e.svc.RestoreBoardVersion(ctx, ada, mine, 1, 2, core.BoardRestore{ShowPrivate: true})); got != "3 changed" {
			t.Errorf("with a word: %s", got)
		}
		if p := e.historyAs(t, ben, mine, 0, 50); numbers(p) != "3 2b" {
			t.Errorf("Ben sees %s", numbers(p))
		}
		// Sent again it needs no word, as nothing is written; nor does it say that one is needed.
		if got := restored(e.svc.RestoreBoardVersion(ctx, ada, mine, 1, 2, core.BoardRestore{})); got != "3 same" {
			t.Errorf("sent again without a word: %s", got)
		}
		if p, err := e.svc.PreviewBoardRestore(ctx, ada, mine, 1); err != nil || !p.Same || p.Private {
			t.Errorf("the preview of what the board already is: %+v, %v", p, err)
		}
		// Version 2 came to Shared: everybody has seen it, so nobody is asked. So it stays after the board was away.
		for i, rc := range []*core.RequestCtx{ben, ada} {
			if p, err := e.svc.PreviewBoardRestore(ctx, rc, mine, 2); err != nil || p.Private || p.Same {
				t.Errorf("the preview of what was live in Shared: %+v, %v", p, err)
			}
			if got := restored(e.svc.RestoreBoardVersion(ctx, rc, mine, 2, int64(3+2*i), core.BoardRestore{})); got != fmt.Sprint(4+2*i, " changed") {
				t.Errorf("what was live in Shared: %s", got)
			}
			e.saveAs(t, ben, mine, titled(t, fmt.Sprint("after ", i)), "")
		}
		if err := e.svc.MoveBoard(ctx, ada, mine, core.BoardMove{Folder: core.PersonalFolder, Confirm: true}); err != nil {
			t.Fatal(err)
		}
		e.saveAs(t, ada, mine, titled(t, "private again"), "")
		e.saveAs(t, ada, mine, titled(t, "shared again"), "")
		if err := e.svc.MoveBoard(ctx, ada, mine, core.BoardMove{Folder: core.RootFolder, Shares: &one}); err != nil {
			t.Fatal(err)
		}
		for n, want := range map[int64]bool{1: true, 2: false, 8: true} {
			if p, err := e.svc.PreviewBoardRestore(ctx, ada, mine, n); err != nil || p.Private != want {
				t.Errorf("after the board was away, version %d: %+v, %v", n, p, err)
			}
		}
		// A deleted board is brought back first.
		if err := e.svc.DeleteBoard(ctx, ada, mine, 9); err != nil {
			t.Fatal(err)
		}
		if got := restored(e.svc.RestoreBoardVersion(ctx, ada, mine, 2, 10, core.BoardRestore{ShowPrivate: true})); got != "not found" {
			t.Errorf("of a deleted board: %s", got)
		}
	})
}
