package gotmpl

// Builtins exposes the function table to the probes of lint_test.go.
func Builtins() []Func { return builtins() }

// Exhaust spends a budget's memory, so the next charge fails.
func Exhaust(c *Call) { c.mem = int64(c.lim.Memory) }
