package gotmpl

import "context"

// Stubs for the failing tests (#573): the executor arrives in the next commit.

// Func is one function templates may name.
type Func struct {
	Name      string
	Fn        func(c *Call, args []any) (any, error)
	Forbidden bool
}

// Set is a set of parsed templates.
type Set struct{}

// Options configure one execution.
type Options struct {
	Mode   Mode
	Limits Limits
	Hook   func(string) (string, error)
}

// Parse parses sources (stub).
func Parse(_ map[string]string, _ []Func) (*Set, error) { return &Set{}, nil }

// With adds a source (stub).
func (s *Set) With(_, _ string) (*Set, error) { return s, nil }

// Has reports whether name is a template (stub).
func (s *Set) Has(string) bool { return false }

// Execute runs a template (stub).
func (s *Set) Execute(context.Context, string, any, Options) (string, error) { return "", nil }

func builtins() []Func { return nil }

// sink is where a walk writes (stub).
type sink interface {
	Write(p []byte) (int, error)
	WriteString(s string) (int, error)
}
