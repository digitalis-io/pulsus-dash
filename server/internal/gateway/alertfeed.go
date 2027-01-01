package gateway

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"time"

	"golang.org/x/net/websocket"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The live alert feed's upgrade (#640 §3.2, §4.3): GET /api/dash/v1/alerting/feed, a WebSocket of
// JSON text frames over Deps.AlertFeed, same-origin only but for access tokens, x-permission alert.rule.read. The
// gateway owns the socket: a reader that hands each message to the session (at most 4 KiB, one at
// least every 60 s), and a writer that sends the session's messages (10 s each) and its close.

const (
	feedRoute = "/api/dash/v1/alerting/feed"
	// feedMaxMessage bounds a client message (close 1009 past it).
	feedMaxMessage = 4 << 10
	// feedWriteTimeout bounds the write of one server message.
	feedWriteTimeout = 10 * time.Second
)

// feedReadTimeout closes a socket that sent nothing for this long (1008).
var feedReadTimeout = 60 * time.Second

// feedSessionCheck is how often an open socket asks whether its user is still signed in (#60).
var feedSessionCheck = 5 * time.Second

// feedRoutes serves the upgrade.
type feedRoutes struct{ d Deps }

func (a *feedRoutes) mount(r chi.Router) { r.Get(feedRoute, a.upgrade) }

// sameOrigin reports whether the request's Origin names its Host (scheme aside): a socket from a
// page of another origin is refused (cross-site WebSocket hijacking).
func sameOrigin(r *http.Request) bool {
	o := r.Header.Get("Origin")
	if o == "" {
		return false
	}
	u, err := url.Parse(o)
	return err == nil && u.Host != "" && u.Host == r.Host
}

