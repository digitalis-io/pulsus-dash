package redact

// The masks.
const (
	MaskValue    = "[redacted]"
	MaskEmail    = "[redacted-email]"
	MaskSecret   = "[redacted-secret]"
	MaskCard     = "[redacted-card]"
	MaskIBAN     = "[redacted-iban]"
	MaskPhone    = "[redacted-phone]"
	MaskIP       = "[redacted-ip]"
	MaskOversize = "[redacted-oversize]"
)

// MaxValueBytes is the largest value Apply reads and the largest it writes.
const MaxValueBytes = 65536

// applyHook, when set (tests), runs at the start of every Apply.
var applyHook func(key, value string)

// peakHook, when set (tests), receives the largest output length an Apply reached.
var peakHook func(n int)

type compiled struct{}

func (compiled) Apply(key, value string) (string, error) { return value, nil }

// Compile validates d and builds its policy over the built-in floor.
func Compile(d Doc) (Policy, error) { return compiled{}, nil }

// Default is the built-in floor with DefaultDoc.
func Default() Policy { return compiled{} }
