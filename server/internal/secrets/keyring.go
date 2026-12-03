package secrets

import "github.com/google/uuid"

type Keyring struct{}

func NewKeyring(current []byte, extra [][]byte) (*Keyring, error) { return nil, nil }
func (k *Keyring) CurrentID() string                              { return "" }
func (k *Keyring) ExtraIDs() []string                             { return nil }
func (k *Keyring) wrapNew(org, dekID uuid.UUID, dek []byte) ([]byte, string, error) {
	return nil, "", nil
}
func (k *Keyring) unwrap(kekRef string, org, dekID uuid.UUID, wrapped []byte) ([]byte, error) {
	return nil, ErrBinding
}
