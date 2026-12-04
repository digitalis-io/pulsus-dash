//go:build itest && race

package overlays_test

// timeFactor widens the read's time budget under the race detector, which slows every statement's
// Go side several times over.
const timeFactor = 5
