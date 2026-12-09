package email

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/mail"
	"net/netip"
	"net/url"
	"strings"

	"golang.org/x/net/idna"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
)

// mailbox is an SMTP mailbox (RFC 5321 §4.1.2): the local part as written (unquoted) and the
// domain, a name in lower-case ASCII or an address literal.
type mailbox struct{ Local, Domain string }

// atext are the characters of an RFC 5322 atom besides letters and digits.
const atext = "!#$%&'*+-/=?^_`{|}~"

func isAtext(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte(atext, c) >= 0
}

// dotAtom reports whether s is atext runs joined by single dots.
func dotAtom(s string) bool {
	if s == "" {
		return false
	}
	for _, part := range strings.Split(s, ".") {
		if part == "" {
			return false
		}
		for i := 0; i < len(part); i++ {
			if !isAtext(part[i]) {
				return false
			}
		}
	}
	return true
}

// localString is the local part as written on the wire: as is when a dot-atom, else a quoted
// string with \ before " and \.
func localString(l string) string {
	if dotAtom(l) {
		return l
	}
	var b strings.Builder
	b.WriteByte('"')
	for i := 0; i < len(l); i++ {
		if l[i] == '"' || l[i] == '\\' {
			b.WriteByte('\\')
		}
		b.WriteByte(l[i])
	}
	b.WriteByte('"')
	return b.String()
}

// String is the addr-spec: the only writer of From, To, Cc and the envelope frame.
func (m mailbox) String() string { return localString(m.Local) + "@" + m.Domain }

// errAddress is an address that is not an acceptable SMTP mailbox.
var errAddress = errors.New("email: not an acceptable mailbox")

// ldh reports whether s is a host name of letters, digits and hyphens: labels of 1 to 63, no
// label starting or ending with a hyphen, at most 253 in all.
func ldh(s string) bool {
	if s == "" || len(s) > 253 {
		return false
	}
	for _, l := range strings.Split(s, ".") {
		if l == "" || len(l) > 63 || l[0] == '-' || l[len(l)-1] == '-' {
			return false
		}
		for i := 0; i < len(l); i++ {
			c := l[i]
			if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') && (c < '0' || c > '9') && c != '-' {
				return false
			}
		}
	}
	return true
}

// domainOf is a mailbox domain in its stored form: an address literal ([IPv4] or [IPv6:…],
// netip-valid) as written, or a name in ASCII (IDNA), lower case, of LDH labels.
func domainOf(d string) (string, bool) {
	if strings.HasPrefix(d, "[") && strings.HasSuffix(d, "]") {
		inner := d[1 : len(d)-1]
		if v6, ok := strings.CutPrefix(inner, "IPv6:"); ok {
			a, err := netip.ParseAddr(v6)
			return d, err == nil && a.Is6() && a.Zone() == ""
		}
		a, err := netip.ParseAddr(inner)
		return d, err == nil && a.Is4()
	}
	ascii, err := idna.Lookup.ToASCII(d)
	if err != nil {
		return "", false
	}
	ascii = strings.ToLower(ascii)
	return ascii, ldh(ascii)
}

// checkMailbox applies RFC 5321 §4.1.2 to a mailbox in its stored form: an ASCII local part of at
// most 64 octets as written, a dot-atom or a quoted string of printable characters; a stored
// domain; at most 254 octets in all.
func checkMailbox(m mailbox) error {
	if m.Local == "" {
		return errAddress
	}
	for i := 0; i < len(m.Local); i++ {
		if c := m.Local[i]; c < 0x20 || c > 0x7e {
			return errAddress
		}
	}
	if len(localString(m.Local)) > 64 {
		return errAddress
	}
	if d, ok := domainOf(m.Domain); !ok || d != m.Domain {
		return errAddress
	}
	if len(m.String()) > 254 {
		return errAddress
	}
	return nil
}

// parseAddress parses a settings address: no CR, LF or NUL, net/mail-parsable (a display name is
// accepted and dropped), split at the last @, the domain in its stored form, then checkMailbox.
func parseAddress(s string) (mailbox, error) {
	if strings.ContainsAny(s, "\r\n\x00") {
		return mailbox{}, errAddress
	}
	a, err := mail.ParseAddress(s)
	if err != nil {
		return mailbox{}, errAddress
	}
	i := strings.LastIndexByte(a.Address, '@')
	if i < 0 {
		return mailbox{}, errAddress
	}
	d, ok := domainOf(a.Address[i+1:])
	if !ok {
		return mailbox{}, errAddress
	}
	m := mailbox{Local: a.Address[:i], Domain: d}
	if err := checkMailbox(m); err != nil {
		return mailbox{}, err
	}
	return m, nil
}

// key is a mailbox's identity for uniqueness: the local part exactly, the domain
// case-insensitively.
func (m mailbox) key() string { return m.Local + "@" + strings.ToLower(m.Domain) }

// invalidDomain is the Message-ID domain when the public URL gives none.
const invalidDomain = "pulsus.invalid"

