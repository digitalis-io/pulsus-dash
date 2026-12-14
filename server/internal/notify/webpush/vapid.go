package webpush

import (
	"crypto/ecdsa"
	"errors"
	"io"
	"time"
)

// VAPID is an application server key pair (RFC 8292); Public is its 65-byte uncompressed point.
type VAPID struct {
	priv   *ecdsa.PrivateKey
	Public []byte
}

// NewVAPIDScalar returns a new 32-byte P-256 private scalar.
func NewVAPIDScalar(rnd io.Reader) ([]byte, error) {
	return nil, errors.New("webpush: not implemented")
}

// ParseVAPID parses a 32-byte private scalar.
func ParseVAPID(scalar []byte) (*VAPID, error) { return nil, errors.New("webpush: not implemented") }

// Audience is the JWT audience of a push endpoint.
func Audience(endpoint string) (string, error) { return "", errors.New("webpush: not implemented") }

// Authorization is the Authorization header value for a request to endpoint.
func (v *VAPID) Authorization(endpoint, sub string, now time.Time, rnd io.Reader) (string, error) {
	return "", errors.New("webpush: not implemented")
}
