package auth

import (
	"crypto/rand"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// WeakError refuses a new password. Rule is the last part of the message key password.weak.<rule>.
type WeakError struct{ Rule string }

func (e *WeakError) Error() string { return "auth: weak password: " + weakText[e.Rule] }

// Text says the rule to a person.
func (e *WeakError) Text() string { return weakText[e.Rule] }

const (
	minPassword = 12
	maxPassword = 128
	// minLoose is how many characters must be left when repeated ones and sequences are taken away.
	minLoose = 6
	// minSequence is the shortest run that counts as repeated or as a sequence.
	minSequence = 4
)

var weakText = map[string]string{
	"length":   "a password has 12 to 128 characters",
	"control":  "a password has no control characters",
	"name":     "the password must not contain your name, the name in your e-mail or the product's name",
	"repeated": "the password repeats itself",
	"sequence": "the password is mostly a sequence of the alphabet, of numbers or of the keyboard",
	"same":     "the new password must be another one",
}

// sequences are the rows in which minSequence neighbours in either direction are a sequence.
var sequences = []string{"abcdefghijklmnopqrstuvwxyz", "01234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm", "qwertzuiop", "yxcvbnm", "azertyuiop"}

// CheckPassword applies the rules for a new password of the person with this name and e-mail.
func CheckPassword(password, email, name string) error {
	password = norm.NFC.String(password)
	if n := utf8.RuneCountInString(password); !utf8.ValidString(password) || n < minPassword || n > maxPassword {
		return &WeakError{"length"}
	}
	if strings.ContainsFunc(password, unicode.IsControl) {
		return &WeakError{"control"}
	}
	low := []rune(strings.ToLower(password))
	if containsName(string(low), email, name) {
		return &WeakError{"name"}
	}
	if repeats(low) {
		return &WeakError{"repeated"}
	}
	if loose(low) < minLoose {
		return &WeakError{"sequence"}
	}
	return nil
}

func containsName(low, email, name string) bool {
	local, _, _ := strings.Cut(NormalEmail(email), "@")
	name = strings.ToLower(norm.NFC.String(name))
	names := []string{"pulsus"}
	if utf8.RuneCountInString(local) >= 3 {
		names = append(names, local)
	}
	words := strings.Fields(name)
	if whole := strings.Join(words, ""); utf8.RuneCountInString(whole) >= 3 {
		names = append(names, whole, strings.Join(words, " "))
	}
	for _, w := range words {
		if utf8.RuneCountInString(w) >= 4 { // "Ada" is in too many words
			names = append(names, w)
		}
	}
	for _, n := range names {
		if strings.Contains(low, n) {
			return true
		}
	}
	return false
}

// repeats: fewer than five different characters, or the whole is one part said twice or more.
func repeats(p []rune) bool {
	seen := map[rune]bool{}
	for _, r := range p {
		seen[r] = true
	}
	if len(seen) < 5 {
		return true
	}
	for unit := 1; unit <= len(p)/2; unit++ {
		same := true
		for i := unit; i < len(p) && same; i++ {
			same = p[i] == p[i-unit]
		}
		if same {
			return true
		}
	}
	return false
}

// loose counts the characters that are in no run of minSequence or more equal or neighbouring ones.
func loose(p []rune) int {
	covered := make([]bool, len(p))
	mark := func(next func(a, b rune) bool) {
		for i := 0; i < len(p); {
			j := i + 1
			for j < len(p) && next(p[j-1], p[j]) {
				j++
			}
			if j-i >= minSequence {
				for k := i; k < j; k++ {
					covered[k] = true
				}
			}
			i = max(j-1, i+1)
		}
	}
	mark(func(a, b rune) bool { return a == b })
	for _, s := range sequences {
		mark(func(a, b rune) bool { return strings.Contains(s, string([]rune{a, b})) })
		mark(func(a, b rune) bool { return strings.Contains(s, string([]rune{b, a})) })
	}
	n := 0
	for _, c := range covered {
		if !c {
			n++
		}
	}
	return n
}

// temporaryAlphabet has 32 letters and digits, none easily taken for another: 5 bits each.
const temporaryAlphabet = "0123456789abcdefghjkmnpqrstvwxyz"

// newTemporaryPassword is 20 random characters, 100 bits.
func newTemporaryPassword() (string, error) {
	b := make([]byte, 20)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("auth: temporary password: %w", err)
	}
	for i := range b {
		b[i] = temporaryAlphabet[b[i]&31]
	}
	return string(b), nil
}
