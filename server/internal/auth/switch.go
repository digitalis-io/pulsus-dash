package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The switch (#60 part E, ADR-0089): sign-in is required once a command says so, on all nodes together. What could keep
// somebody out is looked for first, and again in the transaction that turns it.

const (
	// signInLive is how recent the heartbeat of a node must be for the node to count (#60 §4).
	signInLive = time.Minute
	// marksSeen is how long a request that points at a wrong proxy is reported.
	marksSeen = 24 * time.Hour
	// signInSchema is the schema that the plan of the switch reads: row security by viewer (migration 50), the tokens (51)
	// and the saved queries (54).
	signInSchema = 54
)

// SawHostMismatch notes a request whose Origin wasn't its Host, which is refused once sign-in is on.
func (s *Service) SawHostMismatch(at time.Time) { s.hostMismatch.Store(at.UnixMilli()) }

// SawForwarding notes what Proxies.Forwarding found.
func (s *Service) SawForwarding(at time.Time, missing, unlisted bool) {
	if missing {
		s.forwardedMissing.Store(at.UnixMilli())
	}
	if unlisted {
		s.forwardedUnlisted.Store(at.UnixMilli())
	}
}

// Stats is what this node's heartbeat tells the others and the commands (members.stats): the ids of its KEKs, and when the last
// request of each kind above came. An id names a key and gives nothing of it away.
func (s *Service) Stats() map[string]any {
	m := map[string]any{}
	if s.o.KEK != "" {
		m["kekPrimary"] = s.o.KEK
	}
	if len(s.o.ExtraKEKs) > 0 {
		m["kekExtra"] = s.o.ExtraKEKs
	}
	if s.o.PublicURL != "" {
		m["publicURL"] = "secure"
		if PlainHTTP(s.o.PublicURL) {
			m["publicURL"] = "http"
		}
	}
	for k, v := range map[string]int64{"hostMismatchAtMs": s.hostMismatch.Load(), "forwardedMissingAtMs": s.forwardedMissing.Load(),
		"forwardedUnlistedAtMs": s.forwardedUnlisted.Load()} {
		if v > 0 {
			m[k] = v
		}
	}
	return m
}

// PlainHTTP reports a public URL over which nobody could sign in: browsers keep the cookies, which are Secure, only from https and
// from the computer they run on.
func PlainHTTP(public string) bool {
	u, err := url.Parse(public)
	if err != nil || u.Scheme != "http" {
		return false
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	ip, err := netip.ParseAddr(host)
	return host != "localhost" && !strings.HasSuffix(host, ".localhost") && (err != nil || !ip.IsLoopback())
}

// Nodes are the live nodes.
type Nodes []core.LiveMember

// LiveNodes reads the nodes with a heartbeat in the last minute.
func LiveNodes(ctx context.Context, db *store.Db) (Nodes, error) {
	return db.LiveMembers(ctx, signInLive, marksSeen)
}

func (ns Nodes) where(f func(core.LiveMember) bool) string {
	var out []string
	for _, n := range ns {
		if f(n) {
			out = append(out, n.Name)
		}
	}
	return strings.Join(out, ", ")
}

func (ns Nodes) lacking(capability string) string {
	return ns.where(func(n core.LiveMember) bool { return !slices.Contains(n.Capabilities, capability) })
}

// WithoutProxies names the nodes whose server.trusted_proxies isn't set, "" for none. Sign-in can't be required
// while there is one: behind a proxy all clients would share one address there, and one of them could keep
// out everybody else.
func (ns Nodes) WithoutProxies() string { return ns.lacking(core.CapTrustedProxies) }

// WithoutKEK names the nodes without a key-encryption key. The cookies of known browsers carry no tag there.
func (ns Nodes) WithoutKEK() string {
	return ns.where(func(n core.LiveMember) bool { return n.KEK == "" })
}

// OtherKEK names the nodes that can't read what another one tags: they lack its key-encryption key.
func (ns Nodes) OtherKEK() string {
	return ns.where(func(n core.LiveMember) bool {
		return n.KEK != "" && slices.ContainsFunc(ns, func(o core.LiveMember) bool {
			return o.KEK != "" && o.KEK != n.KEK && !slices.Contains(n.ExtraKEKs, o.KEK)
		})
	})
}

// Faults are the reasons why somebody could be kept out on one of the nodes, each with what to do.
func (ns Nodes) Faults() []string {
	if len(ns) == 0 {
		return []string{"no server is running, so their settings can't be checked: start them first"}
	}
	var out []string
	add := func(names, format string) {
		if names != "" {
			out = append(out, fmt.Sprintf(format, names))
		}
	}
	add(ns.lacking(core.CapSignInV1), "these nodes run an older release: %s. Update them first; one that was stopped counts for a minute")
	add(ns.WithoutProxies(), "server.trusted_proxies is not set on %s. Set it there, as an empty list when no proxy is in front, and restart")
	add(ns.where(func(n core.LiveMember) bool { return n.PublicURL == "http" }), "server.public_url is http:// on %s, and nobody can sign in over plain http: browsers don't keep the cookies, except on localhost. Put HTTPS in front, set the https:// URL there and restart")
	if none := ns.lacking(core.CapSignInV1); none == "" { // an older release doesn't tell its keys
		add(ns.WithoutKEK(), "no key-encryption key (KEK) on %s, so strangers could keep people out on their own browsers. Make one with \"openssl rand -base64 32\", give every node the same one with kek.provider: file and kek.key_ref, and restart")
		add(ns.OtherKEK(), "not every node has the same key-encryption key (KEK): %s lack another node's. Give all of them the same kek.key_ref, or list the other key in kek.extra_key_refs, and restart")
	}
	return out
}

// Warnings are what points at a proxy that would keep people out. Anybody can send such a request, so they are a question
// and no refusal.
func (ns Nodes) Warnings() []string {
	var out []string
	add := func(f func(core.LiveMember) bool, format string) {
		if names := ns.where(f); names != "" {
			out = append(out, fmt.Sprintf(format, names))
		}
	}
	add(func(n core.LiveMember) bool { return n.HostMismatch },
		"live nodes that got requests whose Origin isn't their Host in the last 24 hours, which sign-in would refuse: %s; the reverse proxy must pass on Host")
	add(func(n core.LiveMember) bool { return n.ForwardedMissing },
		"live nodes that got requests without X-Forwarded-For from an address in server.trusted_proxies in the last 24 hours: %s; if a proxy sent them, all its clients count as one and one of them can keep out the others: it must add the client's address")
	add(func(n core.LiveMember) bool { return n.ForwardedUnlisted },
		"live nodes that got requests with X-Forwarded-For from an address that isn't in server.trusted_proxies in the last 24 hours: %s; if that is your proxy, list it, or all its clients count as one")
	return out
}

// RefusedError is why sign-in can't be turned on; nothing was written.
type RefusedError struct{ Faults []string }

func (e *RefusedError) Error() string {
	return "refused, nothing was changed:\n- " + strings.Join(e.Faults, "\n- ")
}

// SwitchPlan is what turning sign-in on or off is about.
type SwitchPlan struct {
	Org core.Org
	// Since is when it was turned on; nil while it is off.
	Since *time.Time
	// People can sign in, Admins of them are administrators with a password of their own.
	People, Admins int
	// LocalBoards is the live boards in the area that everybody shares while it is off, Personal those of all users.
	LocalBoards, Personal int64
	// LocalQueries is the saved queries in the area that everybody shares.
	LocalQueries int64
	// AccountTokens is the live tokens of service accounts: the programs that go on when it is turned on.
	AccountTokens int
	Warnings      []string
	// HTTPS: every live node's server.public_url says that people come over it, or are on localhost.
	HTTPS bool
	// Faults keep it from being turned on.
	Faults []string
}

func (s *Service) switchPlan(ctx context.Context, tx *store.OrgTx) (SwitchPlan, error) {
	var p SwitchPlan
	var err error
	if p.Org, err = tx.Org(ctx); err != nil {
		return p, err
	}
	if p.Since, err = tx.SignInSince(ctx); err != nil {
		return p, err
	}
	us, err := s.views(ctx, tx, core.Actor{Kind: core.ActorSystem})
	if err != nil {
		return p, err
	}
	for _, u := range us {
		if u.Active && u.Password != core.PasswordExpired {
			p.People++
		}
		if ableAdmin(u) {
			p.Admins++
		}
	}
	boards, err := tx.PersonalBoards(ctx)
	if err != nil {
		return p, err
	}
	for owner, n := range boards {
		if owner == core.LocalPrincipalID {
			p.LocalBoards = n
		} else {
			p.Personal += n
		}
	}
	if p.LocalQueries, err = tx.CountSavedQueries(ctx, core.LocalPrincipalID, core.SavedQueryPersonal); err != nil {
		return p, err
	}
	tokens, err := tx.Tokens(ctx)
	if err != nil {
		return p, err
	}
	for _, v := range tokens {
		if v.State == core.TokenLive && v.Owner.Kind == core.ActorServiceAccount {
			p.AccountTokens++
		}
	}
	members, err := tx.LiveMembers(ctx, signInLive, marksSeen)
	if err != nil {
		return p, err
	}
	p.Warnings = Nodes(members).Warnings()
	p.HTTPS = Nodes(members).where(func(n core.LiveMember) bool { return n.PublicURL != "secure" }) == ""
	if p.Admins == 0 {
		p.Faults = append(p.Faults, "no active administrator has a password of their own: add one with \"pulsus-dash users add --email … --name … --role admin\"")
	}
	if PlainHTTP(s.o.PublicURL) {
		p.Faults = append(p.Faults, "server.public_url in this configuration is http://, and nobody can sign in over plain http: browsers don't keep the cookies, except on localhost. Put HTTPS in front and set the https:// URL")
	}
	p.Faults = append(p.Faults, Nodes(members).Faults()...)
	return p, nil
}

// SwitchPlan reads what turning the switch would do now, and what keeps it from being turned on.
func (s *Service) SwitchPlan(ctx context.Context) (SwitchPlan, error) {
	v, err := s.o.DB.SchemaVersion(ctx)
	if err != nil {
		return SwitchPlan{}, err
	}
	if v < signInSchema {
		return SwitchPlan{}, fmt.Errorf("the database is at schema version %d, and this needs %d: run \"pulsus-dash migrate\" of this release first; nothing was changed", v, signInSchema)
	}
	if err := store.CheckServeSchema(v, store.SchemaLatest()); err != nil {
		return SwitchPlan{}, err
	}
	var p SwitchPlan
	err = s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		p, err = s.switchPlan(ctx, tx)
		return err
	})
	return p, err
}

