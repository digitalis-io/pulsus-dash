package alertcore

// HealthOf maps a severity to its health (T16-005).
func HealthOf(s Severity) Health {
	_ = s
	return ""
}

// InstanceHealth is an instance's health.
func InstanceHealth(st InstanceState, rule CoreRule) Health {
	_, _ = st, rule
	return ""
}
