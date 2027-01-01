//go:build !race

package gateway

const raceOn = false

// faster is how many times faster a made-up source of lists reads, and our limits end. Looking for races slows down the source itself.
const faster = 20
