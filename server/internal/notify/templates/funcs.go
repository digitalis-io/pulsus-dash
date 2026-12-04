package templates

import (
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
)

// errArgs is a function or method called with arguments it does not take (exec).
var errArgs = errors.New("templates: wrong arguments")

// funcs are the notification functions (T16 §4.11): lensLink, causalSentence, truncate and
// chartImage (empty until chart images, ALR-066).
func funcs() []gotmpl.Func {
	return []gotmpl.Func{
		{Name: "lensLink", Fn: fnLensLink},
		{Name: "causalSentence", Fn: fnCausalSentence},
		{Name: "truncate", Fn: fnTruncate},
		{Name: "chartImage", Fn: fnChartImage},
	}
}

func alertArg(v any) (*Alert, bool) {
	switch a := v.(type) {
	case *Alert:
		return a, true
	case Alert:
		return &a, true
	}
	return nil, false
}

// LensLink is an alert's Alert Lens link: "" without a generator URL, else the URL with fp, from
// (StartsAt − 1 h, ms) and to (EndsAt + 15 min, ms, or "now" while firing).
func LensLink(a *Alert) string {
	if a.GeneratorURL == "" {
		return ""
	}
	var b strings.Builder
	appendLensLink(&b, a)
	return b.String()
}

func lensLinkLen(a *Alert) int {
	n := len(a.GeneratorURL) + len("?fp=") + len(a.Fingerprint) + len("&from=") + 20 + len("&to=") + 20
	return n
}

func appendLensLink(b *strings.Builder, a *Alert) {
	b.WriteString(a.GeneratorURL)
	if strings.Contains(a.GeneratorURL, "?") {
		b.WriteByte('&')
	} else {
		b.WriteByte('?')
	}
	b.WriteString("fp=")
	b.WriteString(a.Fingerprint)
	b.WriteString("&from=")
	var num [24]byte
	b.Write(strconv.AppendInt(num[:0], a.StartsAt.Add(-time.Hour).UnixMilli(), 10))
	b.WriteString("&to=")
	if a.EndsAt.IsZero() {
		b.WriteString("now")
	} else {
		b.Write(strconv.AppendInt(num[:0], a.EndsAt.Add(15*time.Minute).UnixMilli(), 10))
	}
}

func fnLensLink(c *gotmpl.Call, args []any) (any, error) {
	if len(args) != 1 {
		return nil, errArgs
	}
	a, ok := alertArg(args[0])
	if !ok {
		return nil, errArgs
	}
	if a.GeneratorURL == "" {
		return "", nil
	}
	b, err := c.Exact(lensLinkLen(a))
	if err != nil {
		return nil, err
	}
	appendLensLink(b, a)
	return b.String(), nil
}

func fnCausalSentence(c *gotmpl.Call, args []any) (any, error) {
	if len(args) != 1 {
		return nil, errArgs
	}
	d, ok := args[0].(*Data)
	if !ok {
		return nil, errArgs
	}
	return c.Str(d.RCA.Sentence)
}

// Truncate cuts s to at most n runes; a cut keeps n − 1 runes and "…".
func Truncate(s string, n int) string {
	if n <= 0 {
		return ""
	}
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	i := 0
	for k := 0; k < n-1; k++ {
		_, size := utf8.DecodeRuneInString(s[i:])
		i += size
	}
	return s[:i] + "…"
}

func fnTruncate(c *gotmpl.Call, args []any) (any, error) {
	if len(args) != 2 {
		return nil, errArgs
	}
	var n int
	switch x := args[0].(type) {
	case int:
		n = x
	case int64:
		n = int(x)
	default:
		return nil, errArgs
	}
	s, ok := args[1].(string)
	if !ok {
		return nil, errArgs
	}
	if err := c.Alloc(len(s) + 3 + 16); err != nil {
		return nil, err
	}
	return Truncate(s, n), nil
}

func fnChartImage(_ *gotmpl.Call, _ []any) (any, error) { return "", nil }

// Funcs is the notification function table (the allocation probes use it).
func Funcs() []gotmpl.Func { return funcs() }
