//go:build itest

package incidentstest

import (
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// WriteOrigin writes a stage-1 origin result for incident as T15 would (#693 part 2, ADR-0081),
// with an explicit created_at (superuser SQL, tests only), and returns its id; entity "" is none.
func WriteOrigin(t testing.TB, superURL string, org core.OrgID, incident uuid.UUID, unit, entity string, explained []string,
	createdAt time.Time) int64 {
	t.Helper()
	if explained == nil {
		explained = []string{}
	}
	id := storetest.QueryString(t, superURL, `INSERT INTO incident_origin_results (org_id, incident_id, unit, entity_key, explained, created_at)
		VALUES ($1, $2, $3, nullif($4, ''), $5, $6) RETURNING id::text`, uuid.UUID(org), incident, unit, entity, explained, createdAt)
	n, err := strconv.ParseInt(id, 10, 64)
	if err != nil {
		t.Fatalf("write origin: %q", id)
	}
	return n
}
