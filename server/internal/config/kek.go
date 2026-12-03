package config

import (
	"bytes"
	"encoding/base64"
	"fmt"
)

// KEK is the key-encryption key of the secret store (T19-010, T18-019, #571 §3.1). Provider ""
// disables the store (serve starts; secret writes answer 503); "file" reads KeyRef, which wraps
// new DEKs and unwraps, and ExtraKeyRefs, which only unwrap (at most 4). Each reference holds the
// standard base64 of exactly 32 bytes.
type KEK struct {
	Provider     string      `yaml:"provider"`
	KeyRef       SecretRef   `yaml:"key_ref"`
	ExtraKeyRefs []SecretRef `yaml:"extra_key_refs"`
}

const (
	kekProviderFile = "file"
	maxExtraKEKs    = 4
	kekLen          = 32

	errKEKProvider = "only file is supported in this release"
	errKEKRequired = "is required when kek.provider is file"
	errKEKNoProv   = "needs kek.provider: file"
	errKEKExtras   = "at most 4 references"
	errKEKLength   = "must be 32 bytes, base64-encoded"
	errKEKRepeat   = "repeats another KEK"
)

// validate checks the kek keys without reading anything.
func (k KEK) validate(allowInline bool) error {
	switch k.Provider {
	case "":
		if k.KeyRef != "" {
			return &Error{Key: "kek.key_ref", Msg: errKEKNoProv}
		}
		if len(k.ExtraKeyRefs) > 0 {
			return &Error{Key: "kek.extra_key_refs", Msg: errKEKNoProv}
		}
		return nil
	case kekProviderFile:
	default:
		return &Error{Key: "kek.provider", Msg: errKEKProvider}
	}
	if k.KeyRef == "" {
		return &Error{Key: "kek.key_ref", Msg: errKEKRequired}
	}
	if err := k.KeyRef.check(allowInline); err != nil {
		return &Error{Key: "kek.key_ref", Msg: err.Error()}
	}
	if len(k.ExtraKeyRefs) > maxExtraKEKs {
		return &Error{Key: "kek.extra_key_refs", Msg: errKEKExtras}
	}
	for i, r := range k.ExtraKeyRefs {
		if err := r.check(allowInline); err != nil {
			return &Error{Key: fmt.Sprintf("kek.extra_key_refs[%d]", i), Msg: err.Error()}
		}
	}
	return nil
}

// KEKKeys resolves and decodes the keys: nil, nil, nil when the provider is "". Each must be the
// standard base64 of exactly 32 bytes; no two may hold the same key. A missing file keeps
// ResolveRef's "cannot read file PATH". No message carries key bytes.
func (c *Config) KEKKeys() (current []byte, extra [][]byte, err error) {
	if c.KEK.Provider == "" {
		return nil, nil, nil
	}
	decode := func(key string, r SecretRef) ([]byte, error) {
		v, err := c.ResolveRef(key, r, c.src)
		if err != nil {
			return nil, err
		}
		b, err := base64.StdEncoding.Strict().DecodeString(v)
		if err != nil || len(b) != kekLen {
			clear(b)
			return nil, &Error{Key: key, Msg: errKEKLength}
		}
		return b, nil
	}
	if current, err = decode("kek.key_ref", c.KEK.KeyRef); err != nil {
		return nil, nil, err
	}
	seen := [][]byte{current}
	for i, r := range c.KEK.ExtraKeyRefs {
		key := fmt.Sprintf("kek.extra_key_refs[%d]", i)
		b, err := decode(key, r)
		if err != nil {
			return nil, nil, err
		}
		for _, s := range seen {
			if bytes.Equal(s, b) {
				return nil, nil, &Error{Key: key, Msg: errKEKRepeat}
			}
		}
		seen = append(seen, b)
		extra = append(extra, b)
	}
	return current, extra, nil
}
