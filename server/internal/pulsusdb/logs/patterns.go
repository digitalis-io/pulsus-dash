package logs

import (
	"math/bits"
	"regexp"
	"strings"
)

// The patterns route's constants (T26 §5.5, T26-042).
const (
	// SparkBins is the number of sparkline bins over the window.
	SparkBins = 60
	// NewVerify is the most new patterns verified by a count, per call of the route.
	NewVerify = 10
	// MaxTemplates and MaxTemplateBytes bound the request's templates (and TemplateOf's result).
	MaxTemplates     = 200
	MaxTemplateBytes = 512
	// PatternListCap is the most patterns PulsusDB answers for one call: a list this long may
	// have been cut (truncated).
	PatternListCap = 1000
	// minPatternStepMs and patternStepUnitMs: the step is a whole number of 10 s, at least 10 s.
	minPatternStepMs  = 10_000
	patternStepUnitMs = 10_000
)

// Baseline is the baseline window of the patterns route (T26-042).
type Baseline string

// The baselines: the window before W, and W 1 or 7 days earlier.
const (
	BaselinePrev Baseline = "prev"
	Baseline1d   Baseline = "1d"
	Baseline7d   Baseline = "7d"
)

// ParseBaseline reads a baseline name: exactly prev, 1d or 7d.
func ParseBaseline(s string) (Baseline, bool) {
	switch b := Baseline(s); b {
	case BaselinePrev, Baseline1d, Baseline7d:
		return b, true
	}
	return "", false
}

// BaselineWindow is the baseline window B of W = [fromMs, toMs), of W's length: prev ends at
// fromMs; 1d and 7d are W shifted back 86 400 000 or 604 800 000 ms. The caller checks that B
// starts at 0 or later.
func BaselineWindow(b Baseline, fromMs, toMs int64) (int64, int64) {
	switch b {
	case Baseline1d:
		return fromMs - 86_400_000, toMs - 86_400_000
	case Baseline7d:
		return fromMs - 604_800_000, toMs - 604_800_000
	}
	return fromMs - (toMs - fromMs), fromMs
}

// PatternStepMs is the step of both /patterns calls: max(10 s, ⌈(to − from) / 60 / 10 s⌉ × 10 s),
// so W holds at most SparkBins steps. from < to.
func PatternStepMs(fromMs, toMs int64) int64 {
	const per = SparkBins * patternStepUnitMs
	n := (toMs - fromMs + per - 1) / per
	return max(minPatternStepMs, n*patternStepUnitMs)
}

// BinOf is the sparkline bin of a sample at tMs in W = [fromMs, toMs): ⌊(t − from) × 60 /
// (to − from)⌋ in 128 bits, a sample before W in bin 0 and one at or after its end in the last bin.
func BinOf(tMs, fromMs, toMs int64) int {
	if tMs <= fromMs {
		return 0
	}
	if tMs >= toMs {
		return SparkBins - 1
	}
	// (t − from) < (to − from), so the 128-bit quotient fits and Div64 cannot panic.
	hi, lo := bits.Mul64(uint64(tMs-fromMs), SparkBins) //nolint:gosec // 0 < t − from here
	q, _ := bits.Div64(hi, lo, uint64(toMs-fromMs))     //nolint:gosec // to − from > t − from > 0
	return int(q)                                       //nolint:gosec // q < SparkBins
}

// isSelectorSpace is LogQL's white space between tokens (the selector reader's).
func isSelectorSpace(r rune) bool { return r == ' ' || r == '\t' || r == '\r' || r == '\n' }

// closed is whether a selector of text ends with its '}'.
func closed(text string, s Selector) bool {
	return s.To > s.From && s.To <= len(text) && text[s.To-1] == '}'
}

// SelectorOnly reports whether text, classified as c, is one closed stream selector with nothing
// but white space around it: the query /patterns accepts (PulsusDB refuses any pipeline stage).
func SelectorOnly(text string, c Class) bool {
	if len(c.Selectors) != 1 || !closed(text, c.Selectors[0]) {
		return false
	}
	s := c.Selectors[0]
	return strings.TrimFunc(text[:s.From], isSelectorSpace) == "" && strings.TrimFunc(text[s.To:], isSelectorSpace) == ""
}

// FirstSelector is the text of the first stream selector of text, classified as c, when it is
// closed: the selector whose baseline patterns the statuses of a pipelined query read.
func FirstSelector(text string, c Class) (string, bool) {
	if len(c.Selectors) == 0 || !closed(text, c.Selectors[0]) {
		return "", false
	}
	s := c.Selectors[0]
	return text[s.From:s.To], true
}

// templateSpaceRun is the regex of one run of white space as TemplateOf splits on it (ASCII space,
// tab, LF, VT, FF and CR); [\s\v] since RE2's \s leaves out VT.
const templateSpaceRun = `[\s\v]+`

// FragmentRegex is the regex a fragment's lines match (T26-042): each literal run regex-quoted and
// each white-space run any run of white space, so every spacing a template normalises to one space
// matches (a line with two spaces or a tab between the words still proves the pattern present).
func FragmentRegex(fragment string) string {
	var b strings.Builder
	for i, w := range strings.FieldsFunc(fragment, isTemplateSpaceRune) {
		if i > 0 {
			b.WriteString(templateSpaceRun)
		}
		b.WriteString(regexp.QuoteMeta(w))
	}
	return b.String()
}

// VerifyQuery is the count that verifies a NEW pattern (T26-042, T07 §4.12):
// sum(count_over_time(<text> |~ "<FragmentRegex(fragment)>" [<range>])), the regex written as a
// "…" string that reads back as itself (encodeDQ, FuzzEncodeDQ), never spliced raw, and the range
// the baseline's length (FormatDuration).
func VerifyQuery(text, fragment string, rangeMs int64) string {
	return "sum(count_over_time(" + text + ` |~ "` + encodeDQ(FragmentRegex(fragment)) + `" [` + FormatDuration(rangeMs) + "]))"
}
