package traces

import (
	"strconv"
	"strings"
)

// Attribute is what steps are told apart by: a key in a scope, or, without a scope, what every step has.
type Attribute struct {
	Scope string // resource, span, event or scope; "" for name, kind and status
	Key   string
}

// MaxKeyBytes is the longest key of an attribute.
const MaxKeyBytes = 1024

// instrumentation is how the source writes the instrumentation scope, which the API calls `scope`: it refuses `scope.x`
// (asked on 2026-12-31).
const instrumentation = "instrumentation"

// SourceScope is a scope of the API as the source writes it.
func SourceScope(scope string) string {
	if scope == "scope" {
		return instrumentation
	}
	return scope
}

// ScopeOf is the API's scope for one of the source's; false for those the API doesn't have (link, intrinsic).
func ScopeOf(source string) (string, bool) {
	switch source {
	case instrumentation:
		return "scope", true
	case "resource", "span", "event":
		return source, true
	}
	return "", false
}

// ParseAttribute reads an attribute as TraceQL writes it: `name`, `kind`, `status`, or a scope, a dot and a key, which
// may be in quotes. The instrumentation scope is taken by both its names.
func ParseAttribute(text string) (Attribute, bool) {
	switch text {
	case "name", "kind", "status":
		return Attribute{Key: text}, true
	}
	scope, key, ok := strings.Cut(text, ".")
	if !ok {
		return Attribute{}, false
	}
	if scope, ok = ScopeOf(SourceScope(scope)); !ok {
		return Attribute{}, false
	}
	if strings.HasPrefix(key, `"`) {
		k, err := strconv.Unquote(key)
		if err != nil {
			return Attribute{}, false
		}
		key = k
	}
	if key == "" || len(key) > MaxKeyBytes {
		return Attribute{}, false
	}
	return Attribute{Scope: scope, Key: key}, true
}

// ParseLabel reads an attribute as the source names it in an answer: without quotes, whatever its key is.
func ParseLabel(label string) (Attribute, bool) {
	scope, key, ok := strings.Cut(label, ".")
	if !ok || strings.HasPrefix(key, `"`) {
		return ParseAttribute(label)
	}
	if scope, ok = ScopeOf(scope); !ok || key == "" || len(key) > MaxKeyBytes {
		return Attribute{}, false
	}
	return Attribute{Scope: scope, Key: key}, true
}

// Tag is the attribute as the source's route of tags takes it: its key is never in quotes there.
func (a Attribute) Tag() string {
	if a.Scope == "" {
		return a.Key
	}
	return SourceScope(a.Scope) + "." + a.Key
}

// Answered reports whether key is how a search calls the attribute, which is without its scope. What every step has is no
// attribute there.
func (a Attribute) Answered(key string) bool {
	return a.Scope != "" && (key == a.Key || a.Named(key))
}

// Keyword reports whether the attribute's values are keywords, written without quotes.
func (a Attribute) Keyword() bool { return a.Scope == "" && (a.Key == "kind" || a.Key == "status") }
