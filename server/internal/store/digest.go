package store

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The rate limits' and digests' statements (#633, T16-015, T11 §4.6). The activation row and the
// backlog are deployment-wide (Db); every other method runs in an organisation-bound transaction
// (RLS) and names org_id explicitly.

// ClaimLeaseMax is the longest claim a worker holds (3 × the 30-second maximum timeout + 10 s,
// ADR-0074): the limits activate only once the last non-capable heartbeat is older than
// MemberLiveness plus this, so every claim an older worker held has expired or finished.
const ClaimLeaseMax = 100 * time.Second

// Digest is a notify_digests row (#633). Host "" is unknown.
type Digest struct {
	ID, JobID, ContactPointID              uuid.UUID
	IntegrationUID, IntegrationKind, Cause string
	State, Host                            string
	IntegrationIdx                         int16
	OpenedAt, DueAt                        time.Time
	Members                                int64
	Sealed                                 bool
}

// DigestMember is a notify_digest_members row: its seq, delivery key and payload.
type DigestMember struct {
	Seq         int64
	IdemKey     []byte
	Payload     []byte
	CoalescedAt time.Time
	// Lineage is an owner-of-origin member's lineage (#703), nil otherwise.
	Lineage *uuid.UUID
}

// Activation is the deployment's rate-limit activation (§4.1): the delivery_activation row's state
// (pending, active or deactivated) and since, the live members without the capability, and the
// deployment-wide open digests and unfinished digest jobs.
type Activation struct {
	State                          string
	Since                          time.Time
	NonCapable                     int64
	OpenDigests, PendingDigestJobs int64
}

// digestRow is the columns every digest read returns.
type digestRow struct {
	ID              pgtype.UUID
	JobID           pgtype.UUID
	ContactPointID  pgtype.UUID
	IntegrationUid  string
	IntegrationIdx  int16
	IntegrationKind string
	Cause           string
	State           string
	Host            string
	OpenedAt        pgtype.Timestamptz
	DueAt           pgtype.Timestamptz
	Members         int64
	Sealed          bool
}

func (r digestRow) digest() Digest {
	return Digest{ID: uuid.UUID(r.ID.Bytes), JobID: uuid.UUID(r.JobID.Bytes), ContactPointID: uuid.UUID(r.ContactPointID.Bytes),
		IntegrationUID: r.IntegrationUid, IntegrationKind: r.IntegrationKind, Cause: r.Cause, State: r.State, Host: r.Host,
		IntegrationIdx: r.IntegrationIdx, OpenedAt: pgTime(r.OpenedAt), DueAt: pgTime(r.DueAt), Members: r.Members, Sealed: r.Sealed}
}

// LimitsActive reports whether the rate limits are active, reading the activation row FOR SHARE
// until COMMIT: a non-capable heartbeat's deactivation waits for this transaction.
func (t *OrgTx) LimitsActive(ctx context.Context) (bool, error) {
	ok, err := t.q.LimitsActive(ctx)
	if err != nil {
		return false, fmt.Errorf("store: limits active: %w", err)
	}
	return ok, nil
}

// bucketHook is the itests' hook between RateBuckets' insert and its locking read.
var bucketHook atomic.Pointer[func()]

// RateBuckets locks the logs of keys and returns their spent tokens: the missing rows are inserted
// (empty) in key order, then every row is read FOR UPDATE in key order. A row pruned between the
// two steps is inserted and read again once.
func (t *OrgTx) RateBuckets(ctx context.Context, keys []string) (map[string][]time.Time, error) {
	keys = slices.Compact(slices.Sorted(slices.Values(keys)))
	for try := 0; ; try++ {
		if err := t.q.EnsureRateBuckets(ctx, dbgen.EnsureRateBucketsParams{OrgID: pgUUID(t.org), Keys: keys}); err != nil {
			return nil, fmt.Errorf("store: ensure rate buckets: %w", err)
		}
		if h := bucketHook.Load(); h != nil && *h != nil {
			(*h)()
		}
		rows, err := t.q.LockRateBuckets(ctx, dbgen.LockRateBucketsParams{OrgID: pgUUID(t.org), Keys: keys})
		if err != nil {
			return nil, fmt.Errorf("store: lock rate buckets: %w", err)
		}
		out := make(map[string][]time.Time, len(rows))
		for _, r := range rows {
			ts := make([]time.Time, 0, len(r.SentAt))
			for _, s := range r.SentAt {
				ts = append(ts, pgTime(s))
			}
			out[r.Bucket] = ts
		}
		switch {
		case len(out) == len(keys):
			return out, nil
		case try > 0:
			return nil, errors.New("store: a rate bucket was pruned twice while being locked")
		}
	}
}

// PutRateBucket writes a locked log's tokens.
func (t *OrgTx) PutRateBucket(ctx context.Context, key string, sentAt []time.Time, now time.Time, fence int64) error {
	ts := make([]pgtype.Timestamptz, 0, len(sentAt))
	for _, s := range sentAt {
		ts = append(ts, pgtype.Timestamptz{Time: s, Valid: true})
	}
	if err := t.q.PutRateBucket(ctx, dbgen.PutRateBucketParams{SentAt: ts, Now: ts0(now), Fencing: fence, OrgID: pgUUID(t.org), Bucket: key}); err != nil {
		return fmt.Errorf("store: put rate bucket: %w", err)
	}
	return nil
}

func ts0(t time.Time) pgtype.Timestamptz { return pgtype.Timestamptz{Time: t, Valid: true} }

// ClockNow is Postgres's clock_timestamp(): the send log's clock.
func (t *OrgTx) ClockNow(ctx context.Context) (time.Time, error) {
	v, err := t.q.ClockNow(ctx)
	if err != nil {
		return time.Time{}, fmt.Errorf("store: clock: %w", err)
	}
	return pgTime(v), nil
}

// IntegrationHost is the integration's recorded destination host; ok is false when there is no
// row of the contact point's current version.
func (t *OrgTx) IntegrationHost(ctx context.Context, cp uuid.UUID, uid string) (string, bool, error) {
	h, err := t.q.IntegrationHost(ctx, dbgen.IntegrationHostParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), IntegrationUid: uid})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("store: integration host: %w", err)
	}
	return h, true, nil
}

