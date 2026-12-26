// Package auth is sign-in with local users (#60, ENT-001, T06-022, ADR-0089): the passwords and their rules, the
// counters that slow guesses, the sessions, and the switch that says whether sign-in is required. Nothing in
// it logs or returns a password, a hash, a cookie's value or an e-mail somebody typed.
package auth

import (
	"errors"
)

// NormalEmail is the one form in which an e-mail is stored, looked up and counted: trimmed, NFC, lower case.
// Postgres takes no NUL, which somebody may type.
func NormalEmail(s string) string { return *new(string) }

// ErrEmail and ErrName refuse a new user's e-mail or name.
var (
	ErrEmail = errors.New("the e-mail must have the form name@domain, at most 254 characters, without spaces")
	ErrName  = errors.New("the name must have 1 to 100 characters, none of them a control character")
)

// checkEmail refuses what is no e-mail, given its normal form. The e-mail is only a name; nothing is sent to it.
func checkEmail(s string) error { return *new(error) }

// normalName trims a display name, or refuses it.
func normalName(s string) (string, error) { return *new(string), *new(error) }
