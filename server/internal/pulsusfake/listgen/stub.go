// Package listgen makes up sources of any size for the lists of the query pages.
package listgen

import (
	"net/http"
	"time"
)

type (
	// Spec says what a source has.
	Spec struct {
		Metrics         int
		Series, Largest int64
		Labels          []Label
		Lives           map[int]Life
	}
	// Life is when a metric has series.
	Life struct{ From, To time.Time }
	// Label is a label of series.
	Label struct {
		Name    string
		Values  int
		Series  int64
		Metrics int
		Buckets bool
		Text    func(b []byte, n int) []byte
	}
	// World is a source's metrics and labels.
	World struct {
		first  []int64
		labels []*labelData
	}
	labelData struct {
		Label
		first []int64
	}
	// Options of a source.
	Options struct {
		Faster int
		Slower float64
		On     func(*Read)
		Now    func() time.Time
	}
	// Read is one read of the source.
	Read struct {
		Cost   time.Duration
		Status int
		Lost   bool
		Left   bool
	}
	// Source answers as a source with the metrics of a World does.
	Source  struct{}
	matcher struct {
		name    string
		matches func(string) bool
	}
)

var le, syllables func([]byte, int) []byte

func oneOf(...string) func([]byte, int) []byte { return nil }

// Value is the text of value n.
func (l *Label) Value(int) string { return "" }

// New makes the world of a spec.
func New(Spec) *World { return &World{first: make([]int64, 7001)} }

// Small is as large as the source that the costs were measured on.
func Small() *World { return New(Spec{}) }

// Large has a million metrics.
func Large() *World { return New(Spec{}) }

// Skewed has no small metric.
func Skewed() *World { return New(Spec{}) }

// Metrics is how many there are.
func (w *World) Metrics() int { return 0 }

// Name is the name of metric i.
func (w *World) Name(int) string { return "" }

// SeriesOf is how many series metric i has.
func (w *World) SeriesOf(int) int64 { return 0 }

func (w *World) label(string) *labelData              { return &labelData{} }
func (w *World) seriesWith(*labelData) int64          { return 0 }
func (w *World) on(*labelData, int) (int64, bool)     { return 0, false }
func (w *World) labelsOf(int, int64) []byte           { return nil }
func (w *World) lives(int, time.Time, time.Time) bool { return false }

func matchersOf(string) ([]matcher, bool) { return nil, false }

// NewSource is a source over w.
func NewSource(*World, Options) *Source { return &Source{} }

// Reads are those since the last Reset.
func (s *Source) Reads() []Read { return make([]Read, 2) }

// Working is how many reads the source works on.
func (s *Source) Working() (now, most int) { return 0, 0 }

// Reset forgets the reads.
func (s *Source) Reset() {}

// Serves reports whether a source answers r.
func Serves(*http.Request) bool { return true }

func (s *Source) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusNotImplemented)
}
