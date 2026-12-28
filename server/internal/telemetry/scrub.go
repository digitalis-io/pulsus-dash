package telemetry

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"
)

// The scrub rules of T18-030 (#571 §4.6), applied in order to the message and to every string,
// error and fmt.Stringer attribute: credentials in a URL's userinfo, access tokens, bearer tokens, key=value or
// key: value credentials, and the chat incoming-webhook path. Defence in depth: secret values
// never reach a logger by construction (secrets.Plain, secrets.SendError).
var scrubRules = []struct {
	re   *regexp.Regexp
	repl string
}{
	{regexp.MustCompile(`([A-Za-z][A-Za-z0-9+.-]*://)[^/\s@]+@`), "${1}[redacted]@"},
	{regexp.MustCompile(`(?i)pulsus_(sa|pat)_[0-9A-Za-z]+`), "pulsus_${1}_[redacted]"}, // access tokens (#60), before what may cut them
	{regexp.MustCompile(`(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+`), "Bearer [redacted]"},
	{regexp.MustCompile(`(?i)\b(authorization|password|passwd|secret|token|api[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',;&]+`), "${1}${2}[redacted]"},
	{regexp.MustCompile(`/services/[A-Z0-9]{6,}/[A-Z0-9]{6,}/[A-Za-z0-9]{16,}`), "/services/[redacted]"},
}

// ScrubText applies the scrub rules to s.
func ScrubText(s string) string {
	for _, r := range scrubRules {
		s = r.re.ReplaceAllString(s, r.repl)
	}
	return s
}

// scrubHandler rewrites every record's message and attributes with ScrubText before the wrapped
// handler formats it.
type scrubHandler struct{ next slog.Handler }

func (h scrubHandler) Enabled(ctx context.Context, l slog.Level) bool { return h.next.Enabled(ctx, l) }

func (h scrubHandler) Handle(ctx context.Context, r slog.Record) error {
	out := slog.NewRecord(r.Time, r.Level, ScrubText(r.Message), r.PC)
	r.Attrs(func(a slog.Attr) bool {
		out.AddAttrs(scrubAttr(a))
		return true
	})
	return h.next.Handle(ctx, out)
}

func (h scrubHandler) WithAttrs(as []slog.Attr) slog.Handler {
	scrubbed := make([]slog.Attr, len(as))
	for i, a := range as {
		scrubbed[i] = scrubAttr(a)
	}
	return scrubHandler{next: h.next.WithAttrs(scrubbed)}
}

func (h scrubHandler) WithGroup(name string) slog.Handler {
	return scrubHandler{next: h.next.WithGroup(name)}
}

// scrubAttr resolves LogValuers (secrets.Plain redacts itself here) and scrubs strings, errors
// and Stringers, recursing into groups.
func scrubAttr(a slog.Attr) slog.Attr {
	v := a.Value.Resolve()
	switch v.Kind() {
	case slog.KindString:
		return slog.String(a.Key, ScrubText(v.String()))
	case slog.KindGroup:
		g := v.Group()
		out := make([]slog.Attr, len(g))
		for i, x := range g {
			out[i] = scrubAttr(x)
		}
		return slog.Attr{Key: a.Key, Value: slog.GroupValue(out...)}
	case slog.KindAny:
		switch x := v.Any().(type) {
		case error:
			return slog.String(a.Key, ScrubText(x.Error()))
		case fmt.Stringer:
			return slog.String(a.Key, ScrubText(x.String()))
		}
	}
	return slog.Attr{Key: a.Key, Value: v}
}
