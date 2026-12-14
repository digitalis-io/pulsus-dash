package push

import (
	"encoding/binary"
	"errors"
)

// The PDP1 v1 envelope (#662, T16 §4.10; T20 adopts it): the push body as stored once per job
// (ADR-0074) and sent, encrypted, on every attempt. Binary, never JSON (T16 §4.10, PRF-041):
//
//	"PDP1" | flags u16be | sev u8 | n u8 = 6 | 6 × (len u16be | bytes)
//	fields: 0 title · 1 body · 2 tag · 3 url · 4 ack · 5 card (UTF-8; ack and card opaque)
//	flags: bit 0 test · bit 1 resolved          sev: 0 none · 1–4 SEV1–SEV4

// The flags and the largest envelope (bytes).
const (
	FlagTest     = 1 << 0
	FlagResolved = 1 << 1
	MaxEnvelope  = 3072
)

// magic starts every v1 envelope; fieldCount is v1's number of fields.
const (
	magic      = "PDP1"
	fieldCount = 6
	headLen    = len(magic) + 2 + 1 + 1
)

// ErrEnvelope is an envelope over MaxEnvelope, or bytes that are not exactly one v1 envelope.
var ErrEnvelope = errors.New("push: invalid envelope")

// Envelope is a PDP1 v1 envelope. Title is empty in v1 (the body holds the title, #630); Ack
// and Card are empty until #16.
type Envelope struct {
	Flags uint16
	Sev   uint8
	Title string
	Body  string
	Tag   string
	URL   string
	Ack   []byte
	Card  []byte
}

// Encode is the envelope's bytes; ErrEnvelope when they would exceed MaxEnvelope.
func (e Envelope) Encode() ([]byte, error) {
	fields := [fieldCount][]byte{[]byte(e.Title), []byte(e.Body), []byte(e.Tag), []byte(e.URL), e.Ack, e.Card}
	size := headLen
	for _, f := range fields {
		size += 2 + len(f)
	}
	if size > MaxEnvelope {
		return nil, ErrEnvelope
	}
	b := make([]byte, 0, size)
	b = append(b, magic...)
	b = binary.BigEndian.AppendUint16(b, e.Flags)
	b = append(b, e.Sev, fieldCount)
	for _, f := range fields {
		b = binary.BigEndian.AppendUint16(b, uint16(len(f))) // #nosec G115 -- each field is within MaxEnvelope
		b = append(b, f...)
	}
	return b, nil
}

// DecodeEnvelope decodes b strictly: the magic, six fields, every length exact and no byte after
// the last field, within MaxEnvelope.
func DecodeEnvelope(b []byte) (Envelope, error) {
	if len(b) < headLen || len(b) > MaxEnvelope || string(b[:4]) != magic || b[7] != fieldCount {
		return Envelope{}, ErrEnvelope
	}
	e := Envelope{Flags: binary.BigEndian.Uint16(b[4:6]), Sev: b[6]}
	rest := b[headLen:]
	var fields [fieldCount][]byte
	for i := range fields {
		if len(rest) < 2 {
			return Envelope{}, ErrEnvelope
		}
		n := int(binary.BigEndian.Uint16(rest))
		if len(rest)-2 < n {
			return Envelope{}, ErrEnvelope
		}
		fields[i], rest = rest[2:2+n], rest[2+n:]
	}
	if len(rest) != 0 {
		return Envelope{}, ErrEnvelope
	}
	e.Title, e.Body, e.Tag, e.URL = string(fields[0]), string(fields[1]), string(fields[2]), string(fields[3])
	e.Ack, e.Card = append([]byte(nil), fields[4]...), append([]byte(nil), fields[5]...)
	return e, nil
}
