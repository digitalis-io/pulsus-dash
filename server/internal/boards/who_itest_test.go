//go:build itest

package boards

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// Who sees what of a board's history (T11-031), by random sequences against a model that knows only who wrote what, where, and what was live in
// Shared. The model has none of the columns that the statements decide by.

// whoSequences and whoSteps are the size of itest:board-history-who, whoShards how many run beside each other, each on a database of its own, since the switch
// of sign-in is the installation's.
const (
	whoSequences = 300
	whoSteps     = 30
	whoShards    = 6
)

// somebody acts and looks. local is the principal of everybody before sign-in.
type somebody struct {
	name string
	rc   *core.RequestCtx
	// gone: disabled, or the local principal once sign-in is on.
	gone bool
	home *place
}

func (p *somebody) person() bool { return p.rc.Actor.Kind == core.ActorUser }

// place is a folder, or the top of an area: owner is whose, nil for Shared.
type place struct {
	uid    string
	parent *place
	owner  *somebody
	// lost: a folder deleted with its area, whose boards are at the top of that.
	lost bool
}

func (p *place) area() *somebody {
	for p.parent != nil {
		p = p.parent
	}
	return p.owner
}

func (p *place) in(q *place) bool {
	for ; p != nil; p = p.parent {
		if p == q {
			return true
		}
	}
	return false
}

// private: what is written here is somebody's own. The area of all before sign-in isn't.
func (p *place) private() bool { a := p.area(); return a != nil && a.person() }

type modelVersion struct {
	by     *somebody
	title  string // the board's, in its spec
	file   string // it was imported from
	public bool   // written where everybody could see it
	live   bool   // it was the head when the board came to Shared
}

type modelEvent struct {
	kind    string
	version int
	by      *somebody
	public  bool
}

type modelBoard struct {
	uid      string
	at       *place
	versions []modelVersion
	events   []modelEvent
	deleted  bool
	// deletion is the event of it, nil for one without.
	deletion *modelEvent
	// loose: an older server had a hand in it. Then less may show, never more.
	loose bool
}

func (b *modelBoard) head() *modelVersion { return &b.versions[len(b.versions)-1] }

type model struct {
	t      *testing.T
	e      *env
	owner  *store.Db
	r      *rand.Rand
	people []*somebody
	shared *place
	shop   *place
	pay    *place
	boards []*modelBoard
	signIn bool
	log    []string
	n      int
}

func (m *model) say(format string, a ...any) { m.log = append(m.log, fmt.Sprintf(format, a...)) }

func (m *model) fatal(format string, a ...any) {
	m.t.Helper()
	m.t.Fatalf("%s\nafter\n  %s", fmt.Sprintf(format, a...), strings.Join(m.log, "\n  "))
}

func (m *model) must(err error) {
	m.t.Helper()
	if err != nil {
		m.fatal("%v", err)
	}
}

// ctx is what the middleware makes of a request by p, so that row security is there too.
func (m *model) ctx(p *somebody) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	m.t.Cleanup(cancel)
	if p.rc.Actor.Kind == core.ActorServiceAccount {
		return store.WithShared(ctx)
	}
	return store.WithViewer(ctx, p.rc.Actor.ID)
}

// sees reports whether a place is in an area that p sees.
func sees(p *somebody, at *place) bool { a := at.area(); return a == nil || a == p }

// edits is what p sees of a board's versions: "full", "bare" or "". The board itself is visible to them.
func edits(p *somebody, v modelVersion) string {
	switch {
	case v.public || v.by == p:
		return "full"
	case v.live:
		return "bare"
	}
	return ""
}

// visible reports whether p may open the history of b.
func visible(p *somebody, b *modelBoard, at *place) bool {
	switch {
	case !sees(p, at):
		return false
	case !b.deleted:
		return true
	case b.deletion != nil:
		return b.deletion.public || b.deletion.by == p
	}
	return edits(p, *b.head()) == "full"
}

// place names a place for a request by p.
func (m *model) uidOf(p *place) string {
	switch {
	case p == m.shared, p.lost && p.area() == nil:
		return core.RootFolder
	case p.lost:
		return core.PersonalFolder
	case p.parent == nil:
		return core.PersonalFolder
	}
	return p.uid
}

