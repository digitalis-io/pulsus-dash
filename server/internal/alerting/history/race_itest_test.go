//go:build itest && race

package history_test

// allocFactor widens allocation bounds under the race detector, which inflates every allocation.
const allocFactor = 8
