package gotmpl

import (
	"context"
	"strings"
	"time"
)

// Limits bound one execution (T16-020). A zero field takes its DefaultLimits value.
//   - Steps: one per node, iteration and Visit, plus ⌈len/1024⌉ per write.
//   - Output: bytes of the result.
//   - Memory: the cumulative Alloc total of the execution.
//   - Value: bytes of any one value a function builds.
//   - Depth: nested template calls; Walk: the depth of a value walk.
//   - Items: Visits of the execution (a memory failure past it).
//   - Deadline: a wall-clock backstop.
type Limits struct {
	Steps, Output, Memory, Value, Depth, Walk, Items int
	Deadline                                         time.Duration
}

// DefaultLimits are the budgets of every render.
var DefaultLimits = Limits{Steps: 100_000, Output: 256 << 10, Memory: 4 << 20, Value: 256 << 10, Depth: 64, Walk: 32, Items: 10_000,
	Deadline: time.Second}

func (l Limits) withDefaults() Limits {
	d := DefaultLimits
	pick := func(v, def int) int {
		if v <= 0 {
			return def
		}
		return v
	}
	l.Steps, l.Output, l.Memory, l.Value = pick(l.Steps, d.Steps), pick(l.Output, d.Output), pick(l.Memory, d.Memory), pick(l.Value, d.Value)
	l.Depth, l.Walk, l.Items = pick(l.Depth, d.Depth), pick(l.Walk, d.Walk), pick(l.Items, d.Items)
	if l.Deadline <= 0 {
		l.Deadline = d.Deadline
	}
	return l
}

// scratchSize is printf's per-execution scratch buffer, charged once at the first printf.
const scratchSize = 9 << 10

// boxSize is the charge of boxing a string into an interface.
const boxSize = 16

// deadlineEvery is how many steps pass between two deadline checks.
const deadlineEvery = 256

// Call is the one shared budget of an execution: every built-in, field, escaper and collection
// method charges it before it allocates (the total charging rule). A failure is sticky.
type Call struct {
	ctx     context.Context
	lim     Limits
	until   time.Time
	steps   int64
	mem     int64
	items   int64
	walk    int
	nextDL  int64
	err     error
	scratch []byte
	res     int // regular expressions compiled
	num     [64]byte
}

func newCall(ctx context.Context, lim Limits) *Call {
	return &Call{ctx: ctx, lim: lim, until: time.Now().Add(lim.Deadline), nextDL: deadlineEvery}
}

// NewCall returns a budget under l (zero fields default) for code that runs a Func outside an
// execution (tests and probes).
func NewCall(ctx context.Context, l Limits) *Call { return newCall(ctx, l.withDefaults()) }

func (c *Call) fail(code Code) error {
	if c.err == nil {
		c.err = &budgetError{code: code}
	}
	return c.err
}

// Err is the budget failure so far, or nil.
func (c *Call) Err() error { return c.err }

// Step charges n steps and checks the deadline every 256 steps.
func (c *Call) Step(n int) error {
	if c.err != nil {
		return c.err
	}
	c.steps += int64(n)
	if c.steps > int64(c.lim.Steps) {
		return c.fail(CodeSteps)
	}
	if c.steps >= c.nextDL {
		c.nextDL = c.steps + deadlineEvery
		if c.ctx.Err() != nil || time.Now().After(c.until) {
			return c.fail(CodeDeadline)
		}
	}
	return nil
}

// Check fails deadline when the context is done or the wall-clock budget is spent: at entry,
// after an expensive call (the hook, a regular expression) and before a successful return.
func (c *Call) Check() error {
	if c.err != nil {
		return c.err
	}
	if c.ctx.Err() != nil || !time.Now().Before(c.until) {
		return c.fail(CodeDeadline)
	}
	return nil
}

// Alloc charges n bytes before they are allocated.
func (c *Call) Alloc(n int) error {
	if c.err != nil {
		return c.err
	}
	if n < 0 {
		return c.fail(CodeMemory)
	}
	c.mem += int64(n)
	if c.mem > int64(c.lim.Memory) {
		return c.fail(CodeMemory)
	}
	return nil
}

// Value checks that a value of n bytes fits the per-value cap.
func (c *Call) Value(n int) error {
	if c.err != nil {
		return c.err
	}
	if n < 0 || n > c.lim.Value {
		return c.fail(CodeMemory)
	}
	return nil
}

// Enter goes one level deeper into a walk; Leave comes back.
func (c *Call) Enter() error {
	if c.err != nil {
		return c.err
	}
	c.walk++
	if c.walk > c.lim.Walk {
		return c.fail(CodeDepth)
	}
	return nil
}

