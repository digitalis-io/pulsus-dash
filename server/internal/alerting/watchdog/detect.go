package watchdog

import "time"

// Detect finds the organisation's pipeline conditions at in.Now (plan #577 §4.1). It is pure.
func Detect(in OrgInput) []Finding {
	return nil
}

// Reconcile applies findings to the organisation's alert rows at now and returns the rows that
// changed.
func Reconcile(rows []Row, found []Finding, now time.Time) []Row {
	return nil
}
