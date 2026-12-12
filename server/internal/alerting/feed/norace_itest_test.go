//go:build itest && !race

package feed

// raceBuild is true under the race detector (the bench's reference prerequisites, #670).
const raceBuild = false
