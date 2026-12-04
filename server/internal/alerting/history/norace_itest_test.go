//go:build itest && !race

package history_test

// allocFactor widens allocation bounds under the race detector (1 without it).
const allocFactor = 1
