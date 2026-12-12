package redact

import (
	"fmt"
	"strings"
	"testing"
)

// BenchmarkApply (bench:redaction-apply, report-only): 1 000 values of 64 bytes under 64 rules.
func BenchmarkApply(b *testing.B) {
	d := DefaultDoc()
	d.Detectors.IP = true
	for i := range 64 {
		d.Rules = append(d.Rules, Rule{Name: fmt.Sprintf("r%d", i), Match: "value", Pattern: fmt.Sprintf("REF%02d-[0-9]{6}", i)})
	}
	p, err := Compile(d)
	if err != nil {
		b.Fatal(err)
	}
	values := make([]string, 1000)
	for i := range values {
		v := fmt.Sprintf("job %d on host 10.0.%d.%d for REF%02d-%06d ops@example.test ", i, i%250, i%200, i%64, i)
		values[i] = (v + strings.Repeat("x", 64))[:64]
	}
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		for _, v := range values {
			if _, err := p.Apply("note", v); err != nil {
				b.Fatal(err)
			}
		}
	}
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N*len(values)), "ns/value")
}

// BenchmarkApplyLabels (report only, #670): the default floor over 1 000 instance labels
// ("host-<n>.example.net:9100"), as the 100k feed snapshot redacts them.
func BenchmarkApplyLabels(b *testing.B) {
	values := make([]string, 1000)
	for i := range values {
		values[i] = fmt.Sprintf("host-%d.example.net:9100", i)
	}
	p := Default()
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		for _, v := range values {
			if _, err := p.Apply("instance", v); err != nil {
				b.Fatal(err)
			}
		}
	}
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N*len(values)), "ns/label")
}