// Area shares the Personal area that everybody used before sign-in, in the transaction of the switch (boards.Service).
type Area interface {
	ShareLocalArea(ctx context.Context, tx *store.OrgTx) (core.AreaShared, bool, error)
}

// ErrSwitched is a switch that is as asked already; nothing was written.
var ErrSwitched = errors.New("the switch is so already")

// TurnOn requires sign-in from now on. It checks again, under the locks of those who change users, that nobody is kept out
// (*RefusedError), makes the local principal's Personal area a shared folder and its saved queries Shared, and ends every session. The service's Db is the owner's.
func (s *Service) TurnOn(ctx context.Context, by core.Actor, areas Area) (core.AreaShared, error) {
	var out core.AreaShared
	err := s.changing(ctx, by, nil, func(ctx context.Context, tx *store.OrgTx) error {
		// The administrators stay who they are until this commits.
		if _, err := admins(ctx, tx, by); err != nil {
			return err
		}
		// The tree lock comes before the switch, as in a first write to Personal, which then reads the switch.
		if err := tx.LockFolderTree(ctx); err != nil {
			return err
		}
		if since, err := tx.LockSignInSwitch(ctx); err != nil {
			return err
		} else if since != nil {
			return ErrSwitched
		}
		p, err := s.switchPlan(ctx, tx)
		if err != nil {
			return err
		}
		if len(p.Faults) > 0 {
			return &RefusedError{Faults: p.Faults}
		}
		if out, _, err = areas.ShareLocalArea(ctx, tx); err != nil {
			return err
		}
		// Their creates and moves take the tree lock as well, and read the switch under it.
		if out.Queries, err = tx.ShareLocalSavedQueries(ctx); err != nil {
			return err
		}
		diff := map[string]any{}
		if out.Queries > 0 {
			diff["saved_queries"] = out.Queries
		}
		if out.Folder != "" {
			diff["folder"], diff["boards"] = out.Folder, out.Boards
		}
		return turn(ctx, tx, by, true, diff)
	})
	return out, err
}

// TurnOff lets everybody in as the local principal again, and ends every session. Users, passwords and what they have stay.
func (s *Service) TurnOff(ctx context.Context, by core.Actor) error {
	return s.changing(ctx, by, nil, func(ctx context.Context, tx *store.OrgTx) error {
		if since, err := tx.LockSignInSwitch(ctx); err != nil {
			return err
		} else if since == nil {
			return ErrSwitched
		}
		return turn(ctx, tx, by, false, map[string]any{})
	})
}

func turn(ctx context.Context, tx *store.OrgTx, by core.Actor, on bool, diff map[string]any) error {
	n, err := tx.DeleteSessions(ctx)
	if err != nil {
		return err
	}
	if err := tx.SetSignIn(ctx, on); err != nil {
		return err
	}
	diff["sessions"] = n
	d, err := json.Marshal(diff)
	if err != nil {
		return fmt.Errorf("auth: audit diff: %w", err)
	}
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("auth: event id: %w", err)
	}
	action := "sign_in.off"
	if on {
		action = "sign_in.on"
	}
	_, err = tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: time.Now(), Actor: by, Action: action, ResourceKind: "organisation", ResourceID: tx.OrgID().String(), Diff: d})
	return err
}
