package jira

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/ticket"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// apiPath is Jira's REST API v2, which Cloud and Data Center both have; its texts are Jira's markup.
const apiPath = "/rest/api/2"

// keep is how much of an answer is read.
const keep = 64 << 10

// reasonConflict is the reason of a 409, an edit at the same moment: notify.Classify retries it.
const reasonConflict secrets.ReceiverReason = "conflict"

var (
	issueID  = regexp.MustCompile(`\A[0-9]{1,20}\z`)
	issueKey = regexp.MustCompile(`\A[A-Z][A-Z0-9_]{1,254}-[0-9]{1,20}\z`)
	markForm = regexp.MustCompile(`\Apulsus-[0-9a-f]{32}\z`)
)

// Fixed send errors (class internal): their text never carries a setting or a secret.
var (
	errBadToken  = errors.New("jira: the stored token is not acceptable")
	errUnbound   = errors.New("jira: the stored token was given for another site or account")
	errBadURL    = errors.New("jira: the stored URL is not acceptable")
	errBadBody   = errors.New("jira: the stored body is not a ticket's")
	errBadTicket = errors.New("jira: the stored ticket id is not one")
	errBadStatus = errors.New("jira: the receiver answered a status outside 100-599")
)

// errUnreadable is an answer that is not what the API documents, such as a proxy's page: it proves nothing,
// and is retried as a lost one.
var errUnreadable = io.ErrUnexpectedEOF

// Send brings the group's ticket to the state of the stored body (ticket.Run). Receipt.Ticket is always set:
// what was learnt of the ticket, with any error.
func (n *Notifier) Send(ctx context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	// Before any request, an earlier create is as unknown as it was.
	unsent := notify.Receipt{Ticket: &store.TicketDone{Create: store.CreateUnsearched}}
	c, b, err := n.client(dc)
	if err != nil {
		return unsent, err
	}
	var in notify.TicketSend
	if dc.Ticket != nil {
		in = *dc.Ticket
	}
	if in.ID != "" && !issueID.MatchString(in.ID) {
		return unsent, errBadTicket
	}
	done, err := ticket.Run(ctx, c, in, b)
	c.rc.Ticket = &done
	return c.rc, err
}

// Update is Send: the ticket is found by its id.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}

// client checks what was stored again and returns the calls of one send, and its body.
func (n *Notifier) client(dc *notify.DeliveryCtx) (*client, ticket.Body, error) {
	var b ticket.Body
	s, err := parse(dc.Settings)
	if err != nil {
		return nil, b, err
	}
	if !form.CheckStoredURL(s.URL, n.o.AllowHTTP) {
		return nil, b, form.StoredURLError(dc.Egress, s.URL, errBadURL)
	}
	if !bound(s) {
		return nil, b, errUnbound
	}
	token := string(dc.Secrets[keyToken])
	if !validToken(token) {
		return nil, b, errBadToken
	}
	if json.Unmarshal(dc.Body, &b) != nil || !markForm.MatchString(b.Mark) {
		return nil, b, errBadBody
	}
	auth := "Bearer " + token
	if s.Deployment == deploymentCloud {
		auth = "Basic " + base64.StdEncoding.EncodeToString([]byte(s.Email+":"+token))
	}
	return &client{dc: dc, s: s, api: base(s.URL) + apiPath, auth: auth}, b, nil
}

// client is one send's calls (ticket.API). rc is the receipt of the call that decided so far; signed is set
// once /myself proved the sign-in.
type client struct {
	dc        *notify.DeliveryCtx
	s         *Settings
	api, auth string
	rc        notify.Receipt
	signed    bool
}