// Leave ends the level Enter began.
func (c *Call) Leave() { c.walk-- }

// Visit charges one element of a walk or a copy: a step and an item.
func (c *Call) Visit() error {
	if err := c.Step(1); err != nil {
		return err
	}
	c.items++
	if c.items > int64(c.lim.Items) {
		return c.fail(CodeMemory)
	}
	return nil
}

// Buf is a value under construction: every chunk is charged (steps, the value cap and memory)
// before it is copied in.
type Buf struct {
	c *Call
	b strings.Builder
}

// Writer returns a new charged value buffer.
func (c *Call) Writer() *Buf { return &Buf{c: c} }

func (w *Buf) charge(n int) error {
	if err := w.c.Step((n + 1023) / 1024); err != nil {
		return err
	}
	if err := w.c.Value(w.b.Len() + n); err != nil {
		return err
	}
	return w.c.Alloc(n)
}

// Write appends p.
func (w *Buf) Write(p []byte) (int, error) {
	if err := w.charge(len(p)); err != nil {
		return 0, err
	}
	return w.b.Write(p)
}

// WriteString appends s.
func (w *Buf) WriteString(s string) (int, error) {
	if err := w.charge(len(s)); err != nil {
		return 0, err
	}
	return w.b.WriteString(s)
}

// Len is the bytes written.
func (w *Buf) Len() int { return w.b.Len() }

// String is the value built.
func (w *Buf) String() string { return w.b.String() }

// Str boxes a string the caller did not charge (a substring, a field): the box is charged.
func (c *Call) Str(s string) (any, error) {
	if s == "" {
		return "", nil
	}
	if err := c.Alloc(boxSize); err != nil {
		return nil, err
	}
	return s, nil
}

// Int boxes an int, charged.
func (c *Call) Int(n int) (any, error) {
	if err := c.Alloc(8); err != nil {
		return nil, err
	}
	return n, nil
}

// Int64 boxes an int64, charged.
func (c *Call) Int64(n int64) (any, error) {
	if err := c.Alloc(8); err != nil {
		return nil, err
	}
	return n, nil
}

// Float boxes a float64, charged.
func (c *Call) Float(f float64) (any, error) {
	if err := c.Alloc(8); err != nil {
		return nil, err
	}
	return f, nil
}

// Time boxes a time.Time, charged.
func (c *Call) Time(t time.Time) (any, error) {
	if err := c.Alloc(24); err != nil {
		return nil, err
	}
	return t, nil
}

// Exact returns a builder holding exactly n bytes, charged as n (an exactly counted value).
func (c *Call) Exact(n int) (*strings.Builder, error) {
	if err := c.Value(n); err != nil {
		return nil, err
	}
	if err := c.Alloc(n); err != nil {
		return nil, err
	}
	b := &strings.Builder{}
	b.Grow(n)
	return b, nil
}

// Slice returns an empty []any with room for n elements, charged 16 bytes each.
func (c *Call) Slice(n int) ([]any, error) {
	if err := c.Alloc(16 * n); err != nil {
		return nil, err
	}
	return make([]any, 0, n), nil
}

// Strings returns an empty []string with room for n elements, charged 16 bytes each.
func (c *Call) Strings(n int) ([]string, error) {
	if err := c.Alloc(16 * n); err != nil {
		return nil, err
	}
	return make([]string, 0, n), nil
}

// MapOf returns an empty map[string]any, its header charged and no room reserved: the caller
// charges each entry before inserting it, so the map grows only by what was charged.
func (c *Call) MapOf() (map[string]any, error) {
	if err := c.Alloc(48); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

// scratchBuf is printf's scratch, charged once per execution.
func (c *Call) scratchBuf() ([]byte, error) {
	if c.scratch == nil {
		if err := c.Alloc(scratchSize); err != nil {
			return nil, err
		}
		c.scratch = make([]byte, 0, scratchSize)
	}
	return c.scratch[:0], nil
}

// Regexp counts one regular expression compiled by the execution (at most 32).
func (c *Call) Regexp(pattern string) error {
	if c.err != nil {
		return c.err
	}
	c.res++
	if c.res > maxRegexps || len(pattern) > maxPattern {
		return c.fail(CodeMemory)
	}
	return c.Alloc(64 * len(pattern))
}

// The regular expression limits: at most 32 per execution, 1 KiB of pattern, 2 000 nodes once
// counted repetitions are expanded (the redaction policy's program cap), and the matching work
// (input bytes × nodes) charged as steps.
const (
	maxRegexps    = 32
	maxPattern    = 1 << 10
	maxRegexNodes = 2000
	instSize      = 64
	matchPerStep  = 1024
)
