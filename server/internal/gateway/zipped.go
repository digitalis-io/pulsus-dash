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

// zipped writes an answer line by line, zipped if the caller takes that, and each line at once. Every megabyte has a time in
// which the caller must take it, so one that stops reading, or is lost, holds nothing for longer (T06-031).
type zipped struct {
	ctx  context.Context
	rc   *http.ResponseController
	to   io.Writer
	gz   *gzip.Writer
	line time.Duration
}

// newZipped sets the headers of the answer and begins it.
func newZipped(ctx context.Context, w http.ResponseWriter, r *http.Request, contentType string, line time.Duration) *zipped {
	h := w.Header()
	h.Set("Content-Type", contentType)
	h.Add("Vary", "Accept-Encoding")
	z := &zipped{ctx: ctx, rc: http.NewResponseController(w), to: w, line: line}
	if takesGzip(r) {
		h.Set("Content-Encoding", "gzip")
		z.gz, _ = gzip.NewWriterLevel(w, gzip.BestSpeed) // the level is a valid one
		z.to = z.gz
	}
	w.WriteHeader(http.StatusOK)
	return z
}

// begin gives the caller its time for the next piece. A writer without deadlines, as in tests, has none.
func (z *zipped) begin() error {
	until := time.Now().Add(z.line)
	if all, ok := z.ctx.Deadline(); ok && all.Before(until) {
		until = all
	}
	if err := z.rc.SetWriteDeadline(until); err != nil && !errors.Is(err, errors.ErrUnsupported) {
		return err
	}
	return nil
}

// write writes a line, whose '\n' it adds, and hands it on. It stops when ctx has ended.
func (z *zipped) write(line []byte) error {
	line = append(line, '\n')
	for len(line) > 0 {
		if err := z.ctx.Err(); err != nil {
			return err
		}
		if err := z.begin(); err != nil {
			return err
		}
		n := min(len(line), pieceBytes)
		if _, err := z.to.Write(line[:n]); err != nil {
			return err
		}
		line = line[n:]
	}
	return z.flush()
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