// PutIntegrationHost records the integration's host for the contact point's version cpVersion (an
// older version never replaces a newer row).
func (t *OrgTx) PutIntegrationHost(ctx context.Context, cp uuid.UUID, uid, host string, cpVersion int64) error {
	if err := t.q.PutIntegrationHost(ctx, dbgen.PutIntegrationHostParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), IntegrationUid: uid,
		Host: host, CpVersion: cpVersion}); err != nil {
		return fmt.Errorf("store: put integration host: %w", err)
	}
	return nil
}

// RestampIntegrationHosts moves the rows of uids from the contact point's version old to version
// (a save that kept their destinations).
func (t *OrgTx) RestampIntegrationHosts(ctx context.Context, cp uuid.UUID, uids []string, old, version int64) error {
	if len(uids) == 0 {
		return nil
	}
	if err := t.q.RestampIntegrationHosts(ctx, dbgen.RestampIntegrationHostsParams{CpVersion: version, OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp),
		Uids: uids, OldVersion: old}); err != nil {
		return fmt.Errorf("store: restamp integration hosts: %w", err)
	}
	return nil
}

// DeleteIntegrationHosts deletes the contact point's host rows of integrations not in keep.
func (t *OrgTx) DeleteIntegrationHosts(ctx context.Context, cp uuid.UUID, keep []string) error {
	if keep == nil {
		keep = []string{}
	}
	if err := t.q.DeleteIntegrationHosts(ctx, dbgen.DeleteIntegrationHostsParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), Keep: keep}); err != nil {
		return fmt.Errorf("store: delete integration hosts: %w", err)
	}
	return nil
}

// PendingDigests are the rate_limit digests, with afterMute the after_mute ones too, pending for the integration (cp, uid), or with host
// when host is not "": open, or sending while their job has no body. The rows are locked. own are
// the integration's; maxDue is the latest due time of all (nil: none).
func (t *OrgTx) PendingDigests(ctx context.Context, cp uuid.UUID, uid, host string, afterMute bool) ([]Digest, *time.Time, error) {
	rows, err := t.q.PendingDigests(ctx, dbgen.PendingDigestsParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), IntegrationUid: uid, Host: host, AfterMute: afterMute})
	if err != nil {
		return nil, nil, fmt.Errorf("store: pending digests: %w", err)
	}
	var own []Digest
	var maxDue *time.Time
	for _, r := range rows {
		d := digestRow(r).digest()
		if d.ContactPointID == cp && d.IntegrationUID == uid {
			own = append(own, d)
		}
		if maxDue == nil || d.DueAt.After(*maxDue) {
			due := d.DueAt
			maxDue = &due
		}
	}
	return own, maxDue, nil
}

