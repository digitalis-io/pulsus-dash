package gateway

import (
	"compress/gzip"
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

// takesGzip reports whether a caller takes an answer that is zipped with gzip.
func takesGzip(r *http.Request) bool {
	for _, v := range r.Header.Values("Accept-Encoding") {
		for _, part := range strings.Split(v, ",") {
			coding, params, _ := strings.Cut(part, ";")
			if strings.EqualFold(strings.TrimSpace(coding), "gzip") {
				return !zeroQ(params)
			}
		}
	}
	return false
}

// pieceBytes is how much of a line is written under one deadline.
const pieceBytes = 1 << 20

// zipped writes an answer line by line, zipped if the caller takes that, and each line at once. Every piece, of a megabyte at
// most, has a time in which the caller must take it, so one that stops reading, or is lost, holds nothing for longer (T06-031).
type zipped struct {
	ctx  context.Context
	rc   *http.ResponseController
	to   io.Writer
	gz   *gzip.Writer
	line time.Duration
	open bool // a line was begun and isn't ended
}

// newZipped sets the headers of the answer and begins it.
func newZipped(ctx context.Context, w http.ResponseWriter, r *http.Request, contentType string, line time.Duration) *zipped {
	h := w.Header()
	h.Set("Content-Type", contentType)
	h.Add("Vary", "Accept-Encoding")
	h.Set("X-Accel-Buffering", "no") // some proxies keep an answer back otherwise
	z := &zipped{ctx: ctx, rc: http.NewResponseController(w), to: w, line: line}
	if takesGzip(r) {
		h.Set("Content-Encoding", "gzip")
		z.gz, _ = gzip.NewWriterLevel(w, gzip.BestSpeed) // the level is a valid one
		z.to = z.gz
	}
	w.WriteHeader(http.StatusOK)
	return z
}

// begin gives the caller its time for the next piece, all of it even if the whole request ends before that: so whoever is cut off has
// taken nothing for that long. A writer without deadlines, as in tests, has none.
func (z *zipped) begin() error {
	if err := z.rc.SetWriteDeadline(time.Now().Add(z.line)); err != nil && !errors.Is(err, errors.ErrUnsupported) {
		return err
	}
	return nil
}

// endWith ends the answer as soon as ctx ends, also while it waits for the caller. cancel must end the context of z. The handler must call the func that it gives before it returns.
func (z *zipped) endWith(ctx context.Context, cancel context.CancelFunc) func() {
	done := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(done)
		cancel()
		_ = z.rc.SetWriteDeadline(time.Now())
	})
	return func() {
		if !stop() {
			<-done
		}
	}
}

// write writes a line, or what is left of one, adds its '\n' and hands it on. It stops when ctx has ended.
func (z *zipped) write(line []byte) error {
	if err := z.part(append(line, '\n')); err != nil {
		return err
	}
	z.open = false
	return z.flush()
}

// part writes a part of a line, so that a long one needn't be held whole.
func (z *zipped) part(line []byte) error {
	for len(line) > 0 {
		if err := z.begin(); err != nil {
			return err
		}
		if err := z.ctx.Err(); err != nil { // after begin, or it could undo what endWith did
			return err
		}
		n := min(len(line), pieceBytes)
		z.open = true
		if _, err := z.to.Write(line[:n]); err != nil {
			return err
		}
		line = line[n:]
	}
	return nil
}

// last writes a line of its own, also after one that wasn't ended.
func (z *zipped) last(line []byte) error {
	if z.open {
		line = append([]byte{'\n'}, line...)
	}
	return z.write(line)
}

func (z *zipped) flush() error {
	if z.gz != nil {
		if err := z.gz.Flush(); err != nil {
			return err
		}
	}
	if err := z.rc.Flush(); err != nil && !errors.Is(err, errors.ErrUnsupported) {
		return err
	}
	return nil
}

// close ends the answer.
func (z *zipped) close() error {
	if z.gz != nil {
		if err := z.gz.Close(); err != nil {
			return err
		}
	}
	return z.rc.Flush()
}
