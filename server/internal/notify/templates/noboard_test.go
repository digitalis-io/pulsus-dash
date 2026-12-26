package templates

import (
	"encoding/json"
	"io/fs"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
)

// unit:notify-no-board (#879, ALR-101): a message goes to other people, so neither what a template can
// read nor a default text holds a board's title, uid or address.
func TestNotifyNoBoard(t *testing.T) {
	board := regexp.MustCompile(`(?i)board|panel`)
	seen := map[reflect.Type]bool{}
	fields := 0
	var walk func(rt reflect.Type, at string)
	walk = func(rt reflect.Type, at string) {
		switch rt.Kind() {
		case reflect.Pointer, reflect.Slice, reflect.Array, reflect.Map:
			walk(rt.Elem(), at)
		case reflect.Struct:
			if seen[rt] || !strings.Contains(rt.PkgPath(), "/notify") {
				return
			}
			seen[rt] = true
			for f := range rt.Fields() {
				fields++
				if board.MatchString(f.Name) || board.MatchString(string(f.Tag)) {
					t.Errorf("%s.%s names a board or panel", at, f.Name)
				}
				walk(f.Type, at+"."+f.Name)
			}
		}
	}
	walk(reflect.TypeFor[Data](), "Data")
	walk(reflect.TypeFor[model.Notification](), "Notification")
	if fields < 30 {
		t.Errorf("only %d fields looked at", fields)
	}
	b, err := json.Marshal(Sample())
	if err != nil || board.Match(b) {
		t.Errorf("the sample %s, %v", b, err)
	}
	files := 0
	err = fs.WalkDir(defaultFS, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		files++
		text, err := fs.ReadFile(defaultFS, path)
		if m := board.Find(text); m != nil {
			t.Errorf("%s says %q", path, m)
		}
		return err
	})
	if err != nil || files == 0 {
		t.Errorf("%d default templates, %v", files, err)
	}
}
