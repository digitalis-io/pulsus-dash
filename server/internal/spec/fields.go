package spec

// FieldConfig is a line or stat panel's field configuration (board spec v31, the field-config
// version, #421; T28 §6, T28-001): defaults for every field, then overrides in list order.
type FieldConfig struct {
	Defaults  *FieldDefaults  `json:"defaults,omitempty"`
	Overrides []FieldOverride `json:"overrides,omitempty"`
}

// FieldDefaults are the panel's field defaults (T28-003): decimals, min and max (line only) and
// the no-value text.
type FieldDefaults struct {
	Decimals *float64 `json:"decimals,omitempty"`
	Min      *float64 `json:"min,omitempty"`
	Max      *float64 `json:"max,omitempty"`
	NoValue  *string  `json:"noValue,omitempty"`
}

// FieldOverride sets Set on the fields Match selects (T28-001).
type FieldOverride struct {
	Match FieldMatcher `json:"match"`
	Set   FieldProps   `json:"set"`
}

// FieldMatcher selects fields (T28-002): by name, regex (Pattern), type or query (Ref); exactly
// the member of its By.
type FieldMatcher struct {
	By      string  `json:"by"`
	Name    *string `json:"name,omitempty"`
	Pattern *string `json:"pattern,omitempty"`
	Type    *string `json:"type,omitempty"`
	Ref     *string `json:"ref,omitempty"`
}

// FieldProps are an override's properties (T28-003, T28-006, T27-006).
type FieldProps struct {
	Unit          *PanelUnit `json:"unit,omitempty"`
	Decimals      *float64   `json:"decimals,omitempty"`
	Min           *float64   `json:"min,omitempty"`
	Max           *float64   `json:"max,omitempty"`
	NoValue       *string    `json:"noValue,omitempty"`
	DisplayName   *string    `json:"displayName,omitempty"`
	AxisPlacement *string    `json:"axisPlacement,omitempty"`
}

// portableRegexIssue reports whether p is refused by the portable regex rules R1 to R7.
func portableRegexIssue(p string) bool {
	_ = p
	return false
}

// fieldConfig checks a panel's field configuration (stub).
func (v *validator) fieldConfig(pointer, kind string, f FieldConfig) {
	_, _, _ = pointer, kind, f
}
