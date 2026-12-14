package push

import "errors"

// The envelope's flags and limit.
const (
	FlagTest     = 1 << 0
	FlagResolved = 1 << 1
	MaxEnvelope  = 3072
)

// ErrEnvelope is an envelope over MaxEnvelope or one that does not decode.
var ErrEnvelope = errors.New("push: invalid envelope")

// Envelope is the PDP1 v1 push envelope.
type Envelope struct {
	Flags       uint16
	Sev         uint8
	Title, Body string
	Tag, URL    string
	Ack, Card   []byte
}

// Encode is the envelope's bytes.
func (e Envelope) Encode() ([]byte, error) { return nil, ErrEnvelope }

// DecodeEnvelope decodes b strictly.
func DecodeEnvelope(b []byte) (Envelope, error) { return Envelope{}, ErrEnvelope }
