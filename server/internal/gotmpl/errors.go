// Package gotmpl executes Go template syntax (#573, T16 §4.11, ADR-0015) without the standard
// executor: the trees come from text/template/parse, and this package walks them with a closed
// function set, no reflection, no clock, file, network or environment access, total budgets
// (T16-020) and an output hook that sees every action value before it is escaped (T16-019).
//
// The semantics are the standard executor's with missingkey=zero, node by node, and the
// differential corpus of internal/notify/templates holds them to it byte for byte.
package gotmpl

import (
	"errors"
	"strings"
	"unicode/utf8"
)

// Code is the class of a template failure; every budget is also its own code.
type Code string

// The codes.
const (
	CodeParse     Code = "parse"
	CodeForbidden Code = "forbidden"
	CodeExec      Code = "exec"
	CodeSteps     Code = "steps"
	CodeOutput    Code = "output"
	CodeMemory    Code = "memory"
	CodeDepth     Code = "depth"
	CodeDeadline  Code = "deadline"
)

// messages are the fixed texts of the codes: an Error never carries data.
var messages = map[Code]string{
	CodeParse:     "template syntax error",
	CodeForbidden: "a function or form that templates may not use",
	CodeExec:      "template execution failed",
	CodeSteps:     "template step budget exceeded",
	CodeOutput:    "template output budget exceeded",
	CodeMemory:    "template memory budget exceeded",
	CodeDepth:     "template nesting budget exceeded",
	CodeDeadline:  "template time budget exceeded",
}

// Message is the fixed text of a code ("" for an unknown code): never data (#709).
func Message(c Code) string { return messages[c] }

// maxContext is the most bytes of template source an Error keeps.
const maxContext = 80

// Error is a failed parse or execution. Loc is "name:line:col" (line only for a parse error,
// col 0), Context at most 80 bytes of the template source at the failing node. The message is
// fixed per code: no value from the data appears in it.
type Error struct {
	Code    Code
	Loc     string
	Context string
}

func (e *Error) Error() string {
	msg := messages[e.Code]
	if e.Loc == "" {
		return "template: " + msg
	}
	return "template: " + e.Loc + ": " + msg
}

// ErrHook is the error of an execution whose output hook failed: never a template error, so a
// caller can fail closed on it.
var ErrHook = errors.New("gotmpl: output hook failed")

// ErrNoField is what a Fields value answers for a name it does not have; the executor then tries
// the value as a map.
var ErrNoField = errors.New("gotmpl: no such field")

// budgetError is a budget's failure inside an execution; the executor adds the location.
type budgetError struct{ code Code }

func (e *budgetError) Error() string { return messages[e.code] }

// clip cuts s to at most n bytes on a rune boundary.
func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	s = s[:n]
	for len(s) > 0 && !utf8.ValidString(s) {
		s = s[:len(s)-1]
	}
	return strings.Clone(s)
}