// MsgDomain is the Message-ID domain of a public URL (§3.3): its host name in ASCII (IDNA), lower
// case, without a trailing dot, of LDH labels; pulsus.invalid for an IP literal or anything else.
func MsgDomain(publicURL string) string {
	u, err := url.Parse(publicURL)
	if err != nil {
		return invalidDomain
	}
	h := strings.TrimSuffix(u.Hostname(), ".")
	if h == "" {
		return invalidDomain
	}
	if _, err := netip.ParseAddr(h); err == nil {
		return invalidDomain
	}
	ascii, err := idna.Lookup.ToASCII(h)
	if err != nil {
		return invalidDomain
	}
	ascii = strings.ToLower(ascii)
	if !ldh(ascii) {
		return invalidDomain
	}
	return ascii
}

// validHost: an IP literal (no zone) or an LDH name, no MX lookup.
func validHost(h string) bool {
	if a, err := netip.ParseAddr(h); err == nil {
		return a.Zone() == ""
	}
	return ldh(h)
}

// Validate checks the settings (§3.3, ALR-062): every invalid setting is one field error.
func (n *Notifier) Validate(raw json.RawMessage) error {
	if shape := n.CheckShape(raw); len(shape) > 0 {
		return &notify.ConfigError{Fields: shape}
	}
	s, err := parse(raw)
	if err != nil {
		return &notify.ConfigError{Fields: []notify.FieldError{{Pointer: "", MessageKey: "contact.settings.invalid"}}}
	}
	v := &form.Validator{}
	if !validHost(s.Host) {
		v.Add("/host")
	}
	if s.Port != nil && (*s.Port < 1 || *s.Port > 65535) {
		v.Add("/port")
	}
	plain := s.Security == secNone
	if plain && !n.o.AllowPlainSMTP {
		v.Add("/security")
	}
	if _, err := parseAddress(s.From); err != nil {
		v.Add("/from")
	}
	if len(s.To) == 0 {
		v.Add("/to")
	}
	seen := map[string]bool{}
	for _, list := range []struct {
		name  string
		addrs []string
	}{{"to", s.To}, {"cc", s.Cc}} {
		for i, a := range list.addrs {
			m, err := parseAddress(a)
			if err != nil || seen[m.key()] {
				v.Add(fmt.Sprintf("/%s/%d", list.name, i))
				continue
			}
			seen[m.key()] = true
		}
	}
	if a := s.Auth; a != nil {
		if plain {
			v.Add("/auth")
		} else {
			if a.Username == "" || len(a.Username) > maxUsername || strings.ContainsRune(a.Username, 0) {
				v.Add("/auth/username")
			}
			v.Secret("/auth/password", a.Password, true, func(p string) bool { return len(p) >= 1 && len(p) <= maxPassword })
		}
	}
	if s.TLS != nil {
		switch {
		case plain:
			v.Add("/tls")
		default:
			form.CheckTLS(v, "/tls", s.TLS)
			if s.TLS.ServerName != "" && len(s.TLS.ServerName) <= form.MaxServerName && !canonicalServerName(s.TLS.ServerName) {
				// A trailing dot, upper case or a non-canonical IP literal would verify differently
				// from the name the relay binding records: refused, so stored names are canonical.
				v.Fields = append(v.Fields, notify.FieldError{Pointer: "/tls/serverName", MessageKey: "contact.settings.invalid"})
			}
		}
	}
	if s.Helo != "" && !ldh(s.Helo) {
		v.Add("/helo")
	}
	checkDigest(v, s.Digest)
	return v.Err()
}

// config is a validated integration's sending configuration.
type config struct {
	host     string
	port     uint16
	security string
	helo     string
	from     mailbox
	rcpts    []mailbox // to, then cc
	to, cc   []mailbox
	auth     *Auth
	tls      *form.TLS
	verify   string // verifyName: the TLS verification name, also in the relay binding
}

// errSettings is stored settings that fail Validate at send or render time (class internal).
var errSettings = errors.New("email: the stored settings are not valid")

// configOf validates raw and derives the configuration: the port by security (587, 465, 25),
// the HELO name (localhost), the mailboxes without their display names.
func (n *Notifier) configOf(raw json.RawMessage) (*config, error) {
	if n.Validate(raw) != nil {
		return nil, errSettings
	}
	s, err := parse(raw)
	if err != nil {
		return nil, errSettings
	}
	c := &config{host: s.Host, security: s.Security, helo: s.Helo, auth: s.Auth, tls: s.TLS, verify: verifyName(s)}
	if c.security == "" {
		c.security = secStartTLS
	}
	switch {
	case s.Port != nil:
		c.port = uint16(*s.Port) // #nosec G115 -- validated 1-65535
	case c.security == secTLS:
		c.port = 465
	case c.security == secNone:
		c.port = 25
	default:
		c.port = 587
	}
	if c.helo == "" {
		c.helo = defaultHelo
	}
	if c.from, err = parseAddress(s.From); err != nil {
		return nil, errSettings
	}
	for _, a := range s.To {
		m, err := parseAddress(a)
		if err != nil {
			return nil, errSettings
		}
		c.to = append(c.to, m)
	}
	for _, a := range s.Cc {
		m, err := parseAddress(a)
		if err != nil {
			return nil, errSettings
		}
		c.cc = append(c.cc, m)
	}
	c.rcpts = append(append(c.rcpts, c.to...), c.cc...)
	return c, nil
}
