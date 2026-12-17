package store

import (
	"context"
	"testing"
)

// TestPoolAppNames: each pool's connections carry the URL's application_name (default
// pulsus-dash), the lease pool's with -lease, so pg_stat_activity attributes every connection of
// a replica to its pool (#739). Open does not connect.
func TestPoolAppNames(t *testing.T) {
	for _, tc := range []struct{ url, main, lease string }{
		{"postgres://app@localhost:1/db", "pulsus-dash", "pulsus-dash-lease"},
		{"postgres://app@localhost:1/db?application_name=api-0", "api-0", "api-0-lease"},
	} {
		d, err := Open(context.Background(), tc.url, 4)
		if err != nil {
			t.Fatal(err)
		}
		lease, _ := d.leasePool()
		if got := d.pool.Config().ConnConfig.RuntimeParams["application_name"]; got != tc.main {
			t.Errorf("%s: main pool application_name %q, want %q", tc.url, got, tc.main)
		}
		if got := lease.Config().ConnConfig.RuntimeParams["application_name"]; got != tc.lease {
			t.Errorf("%s: lease pool application_name %q, want %q", tc.url, got, tc.lease)
		}
		if got := lease.Config().MaxConns; got != leasePoolMax {
			t.Errorf("%s: lease pool MaxConns %d, want %d", tc.url, got, leasePoolMax)
		}
		d.Close()
	}
}
