package config

// KEK is the key-encryption key configuration of the secret store (T19-010, T18-019).
type KEK struct {
	Provider     string      `yaml:"provider"`
	KeyRef       SecretRef   `yaml:"key_ref"`
	ExtraKeyRefs []SecretRef `yaml:"extra_key_refs"`
}

// KEKKeys resolves and decodes the keys.
func (c *Config) KEKKeys() (current []byte, extra [][]byte, err error) { return nil, nil, nil }
