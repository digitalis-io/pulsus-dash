package email

import (
	"bytes"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net/mail"
	"strings"
)

// MessageView is a stored email body as a reader sees it (#709): the From, To and Cc addresses,
// the decoded Subject, and the text and HTML parts decoded (HTML "" for a text-only message).
type MessageView struct {
	From    string
	To, Cc  []string
	Subject string
	Text    string
	HTML    string
}

// errView is a stored body that is not one this package renders.
var errView = errors.New("email: the body is not a rendered message")

// maxViewPart bounds a decoded part (the message is at most 4 MiB).
const maxViewPart = maxMessage

// View reads a body Render built: the envelope frame, then the message's headers and its
// quoted-printable parts. It never reaches the network.
func View(body []byte) (MessageView, error) {
	_, _, msg, err := parseFrame(body)
	if err != nil {
		return MessageView{}, errView
	}
	m, err := mail.ReadMessage(bytes.NewReader(msg))
	if err != nil {
		return MessageView{}, errView
	}
	var dec mime.WordDecoder
	subject, err := dec.DecodeHeader(m.Header.Get("Subject"))
	if err != nil {
		return MessageView{}, errView
	}
	v := MessageView{From: m.Header.Get("From"), To: viewAddrs(m.Header.Get("To")), Cc: viewAddrs(m.Header.Get("Cc")), Subject: subject}
	ct, params, err := mime.ParseMediaType(m.Header.Get("Content-Type"))
	if err != nil {
		return MessageView{}, errView
	}
	if !strings.HasPrefix(ct, "multipart/") {
		if v.Text, err = qpPart(m.Body); err != nil {
			return MessageView{}, errView
		}
		return v, nil
	}
	mr := multipart.NewReader(m.Body, params["boundary"])
	for {
		p, err := mr.NextRawPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return MessageView{}, errView
		}
		pt, _, err := mime.ParseMediaType(p.Header.Get("Content-Type"))
		if err != nil {
			return MessageView{}, errView
		}
		s, err := qpPart(p)
		if err != nil {
			return MessageView{}, errView
		}
		switch pt {
		case "text/plain":
			v.Text = s
		case "text/html":
			v.HTML = s
		}
	}
	return v, nil
}

// viewAddrs splits a To or Cc header Render wrote ("" none).
func viewAddrs(h string) []string {
	out := []string{}
	for _, a := range strings.Split(h, ",") {
		if a = strings.TrimSpace(a); a != "" {
			out = append(out, a)
		}
	}
	return out
}

// qpPart decodes a quoted-printable part with CRLF line ends, as Render's input had LF.
func qpPart(r io.Reader) (string, error) {
	b, err := io.ReadAll(io.LimitReader(quotedprintable.NewReader(r), maxViewPart+1))
	if err != nil || len(b) > maxViewPart {
		return "", errView
	}
	return strings.ReplaceAll(string(b), "\r\n", "\n"), nil
}