// GroupWaits reports what waits of the messages of groupKey at the integration (cp, uid), whose lane is lane: ordinary, whether one does that isn't after a mute, in the lane or a
// digest; inLane, whether the lane has an unfinished one that is after a mute or has the last_error token.
func (t *OrgTx) GroupWaits(ctx context.Context, cp uuid.UUID, uid string, lane []byte, groupKey, token string) (ordinary, inLane bool, err error) {
	r, err := t.q.GroupWaits(ctx, dbgen.GroupWaitsParams{OrgID: pgUUID(t.org), OrderKey: lane, ContactPointID: pgUUID(cp), IntegrationUid: uid, GroupKey: groupKey, Token: token})
	if err != nil {
		return false, false, fmt.Errorf("store: a group's messages that wait: %w", err)
	}
	return r.Ordinary, r.InLane, nil
}

// TakeAfterMute takes the group's members out of the integration's open after_mute digests and returns them in their order. A digest that has none left is deleted.
func (t *OrgTx) TakeAfterMute(ctx context.Context, cp uuid.UUID, uid, groupKey string) ([]DigestMember, error) {
	org := pgUUID(t.org)
	ids, err := t.q.LockAfterMuteDigests(ctx, dbgen.LockAfterMuteDigestsParams{OrgID: org, ContactPointID: pgUUID(cp), IntegrationUid: uid})
	if err != nil {
		return nil, fmt.Errorf("store: lock the digests after a mute: %w", err)
	}
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := t.q.TakeAfterMute(ctx, dbgen.TakeAfterMuteParams{OrgID: org, Digests: ids, GroupKey: groupKey})
	if err != nil {
		return nil, fmt.Errorf("store: take a group out of the digests after a mute: %w", err)
	}
	if len(rows) == 0 {
		return nil, nil
	}
	out := make([]DigestMember, 0, len(rows))
	for _, r := range rows {
		out = append(out, DigestMember{Seq: r.Seq, IdemKey: r.IdemKey, Payload: []byte(r.Payload), CoalescedAt: r.CoalescedAt.Time, Lineage: uuidPtr(r.LineageID)})
	}
	if err := t.q.DropEmptyDigests(ctx, dbgen.DropEmptyDigestsParams{OrgID: org, Digests: ids}); err != nil {
		return nil, fmt.Errorf("store: drop the empty digests: %w", err)
	}
	return out, nil
}

// OpenDigest locks the integration's unsealed digest of cause; ok is false when there is none.
func (t *OrgTx) OpenDigest(ctx context.Context, cp uuid.UUID, uid, cause string) (Digest, bool, error) {
	r, err := t.q.OpenDigest(ctx, dbgen.OpenDigestParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), IntegrationUid: uid, Cause: cause})
	if errors.Is(err, pgx.ErrNoRows) {
		return Digest{}, false, nil
	}
	if err != nil {
		return Digest{}, false, fmt.Errorf("store: open digest: %w", err)
	}
	return digestRow(r).digest(), true, nil
}

// SealedDigestsDue is the latest due time of the integration's sealed digests of cause (nil: none).
func (t *OrgTx) SealedDigestsDue(ctx context.Context, cp uuid.UUID, uid, cause string) (*time.Time, error) {
	v, err := t.q.SealedDigestsDue(ctx, dbgen.SealedDigestsDueParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), IntegrationUid: uid, Cause: cause})
	if err != nil {
		return nil, fmt.Errorf("store: sealed digests due: %w", err)
	}
	if !v.Valid {
		return nil, nil
	}
	due := pgTime(v)
	return &due, nil
}

