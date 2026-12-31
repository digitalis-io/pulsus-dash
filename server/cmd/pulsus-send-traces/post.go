package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
)

// identity says who sends, and to which tenant and database.
type identity struct{ credentials, token, tenant, database string }

// headerText is what a tenant and a database may be called.
var headerText = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,150}$`)

// readIdentity reads the identity from the environment, or from the files that it names. No error holds a value.
func readIdentity(environ []string) (identity, error) {
	env := map[string]string{}
	for _, kv := range environ {
		k, v, _ := strings.Cut(kv, "=")
		env[k] = v
	}
	var id identity
	for _, x := range []struct {
		name string
		to   *string
	}{{"PULSUS_SEND_CREDENTIALS", &id.credentials}, {"PULSUS_SEND_TOKEN", &id.token}, {"PULSUS_SEND_TENANT", &id.tenant}, {"PULSUS_SEND_DATABASE", &id.database}} {
		*x.to = env[x.name]
		path := env[x.name+"_FILE"]
		if path == "" {
			continue
		}
		if *x.to != "" {
			return id, fmt.Errorf("%s and %s_FILE are both set", x.name, x.name)
		}
		b, err := os.ReadFile(path) // #nosec G304 G703 -- the developer names the file
		if err != nil {
			return id, fmt.Errorf("%s_FILE: the file can't be read", x.name)
		}
		if *x.to = strings.TrimSpace(string(b)); *x.to == "" {
			return id, fmt.Errorf("%s_FILE: the file is empty", x.name)
		}
	}
	switch {
	case id.credentials != "" && id.token != "":
		return id, errors.New("PULSUS_SEND_CREDENTIALS and PULSUS_SEND_TOKEN are both set")
	case id.credentials != "" && !strings.Contains(id.credentials, ":"):
		return id, errors.New("PULSUS_SEND_CREDENTIALS must be user:password")
	case strings.ContainsAny(id.token, " \r\n\t"):
		return id, errors.New("PULSUS_SEND_TOKEN must be one word")
	case id.tenant != "" && !headerText.MatchString(id.tenant):
		return id, errors.New("PULSUS_SEND_TENANT may hold letters, digits, _, . and -")
	case id.database != "" && !headerText.MatchString(id.database):
		return id, errors.New("PULSUS_SEND_DATABASE may hold letters, digits, _, . and -")
	}
	return id, nil
}

// refusal is an answer that stays the same however often one asks.
type refusal struct{ text string }

func (r refusal) Error() string { return r.text }

// newPoster sends one ExportTraceServiceRequest in JSON. No error of its holds the address or what the source wrote.
func newPoster(to string, id identity) func(context.Context, []byte) error {
	client := &http.Client{
		Timeout: 30 * time.Second,
		// A redirect could take the credentials elsewhere.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return func(ctx context.Context, body []byte) error {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, to, bytes.NewReader(body))
		if err != nil {
			return refusal{"the request can't be made"}
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "pulsus-send-traces")
		if id.tenant != "" {
			req.Header.Set("X-Scope-OrgID", id.tenant)
		}
		if id.database != "" {
			req.Header.Set("X-Pulsus-Database", id.database)
		}
		if user, password, ok := strings.Cut(id.credentials, ":"); ok {
			req.SetBasicAuth(user, password)
		} else if id.token != "" {
			req.Header.Set("Authorization", "Bearer "+id.token)
		}
		res, err := client.Do(req)
		if err != nil {
			var timeout net.Error
			switch {
			case ctx.Err() != nil:
				return ctx.Err()
			case errors.As(err, &timeout) && timeout.Timeout():
				return errors.New("the source doesn't answer in time")
			}
			return errors.New("the source can't be reached")
		}
		defer func() { _ = res.Body.Close() }()
		answer, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
		switch code := res.StatusCode; {
		case code == http.StatusTooManyRequests || code >= 500:
			return fmt.Errorf("the source answers %d", code)
		case code/100 != 2:
			return refusal{fmt.Sprintf("the source refuses with %d", code)}
		}
		var a struct {
			PartialSuccess struct {
				RejectedSpans json.Number `json:"rejectedSpans"` // text or a number
			} `json:"partialSuccess"`
		}
		if json.Unmarshal(answer, &a) == nil && a.PartialSuccess.RejectedSpans != "" && a.PartialSuccess.RejectedSpans != "0" {
			return refusal{fmt.Sprintf("the source took the request but refused %s of its steps", a.PartialSuccess.RejectedSpans)}
		}
		return nil
	}
}
