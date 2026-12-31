package traces

// Attribute is what steps are told apart by: a key in a scope, or, without a scope, what every step has.
type Attribute struct {
	Scope string // resource, span, event or scope; "" for name, kind and status
	Key   string
}

// MaxKeyBytes is the longest key of an attribute.
const MaxKeyBytes = 1024

// SourceScope is a scope of the API as the source writes it.
func SourceScope(scope string) string { return scope }

// ScopeOf is the API's scope for one of the source's.
func ScopeOf(string) (string, bool) { return "", false }

// ParseAttribute reads an attribute as TraceQL writes it.
func ParseAttribute(string) (Attribute, bool) { return Attribute{}, false }

// Tag is the attribute as the source's route of tags takes it.
func (a Attribute) Tag() string { return "" }

// Keyword reports whether the attribute's values are keywords.
func (a Attribute) Keyword() bool { return false }
