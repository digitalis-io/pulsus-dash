//go:build itest && !race

package overlays_test

// timeFactor widens the read's time budget under the race detector (1 without it).
const timeFactor = 1
