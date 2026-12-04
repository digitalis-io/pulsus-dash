package gotmpl_test

import (
	"context"
	"errors"
	"math"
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

// TestArithmeticRange (#573 review r1 #11): integer overflow and non-finite floats fail; the
// representable boundary results do not.
func TestArithmeticRange(t *testing.T) {
	data := map[string]any{"Min": int64(math.MinInt64), "Max": int64(math.MaxInt64), "Big": 1.7e308}
	for src, want := range map[string]string{
		`{{ sub .Min .Min }}`: "0", `{{ sub .Max .Max }}`: "0", `{{ add .Min .Max }}`: "-1", `{{ sub -1 .Min }}`: "9223372036854775807",
		`{{ sub 0 .Min }}`: "exec", `{{ add .Max 1 }}`: "exec", `{{ sub .Min 1 }}`: "exec", `{{ add .Big .Big }}`: "exec",
		`{{ sub 0.0 .Big }}`: "-1.7e+308",
	} {
		s, err := gotmpl.Parse(map[string]string{"t": src}, nil)
		if err != nil {
			t.Fatal(err)
		}
		out, err := s.Execute(context.Background(), "t", data, gotmpl.Options{})
		var te *gotmpl.Error
		if errors.As(err, &te) {
			out = string(te.Code)
		}
		if out != want {
			t.Errorf("%s = %q, want %q", src, out, want)
		}
	}
}

// TestUndefinedAssignment (#573 review r5 #3): assigning to a variable never declared is an exec
// error, in a plain assignment and in a range's.
func TestUndefinedAssignment(t *testing.T) {
	for _, src := range []string{`{{ $missing = "x" }}ok`, `{{ range $i = .L }}{{ end }}ok`, `{{ range $i, $e = .L }}{{ end }}ok`} {
		s, err := gotmpl.Parse(map[string]string{"t": src}, nil)
		if err != nil {
			t.Fatal(err)
		}
		out, err := s.Execute(context.Background(), "t", map[string]any{"L": []string{"a"}}, gotmpl.Options{})
		var te *gotmpl.Error
		if !errors.As(err, &te) || te.Code != gotmpl.CodeExec || out != "" {
			t.Errorf("%s: %q %v, want exec and no output", src, out, err)
		}
	}
}
