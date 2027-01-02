package auditlog

import (
	"os"
	"path/filepath"
	"testing"
)

// unit:audit-line-file (ENT-019): lines are added to a file that only its owner reads; one that was moved away is made anew; a line that was cut off doesn't take the next one with it.
func TestLineFile(t *testing.T) {
	dir := t.TempDir()
	to := LineTo{File: filepath.Join(dir, "audit.log")}
	write := func(lines ...string) {
		t.Helper()
		var all [][]byte
		for _, l := range lines {
			all = append(all, []byte(l))
		}
		if err := to.write(all); err != nil {
			t.Fatal(err)
		}
	}
	has := func(path, want string) {
		t.Helper()
		if b, err := os.ReadFile(path); err != nil || string(b) != want { // #nosec G304 -- the test's own file
			t.Errorf("%s has %q, %v; want %q", path, b, err, want)
		}
	}
	write("a\n", "b\n")
	write("c\n")
	has(to.File, "a\nb\nc\n")
	if st, err := os.Stat(to.File); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("the file is %v, %v", st.Mode(), err)
	}
	if err := os.Rename(to.File, to.File+".1"); err != nil {
		t.Fatal(err)
	}
	write("d\n")
	has(to.File+".1", "a\nb\nc\n")
	has(to.File, "d\n")
	if err := os.WriteFile(to.File, []byte("d\n{\"cut"), 0o600); err != nil {
		t.Fatal(err)
	}
	write("e\n")
	has(to.File, "d\n{\"cut\ne\n")
	for _, bad := range []string{dir, filepath.Join(dir, "none", "audit.log"), os.DevNull} {
		if err := (LineTo{File: bad}).write([][]byte{[]byte("x\n")}); err == nil {
			t.Errorf("%s takes lines", bad)
		}
	}
}
