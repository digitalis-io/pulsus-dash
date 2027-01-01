package alertcore

import "testing"

// TestSeverityHealthMap is unit:severity-health-map (ALR-009; T16-005, T16-003).
func TestSeverityHealthMap(t *testing.T) {
	for s, want := range map[Severity]Health{SEV1: HealthFailing, SEV2: HealthDegraded, SEV3: HealthDegraded,
		SEV4: HealthWatch, "SEV9": HealthUnknown, "": HealthUnknown} {
		if got := HealthOf(s); got != want {
			t.Errorf("HealthOf(%q) = %q, want %q", s, got, want)
		}
	}
	rule := func(sev Severity, tells bool, errPol Policy) CoreRule {
		return CoreRule{Kind: KindThreshold, Severity: sev, NoDataAlert: tells, Error: errPol}
	}
	cases := []struct {
		state State
		data  DataStatus
		rule  CoreRule
		want  Health
	}{
		{Firing, DataOK, rule(SEV1, true, PolicyAlert), HealthFailing},
		{Firing, "", rule(SEV2, true, PolicyAlert), HealthDegraded},
		{Firing, DataOK, rule(SEV3, true, PolicyAlert), HealthDegraded},
		{Firing, DataOK, rule(SEV4, true, PolicyAlert), HealthWatch},
		{NoData, DataNoData, rule(SEV1, true, PolicyAlert), HealthUnknown},
		{Error, DataError, rule(SEV1, true, PolicyAlert), HealthUnknown},
		{NoData, DataOK, rule(SEV1, true, PolicyAlert), HealthUnknown},
		{Error, DataOK, rule(SEV1, true, PolicyAlert), HealthUnknown},
		{Firing, DataNoData, rule(SEV1, true, PolicyAlert), HealthUnknown},
		{Firing, DataNoData, rule(SEV1, false, PolicyAlert), HealthUnknown},
		{Firing, DataError, rule(SEV1, true, PolicyKeepLast), HealthUnknown},
		{Firing, DataError, rule(SEV2, true, PolicyOK), HealthDegraded},
		{Firing, DataError, rule(SEV2, false, PolicyAlert), HealthUnknown},
		{Normal, DataNoData, rule(SEV1, false, PolicyAlert), HealthUnknown},
		{Resolved, DataError, rule(SEV1, true, PolicyIgnore), HealthUnknown},
		{Pending, DataOK, rule(SEV1, true, PolicyAlert), HealthOK},
		{Resolved, DataOK, rule(SEV1, true, PolicyAlert), HealthOK},
		{Normal, DataOK, rule(SEV1, true, PolicyAlert), HealthOK},
		{Paused, DataOK, rule(SEV1, true, PolicyAlert), HealthOK},
		{"", "", rule(SEV1, true, PolicyAlert), HealthOK},
	}
	for _, c := range cases {
		st := InstanceState{State: c.state, Data: c.data}
		if got := InstanceHealth(st, c.rule); got != c.want {
			t.Errorf("InstanceHealth(%s, data %q, noData alert %t, error %s) = %q, want %q",
				c.state, c.data, c.rule.NoDataAlert, c.rule.Error, got, c.want)
		}
	}
}
