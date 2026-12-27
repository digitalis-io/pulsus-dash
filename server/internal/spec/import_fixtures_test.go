package spec

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// TestImportFixtures (#888, unit:import-fixtures): the boards that the client's importer makes of the shared
// fixtures pass this validator. With PULSUS_BOARD_DIR it checks every *.board.json of that directory too, which
// `npm run import-boards -- … --out` writes.
func TestImportFixtures(t *testing.T) {
	check := func(t *testing.T, name string, raw []byte) {
		t.Helper()
		_, err := ParseNewBoard(raw)
		var ve *ValidationError
		if errors.As(err, &ve) {
			t.Errorf("%s: %+v", name, ve.Fields)
		} else if err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	files, err := filepath.Glob(filepath.Join("..", "..", "..", "api", "fixtures", "dashboard-import", "*.json"))
	if err != nil || len(files) < 10 {
		t.Fatalf("%d fixtures, %v", len(files), err)
	}
	for _, f := range files {
		raw, err := os.ReadFile(f) //nolint:gosec // the repository's own fixtures
		if err != nil {
			t.Fatal(err)
		}
		var x struct {
			Boards []struct{ Spec json.RawMessage }
		}
		if err := json.Unmarshal(raw, &x); err != nil || len(x.Boards) == 0 {
			t.Errorf("%s: %d boards, %v", filepath.Base(f), len(x.Boards), err)
		}
		for _, b := range x.Boards {
			check(t, filepath.Base(f), b.Spec)
		}
	}
	dir := os.Getenv("PULSUS_BOARD_DIR")
	if dir == "" {
		return
	}
	boards, err := filepath.Glob(filepath.Join(dir, "*.board.json"))
	if err != nil || len(boards) == 0 {
		t.Fatalf("%d boards in PULSUS_BOARD_DIR, %v", len(boards), err)
	}
	for _, f := range boards {
		raw, err := os.ReadFile(f) //nolint:gosec // the directory the caller names
		if err != nil {
			t.Fatal(err)
		}
		check(t, filepath.Base(f), raw)
	}
	t.Logf("%d boards of PULSUS_BOARD_DIR checked", len(boards))
}
