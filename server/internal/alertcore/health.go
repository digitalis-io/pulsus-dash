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
// data missing (noData) or failing (error) under a policy other than ok is unknown, whatever the
// state, Firing included; state nodata or error is unknown; firing is its severity's health;
// any other state is ok.
func InstanceHealth(st InstanceState, rule CoreRule) Health {
	switch st.Data {
	case DataNoData:
		if policyOf(rule.NoData) != PolicyOK {
			return HealthUnknown
		}
	case DataError:
		if policyOf(rule.Error) != PolicyOK {
			return HealthUnknown
		}
	}
	switch st.State {
	case NoData, Error:
		return HealthUnknown
	case Firing:
		return HealthOf(rule.Severity)
	}
	return HealthOK
}
