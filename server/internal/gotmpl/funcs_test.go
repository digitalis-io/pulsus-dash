package gotmpl_test

import (
	"errors"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
)

func parseCode(src string) gotmpl.Code {
	_, err := gotmpl.Parse(map[string]string{"t": src}, nil)
	var te *gotmpl.Error
	if errors.As(err, &te) {
		return te.Code
	}
	if err != nil {
		return "other"
	}
	return ""
}

// TestSandboxFuncs: the clock and reflection are forbidden, the environment and files do not
// exist, and printf takes only a literal format of the narrowed verbs, flags and widths.
func TestSandboxFuncs(t *testing.T) {
	for src, want := range map[string]gotmpl.Code{
		`{{now}}`:                       gotmpl.CodeForbidden,
		`{{since .T}}`:                  gotmpl.CodeForbidden,
		`{{call .F}}`:                   gotmpl.CodeForbidden,
		`{{env "HOME"}}`:                gotmpl.CodeParse,
		`{{readFile "/etc/passwd"}}`:    gotmpl.CodeParse,
		`{{printf "%+q" .S}}`:           gotmpl.CodeForbidden,
		`{{printf "%#x" .S}}`:           gotmpl.CodeForbidden,
		`{{printf "% d" 1}}`:            gotmpl.CodeForbidden,
		`{{printf "%*d" 3 1}}`:          gotmpl.CodeForbidden,
		`{{printf "%[1]d" 1}}`:          gotmpl.CodeForbidden,
		`{{printf "%p" .}}`:             gotmpl.CodeForbidden,
		`{{printf "%e" 1.5}}`:           gotmpl.CodeForbidden,
		`{{printf "%4097d" 1}}`:         gotmpl.CodeForbidden,
		`{{printf "%.4097f" 1.0}}`:      gotmpl.CodeForbidden,
		`{{printf .Fmt 1}}`:             gotmpl.CodeForbidden,
		`{{.F | printf}}`:               gotmpl.CodeForbidden,
		`{{$f := "%d"}}{{printf $f 1}}`: gotmpl.CodeForbidden,
		`{{index printf 0}}`:            gotmpl.CodeForbidden,
		`{{printf "%4096d" 1}}`:         "",
		`{{printf "%-08.3f|%5s|%x|%q|%v|%%" 1.5 "a" 255 "b" .}}`: "",
		`{{"x" | printf "%s"}}`:                                  "",
	} {
		if got := parseCode(src); got != want {
			t.Errorf("%s: code %q, want %q", src, got, want)
		}
	}
}
