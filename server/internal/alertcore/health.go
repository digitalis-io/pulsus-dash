package alertcore

// HealthOf maps a severity to its health (T16-005, product 07 Table 3.3): SEV1 failing,
// SEV2 and SEV3 degraded, SEV4 watch; anything else unknown.
func HealthOf(s Severity) Health {
	switch s {
	case SEV1:
		return HealthFailing
	case SEV2, SEV3:
		return HealthDegraded
	case SEV4:
		return HealthWatch
	}
	return HealthUnknown
}

// InstanceHealth is an instance's health in the alert-set feed (T16-003, T16-005), first match:
// data missing is unknown, whatever the state (Firing included) and whatever the rule tells of it;
// failing under an Error policy other than ok is unknown; state nodata or error is unknown; firing
// is its severity's health; any other state is ok.
func InstanceHealth(st InstanceState, rule CoreRule) Health {
	if st.Data == DataNoData || (st.Data == DataError && policyOf(rule.Error) != PolicyOK) {
		return HealthUnknown
	}
	switch st.State {
	case NoData, Error:
		return HealthUnknown
	case Firing:
		return HealthOf(rule.Severity)
	}
	return HealthOK
}
