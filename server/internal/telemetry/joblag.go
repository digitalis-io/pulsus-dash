package telemetry

import (
	"fmt"
	"slices"

	"github.com/prometheus/client_golang/prometheus"
)

// JobLagName is T06 §4.8's job-lag histogram: per job kind, the time from a job entering its
// queue to its run starting.
const JobLagName = "dash_job_lag_seconds"

// JobLagBuckets has 1 s as a boundary: the PRF-013 bound (T06 §7) is exact on it.
var JobLagBuckets = []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30}

// NewJobLag returns an unregistered dash_job_lag_seconds{job} histogram vec. One vec serves every
// job kind of the process; its owner registers it once.
func NewJobLag() *prometheus.HistogramVec {
	return prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: JobLagName,
		Help:    "Time from a job entering its queue to its run starting, by job kind (T06 §4.8; rca1: RCA stage 1, #721).",
		Buckets: slices.Clone(JobLagBuckets)}, []string{"job"})
}

// JobLagStat is one job's gathered histogram: Count observations, Within of them ≤ Bound.
type JobLagStat struct {
	Count, Within uint64
	Bound         float64
}

// JobLagWithin gathers g and reports whether at least q of job's observations are ≤ bound
// (float64(Within) >= q*float64(Count)), i.e. the q-quantile of the lag is ≤ bound. Errors:
// gathering fails; no dash_job_lag_seconds series with job; Count == 0; bound is not one of
// JobLagBuckets (exact float equality).
func JobLagWithin(g prometheus.Gatherer, job string, bound, q float64) (JobLagStat, bool, error) {
	if !slices.Contains(JobLagBuckets, bound) {
		return JobLagStat{}, false, fmt.Errorf("%s: bound %g s is not a bucket boundary", JobLagName, bound)
	}
	mfs, err := g.Gather()
	if err != nil {
		return JobLagStat{}, false, fmt.Errorf("%s: gather: %w", JobLagName, err)
	}
	for _, mf := range mfs {
		if mf.GetName() != JobLagName {
			continue
		}
		for _, m := range mf.GetMetric() {
			match := false
			for _, l := range m.GetLabel() {
				if l.GetName() == "job" && l.GetValue() == job {
					match = true
				}
			}
			h := m.GetHistogram()
			if !match || h == nil {
				continue
			}
			st := JobLagStat{Count: h.GetSampleCount(), Bound: bound}
			if st.Count == 0 {
				return st, false, fmt.Errorf("%s{job=%q}: no observations", JobLagName, job)
			}
			for _, b := range h.GetBucket() {
				if b.GetUpperBound() == bound {
					st.Within = b.GetCumulativeCount()
				}
			}
			return st, float64(st.Within) >= q*float64(st.Count), nil
		}
	}
	return JobLagStat{}, false, fmt.Errorf("%s: no series with job=%q", JobLagName, job)
}
