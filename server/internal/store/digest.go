package store

import (
	"context"
	"errors"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

// errStub marks the #633 statements not yet written.
var errStub = errors.New("store: not implemented")

// Digest is a notify_digests row (#633).
type Digest struct {
	ID, JobID, ContactPointID              uuid.UUID
	IntegrationUID, IntegrationKind, Cause string
	State, Host                            string // Host "" = unknown
	IntegrationIdx                         int16
	OpenedAt, DueAt                        time.Time
	Members                                int64
	Sealed                                 bool
}

// DigestMember is a notify_digest_members row.
type DigestMember struct {
	Seq         int64
	IdemKey     []byte
	Payload     []byte
	CoalescedAt time.Time
}

// Activation is the deployment's rate-limit activation (delivery_activation and the backlog).
type Activation struct {
	State                          string
	Since                          time.Time
	NonCapable                     int64
	OpenDigests, PendingDigestJobs int64
}

func (t *OrgTx) LimitsActive(ctx context.Context) (bool, error) { return false, errStub }

func (d *Db) Activation(ctx context.Context) (Activation, error) { return Activation{}, errStub }

func (d *Db) Activate(ctx context.Context) (bool, error) { return false, errStub }

func (t *OrgTx) RateBuckets(ctx context.Context, keys []string) (map[string][]time.Time, error) {
	return nil, errStub
}

func (t *OrgTx) PutRateBucket(ctx context.Context, key string, sentAt []time.Time, now time.Time, fence int64) error {
	return errStub
}

func (t *OrgTx) ClockNow(ctx context.Context) (time.Time, error) { return time.Time{}, errStub }

func (t *OrgTx) IntegrationHost(ctx context.Context, cp uuid.UUID, uid string) (string, bool, error) {
	return "", false, errStub
}

func (t *OrgTx) PutIntegrationHost(ctx context.Context, cp uuid.UUID, uid, host string, cpVersion int64) error {
	return errStub
}

func (t *OrgTx) DeleteIntegrationHosts(ctx context.Context, cp uuid.UUID, keep []string) error {
	return errStub
}

func (t *OrgTx) PendingDigests(ctx context.Context, cp uuid.UUID, uid, host string) ([]Digest, *time.Time, error) {
	return nil, nil, errStub
}

func (t *OrgTx) OpenDigest(ctx context.Context, cp uuid.UUID, uid, cause string) (Digest, bool, error) {
	return Digest{}, false, errStub
}

func (t *OrgTx) CreateDigest(ctx context.Context, d Digest, fence int64) error { return errStub }

func (t *OrgTx) AddDigestMember(ctx context.Context, digest uuid.UUID, idemKey, payload []byte, at time.Time) (int64, error) {
	return 0, errStub
}

func (t *OrgTx) DueDigests(ctx context.Context, now time.Time, limit int, inactive bool, hosts []string) ([]uuid.UUID, error) {
	return nil, errStub
}

func (t *OrgTx) LockDigest(ctx context.Context, id uuid.UUID) (Digest, bool, error) {
	return Digest{}, false, errStub
}

func (t *OrgTx) DigestMembers(ctx context.Context, id uuid.UUID) ([]DigestMember, error) {
	return nil, errStub
}

func (t *OrgTx) MoveDigest(ctx context.Context, id uuid.UUID, due time.Time, fence int64) error {
	return errStub
}

func (t *OrgTx) MarkDigestSending(ctx context.Context, id uuid.UUID, fence int64) error {
	return errStub
}

func (t *OrgTx) DeleteDigest(ctx context.Context, id uuid.UUID) error { return errStub }

func (t *OrgTx) DeleteDigestByJob(ctx context.Context, job uuid.UUID) error { return errStub }

func (t *OrgTx) PruneDigests(ctx context.Context, now time.Time) (int64, int64, error) {
	return 0, 0, errStub
}

// bucketHook is the itests' hook between RateBuckets' insert and its locking read.
var bucketHook atomic.Pointer[func()]
