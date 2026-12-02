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
	rule := func(sev Severity, noData, errPol Policy) CoreRule {
		return CoreRule{Kind: KindThreshold, Severity: sev, NoData: noData, Error: errPol}
	}
	cases := []struct {
		state State
		data  DataStatus
		rule  CoreRule
		want  Health
	}{
		{Firing, DataOK, rule(SEV1, PolicyAlert, PolicyAlert), HealthFailing},
		{Firing, "", rule(SEV2, PolicyAlert, PolicyAlert), HealthDegraded},
		{Firing, DataOK, rule(SEV3, PolicyAlert, PolicyAlert), HealthDegraded},
		{Firing, DataOK, rule(SEV4, PolicyAlert, PolicyAlert), HealthWatch},
		{NoData, DataNoData, rule(SEV1, PolicyAlert, PolicyAlert), HealthUnknown},
		{Error, DataError, rule(SEV1, PolicyAlert, PolicyAlert), HealthUnknown},
		{NoData, DataOK, rule(SEV1, PolicyAlert, PolicyAlert), HealthUnknown},
		{Error, DataOK, rule(SEV1, PolicyAlert, PolicyAlert), HealthUnknown},
		{Firing, DataNoData, rule(SEV1, PolicyKeepLast, PolicyAlert), HealthUnknown},
		{Firing, DataNoData, rule(SEV1, PolicyIgnore, PolicyAlert), HealthUnknown},
		{Firing, DataError, rule(SEV1, PolicyAlert, PolicyKeepLast), HealthUnknown},
		{Firing, DataNoData, rule(SEV1, PolicyOK, PolicyAlert), HealthFailing},
		{Firing, DataError, rule(SEV2, PolicyAlert, PolicyOK), HealthDegraded},
		{Firing, DataError, rule(SEV2, PolicyOK, PolicyAlert), HealthUnknown},
		{Normal, DataNoData, rule(SEV1, PolicyIgnore, PolicyAlert), HealthUnknown},
		{Resolved, DataError, rule(SEV1, PolicyAlert, PolicyIgnore), HealthUnknown},
		{Normal, DataNoData, rule(SEV1, PolicyOK, PolicyAlert), HealthOK},
		{Pending, DataOK, rule(SEV1, PolicyAlert, PolicyAlert), HealthOK},
		{Resolved, DataOK, rule(SEV1, PolicyAlert, PolicyAlert), HealthOK},
		{Normal, DataOK, rule(SEV1, PolicyAlert, PolicyAlert), HealthOK},
		{Paused, DataOK, rule(SEV1, PolicyAlert, PolicyAlert), HealthOK},
		{"", "", rule(SEV1, PolicyAlert, PolicyAlert), HealthOK},
	}
	for _, c := range cases {
		st := InstanceState{State: c.state, Data: c.data}
		if got := InstanceHealth(st, c.rule); got != c.want {
			t.Errorf("InstanceHealth(%s, data %q, noData %s, error %s) = %q, want %q",
				c.state, c.data, c.rule.NoData, c.rule.Error, got, c.want)
		}
	}
}
