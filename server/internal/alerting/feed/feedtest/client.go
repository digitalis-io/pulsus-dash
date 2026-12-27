// Package feedtest is a minimal WebSocket client for the feed's tests: it dials the upgrade, sends
// masked text frames and reads text and close frames, so a test sees the server's close code.
package feedtest

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // the WebSocket accept key (RFC 6455 §4.2.2)
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"time"
)

// Conn is one client socket.
type Conn struct {
	c  net.Conn
	br *bufio.Reader
}

// ErrRefused is an upgrade the server answered with a status other than 101.
type ErrRefused struct {
	Status int
	Body   string
}

func (e *ErrRefused) Error() string {
	return fmt.Sprintf("feedtest: upgrade refused: %d %s", e.Status, e.Body)
}

// Closed is the server's close frame.
type Closed struct{ Code int }

func (e *Closed) Error() string { return fmt.Sprintf("feedtest: closed %d", e.Code) }

// Dial upgrades rawURL (ws://host/path) with Origin origin ("" sends none) and the headers kv.
func Dial(rawURL, origin string, kv ...string) (*Conn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	c, err := net.DialTimeout("tcp", u.Host, 5*time.Second)
	if err != nil {
		return nil, err
	}
	key := make([]byte, 16)
	_, _ = rand.Read(key)
	k := base64.StdEncoding.EncodeToString(key)
	req := "GET " + u.RequestURI() + " HTTP/1.1\r\nHost: " + u.Host + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
		"Sec-WebSocket-Key: " + k + "\r\nSec-WebSocket-Version: 13\r\n"
	if origin != "" {
		req += "Origin: " + origin + "\r\n"
	}
	for i := 0; i+1 < len(kv); i += 2 {
		req += kv[i] + ": " + kv[i+1] + "\r\n"
	}
	if _, err := io.WriteString(c, req+"\r\n"); err != nil {
		_ = c.Close()
		return nil, err
	}
	br := bufio.NewReader(c)
	res, err := http.ReadResponse(br, nil)
	if err != nil {
		_ = c.Close()
		return nil, err
	}
	if res.StatusCode != http.StatusSwitchingProtocols {
		b, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		_ = c.Close()
		return nil, &ErrRefused{Status: res.StatusCode, Body: string(b)}
	}
	h := sha1.Sum([]byte(k + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")) //nolint:gosec // RFC 6455
	if res.Header.Get("Sec-WebSocket-Accept") != base64.StdEncoding.EncodeToString(h[:]) {
		_ = c.Close()
		return nil, errors.New("feedtest: bad accept key")
	}
	return &Conn{c: c, br: br}, nil
}

// Send writes one masked text frame.
func (c *Conn) Send(b []byte) error {
	hdr := []byte{0x81}
	switch n := len(b); {
	case n < 126:
		hdr = append(hdr, 0x80|byte(n))
	case n < 1<<16:
		hdr = append(hdr, 0x80|126)
		hdr = binary.BigEndian.AppendUint16(hdr, uint16(n))
	default:
		hdr = append(hdr, 0x80|127)
		hdr = binary.BigEndian.AppendUint64(hdr, uint64(n))
	}
	mask := make([]byte, 4)
	_, _ = rand.Read(mask)
	out := append(hdr, mask...)
	for i, x := range b {
		out = append(out, x^mask[i%4])
	}
	_, err := c.c.Write(out)
	return err
}

// Read returns the next text message; a close frame is *Closed.
func (c *Conn) Read(d time.Duration) ([]byte, error) {
	_ = c.c.SetReadDeadline(time.Now().Add(d))
	var msg []byte
	for {
		var h [2]byte
		if _, err := io.ReadFull(c.br, h[:]); err != nil {
			return nil, err
		}
		op, n := h[0]&0x0f, uint64(h[1]&0x7f)
		switch n {
		case 126:
			var e [2]byte
			if _, err := io.ReadFull(c.br, e[:]); err != nil {
				return nil, err
			}
			n = uint64(binary.BigEndian.Uint16(e[:]))
		case 127:
			var e [8]byte
			if _, err := io.ReadFull(c.br, e[:]); err != nil {
				return nil, err
			}
			n = binary.BigEndian.Uint64(e[:])
		}
		p := make([]byte, n)
		if _, err := io.ReadFull(c.br, p); err != nil {
			return nil, err
		}
		switch op {
		case 0x8:
			code := 1005
			if len(p) >= 2 {
				code = int(binary.BigEndian.Uint16(p))
			}
			return nil, &Closed{Code: code}
		case 0x9, 0xA:
			continue
		}
		msg = append(msg, p...)
		if h[0]&0x80 != 0 {
			return msg, nil
		}
	}
}

// Close closes the connection.
func (c *Conn) Close() error { return c.c.Close() }