// CreateDigest inserts an open digest with no members (ON CONFLICT (org_id, id) DO NOTHING: a
// replayed remainder is created once).
func (t *OrgTx) CreateDigest(ctx context.Context, d Digest, fence int64) error {
	if _, err := t.q.CreateDigest(ctx, dbgen.CreateDigestParams{OrgID: pgUUID(t.org), ID: pgUUID(d.ID), JobID: pgUUID(d.JobID),
		ContactPointID: pgUUID(d.ContactPointID), IntegrationUid: d.IntegrationUID, IntegrationIdx: d.IntegrationIdx, IntegrationKind: d.IntegrationKind,
		Host: optText(d.Host), Cause: d.Cause, OpenedAt: ts0(d.OpenedAt), DueAt: ts0(d.DueAt), Sealed: d.Sealed, Fencing: fence}); err != nil {
		return fmt.Errorf("store: create digest: %w", err)
	}
	return nil
}

// AddDigestMember appends a member to the locked digest (seq = members + 1, sealed at 100) and
// returns its seq; 0 when the key is already a member of a digest (nothing is written).
func (t *OrgTx) AddDigestMember(ctx context.Context, digest uuid.UUID, idemKey, payload []byte, at time.Time) (int64, error) {
	return t.AddDigestMemberOf(ctx, digest, idemKey, payload, at, nil)
}

// AddDigestMemberOf is AddDigestMember of a member of lineage, an owner-of-origin group's (#703);
// nil is none.
func (t *OrgTx) AddDigestMemberOf(ctx context.Context, digest uuid.UUID, idemKey, payload []byte, at time.Time, lineage *uuid.UUID) (int64, error) {
	seq, err := t.q.AddDigestMember(ctx, dbgen.AddDigestMemberParams{IdemKey: idemKey, Payload: payload, At: ts0(at), OrgID: pgUUID(t.org),
		DigestID: pgUUID(digest), LineageID: optUUID(lineage)})
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("store: add digest member: %w", err)
	}
	if err := t.q.BumpDigestMembers(ctx, dbgen.BumpDigestMembersParams{Members: seq, OrgID: pgUUID(t.org), ID: pgUUID(digest)}); err != nil {
		return 0, fmt.Errorf("store: digest members: %w", err)
	}
	return seq, nil
}

// DueDigests are at most limit open digests to flush at now (by due time, opening time and id):
// the due ones, every open one when inactive, and those whose limits are gone (hosts are the
// configured host limits' keys).
func (t *OrgTx) DueDigests(ctx context.Context, now time.Time, limit int, inactive bool, hosts []string) ([]uuid.UUID, error) {
	if hosts == nil {
		hosts = []string{}
	}
	ids, err := t.q.DueDigests(ctx, dbgen.DueDigestsParams{OrgID: pgUUID(t.org), Now: ts0(now), Inactive: inactive, Hosts: hosts,
		N: int32(min(max(limit, 1), 1000))}) // #nosec G115 -- bounded above
	if err != nil {
		return nil, fmt.Errorf("store: due digests: %w", err)
	}
	out := make([]uuid.UUID, 0, len(ids))
	for _, id := range ids {
		out = append(out, uuid.UUID(id.Bytes))
	}
	return out, nil
}

