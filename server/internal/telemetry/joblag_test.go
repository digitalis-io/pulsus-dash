package telemetry

import (
	"slices"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	dto "github.com/prometheus/client_model/go"
)

// T06 §4.8 (#721): dash_job_lag_seconds{job} is a histogram whose buckets are JobLagBuckets,
// strictly increasing, with 1 s exactly among them.
func TestNewJobLag(t *testing.T) {
	reg := prometheus.NewRegistry()
	vec := NewJobLag()
	reg.MustRegister(vec)
	vec.WithLabelValues("rca1").Observe(0.2)
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	if len(mfs) != 1 {
		t.Fatalf("%d families, want 1", len(mfs))
	}
	mf := mfs[0]
	if mf.GetName() != JobLagName || mf.GetName() != "dash_job_lag_seconds" || mf.GetType() != dto.MetricType_HISTOGRAM {
		t.Fatalf("family %s %v, want dash_job_lag_seconds HISTOGRAM", mf.GetName(), mf.GetType())
	}
	if len(mf.GetMetric()) != 1 {
		t.Fatalf("%d series, want 1", len(mf.GetMetric()))
	}
	m := mf.GetMetric()[0]
	if ls := m.GetLabel(); len(ls) != 1 || ls[0].GetName() != "job" || ls[0].GetValue() != "rca1" {
		t.Errorf("labels %v, want job=rca1", ls)
	}
	var bounds []float64
	for _, b := range m.GetHistogram().GetBucket() {
		bounds = append(bounds, b.GetUpperBound())
	}
	if !slices.Equal(bounds, JobLagBuckets) {
		t.Errorf("bucket bounds %v, want %v", bounds, JobLagBuckets)
	}
	if !slices.Contains(JobLagBuckets, 1.0) {
		t.Errorf("JobLagBuckets %v lack 1 s", JobLagBuckets)
	}
	for i := 1; i < len(JobLagBuckets); i++ {
		if JobLagBuckets[i] <= JobLagBuckets[i-1] {
			t.Errorf("JobLagBuckets not strictly increasing at %d: %v", i, JobLagBuckets)
		}
	}
}

// PRF-013's gate logic (T06 §7, T05-002): the q-quantile is within the bound when at least q of the
// observations are in the bound's bucket; the bound must be a bucket boundary; no series and no
// observations are errors.
func TestJobLagWithin(t *testing.T) {
	type obs struct {
		v float64
		n int
	}
	cases := []struct {
		name  string
		obs   []obs
		job   string
		bound float64
		ok    bool
		stat  JobLagStat
		err   string
	}{
		{name: "a", obs: []obs{{0.5, 99}, {2, 1}}, job: "rca1", bound: 1, ok: true, stat: JobLagStat{Count: 100, Within: 99, Bound: 1}},
		{name: "b", obs: []obs{{0.5, 98}, {2, 2}}, job: "rca1", bound: 1, ok: false, stat: JobLagStat{Count: 100, Within: 98, Bound: 1}},
		{name: "c", job: "rca1", bound: 1, err: "no observations"},
		{name: "d", obs: []obs{{0.5, 1}}, job: "rca1", bound: 0.7, err: "not a bucket"},
		{name: "e", obs: []obs{{0.5, 1}}, job: "x", bound: 1, err: "no series"},
		{name: "f", obs: []obs{{1.0, 1}}, job: "rca1", bound: 1, ok: true, stat: JobLagStat{Count: 1, Within: 1, Bound: 1}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			vec := NewJobLag()
			reg.MustRegister(vec)
			o := vec.WithLabelValues("rca1")
			for _, ob := range c.obs {
				for range ob.n {
					o.Observe(ob.v)
				}
			}
			stat, ok, err := JobLagWithin(reg, c.job, c.bound, 0.99)
			if c.err != "" {
				if err == nil || !strings.Contains(err.Error(), c.err) {
					t.Fatalf("err %v, want %q", err, c.err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if ok != c.ok || stat != c.stat {
				t.Errorf("got %+v %v, want %+v %v", stat, ok, c.stat, c.ok)
			}
		})
	}
}
