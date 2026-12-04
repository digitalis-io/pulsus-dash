package leader

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// fakeStatus answers AlertingStatus with a fixed row and records the organisation asked for.
type fakeStatus struct {
	st  core.AlertingStatus
	err error
	org core.OrgID
}

func (s *fakeStatus) AlertingStatus(_ context.Context, org core.OrgID) (core.AlertingStatus, error) {
	s.org = org
	return s.st, s.err
}

// TestCandidateStatus (#580, T16-039): the store's snapshot for the requesting organisation, with
// the answering replica's instance id and clock offset.
func TestCandidateStatus(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		c, _ := newCandidate(f, &logs{}, nil, nil)
		holder := uuid.MustParse("01938a3b-0000-7000-8000-0000000000bb")
		fs := &fakeStatus{st: core.AlertingStatus{Lease: core.LeaseRow{Holder: holder, Fencing: 7, Live: true}}}
		c.d.Status = fs
		other := core.OrgID(uuid.MustParse("01938a3b-0000-7000-8000-0000000000cc"))
		st, err := c.Status(context.Background(), other)
		if err != nil {
			t.Fatal(err)
		}
		if fs.org != other {
			t.Errorf("read the status of org %v, want the requesting org %v", fs.org, other)
		}
		if st.Lease.Holder != holder || st.Lease.Fencing != 7 || !st.Lease.Live {
			t.Errorf("lease %+v, want the store's", st.Lease)
		}
		if st.Self != c.d.Self.Instance {
			t.Errorf("Self = %v, want %v", st.Self, c.d.Self.Instance)
		}
		fs.err = errors.New("down")
		if _, err := c.Status(context.Background(), other); err == nil {
			t.Error("a store error was not returned")
		}
	})
}

// TestSyncStandbyWarning (#580, T19-019): with more than one live candidate and no synchronous
// standby, the candidate logs alerting_sync_standby_missing once; never with one candidate or a
// synchronous standby; the check runs on the heartbeat until it has warned.
func TestSyncStandbyWarning(t *testing.T) {
	for _, c := range []struct {
		name  string
		live  []int64
		sync  bool
		warns int
	}{
		{"two-replicas", []int64{2}, false, 1},
		{"second-joins-later", []int64{1, 1, 2}, false, 1},
		{"single", []int64{1}, false, 0},
		{"standby", []int64{2}, true, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := newFake()
				log := &logs{}
				cand, _ := newCandidate(f, log, nil, nil)
				var calls atomic.Int64
				cand.d.SyncStandby = func(context.Context) (int64, bool, error) {
					n := c.live[min(int(calls.Add(1))-1, len(c.live)-1)]
					return n, c.sync, nil
				}
				ctx, cancel := context.WithCancel(context.Background())
				done := make(chan struct{})
				go func() { defer close(done); cand.Run(ctx) }()
				time.Sleep(60 * time.Second)
				if n := log.count("alerting_sync_standby_missing"); n != c.warns {
					t.Errorf("%d alerting_sync_standby_missing logs, want %d", n, c.warns)
				}
				if calls.Load() == 0 {
					t.Error("the check never ran")
				}
				cancel()
				<-done
			})
		})
	}
}
