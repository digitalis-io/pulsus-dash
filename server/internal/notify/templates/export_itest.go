//go:build itest

package templates

// Compiles is the number of library compiles e has made (the itests' counter, #628).
func (e *Engine) Compiles() int64 { return e.compiles.Load() }
