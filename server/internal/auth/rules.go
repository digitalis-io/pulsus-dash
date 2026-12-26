package auth

import ()

// WeakError refuses a new password. Rule is the last part of the message key password.weak.<rule>.
type WeakError struct{ Rule string }

func (e *WeakError) Error() string { return *new(string) }

// Text says the rule to a person.
func (e *WeakError) Text() string { return *new(string) }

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
func CheckPassword(password, email, name string) error { return *new(error) }

func containsName(low, email, name string) bool { return *new(bool) }

// repeats: fewer than five different characters, or the whole is one part said twice or more.
func repeats(p []rune) bool { return *new(bool) }

// loose counts the characters that are in no run of minSequence or more equal or neighbouring ones.
func loose(p []rune) int { return *new(int) }

// temporaryAlphabet has 32 letters and digits, none easily taken for another: 5 bits each.
const temporaryAlphabet = "0123456789abcdefghjkmnpqrstvwxyz"

// newTemporaryPassword is 20 random characters, 100 bits.
func newTemporaryPassword() (string, error) { return *new(string), *new(error) }
