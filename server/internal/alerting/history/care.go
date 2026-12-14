package history

// CareScore is the interim care score of an incident (#695 §3.2, ALR-028 data until part 2's
// model): open, w × (0.5 + 0.05 × min(active, 10)) with w = SEV1 1.0, SEV2 0.7, SEV3 0.4, SEV4 0.2;
// resolved, 0; rounded to 3 decimals.
func CareScore(severity, status string, active int) float64 {
	return -1 // stub (#695 tests first)
}
