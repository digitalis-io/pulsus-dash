package telemetry

import (
	"errors"

	"github.com/prometheus/client_golang/prometheus"
)

// JobLagName is T06 §4.8's job-lag histogram: per job kind, the time from a job entering its
// queue to its run starting.
const JobLagName = "dash_job_lag_seconds"

// JobLagBuckets has 1 s as a boundary: the PRF-013 bound (T06 §7) is exact on it.
var JobLagBuckets []float64

// NewJobLag returns an unregistered dash_job_lag_seconds{job} histogram vec.
func NewJobLag() *prometheus.HistogramVec {
	return prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "dash_job_lag_stub"}, []string{"job"})
}

// JobLagStat is one job's gathered histogram: Count observations, Within of them ≤ Bound.
type JobLagStat struct {
	Count, Within uint64
	Bound         float64
}

// JobLagWithin gathers g and reports whether at least q of job's observations are ≤ bound.
func JobLagWithin(g prometheus.Gatherer, job string, bound, q float64) (JobLagStat, bool, error) {
	return JobLagStat{}, false, errors.New("not implemented")
}
