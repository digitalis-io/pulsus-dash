package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"hash/crc32"
	"log/slog"
	"math/big"
	"net/url"
	"regexp"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The text of an access token (#60, docs/operations/access-tokens.md): the prefix of its owner's kind, 32 random bytes as 43 base62
// characters, and the CRC-32 of all before as 6 more. The checksum drops a mistyped one without asking the database.

const (
	prefixServiceAccount = "pulsus_sa_"
	prefixUser           = "pulsus_pat_"
	secretChars          = 43
	checkChars           = 6
	base62               = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
)

// maxAuthorization bounds what is looked at of Authorization, all its values together. The largest that proxies and directories
// make are Kerberos tickets, of 48,000 bytes and so 64,000 characters at most.
const maxAuthorization = 66_000

// urlToStd turns base64 for URLs into the ordinary one.
var urlToStd = strings.NewReplacer("-", "+", "_", "/")

var (
	// tokenPattern is what scanners of secrets are given.
	tokenPattern = regexp.MustCompile(`pulsus_(sa|pat)_[0-9A-Za-z]{49}`)
	wholeToken   = regexp.MustCompile(`^` + tokenPattern.String() + `$`)
	// tokenLike is a token whose beginning was mistyped or cut off.
	tokenLike = regexp.MustCompile(`(?i)^[a-z_%-]{0,12}(sa|pat)_[0-9a-z]{40,}$`)
)

// Secret is a token as the server keeps it for a moment: its hash. The text isn't in it, and it never prints.
type Secret struct {
	hash [32]byte
	ok   bool
}

// String keeps the hash out of every text.
func (Secret) String() string { return "[token]" }

// GoString is String.
func (Secret) GoString() string { return "[token]" }

// LogValue is String.
func (Secret) LogValue() slog.Value { return slog.StringValue("[token]") }

func encode62(n *big.Int, chars int) string {
	b, base, digit := make([]byte, chars), big.NewInt(62), new(big.Int)
	for i := chars - 1; i >= 0; i-- {
		n.DivMod(n, base, digit)
		b[i] = base62[digit.Int64()]
	}
	return string(b)
}

func checksum(s string) string {
	return encode62(big.NewInt(int64(crc32.ChecksumIEEE([]byte(s)))), checkChars)
}

// tokenText is the token of 32 bytes.
func tokenText(owner core.ActorKind, random [32]byte) string {
	prefix := prefixUser
	if owner == core.ActorServiceAccount {
		prefix = prefixServiceAccount
	}
	s := prefix + encode62(new(big.Int).SetBytes(random[:]), secretChars)
	return s + checksum(s)
}

// newSecret makes a token's text, shown once, and what is stored of it.
func newSecret(owner core.ActorKind) (string, Secret, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", Secret{}, fmt.Errorf("auth: random token: %w", err)
	}
	s := tokenText(owner, b)
	return s, parseSecret(s), nil
}

// parseSecret is a token's text as Secret, or one that nobody has.
func parseSecret(s string) Secret {
	if !wholeToken.MatchString(s) || checksum(s[:len(s)-checkChars]) != s[len(s)-checkChars:] {
		return Secret{}
	}
	return Secret{hash: sha256.Sum256([]byte(s)), ok: true}
}

// BearerKind is what the Authorization of a request is to this server.
type BearerKind int

// The kinds.
const (
	// BearerNone: there is none.
	BearerNone BearerKind = iota
	// BearerForeign: somebody else's, such as a proxy's Basic or JWT. The request is as without it.
	BearerForeign
	// BearerOpaque: a Bearer that says nothing about whose it is, or an empty one. A browser's is a proxy's; a program's is a
	// mistake, such as an empty variable.
	BearerOpaque
	// BearerOurs: one well-formed token.
	BearerOurs
	// BearerTooLong: nothing of it was looked at.
	BearerTooLong
	// BearerMalformed: it holds one of our tokens, or what looks like one, in a wrong form.
	BearerMalformed
)

// ParseBearer reads the values of Authorization. One well-formed "Bearer pulsus_…" is the only way in.
func ParseBearer(h []string) (Secret, BearerKind) {
	size := 0
	for _, v := range h {
		size += len(v)
	}
	if size > maxAuthorization {
		return Secret{}, BearerTooLong
	}
	kind := BearerNone
	for _, v := range h {
		scheme, rest := strings.TrimSpace(v), ""
		if i := strings.IndexAny(scheme, " \t"); i >= 0 {
			scheme, rest = scheme[:i], strings.TrimSpace(scheme[i:])
		}
		if holdsToken(v) {
			if s := parseSecret(rest); s.ok && len(h) == 1 && strings.EqualFold(scheme, "Bearer") {
				return s, BearerOurs
			}
			return Secret{}, BearerMalformed
		}
		k := BearerForeign
		if scheme == "" {
			k = BearerNone
		} else if strings.EqualFold(strings.TrimRight(scheme, ",;:="), "Bearer") && !isJWT(rest) {
			k = BearerOpaque
		}
		kind = max(kind, k)
	}
	return Secret{}, kind
}

// isJWT: three parts, the first of which is a JSON object.
func isJWT(s string) bool {
	return strings.HasPrefix(s, "eyJ") && strings.Count(s, ".") == 2 && !strings.ContainsAny(s, " \t,")
}

// holdsToken reports a value with one of our tokens in it: as it stands, encoded as Basic does or for a URL, or with
// its beginning mistyped.
func holdsToken(v string) bool {
	if marked(v) {
		return true
	}
	if u, err := url.QueryUnescape(v); err == nil && marked(u) {
		return true
	}
	for _, word := range strings.FieldsFunc(v, func(r rune) bool { return r == ' ' || r == '\t' || r == ',' || r == '"' || r == '=' || r == ':' }) {
		if tokenLike.MatchString(word) {
			return true
		}
		if len(word) < base64.RawStdEncoding.EncodedLen(len(prefixServiceAccount)) {
			continue // too short to hold even a prefix
		}
		if b, err := base64.RawStdEncoding.DecodeString(urlToStd.Replace(word)); err == nil && (marked(string(b)) || anyTokenLike(string(b))) {
			return true
		}
	}
	return false
}

// anyTokenLike looks at the user and the password of Basic.
func anyTokenLike(s string) bool {
	user, password, _ := strings.Cut(s, ":")
	return tokenLike.MatchString(user) || tokenLike.MatchString(password)
}

func marked(s string) bool {
	s = strings.ReplaceAll(strings.ToLower(s), "-", "_")
	return strings.Contains(s, prefixServiceAccount) || strings.Contains(s, prefixUser)
}

// Misplaced reports a real token, checksum and all, in a text where none belongs, such as a query or another header.
func Misplaced(s string) bool {
	if !strings.Contains(s, "pulsus") {
		return false
	}
	if u, err := url.QueryUnescape(s); err == nil {
		s = u
	}
	for _, m := range tokenPattern.FindAllString(s, 8) {
		if parseSecret(m).ok {
			return true
		}
	}
	return false
}
