package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The cookie of a known browser (#60, ADR-0089): a random value, and for each of the last maxTags people who signed in
// there a tag over the value and their e-mail. The database says whether the browser is known, by the value's hash. A
// tag says only that this server once let that person in there, and says it without the database: anybody can make
// up a value and nobody a tag, so attempts with a true one don't queue with the made-up ones.

// DeviceKeyLabel makes the keys of the tags from the KEKs (secrets.Keyring.Derive).
const DeviceKeyLabel = "pulsus-dash device cookie v1"

const (
	tagBytes = 16
	// maxTags is how many people of one browser keep their tag.
	maxTags = 4
	// maxDeviceCookie bounds what is parsed: the value and maxTags tags, with their dots.
	maxDeviceCookie = 43 + maxTags*23
)

// Device is the cookie as the server reads it. The zero value is a browser without one.
type Device struct {
	Token
	value string
	tags  []string
}

// ParseDevice reads the cookie's value. Without tags, as before they existed, it is a value like any other.
func ParseDevice(v string) Device {
	if len(v) > maxDeviceCookie {
		return Device{}
	}
	parts := strings.Split(v, ".")
	d := Device{Token: ParseToken(parts[0]), value: parts[0]}
	if !d.ok {
		return Device{}
	}
	for _, t := range parts[1:] {
		if b, err := base64.RawURLEncoding.Strict().DecodeString(t); err != nil || len(b) != tagBytes {
			return Device{}
		}
		d.tags = append(d.tags, t)
	}
	return d
}

// tag is the browser's tag for one e-mail in its normal form.
func (d Device) tag(key []byte, org core.OrgID, email string) string {
	m := hmac.New(sha256.New, key)
	m.Write(org[:])
	m.Write(d.hash[:]) // both of a fixed length, so nothing of the e-mail can pass for them
	m.Write([]byte(email))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil)[:tagBytes])
}

// vouched reports whether the cookie has a true tag for the e-mail, under any of the keys.
func (d Device) vouched(keys [][]byte, org core.OrgID, email string) bool {
	ok := false
	if !d.ok {
		return false
	}
	for _, k := range keys {
		want := []byte(d.tag(k, org, email))
		for _, t := range d.tags {
			ok = hmac.Equal(want, []byte(t)) || ok
		}
	}
	return ok
}

// tagged is the cookie to set after the person has signed in: value with their tag first, under the first key, then the
// others' that d has, the last who signed in first. It is set anew each time, so that its age counts from there.
func (d Device) tagged(value string, keys [][]byte, org core.OrgID, email string) string {
	fresh := Device{Token: ParseToken(value), value: value}
	if len(keys) == 0 {
		return value
	}
	out := []string{value, fresh.tag(keys[0], org, email)}
	if value == d.value {
		for _, t := range d.tags {
			mine := Device{Token: d.Token, tags: []string{t}}.vouched(keys, org, email)
			if !mine && len(out) <= maxTags {
				out = append(out, t)
			}
		}
	}
	return strings.Join(out, ".")
}
