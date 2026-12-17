// Package secrets is the write-only secret store (#571; T18-019, T18-020, T18-030): envelope
// encryption with per-organisation DEKs wrapped by a KEK, values sealed with AES-256-GCM under AAD
// bound to org, owner table, owner row and field. Owners (contact points) write through ApplyAll
// inside their own transaction, read only Statuses, and senders decrypt through GetForUse into a
// Plain usable only inside Use. SQL stays in internal/store (T11-023).
package secrets

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The store's errors (§3.4 maps them to HTTP for #572).
var (
	ErrDisabled       = errors.New("secrets: no KEK is configured")
	ErrNotFound       = errors.New("secrets: secret not found")
	ErrBinding        = errors.New("secrets: secret cannot be decrypted for its owner")
	ErrKEKUnavailable = errors.New("secrets: data key is wrapped by an unconfigured KEK")
	ErrUsed           = errors.New("secrets: value already used")
	ErrLockOrder      = errors.New("secrets: ApplyAll after an audit event in the same transaction")
)

// InputError is an invalid SecretInput. Key is the message key: secret.invalid_form,
// secret.empty, secret.too_long, secret.not_utf8 or secret.value.nul.
type InputError struct{ Key string }

func (e *InputError) Error() string { return "secrets: invalid input (" + e.Key + ")" }

// OwnerRow names the owning row; Owner adds the field and is the AAD (T18-019).
type OwnerRow struct {
	Table string
	ID    uuid.UUID
}

// Owner is one secret slot: the owning row and a STABLE field key (never an array index).
type Owner struct {
	Table string    // allowlist: "contact_points", "orgs" (organisation-owned keys, #572)
	ID    uuid.UUID // the owning row's id
	Field string    // ^[a-z0-9][a-z0-9_.-]{0,99}$
}

// Status is the only read form of a secret (T18-020). Last4 is nil when the value has fewer
// than 16 runes.
type Status struct {
	Set       bool       `json:"set"`
	Last4     *string    `json:"last4,omitempty"`
	RotatedAt *time.Time `json:"rotated_at,omitempty"`
}

// ownerTables is the owner table allowlist (the secrets.owner_table CHECK).
var ownerTables = []string{"contact_points", "orgs"}

var fieldPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,99}$`)

// dekMaxAge is the age after which the next write rotates the organisation's DEK (T18-020).
const dekMaxAge = 90 * 24 * time.Hour

// last4Min is the rune count from which Status shows the last four runes.
const last4Min = 16

// Store is the secret store. It is safe for concurrent use; a Plain it returns belongs to its
// caller. ctx cancels the SQL in flight.
type Store struct {
	db     *store.Db
	ring   *Keyring
	deks   *dekCache
	now    func() time.Time
	rand   io.Reader
	logger *slog.Logger
	// onLock is a test hook called before each lock ApplyAll takes: "owner", "slot" or "audit".
	onLock func(kind string, key int64)
}

// New returns the store. ring nil disables it: Set answers ErrDisabled, GetForUse ErrDisabled;
// Keep, Clear and Statuses work. logger nil discards.
func New(db *store.Db, ring *Keyring, logger *slog.Logger) *Store {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	s := &Store{db: db, ring: ring, now: time.Now, rand: rand.Reader, logger: logger}
	s.deks = newDEKCache(dekCacheCap, dekCacheTTL, func() time.Time { return s.now() })
	return s
}

// Enabled reports whether a KEK is configured.
func (s *Store) Enabled() bool { return s.ring != nil }

func checkTable(table string, id uuid.UUID) error {
	if !slices.Contains(ownerTables, table) {
		return fmt.Errorf("secrets: owner table %q is not allowed", table)
	}
	if id == uuid.Nil {
		return errors.New("secrets: owner id is nil")
	}
	return nil
}

func checkOwner(o Owner) error {
	if err := checkTable(o.Table, o.ID); err != nil {
		return err
	}
	if !fieldPattern.MatchString(o.Field) {
		return fmt.Errorf("secrets: field %q does not match %s", o.Field, fieldPattern)
	}
	return nil
}

// last4 is the last four runes of a value of at least 16 runes, else nil.
func last4(v []byte) *string {
	if utf8.RuneCount(v) < last4Min {
		return nil
	}
	end := len(v)
	for range 4 {
		_, n := utf8.DecodeLastRune(v[:end])
		end -= n
	}
	s := string(v[end:])
	return &s
}

// lockKey is the first 8 bytes (big-endian) of SHA-256(prefix ‖ body).
func lockKey(prefix string, body []byte) int64 {
	h := sha256.New()
	h.Write([]byte(prefix))
	h.Write(body)
	return int64(binary.BigEndian.Uint64(h.Sum(nil)[:8])) // #nosec G115 -- a hash, any bit pattern is a key
}

// ownerKey is the owner advisory key: prefix ‖ org(16) ‖ u16be(len) ‖ table ‖ owner_id(16).
func ownerKey(org core.OrgID, o OwnerRow) int64 {
	b := make([]byte, 0, 34+len(o.Table))
	b = append(b, org[:]...)
	b = binary.BigEndian.AppendUint16(b, uint16(len(o.Table))) // #nosec G115 -- from the allowlist
	b = append(b, o.Table...)
	b = append(b, o.ID[:]...)
	return lockKey("pulsus-dash secret owner v1\x00", b)
}

// slotKey is the slot advisory key: the same hash over the §3.2 AAD bytes.
func slotKey(org core.OrgID, o Owner) int64 {
	return lockKey("pulsus-dash secret slot v1\x00", aadBytes(org, o))
}

func (s *Store) hook(kind string, key int64) {
	if s.onLock != nil {
		s.onLock(kind, key)
	}
}

// auditDiff is the audit diff of a secret event: never last4, the value, the nonce or the
// ciphertext.
type auditDiff struct {
	OwnerTable string    `json:"owner_table"`
	OwnerID    uuid.UUID `json:"owner_id"`
	Field      string    `json:"field"`
	Kind       string    `json:"kind"`
	DekID      uuid.UUID `json:"dek_id"`
}

type pending struct {
	action string
	ref    uuid.UUID
	diff   auditDiff
}

// ApplyAll applies every field's input for one owner row (§4.1) and returns the ref of each field
// that has a secret afterwards (an absent key means none). Precondition: the caller locked the
// owner row (SELECT … FOR UPDATE) in tx and has not appended an audit event in tx yet. Locks, in
// order: the owner key, the slot keys in ascending field order, then the audit lock (last, once).
// On error the caller rolls back.
func (s *Store) ApplyAll(ctx context.Context, tx *store.OrgTx, actor core.Actor, o OwnerRow, inputs map[string]Input) (map[string]uuid.UUID, error) {
	refs, _, err := s.ApplyAllRetaining(ctx, tx, actor, o, inputs, nil)
	return refs, err
}

// Retain is a stored value to keep when its slot is replaced or cleared (#754): the value of the
// owner's field Field, while it is still the version (Ref, RotatedAt), is copied into the new
// organisation-owned slot To before the inputs apply.
type Retain struct {
	Field     string
	Ref       uuid.UUID
	RotatedAt time.Time
	To        Owner
}

// Retained is a retained copy: its ref and rotated_at; a zero Ref when the field no longer held
// that version (nothing was copied).
type Retained struct {
	Ref       uuid.UUID
	RotatedAt time.Time
}

// RetainedPrefix starts the field of every retained copy (owner table orgs): only such a row is
// ever deleted by DeleteRetained.
const RetainedPrefix = "retained."

// ApplyAllRetaining is ApplyAll that first copies each retain's value (same locks and
// precondition; the copies' secret.set events join the batch). It returns the refs and, parallel
// to retain, the copies.
func (s *Store) ApplyAllRetaining(ctx context.Context, tx *store.OrgTx, actor core.Actor, o OwnerRow, inputs map[string]Input,
	retain []Retain) (map[string]uuid.UUID, []Retained, error) {
	if err := checkTable(o.Table, o.ID); err != nil {
		return nil, nil, err
	}
	if err := s.checkRetain(o, retain); err != nil {
		return nil, nil, err
	}
	if len(retain) > 0 && s.ring == nil {
		return nil, nil, ErrDisabled
	}
	set := false
	for f, in := range inputs {
		if err := checkOwner(Owner{Table: o.Table, ID: o.ID, Field: f}); err != nil {
			return nil, nil, err
		}
		if in.op > OpClear || (in.op == OpSet && (len(in.value) == 0 || len(in.value) > maxValue)) {
			return nil, nil, &InputError{Key: "secret.invalid_form"}
		}
		set = set || in.op == OpSet
	}
	if set && s.ring == nil {
		return nil, nil, ErrDisabled
	}
	if tx.AuditLocked() {
		return nil, nil, ErrLockOrder
	}
	key := ownerKey(tx.OrgID(), o)
	s.hook("owner", key)
	if err := tx.LockSecretSlot(ctx, key); err != nil {
		return nil, nil, err
	}
	return s.applyLocked(ctx, tx, actor, o, inputs, retain)
}

// checkRetain checks the retains' targets: organisation-owned slots of the transaction's
// organisation under RetainedPrefix.
func (s *Store) checkRetain(o OwnerRow, retain []Retain) error {
	for _, r := range retain {
		if err := checkOwner(Owner{Table: o.Table, ID: o.ID, Field: r.Field}); err != nil {
			return err
		}
		if err := checkOwner(r.To); err != nil {
			return err
		}
		if r.To.Table != "orgs" || !strings.HasPrefix(r.To.Field, RetainedPrefix) {
			return fmt.Errorf("secrets: a retained copy must be an organisation slot under %q", RetainedPrefix)
		}
	}
	return nil
}

// retainLocked copies each retain's value into its target (under the owner key): the source is
// opened as GetForUse does and sealed into the new slot; the copy's secret.set is returned for
// the batch.
func (s *Store) retainLocked(ctx context.Context, tx *store.OrgTx, o OwnerRow, retain []Retain) ([]Retained, []pending, error) {
	out := make([]Retained, len(retain))
	var events []pending
	for i, r := range retain {
		if r.To.ID != uuid.UUID(tx.OrgID()) {
			return nil, nil, errors.New("secrets: a retained copy belongs to the transaction's organisation")
		}
		from := Owner{Table: o.Table, ID: o.ID, Field: r.Field}
		row, found, err := tx.SecretByOwner(ctx, o.Table, o.ID, r.Field)
		if err != nil {
			return nil, nil, err
		}
		if !found || row.ID != r.Ref || !row.RotatedAt.Equal(r.RotatedAt) {
			continue
		}
		p, err := s.GetForUse(ctx, tx, row.ID, from)
		if err != nil {
			return nil, nil, err
		}
		var ref, dekID uuid.UUID
		var rotated time.Time
		err = p.Use(func(v []byte) error {
			var err error
			ref, _, dekID, err = s.seal(ctx, tx, r.To, v, false)
			return err
		})
		if err != nil {
			return nil, nil, err
		}
		cp, found, err := tx.SecretByID(ctx, ref)
		if err != nil {
			return nil, nil, err
		}
		if !found {
			return nil, nil, ErrNotFound
		}
		rotated = cp.RotatedAt
		out[i] = Retained{Ref: ref, RotatedAt: rotated}
		events = append(events, pending{"secret.set", ref, diffOf(r.To, "inline", dekID)})
	}
	return out, events, nil
}

// DeleteRetained deletes one retained copy (an organisation slot under RetainedPrefix) and audits
// secret.delete. It is not ApplyAll: the caller holds no owner key and may have audited already.
func (s *Store) DeleteRetained(ctx context.Context, tx *store.OrgTx, actor core.Actor, ref uuid.UUID) error {
	row, found, err := tx.SecretByID(ctx, ref)
	if err != nil || !found {
		return err
	}
	if row.OwnerTable != "orgs" || row.OwnerID != uuid.UUID(tx.OrgID()) || !strings.HasPrefix(row.Field, RetainedPrefix) {
		return fmt.Errorf("secrets: %s is not a retained copy", ref)
	}
	ok, err := tx.DeleteSecret(ctx, ref)
	if err != nil || !ok {
		return err
	}
	return s.audit(ctx, tx, actor, pending{"secret.delete", ref, diffOf(Owner{Table: row.OwnerTable, ID: row.OwnerID, Field: row.Field}, row.Kind, row.DekID)})
}

// applyLocked runs steps 3-5 of §4.1 under the owner key, after the retains' copies.
func (s *Store) applyLocked(ctx context.Context, tx *store.OrgTx, actor core.Actor, o OwnerRow, inputs map[string]Input,
	retain []Retain) (map[string]uuid.UUID, []Retained, error) {
	org := tx.OrgID()
	fields := make([]string, 0, len(inputs))
	for f := range inputs {
		fields = append(fields, f)
	}
	slices.Sort(fields) // byte order
	for _, f := range fields {
		key := slotKey(org, Owner{Table: o.Table, ID: o.ID, Field: f})
		s.hook("slot", key)
		if err := tx.LockSecretSlot(ctx, key); err != nil {
			return nil, nil, err
		}
	}
	kept, events, err := s.retainLocked(ctx, tx, o, retain)
	if err != nil {
		return nil, nil, err
	}
	refs := map[string]uuid.UUID{}
	for _, f := range fields {
		in := inputs[f]
		slot := Owner{Table: o.Table, ID: o.ID, Field: f}
		row, found, err := tx.SecretByOwner(ctx, o.Table, o.ID, f)
		if err != nil {
			return nil, nil, err
		}
		switch in.op {
		case OpKeep:
			if found {
				refs[f] = row.ID
			}
		case OpClear:
			if !found {
				continue
			}
			if _, err := tx.DeleteSecret(ctx, row.ID); err != nil {
				return nil, nil, err
			}
			events = append(events, pending{"secret.delete", row.ID, diffOf(slot, row.Kind, row.DekID)})
		case OpSet:
			ref, inserted, dekID, err := s.seal(ctx, tx, slot, in.value, !in.noLast4)
			clear(in.value)
			if err != nil {
				return nil, nil, err
			}
			refs[f] = ref
			action := "secret.replace"
			if inserted {
				action = "secret.set"
			}
			events = append(events, pending{action, ref, diffOf(slot, "inline", dekID)})
		}
	}
	if len(events) > 0 {
		s.hook("audit", 0)
	}
	for _, ev := range events {
		if err := s.audit(ctx, tx, actor, ev); err != nil {
			return nil, nil, err
		}
	}
	return refs, kept, nil
}

func diffOf(o Owner, kind string, dekID uuid.UUID) auditDiff {
	return auditDiff{OwnerTable: o.Table, OwnerID: o.ID, Field: o.Field, Kind: kind, DekID: dekID}
}

// seal encrypts value for slot under the active DEK and upserts it; it returns the row's ref,
// whether it was inserted, and the DEK id.
func (s *Store) seal(ctx context.Context, tx *store.OrgTx, slot Owner, value []byte, keepLast4 bool) (uuid.UUID, bool, uuid.UUID, error) {
	dekID, dek, err := s.activeDEK(ctx, tx)
	if err != nil {
		return uuid.Nil, false, uuid.Nil, err
	}
	defer clear(dek)
	nonce := make([]byte, nonceLen)
	if _, err := io.ReadFull(s.rand, nonce); err != nil {
		return uuid.Nil, false, uuid.Nil, fmt.Errorf("secrets: nonce: %w", err)
	}
	org := tx.OrgID()
	ct, err := seal(dek, nonce, value, aadBytes(org, slot))
	if err != nil {
		return uuid.Nil, false, uuid.Nil, fmt.Errorf("secrets: seal: %w", err)
	}
	id, err := core.NewID()
	if err != nil {
		return uuid.Nil, false, uuid.Nil, fmt.Errorf("secrets: new id: %w", err)
	}
	var l4 *string
	if keepLast4 {
		l4 = last4(value)
	}
	ref, inserted, err := tx.UpsertSecret(ctx, store.SecretRow{ID: id, Kind: "inline", OwnerTable: slot.Table, OwnerID: slot.ID,
		Field: slot.Field, Ciphertext: ct, Nonce: nonce, DekID: dekID, AAD: aadText(org, slot), Last4: l4,
		RotatedAt: s.now().UTC()})
	if err != nil {
		return uuid.Nil, false, uuid.Nil, err
	}
	return ref, inserted, dekID, nil
}

// activeDEK returns the organisation's active DEK (a copy the caller zeroes), making and wrapping
// a new one with the primary KEK when there is none or it is older than 90 days (§4.2). The
// partial unique index data_keys_active serialises concurrent creators: a loser's insert does
// nothing and it uses the winner's key.
func (s *Store) activeDEK(ctx context.Context, tx *store.OrgTx) (uuid.UUID, []byte, error) {
	org := uuid.UUID(tx.OrgID())
	row, found, err := tx.ActiveDataKey(ctx)
	if err != nil {
		return uuid.Nil, nil, err
	}
	if found && s.now().Sub(row.CreatedAt) <= dekMaxAge {
		dek, err := s.dek(ctx, tx, row)
		return row.ID, dek, err
	}
	dek := make([]byte, keyLen)
	if _, err := io.ReadFull(s.rand, dek); err != nil {
		return uuid.Nil, nil, fmt.Errorf("secrets: new DEK: %w", err)
	}
	id, err := core.NewID()
	if err != nil {
		clear(dek)
		return uuid.Nil, nil, fmt.Errorf("secrets: new DEK id: %w", err)
	}
	wrapped, kekRef, err := s.ring.wrapNew(org, id, dek)
	if err != nil {
		clear(dek)
		return uuid.Nil, nil, err
	}
	if found {
		if err := tx.RetireDataKey(ctx, row.ID); err != nil {
			clear(dek)
			return uuid.Nil, nil, err
		}
	}
	if _, err := tx.InsertDataKey(ctx, store.DataKeyRow{ID: id, Wrapped: wrapped, KekRef: kekRef, CreatedAt: s.now().UTC()}); err != nil {
		clear(dek)
		return uuid.Nil, nil, err
	}
	row, found, err = tx.ActiveDataKey(ctx)
	if err != nil || !found {
		clear(dek)
		if err == nil {
			err = errors.New("secrets: no active data key after insert")
		}
		return uuid.Nil, nil, err
	}
	if row.ID == id {
		s.deks.put(org, id, append([]byte(nil), dek...))
		s.logger.Info("data key created", "org", tx.OrgID().String(), "dek_id", id.String(), "kek", kekRef)
		return id, dek, nil
	}
	clear(dek) // a concurrent writer's key won
	dek, err = s.dek(ctx, tx, row)
	return row.ID, dek, err
}

// dek returns a copy of row's unwrapped DEK, from the cache or by unwrapping it.
func (s *Store) dek(_ context.Context, tx *store.OrgTx, row store.DataKeyRow) ([]byte, error) {
	org := uuid.UUID(tx.OrgID())
	if d, ok := s.deks.get(org, row.ID); ok {
		return d, nil
	}
	if s.ring == nil {
		return nil, ErrDisabled
	}
	d, err := s.ring.unwrap(row.KekRef, org, row.ID, row.Wrapped)
	if err != nil {
		return nil, err
	}
	s.deks.put(org, row.ID, append([]byte(nil), d...))
	return d, nil
}

func (s *Store) audit(ctx context.Context, tx *store.OrgTx, actor core.Actor, p pending) error {
	diff, err := json.Marshal(p.diff)
	if err != nil {
		return fmt.Errorf("secrets: audit diff: %w", err)
	}
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("secrets: audit id: %w", err)
	}
	if _, err := tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: s.now(), Actor: actor, Action: p.action,
		ResourceKind: "secret", ResourceID: p.ref.String(), Diff: diff}); err != nil {
		return err
	}
	s.logger.Debug("secret written", "action", p.action, "org", tx.OrgID().String(), "secret_id", p.ref.String(),
		"owner_table", p.diff.OwnerTable, "field", p.diff.Field)
	return nil
}

// CreateIfAbsent seals value into the slot o as a system-owned secret only when the slot is empty
// (#576: an organisation's key, provisioned on first use by any replica): the insert is ON CONFLICT
// DO NOTHING, so concurrent first uses keep one value, and secret.create is audited only by the
// writer whose insert won. It returns the slot's ref, the winner's when another insert came first,
// and whether this call inserted. The row keeps no last4. value is zeroed.
func (s *Store) CreateIfAbsent(ctx context.Context, tx *store.OrgTx, actor core.Actor, o Owner, value []byte) (uuid.UUID, bool, error) {
	defer clear(value)
	if err := checkOwner(o); err != nil {
		return uuid.Nil, false, err
	}
	if s.ring == nil {
		return uuid.Nil, false, ErrDisabled
	}
	if len(value) == 0 || len(value) > maxValue {
		return uuid.Nil, false, &InputError{Key: "secret.invalid_form"}
	}
	if tx.AuditLocked() {
		return uuid.Nil, false, ErrLockOrder
	}
	dekID, dek, err := s.activeDEK(ctx, tx)
	if err != nil {
		return uuid.Nil, false, err
	}
	defer clear(dek)
	nonce := make([]byte, nonceLen)
	if _, err := io.ReadFull(s.rand, nonce); err != nil {
		return uuid.Nil, false, fmt.Errorf("secrets: nonce: %w", err)
	}
	org := tx.OrgID()
	ct, err := seal(dek, nonce, value, aadBytes(org, o))
	if err != nil {
		return uuid.Nil, false, fmt.Errorf("secrets: seal: %w", err)
	}
	id, err := core.NewID()
	if err != nil {
		return uuid.Nil, false, fmt.Errorf("secrets: new id: %w", err)
	}
	ref, inserted, err := tx.InsertSecretIfAbsent(ctx, store.SecretRow{ID: id, Kind: "inline", OwnerTable: o.Table, OwnerID: o.ID,
		Field: o.Field, Ciphertext: ct, Nonce: nonce, DekID: dekID, AAD: aadText(org, o), RotatedAt: s.now().UTC()})
	if err != nil {
		return uuid.Nil, false, err
	}
	if !inserted {
		row, found, err := tx.SecretByOwner(ctx, o.Table, o.ID, o.Field)
		if err != nil {
			return uuid.Nil, false, err
		}
		if !found {
			return uuid.Nil, false, ErrNotFound
		}
		return row.ID, false, nil
	}
	s.hook("audit", 0)
	if err := s.audit(ctx, tx, actor, pending{"secret.create", ref, diffOf(o, "inline", dekID)}); err != nil {
		return uuid.Nil, false, err
	}
	return ref, true, nil
}

// Statuses returns the status of every secret of one owner row, by field (T18-020).
func (s *Store) Statuses(ctx context.Context, tx *store.OrgTx, table string, ownerID uuid.UUID) (map[string]Status, error) {
	if err := checkTable(table, ownerID); err != nil {
		return nil, err
	}
	rows, err := tx.SecretsByOwner(ctx, table, ownerID)
	if err != nil {
		return nil, err
	}
	out := make(map[string]Status, len(rows))
	for _, r := range rows {
		at := r.RotatedAt.UTC()
		out[r.Field] = Status{Set: true, Last4: r.Last4, RotatedAt: &at}
	}
	return out, nil
}

// DeleteOwner clears every stored field of an owner row, as ApplyAll with Clear on each, under the
// same precondition and lock order. It returns the number of secrets deleted.
func (s *Store) DeleteOwner(ctx context.Context, tx *store.OrgTx, actor core.Actor, o OwnerRow) (int, error) {
	n, _, err := s.DeleteOwnerRetaining(ctx, tx, actor, o, nil)
	return n, err
}

// DeleteOwnerRetaining is DeleteOwner that first copies each retain's value (#754), as
// ApplyAllRetaining does.
func (s *Store) DeleteOwnerRetaining(ctx context.Context, tx *store.OrgTx, actor core.Actor, o OwnerRow, retain []Retain) (int, []Retained, error) {
	if err := checkTable(o.Table, o.ID); err != nil {
		return 0, nil, err
	}
	if err := s.checkRetain(o, retain); err != nil {
		return 0, nil, err
	}
	if len(retain) > 0 && s.ring == nil {
		return 0, nil, ErrDisabled
	}
	if tx.AuditLocked() {
		return 0, nil, ErrLockOrder
	}
	key := ownerKey(tx.OrgID(), o)
	s.hook("owner", key)
	if err := tx.LockSecretSlot(ctx, key); err != nil {
		return 0, nil, err
	}
	rows, err := tx.SecretsByOwner(ctx, o.Table, o.ID)
	if err != nil {
		return 0, nil, err
	}
	inputs := make(map[string]Input, len(rows))
	for _, r := range rows {
		inputs[r.Field] = Input{op: OpClear}
	}
	_, kept, err := s.applyLocked(ctx, tx, actor, o, inputs, retain)
	if err != nil {
		return 0, nil, err
	}
	return len(rows), kept, nil
}

// GetForUse is the only decrypting path (T16-022). o is the owner the caller read from its own
// row; the value is decrypted with the AAD recomputed from it, so a row moved or copied to another
// owner, field or organisation does not open (§4.3).
func (s *Store) GetForUse(ctx context.Context, tx *store.OrgTx, ref uuid.UUID, o Owner) (Plain, error) {
	if err := checkOwner(o); err != nil {
		return Plain{}, err
	}
	org := tx.OrgID()
	fail := func(err error) (Plain, error) {
		s.logger.Warn("secret not usable", "org", org.String(), "secret_id", ref.String(), "owner_table", o.Table,
			"field", o.Field, "err", err.Error())
		return Plain{}, err
	}
	row, found, err := tx.SecretByID(ctx, ref)
	if err != nil {
		return Plain{}, err
	}
	if !found {
		return fail(ErrNotFound)
	}
	if row.OwnerTable != o.Table || row.OwnerID != o.ID || row.Field != o.Field || row.AAD != aadText(org, o) || row.Kind != "inline" {
		return fail(ErrBinding)
	}
	dek, ok := s.deks.get(uuid.UUID(org), row.DekID)
	if !ok {
		if s.ring == nil {
			return fail(ErrDisabled)
		}
		dk, found, err := tx.DataKey(ctx, row.DekID, false)
		if err != nil {
			return Plain{}, err
		}
		if !found {
			return fail(ErrBinding)
		}
		if dek, err = s.dek(ctx, tx, dk); err != nil {
			return fail(err)
		}
	}
	defer clear(dek)
	v, err := open(dek, row.Nonce, row.Ciphertext, aadBytes(org, o))
	if err != nil {
		return fail(ErrBinding)
	}
	return newPlain(v), nil
}
