package store

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// unit:board-query-audience (#879, IA-029): every statement on boards, folders or saved queries (T11-028) says who it is for, so
// that a new one can't forget the Personal areas:
//
//	-- audience: viewer   what the viewer may see: it takes the viewer and compares it with owner_id
//	-- audience: shared   what everyone may see, so all of alerting: it compares owner_id with NULL
//	-- audience: system   not a read for a person; only the statements of systemStatements

// systemStatements are the statements that may say system: locks and writes after a visible read, and
// the tag repair, which answers nothing. InsertSavedQuery has no row to compare yet, and ShareLocalSavedQueries is the day sign-in is
// turned on, for nobody. The three Audit statements and LeaverBoards are the audit log's, which tells everything to administrators (ADR-0106).
var systemStatements = []string{
	"AuditFacts", "AuditSubjectOf", "AuditThings", "BoardsForMove", "DeleteFolder", "EnsurePersonalRoot", "EnsureRootFolder", "FolderInUse", "FreeBoardUID", "HoldFolder", "InsertBoard", "InsertBoardEvents", "InsertBoardVersion", "InsertFolder", "InsertSavedQuery", "KeepPrivateDeleted", "LeaverBoards", "LockBoardRow", "LockDeletedBoard", "LockFolderTree",
	"MoveBoardHead", "MoveFolderPaths", "RepairBoardTags", "ReparentBoards", "ReparentFolders", "ReturnBoard", "RootFolderID", "SetBoardFolder",
	"SetFolder", "SetFolderUID", "ShareBoards", "ShareLocalSavedQueries", "SoftDeleteBoard", "SubtreeFolders",
}

var (
	statementName = regexp.MustCompile(`(?m)^-- name: (\w+) `)
	audienceLine  = regexp.MustCompile(`(?m)^-- audience: (\w+)$`)
	areaTable     = regexp.MustCompile(`(?i)\b(from|join|update|into|,)\s+(only\s+)?(public\.)?"?(boards|folders|saved_queries)"?\b`)
	viewerOwner   = regexp.MustCompile(`owner_id = sqlc\.arg\(viewer\)`)
	sharedOwner   = regexp.MustCompile(`owner_id IS (NOT )?NULL`)
)

// audienceFaults is what is wrong with the statements of a query file.
func audienceFaults(sql string) []string {
	var out []string
	at := statementName.FindAllStringSubmatchIndex(sql, -1)
	for i, m := range at {
		end := len(sql)
		if i+1 < len(at) {
			end = at[i+1][0]
		}
		name, body := sql[m[2]:m[3]], sql[m[0]:end]
		var code []string
		for l := range strings.Lines(body) {
			if !strings.HasPrefix(strings.TrimSpace(l), "--") {
				code = append(code, l)
			}
		}
		stmt := strings.Join(code, "")
		audience := ""
		if a := audienceLine.FindStringSubmatch(body); a != nil {
			audience = a[1]
		}
		switch {
		case !areaTable.MatchString(stmt):
			if audience != "" {
				out = append(out, name+": an audience, but no board, folder or saved query")
			}
		case audience == "viewer" && !viewerOwner.MatchString(stmt):
			out = append(out, name+": for the viewer, but it doesn't compare the owner with one")
		case audience == "shared" && !sharedOwner.MatchString(stmt):
			out = append(out, name+": for shared boards, but it doesn't look at the owner")
		case audience == "system" && !slices.Contains(systemStatements, name):
			out = append(out, name+": not in systemStatements")
		case !slices.Contains([]string{"viewer", "shared", "system"}, audience):
			out = append(out, name+": no audience")
		}
	}
	return out
}

func TestBoardQueryAudience(t *testing.T) {
	files, err := filepath.Glob("../../queries/*.sql")
	if err != nil || len(files) == 0 {
		t.Fatalf("query files: %v, %v", files, err)
	}
	found := 0
	for _, f := range files {
		b, err := os.ReadFile(f) //nolint:gosec // our own query files
		if err != nil {
			t.Fatal(err)
		}
		found += len(audienceLine.FindAll(b, -1))
		for _, fault := range audienceFaults(string(b)) {
			t.Errorf("%s: %s", filepath.Base(f), fault)
		}
	}
	if found < 30 {
		t.Errorf("only %d statements name an audience", found)
	}
	// Planted statements.
	for sql, want := range map[string]string{
		"-- name: A :one\nSELECT 1 FROM boards;":                                                                          "A: no audience",
		"-- name: A :one\n-- audience: all\nSELECT 1 FROM x JOIN folders f ON true;":                                      "A: no audience",
		"-- name: A :one\n-- audience: viewer\nSELECT 1 FROM boards;":                                                     "A: for the viewer, but it doesn't compare the owner with one",
		"-- name: A :one\n-- audience: shared\n-- owner_id IS NULL\nSELECT 1 FROM boards;":                                "A: for shared boards, but it doesn't look at the owner",
		"-- name: A :one\n-- audience: system\nUPDATE boards SET uid = '';":                                               "A: not in systemStatements",
		"-- name: A :one\n-- audience: shared\nSELECT 1 FROM stars;":                                                      "A: an audience, but no board, folder or saved query",
		"-- name: A :one\n-- audience: viewer\nSELECT 1 FROM folders WHERE owner_id = sqlc.arg(viewer)::uuid;":            "",
		"-- name: A :one\n-- audience: shared\nSELECT 1 FROM folders WHERE owner_id IS NULL;\n-- name: B :one\nSELECT 1;": "",
		"-- name: A :one\nDELETE FROM saved_queries WHERE id = $1;":                                                       "A: no audience",
		"-- name: A :one\n-- audience: viewer\nSELECT 1 FROM saved_queries WHERE uid = $1;":                               "A: for the viewer, but it doesn't compare the owner with one",
		"-- name: A :one\n-- audience: system\nINSERT INTO saved_queries DEFAULT VALUES;":                                 "A: not in systemStatements",
	} {
		if got := strings.Join(audienceFaults(sql), "; "); got != want {
			t.Errorf("%q: %q, want %q", sql, got, want)
		}
	}
}

// TestNoBoardSQLInCode: a statement outside server/queries would escape TestBoardQueryAudience.
func TestNoBoardSQLInCode(t *testing.T) {
	stmt := regexp.MustCompile(`\b(FROM|JOIN|UPDATE|INTO)\s+(boards|folders|saved_queries)\b`)
	err := filepath.WalkDir("../..", func(path string, d fs.DirEntry, err error) error {
		// dbgen is made from the queries; incidentstest is a test's helper.
		if err != nil || d.IsDir() && (d.Name() == "dbgen" || d.Name() == "incidentstest") {
			if err == nil {
				err = fs.SkipDir
			}
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		b, err := os.ReadFile(path) //nolint:gosec // our own sources
		if err == nil && stmt.Match(b) {
			t.Errorf("%s has a statement on boards, folders or saved queries; put it into server/queries", path)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}