// do sends one request, within what is left of the send's time, and decodes a 2xx answer into out (nil: it is
// not read). Any other answer is *secrets.HTTPStatus; its body is returned for a create's 400 and must be
// cleared by the caller.
func (c *client) do(ctx context.Context, method, path string, body []byte, out any) ([]byte, error) {
	h := http.Header{}
	h.Set("Authorization", c.auth)
	h.Set("Accept", "application/json")
	h.Set("User-Agent", "pulsus-dash/"+c.dc.Version)
	if method == http.MethodPost {
		h.Set("Content-Type", "application/json")
	}
	timeout := c.dc.Timeout
	if d, ok := ctx.Deadline(); ok {
		timeout = time.Until(d)
		if timeout <= 0 {
			return nil, context.DeadlineExceeded
		}
	}
	c.rc = notify.Receipt{}
	resp, err := c.dc.Egress.Do(ctx, egress.Request{Org: c.dc.Org, Method: method, URL: c.api + path, Header: h, Body: body, Timeout: timeout, Keep: keep})
	if err != nil {
		return nil, err
	}
	if !notify.ValidStatus(resp.Status) {
		clear(resp.Body)
		return nil, errBadStatus
	}
	c.rc = notify.Receipt{Status: resp.Status, Resp: notify.ResponseMeta{ContentType: notify.ClassifyContentType(resp.Header.Get("Content-Type")), Length: resp.Length}}
	if resp.Status >= 200 && resp.Status <= 299 {
		defer clear(resp.Body)
		switch {
		case out == nil:
			return nil, nil
		case resp.Overflow:
			return nil, secrets.ErrBodyTooLarge
		case json.Unmarshal(resp.Body, out) != nil:
			return nil, errUnreadable
		}
		return nil, nil
	}
	now := time.Now()
	if c.dc.Now != nil {
		now = c.dc.Now()
	}
	ra, _ := notify.ParseRetryAfter(resp.Header.Get("Retry-After"), resp.Header.Get("Date"), now)
	hs := &secrets.HTTPStatus{Code: resp.Status, RetryAfter: ra}
	if resp.Status == http.StatusConflict {
		hs.Reason = reasonConflict
	}
	return resp.Body, hs
}

// status is the HTTP status of an error, 0 for any other.
func status(err error) int {
	var hs *secrets.HTTPStatus
	if errors.As(err, &hs) {
		return hs.Code
	}
	return 0
}

// call is do for a call whose error body is not read.
func (c *client) call(ctx context.Context, method, path string, body []byte, out any) error {
	rest, err := c.do(ctx, method, path, body, out)
	clear(rest)
	return err
}

// SignedIn asks for the account itself, which Jira never answers to an anonymous caller. Jira Cloud treats a
// dead token as one: an issue is then 404, a search and a list of transitions empty.
func (c *client) SignedIn(ctx context.Context) error {
	if c.signed {
		return nil
	}
	was := c.rc
	var me struct {
		Self, AccountID, Name string
	}
	if err := c.call(ctx, http.MethodGet, "/myself", nil, &me); err != nil {
		return err
	}
	if me.Self == "" && me.AccountID == "" && me.Name == "" {
		return errUnreadable
	}
	c.signed, c.rc = true, was
	return nil
}

// jiraStatus is an issue's status.
type jiraStatus struct {
	Name     string `json:"name"`
	Category struct {
		Key string `json:"key"`
	} `json:"statusCategory"`
}

// done reports whether st is of the done category or the integration's resolved status.
func (c *client) done(st jiraStatus) bool {
	return st.Category.Key == "done" || strings.EqualFold(st.Name, c.s.ResolvedStatus)
}

type jiraIssue struct {
	ID     string `json:"id"`
	Key    string `json:"key"`
	Fields struct {
		Labels []string   `json:"labels"`
		Status jiraStatus `json:"status"`
	} `json:"fields"`
}

// ticket is the issue as a ticket; false when its id is not one.
func (i jiraIssue) ticket() (ticket.Ticket, bool) {
	t := ticket.Ticket{ID: i.ID, Key: i.Key}
	if !issueKey.MatchString(t.Key) {
		t.Key = ""
	}
	return t, issueID.MatchString(t.ID)
}

// Find searches for the newest issue that is not done and has the label mark (ticket.API).
func (c *client) Find(ctx context.Context, mark string) (*ticket.Ticket, error) {
	path := "/search/jql"
	if c.s.Deployment == deploymentDataCenter {
		path = "/search"
	}
	body, err := form.EncodeJSON(struct {
		JQL        string   `json:"jql"`
		Fields     []string `json:"fields"`
		MaxResults int      `json:"maxResults"`
	}{`labels = "` + mark + `" AND statusCategory != Done ORDER BY created DESC`, []string{"labels", "status"}, 10})
	if err != nil {
		return nil, err
	}
	var found struct {
		Issues *[]jiraIssue `json:"issues"`
	}
	if err := c.call(ctx, http.MethodPost, path, body, &found); err != nil {
		return nil, err
	}
	if found.Issues == nil {
		return nil, errUnreadable
	}
	for _, i := range *found.Issues {
		if !slices.Contains(i.Fields.Labels, mark) || c.done(i.Fields.Status) {
			continue
		}
		t, ok := i.ticket()
		if !ok {
			return nil, errUnreadable
		}
		return &t, nil
	}
	return nil, c.SignedIn(ctx)
}

