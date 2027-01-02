package auditlog

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The optional lines of the audit log (ENT-019, docs/server/audit-log.md#its-lines), in the server's own log or a file, for the machine's collector to take. Every server runs a Lines; one at a time
// writes a batch. No change waits for it: no transaction is open and no connection is held while it writes.

// lineLimits are how it goes on; the tests have quicker ones.
type lineLimits struct {
	every   time.Duration // a look at whether an entry waits
	pace    time.Duration // from one batch to the next while some wait
	hold    time.Duration // for how long a server has the next lines to itself: longer than a write takes
	tx      time.Duration // one transaction
	stop    time.Duration // what is under way when the server stops
	entries int           // of a batch: by pace fewer than the 10,000 in 30 s from which on journald drops a service's lines
	diffs   int           // bytes of diffs read for it, as they are stored
}

var linePart = lineLimits{every: 5 * time.Second, pace: time.Second, hold: time.Minute, tx: 20 * time.Second, stop: time.Second, entries: 200, diffs: 1 << 20}

const (
	linesCounted = 10_000    // entries that wait are counted up to here
	linesQuiet   = time.Hour // from one word of a failure to the next
)

// LineTo is where the lines go: to File, or to Stream if that is "", and there as logfmt if Text is set, as the server's other lines are.
type LineTo struct {
	Stream io.Writer
	Text   bool
	File   string
}

// lineFile is what addLines needs of a file.
type lineFile interface {
	io.ReaderAt
	io.Writer
	Stat() (os.FileInfo, error)
	Sync() error
	Truncate(size int64) error
}

// write writes whole lines, and returns when a file has them on its disk.
func (to LineTo) write(lines [][]byte) (err error) {
	if to.File == "" {
		for _, l := range lines { // each in one call, so that no other line of the server gets into it
			if _, err := to.Stream.Write(l); err != nil {
				return err
			}
		}
		return nil
	}
	// Opened for each batch: if a rotation has moved the file away, this makes a new one.
	f, err := os.OpenFile(to.File, os.O_RDWR|os.O_APPEND|os.O_CREATE, 0o600) // #nosec G304 -- the operator's own setting
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	if err := addLines(f, lines); err != nil {
		return err
	}
	if dir, err := os.Open(filepath.Dir(to.File)); err == nil { // the name of a new file; not every file system can
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}

// addLines writes to the end of the file. What a full disk has of them goes again, or each try would add to it, unless somebody else has written behind it.
func addLines(f lineFile, lines [][]byte) error {
	st, err := f.Stat()
	if err != nil {
		return err
	}
	if !st.Mode().IsRegular() {
		return fmt.Errorf("%s isn't a regular file", st.Name())
	}
	if st.Size() > 0 { // a line that a crash cut off must not take the next one with it
		last := make([]byte, 1)
		if _, err := f.ReadAt(last, st.Size()-1); err != nil {
			return err
		}
		if last[0] != '\n' {
			lines = slices.Insert(slices.Clone(lines), 0, []byte("\n"))
		}
	}
	n, err := f.Write(bytes.Join(lines, nil))
	if err == nil {
		err = f.Sync()
	}
	if err != nil {
		if now, serr := f.Stat(); serr == nil && now.Size() == st.Size()+int64(n) {
			err = errors.Join(err, f.Truncate(st.Size()))
		}
	}
	return err
}

// Lines writes a line for each entry of an organisation's log.
type Lines struct {
	s                *Service
	org              core.OrgID
	to               LineTo
	log              *slog.Logger
	part             lineLimits
	waiting, written prometheus.Gauge
	started          bool
	said             time.Time // when a failure was last told of
	failing          bool      // and it lasts
}

// Lines returns what writes the lines; nothing is written before Run.
func (s *Service) Lines(org core.OrgID, to LineTo, l *slog.Logger, reg prometheus.Registerer) (*Lines, error) {
	w := &Lines{s: s, org: org, to: to, log: l, part: linePart,
		waiting: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_audit_lines_waiting", Help: "Entries of the audit log that have no line yet (log.audit), counted up to 10000."}),
		written: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_audit_lines_last_written_timestamp_seconds", Help: "When this server last wrote lines of the audit log; 0 if it hasn't since its start."})}
	for _, m := range []prometheus.Collector{w.waiting, w.written} {
		if err := reg.Register(m); err != nil {
			return nil, fmt.Errorf("audit lines metrics: %w", err)
		}
	}
	return w, nil
}

// Run writes until ctx ends. A batch under way then has a moment to come to its end, so that it isn't written twice. While a write hangs Run does too: nobody must wait for its end without a limit.
func (w *Lines) Run(ctx context.Context) {
	work, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	defer context.AfterFunc(ctx, func() { time.AfterFunc(w.part.stop, cancel) })()
	for {
		wait := w.part.every
		wrote, more, err := w.batch(work)
		switch {
		case err != nil && work.Err() == nil && (!w.failing || time.Since(w.said) >= linesQuiet):
			w.failing, w.said = true, time.Now()
			w.log.ErrorContext(ctx, "audit_lines_wait", "error", err.Error(), "help", "the lines of the audit log aren't written; it goes on trying, and says so once an hour. Nothing of the log is lost")
		case wrote && w.failing: // that another server writes is no news of this one
			w.failing = false
			w.log.InfoContext(ctx, "audit_lines_written", "help", "the lines of the audit log go on")
		}
		if more {
			wait = w.part.pace
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// batch writes the lines of the next entries, if some wait and no other server writes, and says whether it has, and whether more wait. The cursor moves when they are written: a server that dies in
// between leaves it, and the lines are written again.
func (w *Lines) batch(ctx context.Context) (wrote, more bool, err error) {
	// A fault in an entry must never end the server.
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("auditlog: lines: %v", r)
		}
	}()
	tx := func(fn func(ctx context.Context, tx *store.OrgTx) error) error {
		ctx, cancel := context.WithTimeout(ctx, w.part.tx)
		defer cancel()
		return w.s.db.Tx(ctx, w.org, fn)
	}
	if !w.started {
		if err := tx(func(ctx context.Context, tx *store.OrgTx) error { return tx.StartAuditLines(ctx) }); err != nil {
			return false, false, err
		}
		w.started = true
	}
	claim, waiting := uuid.New(), 0
	var lines [][]byte
	var last time.Time
	if err := tx(func(ctx context.Context, tx *store.OrgTx) (err error) {
		if waiting, err = tx.AuditLinesWaiting(ctx, linesCounted); err != nil {
			return err
		}
		w.waiting.Set(float64(waiting)) // now, as the reading may fail and the writing hang
		if waiting == 0 {
			return nil
		}
		after, ok, err := tx.TakeAuditLines(ctx, claim, w.part.hold)
		if err != nil || !ok {
			return err
		}
		if lines, last, err = w.read(ctx, tx, after); err != nil || len(lines) > 0 {
			return err
		}
		return tx.EndAuditLines(ctx, claim, last)
	}); err != nil {
		return false, false, err
	}
	if len(lines) == 0 {
		return false, false, nil
	}
	werr := w.to.write(lines)
	if werr != nil {
		last = time.Time{}
	}
	err = tx(func(ctx context.Context, tx *store.OrgTx) error { return tx.EndAuditLines(ctx, claim, last) })
	if werr != nil {
		return false, false, fmt.Errorf("auditlog: lines: %w", werr)
	}
	if err != nil {
		return false, false, fmt.Errorf("auditlog: these lines may be written again: %w", err)
	}
	w.written.SetToCurrentTime()
	w.waiting.Set(float64(max(0, waiting-len(lines))))
	return true, waiting > len(lines), nil
}

// read makes the lines of the entries after one, with the names of this moment, and returns the time of the last.
func (w *Lines) read(ctx context.Context, tx *store.OrgTx, after time.Time) (lines [][]byte, last time.Time, err error) {
	var rows []store.AuditRow
	var hashes [][]byte
	if _, err := tx.AuditLinks(ctx, after.Add(time.Microsecond), uuid.Nil, w.part.entries, w.part.diffs, func(l store.AuditLink) (bool, error) {
		rows, hashes = append(rows, store.AuditRow{AuditEvent: l.AuditEvent, HasDiff: l.Diff != nil}), append(hashes, l.Hash)
		return true, nil
	}); err != nil {
		return nil, last, err
	}
	pol, err := w.s.policy(ctx, tx, rows)
	if err != nil {
		return nil, last, err
	}
	vs, err := w.s.views(ctx, tx, rows)
	if err != nil {
		return nil, last, err
	}
	for i, v := range vs {
		v.Withheld = v.Withheld || pol == nil && masked(v.ResourceKind) // its name is gone then; one that can't be masked must not hold up those after it
		line, err := copyLine(v, w.org, hashes[i], w.to.Text && w.to.File == "")
		if err != nil {
			return nil, last, err
		}
		lines, last = append(lines, line), v.At
	}
	return lines, last, nil
}
