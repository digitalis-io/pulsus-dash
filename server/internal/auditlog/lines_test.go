package auditlog

import (
	"errors"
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

// fullFile takes half of what is written, or doesn't sync; other, if set, writes behind that.
type fullFile struct {
	*os.File
	noSync bool
	other  string
}

var errFull = errors.New("full")

func (f fullFile) Write(b []byte) (int, error) {
	if !f.noSync {
		b = b[:len(b)/2]
	}
	n, err := f.File.Write(b)
	if err == nil && f.other != "" {
		_, err = f.WriteString(f.other)
	}
	if err == nil && !f.noSync {
		err = errFull
	}
	return n, err
}

func (f fullFile) Sync() error { return errFull }

// unit:audit-line-full (ENT-019): what a full disk has of a batch goes again, so that no try adds to it, but for what somebody else wrote behind it.
func TestLineFileFull(t *testing.T) {
	for _, c := range []struct {
		f    fullFile
		want string
	}{{fullFile{}, "old\n"}, {fullFile{noSync: true}, "old\n"}, {fullFile{other: "x\n"}, "old\n12x\n"}} {
		path := filepath.Join(t.TempDir(), "audit.log")
		if err := os.WriteFile(path, []byte("old\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		f, err := os.OpenFile(path, os.O_RDWR|os.O_APPEND, 0o600) // #nosec G304 -- the test's own file
		if err != nil {
			t.Fatal(err)
		}
		c.f.File = f
		if err := addLines(c.f, [][]byte{[]byte("123\n")}); !errors.Is(err, errFull) {
			t.Error(err)
		}
		_ = f.Close()
		if b, err := os.ReadFile(path); err != nil || string(b) != c.want { // #nosec G304 -- the test's own file
			t.Errorf("%+v leaves %q, %v; want %q", c.f, b, err, c.want)
		}
	}
}
