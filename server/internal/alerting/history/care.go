package history

import "math"

// CareScore is the interim care score of an incident (#695 §3.2, ALR-028 data until part 2's
// model): open, w × (0.5 + 0.05 × min(active, 10)) with w = SEV1 1.0, SEV2 0.7, SEV3 0.4, SEV4 0.2;
// resolved, 0; rounded to 3 decimals.
func CareScore(severity, status string, active int) float64 {
	if status != "open" {
		return 0
	}
	w := 0.0
	switch severity {
	case "SEV1":
		w = 1.0
	case "SEV2":
		w = 0.7
	case "SEV3":
		w = 0.4
	case "SEV4":
		w = 0.2
	}
	return math.Round(w*(0.5+0.05*float64(min(max(active, 0), 10)))*1000) / 1000
}
