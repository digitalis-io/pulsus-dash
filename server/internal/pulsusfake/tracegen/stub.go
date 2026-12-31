package tracegen

import (
	"io"
	"net/http"
)

const (
	every = 10
	base  = "/api/traces/v1/"
)

// Named, ID, WriteOTLP, WriteLines and Serve are not there yet.
func Named(string) (Trace, bool) { return at(0), true }

// ID is not there yet.
func ID(string) string { return "" }

func at(int64) Trace {
	s := newStory(0, 0)
	s.in("")
	s.step(-1, "", "", 0, 0, 0)
	return s.trace("")
}

// WriteOTLP is not there yet.
func WriteOTLP(io.Writer, Trace) error { return nil }

// WriteLines is not there yet.
func WriteLines(io.Writer, Trace) error { return nil }

// Serve is not there yet.
func Serve(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNotImplemented) }

func find(attrs []Attr, key string) any {
	for _, a := range attrs {
		if a.Key == key {
			return a.Value
		}
	}
	return nil
}

var _ = []int{kindInternal, kindServer, kindClient, kindProducer, int(ms)}
