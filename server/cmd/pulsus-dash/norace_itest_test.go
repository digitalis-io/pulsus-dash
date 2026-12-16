//go:build itest && !race

package main

// raceBuild is true under the race detector (bench:leader-capacity's reference prerequisites, #591).
const raceBuild = false
