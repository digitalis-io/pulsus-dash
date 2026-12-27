package secrets

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"

	"github.com/google/uuid"
)

// kekIDLabel is the HMAC message of a KEK id: the id names a key without revealing it.
const kekIDLabel = "pulsus-dash kek id v1"

type kek struct {
	id  string
	key []byte
}

// Keyring holds the KEKs (T18-019, #571 §4.4): the primary (kek.key_ref) wraps every new DEK;
// the extras (kek.extra_key_refs) only unwrap. Safe for concurrent use; never modified.
type Keyring struct {
	current kek
	all     map[string]kek
	extra   []string
}

// kekID is "file#" + the first 16 hex digits of HMAC-SHA256(key, kekIDLabel).
func kekID(key []byte) string {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(kekIDLabel))
	return "file#" + hex.EncodeToString(m.Sum(nil))[:16]
}

// NewKeyring builds the keyring from 32-byte keys; nil, nil when current is nil (the store is
// disabled). Keys are copied.
func NewKeyring(current []byte, extra [][]byte) (*Keyring, error) {
	if current == nil {
		return nil, nil
	}
	k := &Keyring{all: map[string]kek{}}
	add := func(b []byte) (string, error) {
		if len(b) != keyLen {
			return "", fmt.Errorf("secrets: a KEK must be %d bytes", keyLen)
		}
		e := kek{id: kekID(b), key: append([]byte(nil), b...)}
		if _, dup := k.all[e.id]; dup {
			return "", errors.New("secrets: a KEK is repeated")
		}
		k.all[e.id] = e
		return e.id, nil
	}
	id, err := add(current)
	if err != nil {
		return nil, err
	}
	k.current = k.all[id]
	for _, b := range extra {
		id, err := add(b)
		if err != nil {
			return nil, err
		}
		k.extra = append(k.extra, id)
	}
	return k, nil
}

// Derive returns a key of its own for label under each KEK, the primary's first: HMAC-SHA256(KEK, label), as a KEK's id is
// made. Every server with the same KEKs gets the same ones. A key made with an extra KEK is for checking only, so
// that a rotation (#603) doesn't end at once what was made before it. None without a keyring.
func (k *Keyring) Derive(label string) [][]byte {
	if k == nil {
		return nil
	}
	out := make([][]byte, 0, 1+len(k.extra))
	for _, id := range append([]string{k.current.id}, k.extra...) {
		m := hmac.New(sha256.New, k.all[id].key)
		m.Write([]byte(label))
		out = append(out, m.Sum(nil))
	}
	return out
}

// CurrentID is the primary KEK's id.
func (k *Keyring) CurrentID() string { return k.current.id }

// ExtraIDs are the unwrap-only KEKs' ids, in configuration order.
func (k *Keyring) ExtraIDs() []string { return append([]string(nil), k.extra...) }

// has reports whether id names a configured KEK, the primary or an extra.
func (k *Keyring) has(id string) bool {
	_, ok := k.all[id]
	return ok
}

// wrapNew wraps a DEK (a new one, or one being re-wrapped, #603) for org with the primary KEK only,
// and returns nonce ‖ GCM(dek) (60 bytes) and the primary's id.
func (k *Keyring) wrapNew(org, dekID uuid.UUID, dek []byte) ([]byte, string, error) {
	nonce := make([]byte, nonceLen, wrappedLen)
	if _, err := rand.Read(nonce); err != nil {
		return nil, "", fmt.Errorf("secrets: nonce: %w", err)
	}
	ct, err := seal(k.current.key, nonce, dek, wrapAAD(org, dekID))
	if err != nil {
		return nil, "", fmt.Errorf("secrets: wrap: %w", err)
	}
	return append(nonce, ct...), k.current.id, nil
}

// unwrap opens a wrapped DEK with the KEK kekRef names (primary or extra): ErrKEKUnavailable when
// no configured KEK has that id, ErrBinding when it does not open for org and dekID.
func (k *Keyring) unwrap(kekRef string, org, dekID uuid.UUID, wrapped []byte) ([]byte, error) {
	e, ok := k.all[kekRef]
	if !ok {
		return nil, ErrKEKUnavailable
	}
	if len(wrapped) != wrappedLen {
		return nil, ErrBinding
	}
	return open(e.key, wrapped[:nonceLen], wrapped[nonceLen:], wrapAAD(org, dekID))
}

// openAny opens a wrapped DEK with whichever configured KEK does, the primary first, and names that
// KEK. What opens a wrapping decides, never the row's kek_ref: a partial restore can leave a wrong
// label, and a key that opens must not be taken for a dead one (#603). ErrBinding: none opens it.
func (k *Keyring) openAny(org, dekID uuid.UUID, wrapped []byte) ([]byte, string, error) {
	for _, id := range append([]string{k.current.id}, k.extra...) {
		dek, err := k.unwrap(id, org, dekID, wrapped)
		if err == nil {
			return dek, id, nil
		}
		if !errors.Is(err, ErrBinding) {
			return nil, "", err
		}
	}
	return nil, "", ErrBinding
}

// String names the keys by id only: a Keyring never prints key bytes.
func (k *Keyring) String() string {
	return fmt.Sprintf("secrets.Keyring{primary:%s extra:%v}", k.current.id, k.extra)
}

// GoString is String.
func (k *Keyring) GoString() string { return k.String() }

// Format prints String for every verb.
func (k *Keyring) Format(f fmt.State, _ rune) { _, _ = f.Write([]byte(k.String())) }

// LogValue is String.
func (k *Keyring) LogValue() slog.Value { return slog.StringValue(k.String()) }
