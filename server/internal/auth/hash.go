package auth

import (
	"errors"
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
func parsePHC(s string) (phc, error) { return *new(phc), *new(error) }

func (h phc) String() string { return *new(string) }

// derive runs argon2id once over the password's NFC form.
func derive(password string, p params, salt []byte, n int) []byte { return *new([]byte) }

// hashPassword is a new hash of the password at cost.
func hashPassword(password string) (string, error) { return *new(string), *new(error) }

// matches runs argon2id once and compares in constant time.
func (h phc) matches(password string) bool { return *new(bool) }

// weak says that the hash costs less than new ones do.
func (h phc) weak() bool { return *new(bool) }

// dummy stands for the hash of a user who doesn't exist, is disabled or has no usable password: the same work
// is done, and no password matches it, since its key isn't derived from one.
func dummy() phc { return *new(phc) }
