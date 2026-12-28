// Package auth is sign-in with local users (#60, ENT-001, T06-022, ADR-0089): the passwords and their rules, the
// counters that slow guesses, the sessions, and the switch that says whether sign-in is required. Nothing in
// it logs or returns a password, a hash, a cookie's value or an e-mail somebody typed.
package auth

import (
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// NormalEmail is the one form in which an e-mail is stored, looked up and counted: trimmed, NFC, lower case.
// Postgres takes no NUL, which somebody may type.
func NormalEmail(s string) string {
	s = strings.ReplaceAll(strings.ToValidUTF8(s, "\uFFFD"), "\x00", "\uFFFD")
	return norm.NFC.String(strings.ToLower(norm.NFC.String(strings.TrimSpace(s))))
}

// ErrEmail, ErrRole and ErrName refuse a new user's e-mail or name.
var (
	ErrEmail = errors.New("the e-mail must have the form name@domain, at most 254 characters, without spaces")
	ErrRole  = fmt.Errorf("unknown role; the roles are %v", core.Roles)
	ErrName  = errors.New("the name must have 1 to 100 characters, none of them a control character")
)

// checkEmail refuses what is no e-mail, given its normal form. The e-mail is only a name; nothing is sent to it.
func checkEmail(s string) error {
	local, domain, ok := strings.Cut(s, "@")
	if !ok || local == "" || domain == "" || strings.Contains(domain, "@") || !utf8.ValidString(s) || utf8.RuneCountInString(s) > 254 ||
		strings.ContainsFunc(s, func(r rune) bool { return unicode.IsSpace(r) || !unicode.IsPrint(r) }) {
		return ErrEmail
	}
	return nil
}

// normalName trims a display name, or refuses it.
func normalName(s string) (string, error) { return visibleName(s, 100, ErrName) }

// inked reports a character that leaves a mark where it stands. Letters such as the Hangul fillers and the empty Braille pattern print, and show nothing.
func inked(r rune) bool {
	return r != '\u2800' && !unicode.IsSpace(r) && !unicode.In(r, unicode.Other_Default_Ignorable_Code_Point, unicode.Variation_Selector)
}

// visibleName trims a name of at most most characters, or refuses it: also with a character that doesn't show or that turns the text round.
func visibleName(s string, most int, refusal error) (string, error) {
	s = norm.NFC.String(strings.TrimSpace(s))
	if n := utf8.RuneCountInString(s); n < 1 || n > most || !strings.ContainsFunc(s, inked) || !utf8.ValidString(s) || strings.ContainsFunc(s, func(r rune) bool { return !unicode.IsPrint(r) }) {
		return "", refusal
	}
	return s, nil
}
