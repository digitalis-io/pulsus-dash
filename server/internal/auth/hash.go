package auth

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"golang.org/x/crypto/argon2"
	"golang.org/x/text/unicode/norm"
)

// params are argon2id's cost: memory in KiB, passes and lanes.
type params struct {
	memory uint32
	time   uint32
	lanes  uint8
}

// standard is the cost of every new hash (32 MiB, three passes). A stored hash of a lower cost is replaced when
// its owner signs in. Tests change cost, to be quick.
var (
	standard = params{memory: 32 << 10, time: 3, lanes: 1}
	cost     = standard
)

const (
	saltBytes = 16
	keyBytes  = 32
	// What a stored hash may ask for: a changed row must not make the server take any amount of memory or time.
	maxMemory = 64 << 10
	maxTime   = 10
	maxLanes  = 4
)

// errHash is a stored hash that can't be used. It never says what was stored.
var errHash = errors.New("auth: unusable password hash")

type phc struct {
	params
	salt, key []byte
}

// parsePHC reads $argon2id$v=19$m=…,t=…,p=…$salt$key and refuses parameters out of range, before any memory
// is taken.
func parsePHC(s string) (phc, error) {
	f := strings.Split(s, "$")
	if len(f) != 6 || f[0] != "" || f[1] != "argon2id" || f[2] != "v="+strconv.Itoa(argon2.Version) {
		return phc{}, errHash
	}
	ps := strings.Split(f[3], ",")
	if len(ps) != 3 {
		return phc{}, errHash
	}
	var v [3]uint32
	for i, name := range []string{"m=", "t=", "p="} {
		n, ok := strings.CutPrefix(ps[i], name)
		x, err := strconv.ParseUint(n, 10, 32)
		if !ok || err != nil {
			return phc{}, errHash
		}
		v[i] = uint32(x)
	}
	if v[1] < 1 || v[1] > maxTime || v[2] < 1 || v[2] > maxLanes || v[0] < 8*v[2] || v[0] > maxMemory {
		return phc{}, errHash
	}
	salt, err1 := base64.RawStdEncoding.Strict().DecodeString(f[4])
	key, err2 := base64.RawStdEncoding.Strict().DecodeString(f[5])
	if err1 != nil || err2 != nil || len(salt) < 8 || len(salt) > 64 || len(key) < 16 || len(key) > 64 {
		return phc{}, errHash
	}
	return phc{params: params{memory: v[0], time: v[1], lanes: uint8(v[2])}, salt: salt, key: key}, nil // #nosec G115 -- at most maxLanes
}

func (h phc) String() string {
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s", argon2.Version, h.memory, h.time, h.lanes,
		base64.RawStdEncoding.EncodeToString(h.salt), base64.RawStdEncoding.EncodeToString(h.key))
}

// derive runs argon2id once over the password's NFC form.
func derive(password string, p params, salt []byte, n int) []byte {
	return argon2.IDKey([]byte(norm.NFC.String(password)), salt, p.time, p.memory, p.lanes, uint32(n)) // #nosec G115 -- 16 to 64
}

// hashPassword is a new hash of the password at cost.
func hashPassword(password string) (string, error) {
	h := phc{params: cost, salt: make([]byte, saltBytes)}
	if _, err := rand.Read(h.salt); err != nil {
		return "", fmt.Errorf("auth: salt: %w", err)
	}
	h.key = derive(password, cost, h.salt, keyBytes)
	return h.String(), nil
}

// matches runs argon2id once and compares in constant time.
func (h phc) matches(password string) bool {
	return subtle.ConstantTimeCompare(derive(password, h.params, h.salt, len(h.key)), h.key) == 1
}

// weak says that the hash costs less than new ones do.
func (h phc) weak() bool { return h.memory < cost.memory || h.time < cost.time }

// dummy stands for the hash of a user who doesn't exist, is disabled or has no usable password: the same work
// is done, and no password matches it, since its key isn't derived from one.
func dummy() phc {
	return phc{params: cost, salt: make([]byte, saltBytes), key: make([]byte, keyBytes)}
}
