// Package simplefin is a small client for the SimpleFIN protocol (https://www.simplefin.org/protocol.html).
//
// Flow: the user creates a setup token on the SimpleFIN Bridge site. We claim it once
// (POST to the decoded URL) to get an access URL with embedded credentials, then GET /accounts.
package simplefin

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Client talks to a SimpleFIN server.
type Client struct {
	HTTP *http.Client
}

// New returns a client with sane timeouts.
func New() *Client { return &Client{HTTP: &http.Client{Timeout: 60 * time.Second}} }

// Claim exchanges a setup token for an access URL. A token can be claimed only once.
func (c *Client) Claim(ctx context.Context, setupToken string) (string, error) {
	tok := strings.TrimSpace(setupToken)
	var raw []byte
	var err error
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.URLEncoding, base64.RawStdEncoding, base64.RawURLEncoding} {
		if raw, err = enc.DecodeString(tok); err == nil {
			break
		}
	}
	if err != nil {
		return "", errors.New("setup token is not valid base64")
	}
	claim, err := url.Parse(strings.TrimSpace(string(raw)))
	if err != nil || claim.Scheme != "https" || claim.Host == "" {
		return "", errors.New("setup token does not contain an https claim URL")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, claim.String(), nil)
	if err != nil {
		return "", err
	}
	req.ContentLength = 0
	res, err := c.HTTP.Do(req)
	if err != nil {
		return "", fmt.Errorf("claim request failed: %w", err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if res.StatusCode == http.StatusForbidden {
		return "", errors.New("setup token was already claimed or is invalid")
	}
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("claim failed: HTTP %d", res.StatusCode)
	}
	access := strings.TrimSpace(string(body))
	if u, err := url.Parse(access); err != nil || u.User == nil || u.Host == "" {
		return "", errors.New("claim returned an unexpected access URL")
	}
	return access, nil
}

// Org is the institution an account belongs to.
type Org struct {
	ID      string `json:"id"`
	Domain  string `json:"domain"`
	Name    string `json:"name"`
	SfinURL string `json:"sfin-url"`
	URL     string `json:"url"`
}

// Key is a stable identifier for the institution.
func (o Org) Key() string {
	switch {
	case o.ID != "":
		return o.ID
	case o.Domain != "":
		return o.Domain
	default:
		return o.Name
	}
}

// Transaction as reported by SimpleFIN. Amounts are decimal strings.
type Transaction struct {
	ID           string `json:"id"`
	Posted       int64  `json:"posted"`
	Amount       string `json:"amount"`
	Description  string `json:"description"`
	Payee        string `json:"payee"`
	Memo         string `json:"memo"`
	Pending      bool   `json:"pending"`
	TransactedAt int64  `json:"transacted_at"`
}

// Account as reported by SimpleFIN.
type Account struct {
	Org              *Org          `json:"org"`
	ConnID           string        `json:"conn_id"`
	ID               string        `json:"id"`
	Name             string        `json:"name"`
	Currency         string        `json:"currency"`
	Balance          string        `json:"balance"`
	AvailableBalance string        `json:"available-balance"`
	BalanceDate      int64         `json:"balance-date"`
	Transactions     []Transaction `json:"transactions"`
}

// Connection (protocol v2) groups accounts by institution login.
type Connection struct {
	ConnID string `json:"conn_id"`
	Name   string `json:"name"`
	OrgID  string `json:"org_id"`
	OrgURL string `json:"org_url"`
}

// AccountSet is the /accounts response.
type AccountSet struct {
	Errors      []string                     `json:"errors"`
	ErrList     []struct{ Code, Msg string } `json:"errlist"`
	Connections []Connection                 `json:"connections"`
	Accounts    []Account                    `json:"accounts"`
}

// Messages returns every error string the server reported.
func (s *AccountSet) Messages() []string {
	out := append([]string(nil), s.Errors...)
	for _, e := range s.ErrList {
		if e.Msg != "" {
			out = append(out, e.Msg)
		}
	}
	return out
}

// OrgFor fills in the institution for an account (v1: account.org; v2: via connections).
func (s *AccountSet) OrgFor(a Account) Org {
	if a.Org != nil && a.Org.Key() != "" {
		return *a.Org
	}
	for _, c := range s.Connections {
		if c.ConnID != "" && c.ConnID == a.ConnID {
			id := c.OrgID
			if id == "" {
				id = c.ConnID
			}
			return Org{ID: id, Name: c.Name, URL: c.OrgURL}
		}
	}
	return Org{ID: "unknown", Name: "Unknown institution"}
}

// Accounts fetches accounts and transactions posted on or after `since`.
func (c *Client) Accounts(ctx context.Context, accessURL string, since time.Time) (*AccountSet, error) {
	u, err := url.Parse(accessURL)
	if err != nil || u.User == nil {
		return nil, errors.New("invalid access URL")
	}
	user := u.User.Username()
	pass, _ := u.User.Password()
	u.User = nil
	u.Path = strings.TrimSuffix(u.Path, "/") + "/accounts"
	q := url.Values{}
	q.Set("start-date", strconv.FormatInt(since.Unix(), 10))
	q.Set("pending", "1")
	u.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth(user, pass)
	res, err := c.HTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("SimpleFIN request failed: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusForbidden || res.StatusCode == http.StatusUnauthorized {
		return nil, errors.New("SimpleFIN rejected the credentials (access revoked?)")
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("SimpleFIN returned HTTP %d", res.StatusCode)
	}
	var set AccountSet
	if err := json.NewDecoder(io.LimitReader(res.Body, 32<<20)).Decode(&set); err != nil {
		return nil, fmt.Errorf("decode SimpleFIN response: %w", err)
	}
	return &set, nil
}

// Date turns a unix timestamp into an ISO date (UTC).
func Date(unix int64) string {
	if unix <= 0 {
		return time.Now().UTC().Format("2006-01-02")
	}
	return time.Unix(unix, 0).UTC().Format("2006-01-02")
}
