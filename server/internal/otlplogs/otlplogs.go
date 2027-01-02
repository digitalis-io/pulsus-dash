// Package otlplogs sends log lines to a PulsusDB, by OTLP/HTTP in protobuf (ENT-019, docs/operations/audit-copy.md).
package otlplogs

import (
	"context"
	"time"
)

// Options say where the lines go, and the one label that they have: the source makes a label of every attribute of the resource.
type Options struct {
	URL              string // the PulsusDB's address, without a path of a route
	Tenant, Database string // "" sends no header
	Credentials      string // user:password, or ""
	Service          string // service.name
}

// Record is one line.
type Record struct {
	At   time.Time
	Body string
}

// Sender sends them.
type Sender struct{}

// New returns one; nothing is sent before Send.
func New(Options) (*Sender, error) { return &Sender{}, nil }

// What Send returns unless all lines were taken. None names an address.
type (
	// Partly is an answer that so many lines weren't taken. The others are stored, so the request must not be sent again.
	Partly struct{ Rejected int }
	// Refused is one that no line was taken, for what was sent. Status is 200 if the source said so of every line.
	Refused struct{ Status int }
	// Unavailable is a source that is away, or too busy; Status is 0 without an answer. RetryAfter is what it asks for, 0 if nothing.
	Unavailable struct {
		Status     int
		RetryAfter time.Duration
		why        error
	}
	// Misconfigured is an answer that isn't of a PulsusDB that takes lines from here.
	Misconfigured struct{ Status int }
)

func (e Partly) Error() string        { return "" }
func (e Refused) Error() string       { return "" }
func (e Unavailable) Error() string   { return "" }
func (e Misconfigured) Error() string { return "" }

// Send sends the lines in one request.
func (s *Sender) Send(context.Context, []Record) error { return nil }
