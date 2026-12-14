package webpush

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// VAPID is an application server key pair (RFC 8292): a P-256 key; Public is its 65-byte
// uncompressed point, the k parameter and what a browser subscribes with (applicationServerKey).
type VAPID struct {
	priv   *ecdsa.PrivateKey
	Public []byte
}

// errVAPID is a scalar that is not a P-256 private key.
var errVAPID = errors.New("webpush: the VAPID key is not usable")

// NewVAPIDScalar returns a new P-256 private key as its 32-byte big-endian scalar.
func NewVAPIDScalar(rnd io.Reader) ([]byte, error) {
	k, err := ecdh.P256().GenerateKey(rnd)
	if err != nil {
		return nil, fmt.Errorf("webpush: VAPID key: %w", err)
	}
	return k.Bytes(), nil
}

// ParseVAPID parses a 32-byte P-256 private scalar.
func ParseVAPID(scalar []byte) (*VAPID, error) {
	priv, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), scalar)
	if err != nil {
		return nil, errVAPID
	}
	pub, err := priv.PublicKey.Bytes()
	if err != nil {
		return nil, errVAPID
	}
	return &VAPID{priv: priv, Public: pub}, nil
}

// errAudience is an endpoint whose origin cannot be the JWT audience.
var errAudience = errors.New("webpush: the endpoint has no usable origin")

// Audience is the JWT audience of a push endpoint (RFC 8292 §2): its origin, scheme and host
// lowercase, with the port only when it is not the scheme's default. User info, no host or a
// scheme other than http and https are refused.
func Audience(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.User != nil || u.Host == "" {
		return "", errAudience
	}
	scheme := strings.ToLower(u.Scheme)
	def := map[string]string{"https": "443", "http": "80"}[scheme]
	host := strings.ToLower(u.Hostname())
	if def == "" || host == "" {
		return "", errAudience
	}
	switch port := u.Port(); {
	case port != "" && port != def:
		host = net.JoinHostPort(host, port)
	case strings.Contains(host, ":"):
		host = "[" + host + "]"
	}
	return scheme + "://" + host, nil
}

// jwtHeader is the JWT header (RFC 8292 §2), fixed bytes.
const jwtHeader = `{"typ":"JWT","alg":"ES256"}`

// Authorization is the Authorization header of a request to endpoint (RFC 8292 §3):
// "vapid t=<jwt>, k=<base64url(Public)>". The JWT's claims are, in this order, aud (the
// endpoint's origin), exp (now + JWTLifetime, in seconds) and sub; it is signed with ES256, the
// signature r‖s with 32 bytes each, every part base64url without padding.
func (v *VAPID) Authorization(endpoint, sub string, now time.Time, rnd io.Reader) (string, error) {
	aud, err := Audience(endpoint)
	if err != nil {
		return "", err
	}
	claims := `{"aud":` + jsonString(aud) + `,"exp":` + strconv.FormatInt(now.Add(JWTLifetime).Unix(), 10) + `,"sub":` + jsonString(sub) + `}`
	enc := base64.RawURLEncoding
	input := enc.EncodeToString([]byte(jwtHeader)) + "." + enc.EncodeToString([]byte(claims))
	d := sha256.Sum256([]byte(input))
	r, s, err := ecdsa.Sign(rnd, v.priv, d[:])
	if err != nil {
		return "", fmt.Errorf("webpush: sign: %w", err)
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return "vapid t=" + input + "." + enc.EncodeToString(sig) + ", k=" + enc.EncodeToString(v.Public), nil
}

// jsonString quotes s as a JSON string (the claims are written in a fixed order, so they are not
// marshalled): a quote, a backslash and the control characters are escaped.
func jsonString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '"' || r == '\\':
			b.WriteByte('\\')
			b.WriteRune(r)
		case r < 0x20:
			fmt.Fprintf(&b, `\u%04x`, r)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}
