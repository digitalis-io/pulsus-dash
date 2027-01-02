package core

import (
	"errors"
	"slices"
	"time"
)

// RetentionDomain is a retention domain of T11 Table 4.11a: a set of tables that share one
// per-organisation retention class (T11-009).
type RetentionDomain string

// The retention domains with per-organisation classes (#641). The other domains of Table 4.11a
// come with their tables.
const (
	RetentionAlertHistory RetentionDomain = "alert_history"
	RetentionEvalHealth   RetentionDomain = "eval_health"
	// RetentionAudit is the audit log. All its entries stay in one set of partitions whatever the class, so there is nothing to converge (#992).
	RetentionAudit RetentionDomain = "audit"
)

// RetentionUnit is the grain of a domain's classes.
type RetentionUnit string

// The class grains: months or days.
const (
	RetentionMonth RetentionUnit = "month"
	RetentionDay   RetentionUnit = "day"
)

// RetentionDomainSpec is one domain of T11 Table 4.11a: its class grain, the classes an
// organisation may choose, the default class and the converge units (a unit is a table, or the
// notification job log with its members, which move together; none for the audit log).
type RetentionDomainSpec struct {
	Domain  RetentionDomain
	Unit    RetentionUnit
	Classes []int64
	Default int64
	Tables  []string
}

// RetentionDomains are the domains in API order. The SQL side (pulsus_retention_default, the
// retention_policies CHECK, pulsus_retention_pending's units) must agree
// (TestRetentionDomainsMatchSQL).
var RetentionDomains = []RetentionDomainSpec{
	{Domain: RetentionAlertHistory, Unit: RetentionMonth, Classes: []int64{3, 6, 13, 25, 37}, Default: 13,
		Tables: []string{"alert_transitions", "alert_transition_carries", "notification_deliveries", "notification_jobs"}},
	{Domain: RetentionEvalHealth, Unit: RetentionDay, Classes: []int64{30, 90}, Default: 30,
		Tables: []string{"rule_eval_stats"}},
	{Domain: RetentionAudit, Unit: RetentionMonth, Classes: []int64{13, 25, 37, 61, 84}, Default: AuditRetentionMonths},
}

// The errors of a retention change: an unknown domain (404) and a class the domain does not offer
// (400).
var (
	ErrRetentionDomain = errors.New("unknown retention domain")
	ErrRetentionClass  = errors.New("retention class not offered for the domain")
)

// RetentionSpec returns the spec of a domain, or ErrRetentionDomain.
func RetentionSpec(d RetentionDomain) (RetentionDomainSpec, error) {
	for _, s := range RetentionDomains {
		if s.Domain == d {
			return s, nil
		}
	}
	return RetentionDomainSpec{}, ErrRetentionDomain
}

// CheckClass returns nil for an offered class and ErrRetentionClass otherwise.
func (s RetentionDomainSpec) CheckClass(class int64) error {
	if slices.Contains(s.Classes, class) {
		return nil
	}
	return ErrRetentionClass
}

// RetentionPolicy is an organisation's retention of one domain: its class, the floor below which
// no row is visible (now less the class, never below what had expired before a change to a longer
// class), when it last changed (nil: never, the default) and whether rows of an earlier class are
// still being moved or purged.
type RetentionPolicy struct {
	Domain     RetentionDomain
	Class      int64
	Floor      time.Time
	ChangedAt  *time.Time
	Converging bool
	// BackUntil is until when a longer class brings back what a shorter one of the audit log has hidden; nil if nothing can be brought back.
	BackUntil *time.Time
}

// AuditRetentionBack is how long a shorter class of the audit log can be taken back: until then nothing that it hides is dropped. The trigger
// pulsus_audit_class has the same (TestAuditRetention).
const AuditRetentionBack = 7 * 24 * time.Hour

// RetentionConfirmError asks before a shorter class of the audit log hides entries: those older than Floor, Entries of them, or More than that. Confirm is what
// confirms just that.
type RetentionConfirmError struct {
	Confirm string
	Floor   time.Time
	Entries int64
	More    bool
}

// RetentionChangedError refuses a confirmation for another class of the audit log than the one it has now, Class, when the new one would be longer than that: who was asked whether entries may be hidden
// would bring back what somebody else has hidden meanwhile.
type RetentionChangedError struct{ Class int64 }

func (*RetentionChangedError) Error() string {
	return "the retention of the audit log was changed meanwhile"
}

func (*RetentionConfirmError) Error() string {
	return "a shorter retention of the audit log needs a confirmation"
}