// newPlace is a place that p may put something into.
func (m *model) placeFor(p *somebody) *place {
	all := []*place{m.shared, m.shop, m.pay, m.shared, m.shop, m.pay}
	if p.home != nil {
		all = append(all, p.home, p.home, p.home)
	}
	for {
		if at := all[m.r.IntN(len(all))]; sees(p, at) {
			return at
		}
	}
}

// actor is somebody who may act now.
func (m *model) actor() *somebody {
	for {
		if p := m.people[m.r.IntN(len(m.people))]; !p.gone {
			return p
		}
	}
}

// boardFor is a live board that p sees, nil when there is none.
func (m *model) boardFor(p *somebody) *modelBoard {
	var out []*modelBoard
	for _, b := range m.boards {
		if !b.deleted && sees(p, b.at) {
			out = append(out, b)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out[m.r.IntN(len(out))]
}

// raw is the n-th spec, with its title: each differs from any other in that and its one panel.
func (m *model) raw() ([]byte, string) {
	m.n++
	return fmt.Appendf(nil, `{"title":"T%d","panels":[{"id":"p","title":"P%d","grid":{"x":0,"y":0,"w":6,"h":4},"query":{"lang":"promql","text":"q%d"},"vis":{"kind":"line"}}],"sections":[]}`, m.n, m.n, m.n), fmt.Sprint("T", m.n)
}

func (m *model) etag(b *modelBoard) int64 {
	return storetest.QueryInt(m.t, m.e.db.SuperURL, "SELECT etag FROM boards WHERE uid = $1", b.uid)
}

// moveAs asks for a move with the number of boards that the server counts.
func moveAs(do func(shares *int64) error) error {
	var n int64
	for range 3 {
		err := do(&n)
		var se *core.MoveShareError
		if !errors.As(err, &se) {
			return err
		}
		n = se.Boards
	}
	return errors.New("the number of boards never fits")
}

// went is a board that is in another place now, which an event tells unless an older server moved it.
func (m *model) went(p *somebody, b *modelBoard, from, to *somebody, private, event bool) {
	if from != nil && to == nil && from.person() && !b.deleted {
		b.head().live = true
	}
	if event && (!b.deleted || from == nil && to != nil) {
		b.events = append(b.events, modelEvent{kind: store.EventMove, version: len(b.versions), by: p, public: !private})
	}
}

// old runs f as an older server would: in a transaction with the statements that it has.
func (m *model) old(p *somebody, f func(ctx context.Context, tx *store.OrgTx) error) {
	m.t.Helper()
	m.must(m.e.svc.db.Tx(m.ctx(p), m.e.org, f))
}

func (m *model) id(b *modelBoard) uuid.UUID {
	return uuid.MustParse(storetest.QueryString(m.t, m.e.db.SuperURL, "SELECT id::text FROM boards WHERE uid = $1", b.uid))
}

func (m *model) make(p *somebody) {
	at := m.placeFor(p)
	raw, title := m.raw()
	file := ""
	var b core.Board
	var err error
	if m.r.IntN(2) == 0 {
		i := imported(uuid.NewString(), "{}")
		file = i.Name
		b, err = m.e.svc.ImportBoard(m.ctx(p), p.rc, raw, m.uidOf(at), i)
	} else {
		b, err = m.e.svc.CreateBoardIn(m.ctx(p), p.rc, raw, m.uidOf(at))
	}
	m.must(err)
	m.say("%s makes %s in %s", p.name, b.UID, m.uidOf(at))
	m.boards = append(m.boards, &modelBoard{uid: b.UID, at: at, versions: []modelVersion{{by: p, title: title, file: file, public: !at.private()}}})
}

func (m *model) save(p *somebody, older bool) {
	if b := m.boardFor(p); b != nil {
		m.saveBoard(p, b, older)
	}
}

func (m *model) saveBoard(p *somebody, b *modelBoard, older bool) {
	m.say("%s saves %s (older server: %v)", p.name, b.uid, older)
	raw, title := m.raw()
	_, err := m.e.svc.SaveBoard(m.ctx(p), p.rc, b.uid, m.etag(b), raw, "note of "+p.name)
	m.must(err)
	b.versions = append(b.versions, modelVersion{by: p, title: title, public: !b.at.private()})
	if older {
		b.loose = true
		storetest.Exec(m.t, m.e.db.SuperURL, "UPDATE board_versions SET private = NULL, changes = NULL WHERE version = $2 AND board_id = (SELECT id FROM boards WHERE uid = $1)", b.uid, len(b.versions))
	}
}

func (m *model) move(p *somebody, older bool) {
	b := m.boardFor(p)
	if b == nil {
		return
	}
	m.moveTo(p, b, m.placeFor(p), older)
	// A move taken back is another move.
	if m.r.IntN(3) == 0 && len(b.events) > 0 && !older {
		m.moveTo(p, b, m.placeFor(p), false)
	}
}

func (m *model) moveTo(p *somebody, b *modelBoard, to *place, older bool) {
	from := b.at
	if from == to {
		return
	}
	m.say("%s moves %s from %s to %s (older server: %v)", p.name, b.uid, m.uidOf(from), m.uidOf(to), older)
	if older {
		b.loose = true
		m.old(p, func(ctx context.Context, tx *store.OrgTx) error {
			folder, _, err := m.e.svc.boardFolder(ctx, tx, p.rc.Actor.Viewer(), m.uidOf(to))
			if err != nil {
				return err
			}
			if err := tx.SetBoardFolder(ctx, m.id(b), folder); err != nil {
				return err
			}
			if from.area() != nil && to.area() == nil {
				return tx.ShareBoards(ctx, []uuid.UUID{m.id(b)})
			}
			return nil
		})
	} else {
		m.must(moveAs(func(n *int64) error {
			return m.e.svc.MoveBoard(m.ctx(p), p.rc, b.uid, core.BoardMove{Folder: m.uidOf(to), Confirm: true, Shares: n})
		}))
	}
	b.at = to
	m.went(p, b, from.area(), to.area(), from.private() && to.private(), !older)
}

// moveFolder takes Shop, with Payments in it, to the other area or back.
func (m *model) moveFolder(p *somebody, older bool) {
	if !sees(p, m.shop) || p.home == nil {
		return
	}
	from := m.shop.area()
	to := m.shared
	if from == nil {
		to = p.home
	}
	m.say("%s moves Shop to %s (older server: %v)", p.name, m.uidOf(to), older)
	parent := m.uidOf(to)
	if older {
		m.old(p, func(ctx context.Context, tx *store.OrgTx) error {
			t, err := m.e.svc.lockTree(ctx, tx, p.rc.Actor.Viewer(), "", parent)
			if err != nil {
				return err
			}
			f, g := t.byUID[m.shop.uid], t.byUID[parent]
			if err := tx.SetFolder(ctx, f.ID, f.Title, g.ID); err != nil {
				return err
			}
			if err := tx.MoveFolderPaths(ctx, f.Path, g.Path+f.UID+"/"); err != nil {
				return err
			}
			folders, err := tx.SubtreeFolders(ctx, g.Path+f.UID+"/")
			if err != nil || to != m.shared {
				return err
			}
			boards, err := tx.BoardsForMove(ctx, folders)
			if err != nil {
				return err
			}
			var ids []uuid.UUID
			for _, b := range boards {
				ids = append(ids, b.ID)
			}
			return tx.ShareBoards(ctx, ids)
		})
	} else {
		m.must(moveAs(func(n *int64) error {
			_, err := m.e.svc.UpdateFolder(m.ctx(p), p.rc, m.shop.uid, core.FolderChange{Parent: &parent, Confirm: true, Shares: n})
			return err
		}))
	}
	m.shop.parent = to
	for _, b := range m.boards {
		if !b.at.in(m.shop) {
			continue
		}
		if older {
			b.loose = true
		} else if b.deleted && from != nil && from.person() && (b.deletion != nil && !b.deletion.public || b.deletion == nil && !b.head().public) {
			b.at = p.home // it stays behind
			continue
		}
		m.went(p, b, from, to.area(), false, !older)
	}
}

func (m *model) deleteFolder(p *somebody) {
	if !sees(p, m.pay) {
		return
	}
	m.say("%s deletes Payments", p.name)
	_, err := m.e.svc.DeleteFolder(m.ctx(p), p.rc, m.pay.uid, core.FolderDelete{})
	m.must(err)
	for _, b := range m.boards {
		if b.at == m.pay {
			b.at = m.pay.parent
			if !b.deleted {
				b.events = append(b.events, modelEvent{kind: store.EventMove, version: len(b.versions), by: p, public: !m.pay.private()})
			}
		}
	}
	m.folders(p)
}

// folders makes Payments in Shop anew.
func (m *model) folders(p *somebody) {
	f, err := m.e.svc.CreateFolder(m.ctx(p), p.rc, "Payments", m.shop.uid)
	m.must(err)
	m.pay = &place{uid: f.UID, parent: m.shop}
}

func (m *model) remove(p *somebody, older bool) {
	if b := m.boardFor(p); b != nil {
		m.removeBoard(p, b, older)
	}
}

func (m *model) removeBoard(p *somebody, b *modelBoard, older bool) {
	m.say("%s deletes %s (older server: %v)", p.name, b.uid, older)
	m.must(m.e.svc.DeleteBoard(m.ctx(p), p.rc, b.uid, m.etag(b)))
	b.deleted = true
	if older {
		b.loose = true
		storetest.Exec(m.t, m.e.db.SuperURL, "WITH x AS (UPDATE boards b SET delete_event = NULL FROM boards o WHERE b.uid = $1 AND o.id = b.id RETURNING o.delete_event AS id) DELETE FROM board_events e USING x WHERE e.id = x.id", b.uid)
		return
	}
	b.events = append(b.events, modelEvent{kind: store.EventDelete, version: len(b.versions), by: p, public: !b.at.private()})
	d := b.events[len(b.events)-1]
	b.deletion = &d
}

// bring asks for any deleted board back, sometimes into another folder of its area. Who doesn't see it is refused, and nothing happens.
func (m *model) bring(p *somebody) {
	var dead []*modelBoard
	for _, b := range m.boards {
		if b.deleted {
			dead = append(dead, b)
		}
	}
	if len(dead) == 0 {
		return
	}
	m.bringBoard(p, dead[m.r.IntN(len(dead))], true, m.r.IntN(2) == 0)
}

// asks reports whether bringing b back shows everybody what isn't theirs: it is in Shared, but its deletion isn't everybody's. sure: no older server can have made that unknown.
func asks(b *modelBoard, at *place) (ask, sure bool) {
	if b.deletion != nil {
		return at.area() == nil && !b.deletion.public, true
	}
	return at.area() == nil && !b.head().public && !b.head().live, !b.loose
}

// bringBoard asks for one of them, into the folder it is in unless it may be another, with or without a word that everybody may see it.
func (m *model) bringBoard(p *somebody, b *modelBoard, another, word bool) {
	at := b.at
	if b.loose {
		at = m.where(b)
	}
	to, asked := b.at, ""
	if other := m.placeFor(p); another && !b.loose && m.r.IntN(2) == 0 {
		to, asked = other, m.uidOf(other)
	}
	m.say("%s brings %s back into %q (with a word: %v)", p.name, b.uid, asked, word)
	r, err := m.e.svc.ReturnBoard(m.ctx(p), p.rc, b.uid, core.BoardReturn{Folder: asked, ShowPrivate: word})
	ask, sure := asks(b, at)
	var fe *core.FolderError
	switch want := visible(p, b, at); {
	case errors.Is(err, core.ErrNotFound):
		if want && !b.loose {
			m.fatal("%s can't bring %s back", p.name, b.uid)
		}
		return
	case want && asked != "" && to.area() != b.at.area():
		if !errors.As(err, &fe) || fe.Key != core.BoardFolderArea {
			m.fatal("%s brings %s back into the other area: %+v, %v", p.name, b.uid, r, err)
		}
		return
	case want && errors.Is(err, core.ErrVersionPrivate):
		if word || sure && !ask {
			m.fatal("%s is asked about %s", p.name, b.uid)
		}
		return
	case err != nil:
		m.fatal("%s brings %s back: %v", p.name, b.uid, err)
	case want && sure && ask && !word:
		m.fatal("%s shows %s to everybody and isn't asked", p.name, b.uid)
	case !want:
		m.fatal("%s brings %s back, which isn't theirs to see", p.name, b.uid)
	case !r.Changed || r.Version != int64(len(b.versions)) || !b.loose && r.Folder != m.uidOf(to):
		m.fatal("%s brings %s back: %+v", p.name, b.uid, r)
	}
	if b.loose {
		// Where an older server left it: in the place of the model that has its folder's uid.
		folder := storetest.QueryString(m.t, m.e.db.SuperURL, "SELECT f.uid FROM boards b JOIN folders f ON f.id = b.folder_id WHERE b.uid = $1", b.uid)
		for _, q := range []*place{m.shop, m.pay, m.shared} {
			if q.uid == folder || q == m.shared && folder == core.RootFolder {
				to = q
			}
		}
		if a := to.area(); a != at.area() {
			to = &place{owner: at.owner}
			if at.owner != nil {
				to = at.owner.home
			}
		}
	}
	if to.lost {
		if to = m.shared; at.area() != nil {
			to = at.area().home
		}
	}
	b.at, b.deleted, b.deletion = to, false, nil
	if at.area() == nil {
		b.head().live = true
	}
	b.events = append(b.events, modelEvent{kind: store.EventUndelete, version: len(b.versions), by: p, public: !at.private()})
}

// restore asks for any version of a board, with or without the word that others may see it.
func (m *model) restore(p *somebody) {
	b := m.boardFor(p)
	if b == nil {
		return
	}
	n, show := 1+m.r.IntN(len(b.versions)), m.r.IntN(2) == 0
	v := b.versions[n-1]
	m.say("%s restores version %d of %s (with a word: %v)", p.name, n, b.uid, show)
	r, err := m.e.svc.RestoreBoardVersion(m.ctx(p), p.rc, b.uid, int64(n), m.etag(b), core.BoardRestore{ShowPrivate: show})
	sees := edits(p, v) != "" || n == len(b.versions)
	// A word is needed for what nobody else has seen yet, if anything is written at all.
	same := v.title == b.head().title
	ask := !v.public && !v.live && b.at.area() == nil && !same
	switch {
	case errors.Is(err, core.ErrNotFound):
		if sees && !b.loose {
			m.fatal("%s can't restore version %d of %s", p.name, n, b.uid)
		}
		return
	case errors.Is(err, core.ErrVersionPrivate):
		if show || same || b.at.area() != nil || !ask && !b.loose {
			m.fatal("%s is asked about version %d of %s", p.name, n, b.uid)
		}
		return
	case err != nil:
		m.fatal("%s restores version %d of %s: %v", p.name, n, b.uid, err)
	case !sees:
		m.fatal("%s restores version %d of %s, which is hidden", p.name, n, b.uid)
	case !show && ask && !b.loose:
		m.fatal("%s isn't asked about version %d of %s", p.name, n, b.uid)
	case r.Changed == same:
		m.fatal("%s restores version %d of %s: changed %v", p.name, n, b.uid, r.Changed)
	}
	if r.Changed {
		b.versions = append(b.versions, modelVersion{by: p, title: v.title, public: !b.at.private()})
	}
}

// away is what single steps seldom make together: a board that was deleted in private goes to Shared with its folder, by an older server, and back; then
// it is brought back, saved and shared. What was deleted never was live in Shared.
func (m *model) away(p *somebody) {
	if p.home == nil || !sees(p, m.shop) {
		return
	}
	if m.shop.area() == nil {
		m.moveFolder(p, false)
	}
	var b *modelBoard
	for _, x := range m.boards {
		if !x.deleted && x.at.in(m.shop) {
			b = x
		}
	}
	if b == nil {
		return
	}
	m.saveBoard(p, b, false)
	m.removeBoard(p, b, false)
	m.moveFolder(p, true)
	there := m.r.IntN(2) == 0
	if there && !b.deletion.public {
		// In Shared, where it needs a word. In the area of all nothing was private.
		if m.bringBoard(p, b, false, false); !b.deleted {
			m.fatal("%s shows what they deleted in private and isn't asked", p.name)
		}
	} else if !there {
		m.moveFolder(p, false)
	}
	if m.bringBoard(p, b, false, there); b.deleted {
		m.fatal("%s can't bring back what they deleted in private", p.name)
	}
	m.saveBoard(p, b, false)
	m.saveBoard(p, b, false)
	m.moveFolder(p, false)
}

// turnOn is the day people sign in: the area of all becomes a folder that everybody sees.
func (m *model) turnOn() {
	local := m.people[0]
	if m.signIn {
		return
	}
	m.say("sign-in is turned on")
	m.must(m.owner.Tx(store.WithSystem(m.ctx(local)), m.e.org, func(ctx context.Context, tx *store.OrgTx) error {
		a, _, err := New(m.owner, nil).ShareLocalArea(ctx, tx)
		local.home.uid = a.Folder
		return err
	}))
	storetest.Exec(m.t, m.e.db.SuperURL, "UPDATE install_state SET sign_in_since = now()")
	m.signIn, local.gone, local.home.owner, local.home.parent = true, true, nil, m.shared
}

// leave: Ben leaves, and Ada shares his area or deletes what is in it. If he had left he is enabled again.
func (m *model) leave() {
	ada, ben := m.people[1], m.people[2]
	if ben.gone {
		m.say("Ben is enabled again")
		storetest.Exec(m.t, m.e.db.SuperURL, "UPDATE users SET active = true WHERE id = $1", ben.rc.Actor.ID)
		ben.gone = false
		return
	}
	storetest.Exec(m.t, m.e.db.SuperURL, "INSERT INTO users (org_id, id, email, display_name, role, active) VALUES ($1, $2, $2::uuid::text || '@example.org', 'Ben', 'editor', false) ON CONFLICT (org_id, id) DO UPDATE SET active = false", uuid.UUID(m.e.org), ben.rc.Actor.ID)
	share := m.r.IntN(2) == 0
	m.say("Ben leaves; his area is shared: %v", share)
	m.must(m.e.svc.db.Tx(m.ctx(ada), m.e.org, func(ctx context.Context, tx *store.OrgTx) error {
		u := core.User{ID: ben.rc.Actor.ID, Name: "Ben"}
		if share {
			a, err := m.e.svc.ShareLeaver(ctx, tx, ada.rc.Actor, u)
			ben.home.uid = a.Folder
			return err
		}
		_, err := m.e.svc.DeleteLeaver(ctx, tx, u)
		return err
	}))
	ben.gone = true
	for _, b := range m.boards {
		switch {
		case !b.at.in(ben.home):
		case share && !b.deleted:
			m.went(ada, b, ben, nil, false, true)
		case !share:
			b.deleted = true
			if b.at != ben.home {
				b.at = &place{parent: ben.home, lost: true}
			}
		}
	}
	if share {
		ben.home.owner, ben.home.parent = nil, m.shared
		ben.home = &place{owner: ben}
	} else if m.shop.in(ben.home) {
		m.shopAnew(ada)
	}
}

// shopAnew makes the folders again, after they went with an area.
func (m *model) shopAnew(p *somebody) {
	f, err := m.e.svc.CreateFolder(m.ctx(p), p.rc, "Shop "+strconv.Itoa(m.n)+uuid.NewString()[:8], core.RootFolder)
	m.must(err)
	m.shop = &place{uid: f.UID, parent: m.shared}
	m.folders(p)
}

// check asks as each of them for each board: for its history, and of one board, or of all at the end, for each version alone and a comparison.
func (m *model) check(end bool) {
	m.t.Helper()
	one := m.r.IntN(max(1, len(m.boards)*len(m.people)))
	for i, b := range m.boards {
		at := b.at
		if b.loose {
			// Where it is isn't what this is about: an older server takes a deleted board along.
			at = m.where(b)
		}
		for j, p := range m.people {
			if !p.gone {
				m.checkBoard(p, b, at, end || one == i*len(m.people)+j)
			}
		}
	}
	for _, p := range m.people {
		if !p.gone && (end || m.r.IntN(4) == 0) {
			m.checkDeleted(p)
		}
	}
}

// checkDeleted asks for the deleted boards, of which exactly those of the sequence are there that p may see; others are of earlier ones on this database.
func (m *model) checkDeleted(p *somebody) {
	m.t.Helper()
	got := map[string]core.DeletedBoard{}
	f := core.DeletedBoardFilter{Limit: 1 + m.r.IntN(5)}
	for {
		items, next, err := m.e.svc.ListDeletedBoards(m.ctx(p), p.rc, f)
		m.must(err)
		for _, b := range items {
			got[b.UID] = b
		}
		if f.After = next; next == nil {
			break
		}
	}
	for _, b := range m.boards {
		at := b.at
		if b.loose {
			at = m.where(b)
		}
		d, listed := got[b.uid]
		want := b.deleted && visible(p, b, at)
		if listed && !want || want && !listed && !b.loose {
			m.fatal("%s has %s in the list of deleted boards: %v, want %v", p.name, b.uid, listed, want)
		}
		if ask, sure := asks(b, at); listed && sure && d.Private != ask {
			m.fatal("%s: the deleted board %s is private: %v", p.name, b.uid, d.Private)
		}
		if listed && (d.Title != b.head().title || b.deletion != nil && d.DeletedBy.ID != b.deletion.by.rc.Actor.ID || b.deletion == nil && d.DeletedBy != nil || d.Personal != (at.area() != nil) || !b.loose && d.Folder != m.uidOf(b.at)) {
			m.fatal("%s: the deleted board %s: %+v", p.name, b.uid, d)
		}
	}
}

// where is the area that the database has the board in, as the top of it.
func (m *model) where(b *modelBoard) *place {
	owner := storetest.QueryString(m.t, m.e.db.SuperURL, "SELECT coalesce(f.owner_id::text, '') FROM boards b JOIN folders f ON f.id = b.folder_id WHERE b.uid = $1", b.uid)
	for _, p := range m.people {
		if owner != "" && p.rc.Actor.ID.String() == owner {
			return &place{owner: p}
		}
	}
	return &place{}
}

func (m *model) checkBoard(p *somebody, b *modelBoard, at *place, each bool) {
	m.t.Helper()
	ctx := m.ctx(p)
	// The list in pages of any size, each version once.
	var page core.BoardHistoryPage
	var events []string
	size, before := 200, int64(0)
	if each {
		size = 1 + m.r.IntN(6)
	}
	for {
		got, err := m.e.svc.ListBoardVersions(ctx, p.rc, b.uid, before, size)
		if want := visible(p, b, at); errors.Is(err, core.ErrNotFound) {
			if want && (!b.loose || !b.deleted) {
				m.fatal("%s doesn't see %s", p.name, b.uid)
			}
			if _, err := m.e.svc.GetBoardVersion(ctx, p.rc, b.uid, 1); !errors.Is(err, core.ErrNotFound) {
				m.fatal("%s sees no board %s, but its version 1: %v", p.name, b.uid, err)
			}
			return
		} else if err != nil {
			m.fatal("%s lists %s: %v", p.name, b.uid, err)
		} else if !want {
			m.fatal("%s sees %s", p.name, b.uid)
		}
		if len(got.Items) == 0 && got.More || len(got.Items) > size || got.Board.Deleted != b.deleted || got.Board.Version != int64(len(b.versions)) {
			m.fatal("%s: a page of %s: %+v", p.name, b.uid, got)
		}
		page.Items = append(page.Items, got.Items...)
		for _, ev := range got.Events {
			events = append(events, fmt.Sprint(ev.Kind, ev.Version, ev.Author.ID))
		}
		if !got.More {
			break
		}
		before = got.Items[len(got.Items)-1].Version
	}
	shown := map[int]core.BoardVersionInfo{}
	for i, v := range page.Items {
		if i > 0 && v.Version >= page.Items[i-1].Version {
			m.fatal("%s: %s isn't in order: %+v", p.name, b.uid, page.Items)
		}
		shown[int(v.Version)] = v
	}
	for i, v := range b.versions {
		n := i + 1
		got, there := shown[n]
		want, have := edits(p, v), ""
		// Whoever may open a board may read it as it is.
		if want == "" && n == len(b.versions) && !b.deleted {
			want = "bare"
		}
		if there {
			have = "full"
			if got.Bare {
				have = "bare"
			}
		}
		// One's own shows always; an account has nothing of its own, as it has no Personal area.
		less := b.loose && (v.by != p || p.home == nil) && (have == "bare" && want == "full" || have == "" && (n < len(b.versions) || b.deleted))
		if have != want && !less {
			m.fatal("%s sees of %s version %d %q, want %q", p.name, b.uid, n, have, want)
		}
		_, prev := shown[n-1]
		if facts := have == "full" && prev; there && (got.Changes != nil) != facts {
			m.fatal("%s: what changed in %s version %d is %s, want some: %v", p.name, b.uid, n, got.Changes, facts)
		}
		if have == "bare" && (got.Message != "" || got.Source != "" || got.RestoredFrom != 0 || got.ImportName != "") || have == "full" && got.ImportName != v.file || have == "full" && got.Source == "" || there && got.Author.ID != v.by.rc.Actor.ID {
			m.fatal("%s: %s version %d: %+v", p.name, b.uid, n, got)
		}
		if there && !b.loose && got.Private == v.public {
			m.fatal("%s: %s version %d private: %v", p.name, b.uid, n, got.Private)
		}
		// Who else may open the board sees what was written for all, what was live, and the board as it is.
		if others := !at.private() && (v.public || v.live || n == len(b.versions) && !b.deleted); there && !b.loose && got.Others != others {
			m.fatal("%s: %s version %d seen by others: %v, want %v", p.name, b.uid, n, got.Others, others)
		}
		if !each {
			continue
		}
		one, err := m.e.svc.GetBoardVersion(ctx, p.rc, b.uid, int64(n))
		if (err == nil) != there || err != nil && !errors.Is(err, core.ErrNotFound) || err == nil && (one.Bare != got.Bare || one.Message != got.Message || one.ImportName != got.ImportName || len(one.Spec) == 0 || (one.Changes != nil) != (got.Changes != nil)) {
			m.fatal("%s: %s version %d alone: %+v, %v; in the list %v %+v", p.name, b.uid, n, one, err, there, got)
		}
		if there && !strings.Contains(string(one.Spec), `"title":"`+v.title+`"`) {
			m.fatal("%s: %s version %d is %s, want %s", p.name, b.uid, n, one.Spec, v.title)
		}
	}
	if each {
		a, z := 1+m.r.IntN(len(b.versions)+1), 1+m.r.IntN(len(b.versions))
		_, okA := shown[a]
		_, okZ := shown[z]
		d, err := m.e.svc.DiffBoardVersions(ctx, p.rc, b.uid, int64(a), int64(z))
		if (err == nil) != (okA && okZ) || err != nil && !errors.Is(err, core.ErrNotFound) || err == nil && (b.versions[a-1].title == b.versions[z-1].title) != (string(d.Patch) == "[]") {
			m.fatal("%s compares %s %d with %d: %+v, %v", p.name, b.uid, a, z, d, err)
		}
	}
	var want []string
	for _, ev := range slices.Backward(b.events) {
		if ev.public || ev.by == p {
			want = append(want, fmt.Sprint(ev.kind, ev.version, ev.by.rc.Actor.ID))
		}
	}
	if !slices.Equal(events, want) {
		m.fatal("%s: what happened to %s: %v, want %v", p.name, b.uid, events, want)
	}
}

// itest:board-history-who (IA-029, T11-031).
func TestBoardHistoryWho(t *testing.T) {
	base := uint64(time.Now().UnixNano())
	if s := os.Getenv("DASH_ITEST_SEED"); s != "" {
		n, err := strconv.ParseUint(s, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		base = n
	}
	t.Logf("seed %d (DASH_ITEST_SEED)", base)
	for _, c := range storetest.Clusters(t) {
		for shard := range whoShards {
			t.Run(fmt.Sprintf("%s/%d", c.Name, shard), func(t *testing.T) {
				t.Parallel()
				e := newEnv(t, c)
				owner, err := store.Open(itestCtx(t), e.db.OwnerURL, 2)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(owner.Close)
				for i := range whoSequences / whoShards {
					storetest.Exec(t, e.db.SuperURL, "UPDATE install_state SET sign_in_since = NULL")
					m := &model{t: t, e: e, owner: owner, r: rand.New(rand.NewPCG(base, uint64(shard*1000+i))), shared: &place{}} //nolint:gosec // a test that can be run again
					m.say("sequence %d of shard %d, seed %d", i, shard, base)
					local := e.rc(e.org)
					sa := e.rc(e.org)
					sa.Actor = core.Actor{Kind: core.ActorServiceAccount, ID: uuid.New(), Token: uuid.New()}
					ada, ben := e.someone(), e.someone()
					ben.Actor.Token = uuid.New() // with a token he is the same person
					m.people = []*somebody{{name: "Local", rc: local}, {name: "Ada", rc: ada}, {name: "Ben", rc: ben}, {name: "the account", rc: sa}}
					for _, p := range m.people[:3] {
						p.home = &place{owner: p}
					}
					m.shopAnew(m.people[1])
					older := i%3 == 0
					for range whoSteps {
						p, old := m.actor(), older && m.r.IntN(3) == 0
						switch k := m.r.IntN(26); {
						case k >= 20 && k < 23:
							m.bring(p)
						case k == 23 || k == 24:
							m.restore(p)
						case k == 25:
							m.away(p)
						case k < 3 || len(m.boards) == 0:
							if len(m.boards) < 5 {
								m.make(p)
							}
						case k < 8:
							m.save(p, old)
						case k < 12:
							m.move(p, old)
						case k < 15:
							m.moveFolder(p, old)
						case k < 17:
							m.remove(p, old)
						case k < 18:
							m.deleteFolder(p)
						case k < 19 && m.r.IntN(3) == 0:
							m.turnOn()
						case k == 19 && m.r.IntN(2) == 0:
							m.leave()
						}
						m.check(false)
					}
					m.check(true)
				}
			})
		}
	}
}
