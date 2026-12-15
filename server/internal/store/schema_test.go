package store

import (
	"errors"
	"testing"
)

// TestOwnerRoutingStagedUpgrade (#703 §3.1 rollout): a schema-35 binary refuses a schema-37
// database in serve and in migrate (a release that adds a migration is never skipped).
func TestOwnerRoutingStagedUpgrade(t *testing.T) {
	var se *SchemaError
	if err := CheckServeSchema(37, 35); !errors.As(err, &se) || !se.Ahead || se.Migrate {
		t.Errorf("CheckServeSchema(37, 35) = %v, want ahead", err)
	}
	if err := CheckMigrateSchema(37, 35); !errors.As(err, &se) || !se.Ahead || !se.Migrate {
		t.Errorf("CheckMigrateSchema(37, 35) = %v, want ahead (migrate)", err)
	}
	if err := CheckServeSchema(37, 36); err != nil {
		t.Errorf("CheckServeSchema(37, 36) = %v, want the N+1 window", err)
	}
}