// LockDigest locks a digest; ok is false when it is gone.
func (t *OrgTx) LockDigest(ctx context.Context, id uuid.UUID) (Digest, bool, error) {
	r, err := t.q.LockDigest(ctx, dbgen.LockDigestParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if errors.Is(err, pgx.ErrNoRows) {
		return Digest{}, false, nil
	}
	if err != nil {
		return Digest{}, false, fmt.Errorf("store: lock digest: %w", err)
	}
	return digestRow(r).digest(), true, nil
}

// DigestMembers are the digest's members by seq.
func (t *OrgTx) DigestMembers(ctx context.Context, id uuid.UUID) ([]DigestMember, error) {
	rows, err := t.q.DigestMembers(ctx, dbgen.DigestMembersParams{OrgID: pgUUID(t.org), DigestID: pgUUID(id)})
	if err != nil {
		return nil, fmt.Errorf("store: digest members: %w", err)
	}
	out := make([]DigestMember, 0, len(rows))
	for _, r := range rows {
		out = append(out, DigestMember{Seq: r.Seq, IdemKey: r.IdemKey, Payload: []byte(r.Payload), CoalescedAt: pgTime(r.CoalescedAt),
			Lineage: uuidPtr(r.LineageID)})
	}
	return out, nil
}

// MoveDigest sets the digest's due time.
func (t *OrgTx) MoveDigest(ctx context.Context, id uuid.UUID, due time.Time, fence int64) error {
	if err := t.q.MoveDigest(ctx, dbgen.MoveDigestParams{DueAt: ts0(due), Fencing: fence, OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: move digest: %w", err)
	}
	return nil
}

// MarkDigestSending marks the digest sending (and sealed): its job is enqueued; its members stay.
func (t *OrgTx) MarkDigestSending(ctx context.Context, id uuid.UUID, fence int64) error {
	if err := t.q.MarkDigestSending(ctx, dbgen.MarkDigestSendingParams{Fencing: fence, OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: digest sending: %w", err)
	}
	return nil
}

// DeleteDigest deletes a digest and its members.
func (t *OrgTx) DeleteDigest(ctx context.Context, id uuid.UUID) error {
	if err := t.q.DeleteDigest(ctx, dbgen.DeleteDigestParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: delete digest: %w", err)
	}
	return nil
}

// DeleteDigestByJob deletes the sending digest of the job and its members (the job's freeze).
func (t *OrgTx) DeleteDigestByJob(ctx context.Context, job uuid.UUID) error {
	if err := t.q.DeleteDigestByJob(ctx, dbgen.DeleteDigestByJobParams{OrgID: pgUUID(t.org), JobID: pgUUID(job)}); err != nil {
		return fmt.Errorf("store: delete job digest: %w", err)
	}
	return nil
}

// bucketKeep is how long an unwritten log is kept.
const bucketKeep = 24 * time.Hour

// PruneDigests deletes the logs not written for 24 hours before now and the sending digests that
// are no longer pending (their job done, gone or frozen); it returns both counts. An open digest
// is never pruned.
func (t *OrgTx) PruneDigests(ctx context.Context, now time.Time) (buckets, stale int64, err error) {
	if buckets, err = t.q.PruneRateBuckets(ctx, dbgen.PruneRateBucketsParams{OrgID: pgUUID(t.org), Before: ts0(now.Add(-bucketKeep))}); err != nil {
		return 0, 0, fmt.Errorf("store: prune rate buckets: %w", err)
	}
	if stale, err = t.q.PruneSendingDigests(ctx, pgUUID(t.org)); err != nil {
		return 0, 0, fmt.Errorf("store: prune digests: %w", err)
	}
	return buckets, stale, nil
}

// Activation reads the activation in the transaction (the watchdog's snapshot).
func (t *OrgTx) Activation(ctx context.Context) (Activation, error) {
	r, err := t.q.ActivationState(ctx, core.MemberLiveness.Milliseconds())
	if err != nil {
		return Activation{}, fmt.Errorf("store: activation: %w", err)
	}
	return Activation{State: r.State, Since: pgTime(r.Since), NonCapable: r.NonCapable, OpenDigests: r.OpenDigests,
		PendingDigestJobs: r.PendingDigestJobs}, nil
}

// LimitsState is the rate-limit activation state as the API names it (pending_upgrade, active,
// deactivated), read without a lock: a contact point's read view.
func (t *OrgTx) LimitsState(ctx context.Context) (string, error) {
	s, err := t.q.LimitsState(ctx)
	if err != nil {
		return "", fmt.Errorf("store: limits state: %w", err)
	}
	return APILimitsState(s), nil
}

// ToldNewer are the alerts of a digest job, by index of the member and of its alert, that newer messages, delivered or waiting, make old (#806).
func (t *OrgTx) ToldNewer(ctx context.Context, job uuid.UUID) (map[[2]int]bool, error) {
	rows, err := t.q.ToldNewer(ctx, dbgen.ToldNewerParams{OrgID: pgUUID(t.org), ID: pgUUID(job)})
	if err != nil {
		return nil, fmt.Errorf("store: told newer: %w", err)
	}
	out := make(map[[2]int]bool, len(rows))
	for _, r := range rows {
		out[[2]int{int(r.Member), int(r.Alert)}] = true
	}
	return out, nil
}