// Get reads the issue id (ticket.API): the id stays when the issue moves to another project.
func (c *client) Get(ctx context.Context, id string) (*ticket.Ticket, error) {
	var i jiraIssue
	err := c.call(ctx, http.MethodGet, "/issue/"+id+"?fields=status", nil, &i)
	if status(err) == http.StatusNotFound {
		return nil, c.SignedIn(ctx)
	}
	if err != nil {
		return nil, err
	}
	t, ok := i.ticket()
	if !ok || i.Fields.Status.Name == "" && i.Fields.Status.Category.Key == "" {
		return nil, errUnreadable
	}
	t.Done = c.done(i.Fields.Status)
	return &t, nil
}

// Create makes an issue of the stored request (ticket.API). A 400 names the first field that Jira refused.
func (c *client) Create(ctx context.Context, body []byte) (ticket.Ticket, error) {
	var i jiraIssue
	rest, err := c.do(ctx, http.MethodPost, "/issue", body, &i)
	defer clear(rest)
	if err != nil {
		var hs *secrets.HTTPStatus
		if errors.As(err, &hs) && hs.Code == http.StatusBadRequest {
			hs.Reason = refusedField(rest)
		}
		return ticket.Ticket{}, err
	}
	t, ok := i.ticket()
	if !ok {
		return ticket.Ticket{}, errUnreadable
	}
	return t, nil
}

// refusedField is the reason of a refused create: the first field, in sorted order, of the answer's errors
// that a reason may name; "" without one. Jira's own text is never kept (T18-030).
func refusedField(answer []byte) secrets.ReceiverReason {
	var a struct {
		Errors map[string]json.RawMessage `json:"errors"`
	}
	if json.Unmarshal(answer, &a) != nil {
		return ""
	}
	for _, f := range slices.Sorted(maps.Keys(a.Errors)) {
		if r := "ticket_field:" + f; secrets.IsTicketReason(r) {
			return secrets.ReceiverReason(r)
		}
	}
	return ""
}

// Comment adds a comment (ticket.API).
func (c *client) Comment(ctx context.Context, id, text string) error {
	body, err := form.EncodeJSON(map[string]string{"body": text})
	if err != nil {
		return err
	}
	return c.call(ctx, http.MethodPost, "/issue/"+id+"/comment", body, nil)
}

// Close moves the issue to the resolved status by the first transition that leads there, then comments
// (ticket.API). Without such a transition, or when Jira refuses it, the comment still says that the alerts
// ended, and the error's reason is ticket_not_closed.
func (c *client) Close(ctx context.Context, t ticket.Ticket, comment string) error {
	path := "/issue/" + t.ID + "/transitions"
	var list struct {
		Transitions *[]struct {
			ID string `json:"id"`
			To struct {
				Name string `json:"name"`
			} `json:"to"`
		} `json:"transitions"`
	}
	if err := c.call(ctx, http.MethodGet, path, nil, &list); err != nil {
		return err
	}
	if list.Transitions == nil {
		return errUnreadable
	}
	move := ""
	for _, x := range *list.Transitions {
		if strings.EqualFold(x.To.Name, c.s.ResolvedStatus) && issueID.MatchString(x.ID) {
			move = x.ID
			break
		}
	}
	var refused error
	if move == "" {
		if err := c.SignedIn(ctx); err != nil {
			return err
		}
		refused = &secrets.HTTPStatus{Code: c.rc.Status, Reason: secrets.ReasonTicketNotClosed}
	} else {
		err := c.call(ctx, http.MethodPost, path, []byte(`{"transition":{"id":"`+move+`"}}`), nil)
		switch {
		case status(err) == http.StatusBadRequest:
			refused = &secrets.HTTPStatus{Code: http.StatusBadRequest, Reason: secrets.ReasonTicketNotClosed}
		case err != nil:
			return err
		}
	}
	// The move decided; what becomes of the comment no longer matters.
	was := c.rc
	_ = c.Comment(ctx, t.ID, comment)
	c.rc = was
	return refused
}
