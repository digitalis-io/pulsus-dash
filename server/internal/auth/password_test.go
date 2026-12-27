package auth

import (
	"errors"
	"runtime"
	"strings"
	"testing"
)

// unit:password-hash (#60). The vector is the reference implementation's (argon2id, version 19).
func TestPasswordHash(t *testing.T) {
	defer func(was params) { cost = was }(cost)
	cost = standard
	const vector = "$argon2id$v=19$m=65536,t=2,p=1$c29tZXNhbHQ$CTFhFdXPJO1aFaMaO6Mm5c8y7cJHAph8ArZWb2GRPPc"
	h, err := parsePHC(vector)
	if err != nil {
		t.Fatal(err)
	}
	if !h.matches("password") || h.matches("passwore") {
		t.Error("the published vector doesn't match its password, or matches another one")
	}
	if h.String() != vector {
		t.Error("a parsed hash isn't written as it was read")
	}

	s, err := hashPassword("cafe\u0301 au lait, bien chaud")
	if err != nil {
		t.Fatal(err)
	}
	if h, err = parsePHC(s); err != nil || !h.matches("caf\u00e9 au lait, bien chaud") {
		t.Errorf("a password in another Unicode form doesn't match: %v", err)
	}
	if h.weak() || h.memory != 32<<10 || h.time != 3 || h.lanes != 1 || len(h.salt) != 16 || len(h.key) != 32 {
		t.Errorf("a new hash has the cost %+v, salt %d, key %d", h.params, len(h.salt), len(h.key))
	}
	if again, _ := hashPassword("cafe\u0301 au lait, bien chaud"); again == s {
		t.Error("two hashes of one password are equal: no random salt")
	}
	for _, p := range []params{{memory: 19 << 10, time: 3, lanes: 1}, {memory: 32 << 10, time: 2, lanes: 1}} {
		if !(phc{params: p}).weak() {
			t.Errorf("%+v isn't taken for weaker than %+v", p, cost)
		}
	}
}

// A changed row must not make the server take memory or time: refused before argon2 runs.
func TestPasswordHashRefusesParameters(t *testing.T) {
	const tail = "$c29tc2FsdHNhbHQ$CTFhFdXPJO1aFaMaO6Mm5c8y7cJHAph8ArZWb2GRPPc"
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	for _, s := range []string{
		"", "secret", "$argon2i$v=19$m=65536,t=2,p=1" + tail, "$argon2id$v=16$m=65536,t=2,p=1" + tail,
		"$argon2id$v=19$m=65537,t=2,p=1" + tail, "$argon2id$v=19$m=4294967295,t=2,p=1" + tail, "$argon2id$v=19$m=99999999999,t=2,p=1" + tail,
		"$argon2id$v=19$m=65536,t=0,p=1" + tail, "$argon2id$v=19$m=65536,t=11,p=1" + tail,
		"$argon2id$v=19$m=65536,t=2,p=0" + tail, "$argon2id$v=19$m=65536,t=2,p=5" + tail, "$argon2id$v=19$m=7,t=2,p=1" + tail,
		"$argon2id$v=19$t=2,m=65536,p=1" + tail, "$argon2id$v=19$m=65536,t=2" + tail, "$argon2id$v=19$m=65536,t=2,p=1" + tail + "$x",
		"$argon2id$v=19$m=65536,t=2,p=1$c2FsdA$CTFhFdXPJO1aFaMaO6Mm5c8y7cJHAph8ArZWb2GRPPc", "$argon2id$v=19$m=65536,t=2,p=1$c29tc2FsdHNhbHQ$AAAA",
		"$argon2id$v=19$m=65536,t=2,p=1$c29tc2FsdHNhbHQ$" + strings.Repeat("AAAA", 30),
	} {
		if _, err := parsePHC(s); !errors.Is(err, errHash) {
			t.Errorf("a hash out of range is taken (case %.40q): %v", strings.SplitN(s, "$c", 2)[0], err)
		} else if err.Error() != "auth: unusable password hash" {
			t.Error("the refusal says more than that the hash is unusable")
		}
	}
	runtime.ReadMemStats(&after)
	if n := after.TotalAlloc - before.TotalAlloc; n > 1<<20 {
		t.Errorf("the refusals took %d bytes", n)
	}
}

// unit:password-rules (#60 §3).
func TestPasswordRules(t *testing.T) {
	const email, name = "ada.okafor@example.org", "Ada Okafor"
	for p, rule := range map[string]string{
		"correct horse battery":          "",
		"zebra-Teich-41-lampe":           "",
		"mein Hund frisst Äpfel":         "",
		"Tr0ub4dor&3x!":                  "",
		"12345678 kein Muster hier":      "",
		"short-one-1":                    "length",
		strings.Repeat("abcdefgh1!", 13): "length",
		"tab\tin the middle of it":       "control",
		"I am ada.okafor today":          "name",
		"OKAFOR forever and ever":        "name",
		"adaokafor-is-my-name":           "name",
		"PulsusIX rocks the house":       "name",
		"aaaaaaaaaaaaaaaa":               "repeated",
		"abababababababab":               "repeated",
		"hunter2!hunter2!":               "repeated",
		"xkcdqxkcdqxkcdq":                "repeated",
		"abcdefghijklmnop":               "sequence",
		"123456789012":                   "sequence",
		"qwertyuiop12345":                "sequence",
		"QwErTyUiOpAsDf":                 "sequence",
		"zyxwvutsrqponm":                 "sequence",
		"abcd1234efgh!!!!":               "sequence",
	} {
		err := CheckPassword(p, email, name)
		var weak *WeakError
		switch {
		case rule == "" && err != nil:
			t.Errorf("%q refused: %v", p, err)
		case rule != "" && (!errors.As(err, &weak) || weak.Rule != rule):
			t.Errorf("%q: %v, want the rule %s", p, err, rule)
		case rule != "" && weak.Text() == "":
			t.Errorf("the rule %s has no text", rule)
		}
	}
	// Names of two letters, and a first name of three, are in too many words to be refused.
	if err := CheckPassword("Bordeaux im Nebel", "bo@example.org", "Bo Li"); err != nil {
		t.Errorf("a short name: %v", err)
	}
	if err := CheckPassword("canada-goose-lake", "a.o@example.org", "Ada Okafor"); err != nil {
		t.Errorf("a first name of three letters: %v", err)
	}
}

func TestTemporaryPassword(t *testing.T) {
	seen := map[string]bool{}
	for range 100 {
		p, err := newTemporaryPassword()
		if err != nil || len(p) != 20 || strings.Trim(p, temporaryAlphabet) != "" {
			t.Fatalf("a temporary password of %d characters, %v", len(p), err)
		}
		seen[p] = true
	}
	if len(seen) != 100 || len(temporaryAlphabet) != 32 {
		t.Errorf("%d different ones of 100, from %d characters", len(seen), len(temporaryAlphabet))
	}
}

func TestNormalEmail(t *testing.T) {
	for in, want := range map[string]string{" ADA@Example.org ": "ada@example.org", "jose\u0301@example.org": "jos\u00e9@example.org", "a\x00b@x": "a\ufffdb@x"} {
		if got := NormalEmail(in); got != want {
			t.Errorf("NormalEmail(%q) = %q, want %q", in, got, want)
		}
	}
	for s, ok := range map[string]bool{"ada@example.org": true, "a@b": true, "ada": false, "@b": false, "a@": false, "a@b@c": false, "a b@c": false,
		strings.Repeat("a", 253) + "@b": false} {
		if err := checkEmail(s); (err == nil) != ok {
			t.Errorf("checkEmail(%q) = %v", s, err)
		}
	}
}
