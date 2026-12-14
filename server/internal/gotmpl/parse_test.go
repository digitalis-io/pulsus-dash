package gotmpl

import (
	"errors"
	"reflect"
	"testing"
)

// TestSetInspect (ALR-064, #628 §3.3): a source's shape is its name and defines, and every name
// its {{template}} actions call; a syntax error is parse and a forbidden function forbidden, and
// the set is unchanged.
func TestSetInspect(t *testing.T) {
	s, err := Parse(map[string]string{"base": "x"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	sh, err := s.Inspect("lib1", `{{define "a.x"}}{{template "b.y" .}}{{end}}{{template "c" .}}`)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(sh.Provides, []string{"a.x", "lib1"}) || !reflect.DeepEqual(sh.Calls, []string{"b.y", "c"}) {
		t.Errorf("shape %+v, want provides [a.x lib1] calls [b.y c]", sh)
	}
	if s.Has("lib1") || s.Has("a.x") {
		t.Error("Inspect changed the set")
	}
	// A call repeated, inside every control structure, is listed once.
	sh, err = s.Inspect("t", `{{if .}}{{template "z" .}}{{else}}{{template "z"}}{{end}}{{range .}}{{template "y" .}}{{end}}{{with .}}{{template "x"}}{{end}}`)
	if err != nil || !reflect.DeepEqual(sh.Calls, []string{"x", "y", "z"}) || !reflect.DeepEqual(sh.Provides, []string{"t"}) {
		t.Errorf("control structures: %+v %v", sh, err)
	}
	for src, code := range map[string]Code{"{{": CodeParse, "{{now}}": CodeForbidden} {
		_, err := s.Inspect("t", src)
		var te *Error
		if !errors.As(err, &te) || te.Code != code {
			t.Errorf("%q: %v, want %s", src, err, code)
		}
	}
}
