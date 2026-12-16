package logs

// The patterns route's constants (T26 §5.5, T26-042).
const (
	SparkBins        = 60
	NewVerify        = 10
	MaxTemplates     = 200
	MaxTemplateBytes = 512
	// PatternListCap is the most patterns PulsusDB answers for one call: a list this long may be
	// cut (truncated).
	PatternListCap = 1000
)

// Baseline is the baseline window of the patterns route.
type Baseline string

// The baselines.
const (
	BaselinePrev Baseline = "prev"
	Baseline1d   Baseline = "1d"
	Baseline7d   Baseline = "7d"
)

// ParseBaseline reads a baseline name.
func ParseBaseline(s string) (Baseline, bool) { return "", false }

// BaselineWindow is the baseline window B of W = [fromMs, toMs).
func BaselineWindow(b Baseline, fromMs, toMs int64) (int64, int64) { return fromMs, toMs }

// PatternStepMs is the step of both /patterns calls.
func PatternStepMs(fromMs, toMs int64) int64 { return 0 }

// SelectorOnly reports whether text is one stream selector with only white space around it.
func SelectorOnly(text string, c Class) bool { return false }

// FirstSelector is the text of the first stream selector of text.
func FirstSelector(text string, c Class) (string, bool) { return "", false }

// VerifyQuery is the verification count of a NEW pattern.
func VerifyQuery(text, fragment string, rangeMs int64) string { return "" }

// BinOf is the sparkline bin of a sample at tMs in W.
func BinOf(tMs, fromMs, toMs int64) int { return 0 }
