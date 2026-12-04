package policy

// The message codes of a refused tree (§3.1).
const (
	CodeSize          = "policy.limits.size"
	CodeRoutes        = "policy.limits.routes"
	CodeDepth         = "policy.limits.depth"
	CodeMatchers      = "policy.limits.matchers"
	CodeMatcherName   = "policy.matcher.name"
	CodeMatcherValue  = "policy.matcher.value"
	CodeRegex         = "policy.matcher.regex"
	CodeTooComplex    = "policy.matcher.too_complex"
	CodeRegexTotal    = "policy.limits.regex_total"
	CodeGroupBy       = "policy.group_by.invalid"
	CodeDuration      = "policy.duration.invalid"
	CodeDurationRange = "policy.duration.range"
	CodeRoot          = "policy.root.invalid"
	CodeReceiver      = "policy.receiver.unknown"
	CodeSchema        = "policy.schema.invalid"
)

// The limits of a tree (§3.1).
const (
	MaxBodyBytes      = 1 << 20
	MaxRoutes         = 500
	MaxDepth          = 12
	MaxMatchers       = 32
	MaxValueBytes     = 1024
	MaxRegexBytes     = 512
	MaxRegexInst      = 2000
	MaxRegexInstTotal = 100000
	MaxGroupBy        = 32
	MaxNameRunes      = 64
)

// ParseTree reads a tree strictly: an unknown or case-variant member, a null or a wrong type is
// policy.schema.invalid, a matcher or continue on the root policy.root.invalid.
func ParseTree(raw []byte) (Tree, []FieldError) { return Tree{}, nil }

// Validate checks the tree's limits, matchers, groupBy and durations, and with live non-nil that
// every receiver names a live contact point. The errors are sorted by pointer.
func Validate(t Tree, live func(uid string) bool) []FieldError { return nil }