// upgrade answers the upgrade: 503 without a hub, 403 feed.origin, 429 token.feeds, 403 scope.restricted,
// 503 feed.full; else 101 and the socket.
func (a *feedRoutes) upgrade(w http.ResponseWriter, r *http.Request) {
	if a.d.AlertFeed == nil || a.d.Org.IsZero() {
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	opened, asked := callerFrom(r.Context())
	// A program with an access token sends no Origin, and no page can send its header.
	program := opened.token != nil
	if !program && !sameOrigin(r) {
		WriteErrorBody(w, http.StatusForbidden, api.ErrorBody{Code: api.Forbidden, Message: "the feed accepts its own origin only",
			Hint: hint("reason", "feed.origin")})
		return
	}
	ctx := r.Context()
	// A browser can't send a header with an upgrade, so the page says in the query whom it was loaded for.
	page := r.URL.Query().Get("user")
	// again asks once more with what opened the feed.
	cookie := cookieToken(r, sessionCookie)
	again := func(ctx context.Context, page string) (caller, *reqError) {
		return identify(ctx, a.d.Auth, cookie, page)
	}
	if program {
		secret, from := bearerFrom(ctx).secret, a.d.Auth.Proxies().Client(r)
		again = func(ctx context.Context, page string) (caller, *reqError) {
			c, _, e := identifyToken(ctx, a.d.Auth, secret, from, page)
			return c, e
		}
	}
	if a.d.Auth != nil && page != "" {
		if _, e := again(ctx, page); e != nil {
			writeReqError(w, e)
			return
		}
	}
	if program {
		leave, ok := a.d.Auth.EnterFeed(opened.token.ID)
		if !ok {
			a.d.Auth.TokenResult(ctx, "token.feeds", opened.token.ID, a.d.Auth.Proxies().Client(r), rcFrom(ctx).RequestID)
			writeReqError(w, errTokenFeeds)
			return
		}
		defer leave() // the socket is served until this returns
	}
	sess, err := a.d.AlertFeed.Open(ruleRC(ctx))
	switch {
	case errors.Is(err, core.ErrScopeDenied):
		WriteErrorBody(w, http.StatusForbidden, api.ErrorBody{Code: api.ScopeDenied, Message: msgScopeDenied, Hint: hint("reason", "scope.restricted")})
		return
	case errors.Is(err, feed.ErrTooManySockets):
		WriteErrorBody(w, http.StatusServiceUnavailable, api.ErrorBody{Code: api.Unavailable, Message: "too many feed sockets",
			Hint: hint("reason", "feed.full")})
		return
	case err != nil:
		a.d.Logger.ErrorContext(ctx, "alert feed open", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	hj := &hijacker{ResponseWriter: w, rc: http.NewResponseController(w)}
	started := false
	srv := websocket.Server{
		Handshake: func(_ *websocket.Config, r *http.Request) error {
			if !program && !sameOrigin(r) {
				return errors.New("gateway: cross-origin feed")
			}
			return nil
		},
		Handler: func(ws *websocket.Conn) {
			started = true
			if asked {
				go a.watch(context.WithoutCancel(ctx), sess, opened, func(ctx context.Context) (caller, *reqError) { return again(ctx, "") })
			}
			serveFeed(context.WithoutCancel(ctx), ws, hj.conn, sess)
		},
	}
	srv.ServeHTTP(hj, r)
	if !started {
		sess.Close()
	}
}

// watch ends the socket with 4401 once its caller is no longer who opened it, and with 1008 once they may no longer
// open it. While the database or the authoriser doesn't answer, it stays open.
func (a *feedRoutes) watch(ctx context.Context, sess *feed.Session, opened caller, again func(context.Context) (caller, *reqError)) {
	t := time.NewTicker(feedSessionCheck)
	defer t.Stop()
	for {
		select {
		case <-sess.Done():
			return
		case <-t.C:
		}
		now, e := again(ctx)
		if e != nil && (e.status == http.StatusServiceUnavailable || e.status == http.StatusTooManyRequests) {
			continue
		}
		if e != nil || now.local != opened.local {
			sess.End(feed.CloseReason{Code: feed.CloseSignedOut, Text: "signed out"})
			return
		}
		rc := ruleRC(ctx)
		from := rc.Actor.Address
		rc.Principal, rc.Actor = now.who()
		rc.Actor.Address = from
		if p, err := operationAccess["GET "+feedRoute].missing(ctx, authz.Or(a.d.Authz), rc); err == nil && p != "" {
			sess.End(feed.CloseReason{Code: feed.ClosePolicy, Text: "not allowed"})
			return
		}
	}
}

// hijacker gives x/net/websocket the http.Hijacker it asserts, through http.ResponseController
// (which reaches the connection through the middleware's wrappers), and keeps the connection.
type hijacker struct {
	http.ResponseWriter
	rc   *http.ResponseController
	conn net.Conn
}

func (h *hijacker) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	c, rw, err := h.rc.Hijack()
	h.conn = c
	return c, rw, err
}

// serveFeed runs one socket until either side ends it: the writer sends the session's messages
// and then its close code; the reader hands each message to the session and ends it with 1009
// (too big), 1008 (a bad message, or silent past feedReadTimeout) or 1000 (the client closed).
func serveFeed(ctx context.Context, ws *websocket.Conn, raw net.Conn, sess *feed.Session) {
	ws.MaxPayloadBytes = feedMaxMessage
	ws.PayloadType = websocket.TextFrame
	wdone := make(chan struct{})
	go func() {
		defer close(wdone)
		for {
			select {
			case b := <-sess.Out():
				_ = raw.SetWriteDeadline(time.Now().Add(feedWriteTimeout))
				if _, err := ws.Write(b); err != nil {
					sess.End(feed.CloseReason{Code: feed.CloseGoingAway, Text: "write failed"})
					_ = raw.Close()
					return
				}
			case <-sess.Done():
				_ = raw.SetWriteDeadline(time.Now().Add(feedWriteTimeout))
				_ = ws.WriteClose(sess.Reason().Code)
				_ = raw.Close()
				return
			}
		}
	}()
	for {
		_ = raw.SetReadDeadline(time.Now().Add(feedReadTimeout))
		var msg []byte
		err := websocket.Message.Receive(ws, &msg)
		var ne net.Error
		switch {
		case err == nil:
			if herr := sess.Handle(ctx, msg); herr != nil {
				sess.End(feed.CloseReason{Code: feed.ClosePolicy, Text: "bad message"})
			}
		case errors.Is(err, websocket.ErrFrameTooLarge):
			sess.End(feed.CloseReason{Code: feed.CloseTooBig, Text: "message too big"})
		case errors.As(err, &ne) && ne.Timeout():
			sess.End(feed.CloseReason{Code: feed.ClosePolicy, Text: "no message"})
		case errors.Is(err, io.EOF):
			sess.Close()
		default:
			sess.End(feed.CloseReason{Code: feed.CloseGoingAway, Text: "read failed"})
		}
		select {
		case <-sess.Done():
			<-wdone
			return
		default:
		}
	}
}
