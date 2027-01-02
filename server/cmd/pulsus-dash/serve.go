package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/backlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/dispatch"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/overlays"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/preview"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/provision"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silenceapi"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/watchdog"
	"github.com/digitalis-io/pulsus-dash/server/internal/annotations"
	"github.com/digitalis-io/pulsus-dash/server/internal/auditlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/static"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/incidentio"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/jira"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/oauth2cc"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/pagerduty"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/push"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/slack"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/teams"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/rca"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/retention"
	"github.com/digitalis-io/pulsus-dash/server/internal/savedqueries"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/telemetry"
)

// startupPingTimeout bounds the first contact with Postgres.
const startupPingTimeout = 5 * time.Second

// cmdServe runs the server (§4.1). PulsusDB is contacted only by the data routes, never at
// start-up or by readiness (T06-026).
func cmdServe(ctx context.Context, e runEnv, args []string) int {
	fs := newFlags(e, "serve")
	path := fs.String("config", "", "configuration file")
	roleFlag := fs.String("role", "", "comma-separated roles (overrides server.roles)")
	apiOnly := fs.Bool("api-only", false, "development only: serve the API and no client assets")
	if !parseFlags(e, fs, args) {
		return exitUsage
	}

	// 1. Configuration.
	cfg, src, err := loadConfig(e, *path)
	if err != nil {
		return fail(e, exitUsage, err.Error())
	}
	if err := cfg.Require(config.CommandServe); err != nil {
		return fail(e, exitUsage, err.Error())
	}
	// Delivery needs a KEK (#617, T16-040); alerting.delivery.enabled: false runs without one.
	if err := cfg.CheckDeliveryKEK(); err != nil {
		return fail(e, exitUsage, err.Error())
	}
	// 2. Roles (T06-003).
	roles := cfg.Server.Roles
	if *roleFlag != "" {
		roles = nil
		for _, r := range strings.Split(*roleFlag, ",") {
			if r = strings.TrimSpace(r); r != "" {
				roles = append(roles, r)
			}
		}
	}
	if err := config.ValidateRoles(roles); err != nil {
		return fail(e, exitUsage, err.Error())
	}
	// 3. Logger and the app role's URL.
	logger, err := telemetry.NewLogger(cfg.Log.Level, cfg.Log.Format, e.Stderr)
	if err != nil {
		return fail(e, exitUsage, err.Error())
	}
	// Core dumps would hold unwrapped keys and secret values (T18-030).
	disableCoreDumps(logger)
	appURL, err := cfg.ResolveRef("postgres.app_url_ref", cfg.Postgres.AppURLRef, src)
	if err != nil {
		return fail(e, exitUsage, err.Error())
	}
	if cfg.Postgres.AppURLRef.IsInline() {
		logger.Warn("inline secret used", "key", "postgres.app_url_ref")
	}
	// The lease connections' URL (alerting.lease.dsn_ref, ADR-0073 §1): "" = the app URL.
	leaseURL := ""
	if ref := cfg.Alerting.Lease.DSNRef; ref != "" {
		if leaseURL, err = cfg.ResolveRef("alerting.lease.dsn_ref", ref, src); err != nil {
			return fail(e, exitUsage, err.Error())
		}
		if ref.IsInline() {
			logger.Warn("inline secret used", "key", "alerting.lease.dsn_ref")
		}
	}
	// The deployment heartbeat's receiver (#645 §3.8): resolved now, so a missing variable or
	// file refuses to start; only the alerting leader acts on it.
	var hbSpec *contacts.HeartbeatSpec
	if ref := cfg.Alerting.Heartbeat.ReceiverURLRef; ref != "" {
		hbSpec = &contacts.HeartbeatSpec{}
		if hbSpec.URL, err = cfg.ResolveRef("alerting.heartbeat.receiver_url_ref", ref, src); err != nil {
			return fail(e, exitUsage, err.Error())
		}
		if tok := cfg.Alerting.Heartbeat.ReceiverTokenRef; tok != "" {
			if hbSpec.Token, err = cfg.ResolveRef("alerting.heartbeat.receiver_token_ref", tok, src); err != nil {
				return fail(e, exitUsage, err.Error())
			}
		}
		for _, r := range []struct {
			key string
			ref config.SecretRef
		}{{"alerting.heartbeat.receiver_url_ref", ref}, {"alerting.heartbeat.receiver_token_ref", cfg.Alerting.Heartbeat.ReceiverTokenRef}} {
			if r.ref.IsInline() {
				logger.Warn("inline secret used", "key", r.key)
			}
		}
	}
	// The credentials of the server's own telemetry (T19-020), refused now if they can't be read.
	selfCredentials, err := cfg.SelfCredentials(src)
	if err != nil {
		return fail(e, exitUsage, err.Error())
	}
	if cfg.SelfTelemetry.Profiles.Enabled && cfg.SelfTelemetry.CredentialsRef.IsInline() {
		logger.Warn("inline secret used", "key", "selftelemetry.credentials_ref")
	}
	// Those of the audit log's copy (ENT-019), likewise.
	copyCredentials, err := cfg.AuditCopyCredentials(src)
	if err != nil {
		return fail(e, exitUsage, err.Error())
	}
	if cfg.AuditCopy.Enabled && cfg.AuditCopy.CredentialsRef.IsInline() {
		logger.Warn("inline secret used", "key", "audit_copy.credentials_ref")
	}
	// Everything below that runs in this context, or in one made from it, is the server's own work and for no person: the
	// loops see every board (#60 part E). A request has a context of its own, and is for whoever signed in.
	ctx = store.WithSystem(ctx)
	// 3b. The client assets, verified before Postgres is contacted or a listener opens (ADR-0016).
	set, code, msg := loadAssets(e, logger, *apiOnly)
	if code != exitOK {
		return fail(e, code, msg)
	}

	// 4-7. Postgres: reachable, subject to RLS, schema in the window, seeded.
	db, err := store.Open(ctx, appURL, cfg.Postgres.PoolMax)
	if errors.Is(err, store.ErrInvalidConnString) {
		// Value-free: neither the URL nor the parser's message is printed.
		return fail(e, exitUsage, "config: postgres.app_url_ref: invalid connection string")
	}
	if err != nil {
		return fail(e, exitRuntime, err.Error())
	}
	defer db.Close()
	if leaseURL != "" {
		if err := db.UseLeaseURL(ctx, leaseURL); errors.Is(err, store.ErrInvalidConnString) {
			return fail(e, exitUsage, "config: alerting.lease.dsn_ref: invalid connection string")
		} else if err != nil {
			return fail(e, exitRuntime, err.Error())
		}
	}
	install, code, msg := checkDatabase(ctx, db)
	if code != exitOK {
		return fail(e, code, msg)
	}
	// Without its index the check before each send reads every kept message: slow, and on a large table no message goes out. The server can still do all the rest.
	if ok, err := db.DigestIndexReady(ctx); err != nil {
		logger.Warn("alerting_delivery_index_unknown", "error", err.Error())
	} else if !ok {
		logger.Error("alerting_delivery_index_missing", "index", "delivery_jobs_digests",
			"help", "each alert that is sent reads all kept messages, and with many of them alerts are late or expire unsent; build the index: run pulsus-dash migrate with this version")
	}
	// 7b. The secret store's KEK (T18-019, T19-010, #571 §4.5): refused when unreadable or
	// malformed; absent = the store is disabled. No database read.
	ring, code, msg := loadKeyring(cfg, logger)
	if code != exitOK {
		return fail(e, code, msg)
	}
	// 7c. The delivery engine (#572): the metrics registry (the admin listener serves it, #580),
	// the egress client and the worker. Every serve process runs a worker; claims are per organisation. The
	// contact-point API (#600) writes through the same secret store. With
	// alerting.delivery.enabled false there is no worker and the dispatcher does not run (#617):
	// the outbox stays unconsumed and a test send answers 409. Retention runs either way.
	reg := telemetry.NewRegistry()
	sec := secrets.New(db, ring, logger)
	delivery := cfg.Alerting.Delivery.Enabled
	// One template engine (#573) for the worker, the contact points' save check and the preview,
	// with the library cache (#628) shared by them.
	tpl := templates.NewWithLogger(logger)
	// The dispatcher (#601) runs on the leader after the evaluator and the incident grouper (#678),
	// on the lease's Postgres clock (pgClock, set once the lease exists), only with delivery enabled
	// (dispRun); its retention runs on every replica whether delivery is enabled or not. The
	// grouper runs with delivery enabled or not.
	if err := registerIntegrations(cfg, reg, logger); err != nil {
		return fail(e, exitRuntime, err.Error())
	}
	var worker *notify.Worker
	var dispRun *dispatch.Dispatcher
	pgClock := &clockRef{}
	hostLimits := hostLimitsOf(cfg)
	disp, err := dispatch.New(dispatch.Options{DB: db, Clock: pgClock.Now, PublicURL: cfg.Server.PublicURL,
		JobLifetime: time.Duration(cfg.Alerting.Delivery.JobLifetime), Timing: dispatch.DefaultTiming, HostLimits: hostLimits, Logger: logger,
		Registerer: reg, DeliveryPoll: time.Duration(cfg.Alerting.Delivery.Poll),
		// The ownership seam of owner-of-origin routing (#703) is wired by part 2 (#723): until then
		// an owner-of-origin group pages its route's receiver.
		Owners: nil})
	if err != nil {
		return fail(e, exitRuntime, err.Error())
	}
	// What is refused is counted, and summed up in the audit log every minute and when the server stops (#992).
	refusals := newRefusals(ctx, db, install.BootstrapOrg, logger)
	defer refusals.stop(context.WithoutCancel(ctx))
	// Sign-in (#60): whether it is required is read from the database, now and then every second. Every
	// replica prunes ended sessions once an hour.
	signInOpts := signInOptions(db, install.BootstrapOrg, cfg.Server.PublicURL, ring, logger, reg)
	signInOpts.Refused = refusals.Note
	signIn, err := newAuth(ctx, cfg, signInOpts)
	if err != nil {
		return fail(e, exitRuntime, err.Error())
	}
	pruneCtx, stopPrune := context.WithCancel(ctx)
	pruneDone := make(chan struct{})
	go func() {
		defer close(pruneDone)
		go signIn.Watch(pruneCtx)
		signIn.Prune(pruneCtx, time.Hour)
	}()
	defer func() {
		stopPrune()
		<-pruneDone
	}()
	// The backlog gauges (#580): every process, delivery enabled or not, leader or not.
	bl, err := backlog.New(backlog.Options{DB: db, Every: e.BacklogEvery, Registerer: reg, Logger: logger})
	if err != nil {
		return fail(e, exitRuntime, err.Error())
	}
	blCtx, stopBacklog := context.WithCancel(context.WithoutCancel(ctx))
	blDone := make(chan struct{})
	go func() {
		defer close(blDone)
		bl.Run(blCtx)
	}()
	defer func() {
		stopBacklog()
		<-blDone
	}()
	// One redaction policy cache per process (#604): the delivery worker's renders and the alert
	// history's display redaction (#576) read each organisation's policy version inside their own
	// transaction.
	loader, err := redact.NewLoader(redact.LoaderOptions{Registerer: reg, Logger: logger})
	if err != nil {
		return fail(e, exitRuntime, "redaction policy loader: "+err.Error())
	}
	// The pipeline watchdog (#577, ADR-0078): every replica, lease-free, delivery enabled or not
	// (without delivery it detects and records, and enqueues nothing).
	wd, err := watchdog.New(watchdog.Options{DB: db, Bootstrap: install.BootstrapOrg, DeliveryEnabled: delivery,
		PublicURL: cfg.Server.PublicURL, HostLimits: len(hostLimits) > 0, AuditCopy: cfg.AuditCopy.Enabled, Logger: logger, Registerer: reg})
	if err != nil {
		return fail(e, exitRuntime, err.Error())
	}
	wdCtx, stopWatchdog := context.WithCancel(context.WithoutCancel(ctx))
	wdDone := make(chan struct{})
	go func() {
		defer close(wdDone)
		wd.Run(wdCtx)
	}()
	defer func() {
		stopWatchdog()
		<-wdDone
	}()
	// The link sweeper (#579 §3.4): every replica, lease-free (its passes are idempotent); it
	// recomputes the link rows a previous release left stale, and retries unverified links.
	sweepCtx, stopSweep := context.WithCancel(context.WithoutCancel(ctx))
	sweepDone := make(chan struct{})
	go func() {
		defer close(sweepDone)
		linkstate.NewSweeper(db, logger, linkstate.SweepOptions{}).Run(sweepCtx)
	}()
	defer func() {
		stopSweep()
		<-sweepDone
	}()
	if delivery {
		if worker, err = newDeliveryWorker(cfg, db, sec, loader, tpl, reg, logger, e.NotifyHooks); err != nil {
			return fail(e, exitRuntime, err.Error())
		}
		dispRun = disp
	} else {
		logger.Warn("alerting delivery disabled: no notification is enqueued or sent")
	}

	// 8. Listen.
	ln := e.Listener
	if ln == nil {
		var lc net.ListenConfig
		if ln, err = lc.Listen(ctx, "tcp", cfg.Server.Listen); err != nil {
			return fail(e, exitRuntime, "listen: "+err.Error())
		}
	}
	// The PulsusDB client (T06-005): the binding's credentials reference is resolved per request
	// in this process's environment; inline references are never accepted in a binding.
	pdb := pulsusdb.New(pulsusdb.Options{
		TenantConcurrency: int(cfg.Pulsusdb.TenantConcurrency), AlertingConcurrency: int(cfg.Pulsusdb.AlertingConcurrency),
		Logger: logger, Now: time.Now,
		Secrets: func(ref string) (string, error) {
			return config.SecretRef(ref).Resolve(config.Sources{Environ: e.Environ}, false)
		},
	})
	partitions := &core.PartitionState{}
	ret := retention.New(db, logger, reg)
	// The status route (T16-039) answers 503 until the candidate exists (step 8c).
	status := &statusRef{}
	// The live alert feed (#640): one hub per process, LISTENing on its own lease connection; its
	// sockets close with 1001 when the process stops.
	feedHub := feed.New(feed.Options{DB: db, Policies: loader, Secrets: sec, RuleRead: core.AllRuleIDsReadable, Logger: logger,
		Registerer: reg, Now: time.Now})
	feedCtx, stopFeed := context.WithCancel(ctx) // the signal closes the sockets (1001)
	feedDone := make(chan struct{})
	go func() {
		defer close(feedDone)
		if err := feedHub.Run(feedCtx); err != nil {
			logger.Error("alert feed stopped", "error", err.Error())
		}
	}()
	defer func() {
		stopFeed()
		<-feedDone
	}()
	// One authoriser for the rule service, the gateway, the overlay read (#530) and the contact
	// points' used-by (#635) and the moves between board areas (#879): the built-in roles (#60). While sign-in is
	// off, the local principal is an administrator. Nothing of the alerting pass asks it.
	az := authz.Roles{}
	cps := contacts.New(db, sec, logger, delivery, tpl).WithAuthz(az)
	boardSvc := boards.NewWith(db, logger, boards.Options{Authz: az})
	ruleSvc := rules.NewWith(db, logger, rules.Options{Authz: az})
	ruleSvc.SetRedaction(loader)
	polSvc := policy.NewService(policy.Options{DB: db, Logger: logger})
	// The notification preview (#709): the worker's renderers in a read-only snapshot, delivery
	// enabled or not.
	previews, err := preview.New(preview.Options{DB: db, Secrets: sec, Templates: tpl, Redaction: loader, Policies: polSvc,
		PublicURL: cfg.Server.PublicURL, Logger: logger})
	if err != nil {
		return fail(e, exitRuntime, err.Error())
	}
	audit := auditlog.New(db, loader)
	audit.CopyOn = cfg.AuditCopy.Enabled
	// The alert history service is also the incident API (#695).
	hist := history.New(db, loader, sec).WithLogger(logger)
	srv := &http.Server{
		Handler: gateway.New(gateway.Deps{
			Auth: signIn, Refused: refusals.Note, Leavers: boardSvc, Registerer: reg,
			Logger: logger, Probe: db, SchemaLatest: store.SchemaLatest(),
			Assets: set, Build: core.Build(store.SchemaLatest()), Bootstrap: db.BootstrapView,
			Now: time.Now, PulsusDB: pdb,
			Boards: boardSvc, BoardQueries: boardSvc.SharedPromQueries, BoardLogQueries: boardSvc.SharedLogQueries, Folders: boardSvc, BoardImports: boardSvc, BoardHistory: boardSvc, SavedQueries: savedqueries.New(db, az), Annotations: annotations.New(db), AlertRules: ruleSvc, Redaction: redact.NewService(db, logger),
			ContactPoints: cps, Templates: cps, NotificationTemplates: cps, Policies: polSvc, AlertPreviews: previews,
			AlertHistory: hist, AlertIncidents: hist, Silences: silenceapi.New(silenceapi.Options{DB: db, History: hist, Authz: az, Logger: logger}), AlertFeed: feedHub, AlertOverlays: overlays.New(db, loader, authz.ReadFilter(az)), Authz: az, Org: install.BootstrapOrg, AuditPartitions: partitions,
			AlertingStatus: status.Status, Retention: ret, AuditLog: audit, Stopping: ctx,
			// The incidents the grouper writes (#678): the backtest's recall and lead time.
			Incidents:   incidents.NewSource(db),
			HTTP2Limits: gateway.HTTP2Limits{InFlight: cfg.Client.HTTP2InFlight, LowInFlight: cfg.Client.HTTP2LowInFlight},
			// The organisation's VAPID public key (#662); none without a KEK (the route answers 503).
			PushKey: pushKeyOf(db, sec),
		}),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 20,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
	}
	addr := ln.Addr().String()
	// 8e. The admin listener (T19-018): GET /metrics only, on its own address; never the public
	// listener. A failed bind refuses to start, as for server.listen.
	admin, err := startAdmin(ctx, cfg.Server.AdminListen, reg, logger)
	if err != nil {
		_ = ln.Close()
		return fail(e, exitRuntime, err.Error())
	}
	defer admin.close()
	stopProfiles, err := startSelfProfiles(ctx, cfg, selfCredentials, reg, logger)
	if err != nil {
		_ = ln.Close()
		return fail(e, exitRuntime, err.Error())
	}
	defer stopProfiles()
	stopCopy, err := startAuditCopy(ctx, cfg, copyCredentials, audit, install.BootstrapOrg, reg, logger)
	if err != nil {
		_ = ln.Close()
		return fail(e, exitRuntime, err.Error())
	}
	defer stopCopy()
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(ln) }()
	logger.Info("listening", "addr", addr)
	// 8a. Audit and alerting partitions (plan #61 §4.4, #569): now, then every 24 h (1 h after a
	// failure).
	maintCtx, stopMaint := context.WithCancel(ctx)
	maintDone := make(chan struct{})
	keepDone := time.Duration(cfg.Alerting.Delivery.KeepDone)
	// Retention runs whether delivery is enabled or not: the ack log's expired rows, finished jobs,
	// the dispatcher's expired state and the retention classes' earlier-class rows go; pending
	// events stay for a later enablement.
	jobs := deliveryJobPruner{prune: func(ctx context.Context, keep time.Duration) (int64, error) { return notify.PruneJobs(ctx, db, keep) }, keep: keepDone}
	prune := func(ctx context.Context) {
		if n, err := feed.PruneAckLog(ctx, db, feed.AckLogKeep, time.Now()); err != nil {
			logger.ErrorContext(ctx, "alerting_ack_log_prune_failed", "error", err.Error())
		} else {
			logger.InfoContext(ctx, "ack log pruned", "deleted", n)
		}
		if n, err := feed.PruneReplayHours(ctx, db); err != nil {
			logger.ErrorContext(ctx, "alerting_replay_hours_prune_failed", "error", err.Error())
		} else {
			logger.InfoContext(ctx, "replay hours pruned", "deleted", n)
		}
		pruneAll(ctx, jobs, disp, ret, logger)
	}
	go func() {
		defer close(maintDone)
		maintainAuditPartitions(maintCtx, db, logger, partitions, ret, e.AuditEvery, e.AuditRetry, prune, e.AuditRan)
	}()
	// 8d. The delivery worker runs past the signal; Shutdown drains it (ADR-0073 §9 step 4).
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		if worker != nil {
			worker.Run(context.WithoutCancel(ctx))
		}
	}()
	var workerOnce sync.Once
	stopWorker := func(sctx context.Context) {
		workerOnce.Do(func() {
			if worker != nil {
				if err := worker.Shutdown(sctx); err != nil {
					logger.Warn("alerting delivery drain", "error", err.Error())
				}
			}
			<-workerDone
		})
	}
	defer func() {
		sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		stopWorker(sctx)
	}()
	defer func() {
		stopMaint()
		<-maintDone
	}()
	// 8c. The alerting leader candidate (ADR-0073, plan #568): every serve process is a candidate.
	// The deployment heartbeat's step (#645 §3.8) runs on the leader after the dispatcher, only with
	// delivery enabled.
	var hb *provision.Heartbeat
	if dispRun != nil {
		if hb, err = provision.New(provision.Options{Contacts: cps, Spec: hbSpec, Every: e.HeartbeatEvery, Logger: logger, Registerer: reg}); err != nil {
			_ = srv.Close()
			return fail(e, exitRuntime, err.Error())
		}
	}
	cand, err := startCandidate(ctx, e, cfg, db, install, roles, pdb, dispRun, hb, pgClock, signIn.Stats, reg, logger)
	if err != nil {
		_ = srv.Close()
		return fail(e, exitRuntime, err.Error())
	}
	status.c.Store(cand.c)
	var candOnce sync.Once
	stopCandidate := func(sctx context.Context) {
		candOnce.Do(func() {
			if err := cand.c.Shutdown(sctx); err != nil {
				logger.Warn("alerting shutdown", "error", err.Error())
			}
			select {
			case <-cand.done:
			case <-sctx.Done():
			}
			if cand.stopEval != nil {
				cand.stopEval()
			}
			disp.EndTerm()
			if hb != nil {
				hb.EndTerm()
			}
		})
	}
	defer func() {
		sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		stopCandidate(sctx)
	}()
	// 8b. The public-URL self-check (T19-002): one request, never fatal, cancelled with ctx.
	if cfg.Server.PublicURL != "" {
		go gateway.SelfCheck(ctx, cfg.Server.PublicURL, set != nil, selfCheckClient(), logger)
	}
	if e.Ready != nil {
		select {
		case e.Ready <- addr:
		case <-ctx.Done():
		}
	}

	// 9. Serve until cancelled, then drain.
	select {
	case <-ctx.Done():
	case err := <-serveErr:
		return fail(e, exitRuntime, "serve: "+err.Error())
	}
	grace := time.Duration(cfg.Server.ShutdownGrace)
	shutdownCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), grace)
	defer cancel()
	logger.Info("shutting down", "grace", grace.String())
	// The alerting handover runs beside the HTTP drain (T19-008, ADR-0073 §9): a standby leads
	// within 2 s of SIGTERM.
	candStopped := make(chan struct{})
	go func() {
		defer close(candStopped)
		stopCandidate(shutdownCtx)
	}()
	// The delivery drain runs beside them: sends in flight finish (up to their timeout) and are
	// recorded; a send the grace cuts short is recorded as cancelled and retried at once.
	workerStopped := make(chan struct{})
	go func() {
		defer close(workerStopped)
		stopWorker(shutdownCtx)
	}()
	// What was refused until now is written beside them, and the rest once nobody asks any more: a request that outlasts the grace costs only that.
	refusalsWritten := make(chan struct{})
	go func() {
		defer close(refusalsWritten)
		_ = refusals.write(shutdownCtx) // what fails is kept for the last one
	}()
	err = srv.Shutdown(shutdownCtx)
	<-refusalsWritten
	refusals.stop(shutdownCtx)
	if err != nil {
		<-candStopped
		<-workerStopped
		return fail(e, exitRuntime, "shutdown: "+err.Error())
	}
	<-candStopped
	<-workerStopped
	if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fail(e, exitRuntime, "serve: "+err.Error())
	}
	return exitOK
}

// registerIntegrations registers the integrations under the configured egress policy: webhook
// (with its OAuth2 token cache, #602), slack and email (#574), push (#662), whose VAPID subject and link base is server.public_url, and
// pagerduty (#754) and incidentio (#756), whose hosts are the services' own, never a setting, and jira (#757), whose site is one. It runs on every start, delivery enabled or not: the contact-point API
// validates, reads and writes settings through the registry (#601 code review r2 #1). The email
// thread counter is registered on reg.
func registerIntegrations(cfg *config.Config, reg prometheus.Registerer, logger *slog.Logger) error {
	policy, err := cfg.EgressPolicy()
	if err != nil {
		return err
	}
	// The webhook's OAuth2 access tokens (#602): kept in this process only, its counters on reg.
	tokens, err := oauth2cc.NewCache(oauth2cc.CacheOptions{Reg: reg, Version: core.Version})
	if err != nil {
		return fmt.Errorf("oauth2 token cache: %w", err)
	}
	notify.Register(webhook.New(webhook.Options{AllowHTTP: policy.AllowHTTP, Tokens: tokens}))
	notify.Register(slack.New(slack.Options{AllowHTTP: policy.AllowHTTP}))
	// Teams (#755) takes https URLs only, whatever the egress policy: its URL is a credential.
	notify.Register(teams.New(teams.Options{}))
	em, err := email.New(email.Options{AllowPlainSMTP: cfg.Egress.AllowPlainSMTP, Logger: logger, Registerer: reg})
	if err != nil {
		return fmt.Errorf("email integration: %w", err)
	}
	notify.Register(em)
	notify.Register(push.New(push.Options{AllowHTTP: policy.AllowHTTP, PublicURL: cfg.Server.PublicURL}))
	notify.Register(pagerduty.New(pagerduty.Options{}))
	notify.Register(incidentio.New(incidentio.Options{}))
	notify.Register(jira.New(jira.Options{AllowHTTP: policy.AllowHTTP}))
	return nil
}

// newDeliveryWorker builds the delivery worker (#572): the egress client under the configured
// policy (denials counted on reg) and the worker on db and the secret
// store.
func newDeliveryWorker(cfg *config.Config, db *store.Db, sec *secrets.Store, loader redact.Loader, tpl *templates.Engine, reg prometheus.Registerer,
	logger *slog.Logger, hooks func(*notify.Options)) (*notify.Worker, error) {
	policy, err := cfg.EgressPolicy()
	if err != nil {
		return nil, err
	}
	denied, err := notify.EgressDenied(reg)
	if err != nil {
		return nil, fmt.Errorf("delivery metrics: %w", err)
	}
	d := cfg.Alerting.Delivery
	o := notify.Options{DB: db, Secrets: sec, Egress: egress.New(policy, egress.Options{Denied: denied}),
		Redaction: loader, Templates: tpl, Workers: int(d.Workers), Poll: time.Duration(d.Poll), PublicURL: cfg.Server.PublicURL, Version: core.Version,
		HostLimits: hostLimitsOf(cfg), Logger: logger, Registerer: reg}
	if hooks != nil {
		hooks(&o)
	}
	return notify.NewWorker(o)
}

// pushKeyOf is the VAPID key route's dependency (#662): push.PublicKey over the secret store, or
// nil when the store has no KEK.
func pushKeyOf(db *store.Db, sec *secrets.Store) func(context.Context, core.OrgID) ([]byte, error) {
	if !sec.Enabled() {
		return nil
	}
	return func(ctx context.Context, org core.OrgID) ([]byte, error) { return push.PublicKey(ctx, db, sec, org) }
}

// hostLimitsOf is alerting.delivery.host_limits as the dispatcher's and the worker's limits (#633,
// T16-015): every replica must configure the same map.
func hostLimitsOf(cfg *config.Config) map[string]notify.RateLimit {
	out := make(map[string]notify.RateLimit, len(cfg.Alerting.Delivery.HostLimits))
	for h, l := range cfg.Alerting.Delivery.HostLimits {
		out[h] = notify.RateLimit{Count: l.Count, Interval: time.Duration(l.Interval)}
	}
	return out
}

// candidate is the running alerting candidate; done is closed when its Run returns. stopEval ends
// the evaluator's rule cache (nil without one).
type candidate struct {
	c        *leader.Candidate
	done     chan struct{}
	stopEval context.CancelFunc
}

// startCandidate builds the lease and the candidate and starts them on a context that the signal
// does not cancel (Shutdown ends them after the release).
func startCandidate(ctx context.Context, e runEnv, cfg *config.Config, db *store.Db,
	install store.InstallState, roles []string, pdb *pulsusdb.Client, disp *dispatch.Dispatcher, hb *provision.Heartbeat, pgClock *clockRef,
	signInStats func() map[string]any, reg prometheus.Registerer, logger *slog.Logger) (*candidate, error) {
	lc := cfg.Alerting.Lease
	self, err := selfMember(roles, cfg.Server.TrustedProxies != nil)
	if err != nil {
		return nil, err
	}
	// The lease metrics (ADR-0073 §11) on the admin listener's registry.
	lm, err := lease.NewMetrics(reg)
	if err != nil {
		return nil, err
	}
	st := lease.FromDB(db)
	if e.LeaseStore != nil {
		st = e.LeaseStore(st)
	}
	l := lease.New(st, core.JobAlertingLeader, self.Instance,
		lease.Params{TTL: time.Duration(lc.TTL), Renew: time.Duration(lc.Renew), Poll: time.Duration(lc.Poll)},
		lease.Options{Rand: e.LeaseRand, Logger: logger, Metrics: lm})
	work := e.LeaderWork
	var c *leader.Candidate
	var stopEval context.CancelFunc
	var rcaEndTerm func()
	source := e.QuerySource
	// health is this process's PulsusDB window (#593, ADR-0073 §8): the production source feeds it
	// and the prober probes every binding; a test source gets neither.
	var health *pdbsource.Health
	if source == nil && work == nil {
		// The PulsusDB source (#570) on the gateway's client: one set of lanes per process, the
		// rule ticks in its alerting lane.
		health = pdbsource.NewHealth(pulsusdbHealthWindow, time.Now)
		source = pdbsource.New(pdbsource.Options{PulsusDB: pdb, Logger: logger,
			BurnBudgetBytes: cfg.Alerting.Evaluator.BurnBufferBytes, BurnMaxSeries: cfg.Alerting.Evaluator.BurnMaxSeries,
			Registerer: reg, Health: health})
	}
	var prober *pdbsource.Prober
	if source != nil {
		em, err := eval.NewMetrics(reg)
		if err != nil {
			return nil, err
		}
		// The rule evaluator (#569): its cache runs for the process lifetime on every candidate;
		// its pass is the leader's work. A wedged query source abdicates this process (§4.4).
		ev := eval.New(eval.Options{DB: db, Source: source, Clock: l.Clock().Now,
			QueryTimeout: time.Duration(cfg.Alerting.Evaluator.QueryTimeout), Logger: logger, Metrics: em,
			OnCommit: e.EvalOnCommit,
			OnWedged: func(ctx context.Context) {
				if err := c.Abdicate(ctx, leader.AbdicateQuerySourceWedged); err != nil {
					logger.Warn("alerting_abdicate_failed", "error", err.Error())
				}
			}})
		var evalCtx context.Context
		evalCtx, stopEval = context.WithCancel(context.WithoutCancel(ctx))
		go ev.Run(evalCtx)
		if health != nil {
			// The PulsusDB prober (#593): every candidate, for the process lifetime, probes every
			// binding of every organisation with a rule; its latest answer is the heartbeat's okAtMs.
			po := pdbsource.ProberOptions{PulsusDB: pdb, Bindings: ev.Bindings, Health: health,
				PGNow: l.Clock().Now, Registerer: reg, Logger: logger}
			if e.ProbeCall != nil {
				// The bench's probe recorder (#591) around the production call.
				po.Call = e.ProbeCall(func(ctx context.Context, rc *core.RequestCtx) error {
					_, err := pdb.RuntimeInfo(ctx, rc)
					return err
				})
			}
			prober, err = pdbsource.NewProber(po)
			if err != nil {
				stopEval()
				return nil, err
			}
			go prober.Run(evalCtx)
		}
		// The incident grouper (#678) after the evaluator, with or without delivery, on the lease's
		// Postgres clock.
		// The evaluator's frontier (#694): an event committed before it folds in the pass that
		// commits it, without waiting for the watermark.
		// T15 stage 1 (#706, ADR-0082): the grouper queues the incidents each committed visit changed,
		// the leader's sweep the open ones, and the runner's workers (process lifetime) write their
		// origin results fenced by the term that queued them. No graph yet (the T12 graph is #720):
		// every run is degraded to the incident's own entities.
		// The process's job-lag histogram (T06 §4.8, #721), shared by the job kinds; stage 1 is rca1.
		jobLag := telemetry.NewJobLag()
		if err := reg.Register(jobLag); err != nil {
			stopEval()
			return nil, fmt.Errorf("job lag metric: %w", err)
		}
		rc, err := rca.New(rca.Options{DB: db, Logger: logger, Registerer: reg, JobLag: jobLag, TestSweepHook: e.RCASweepHook})
		if err != nil {
			stopEval()
			return nil, err
		}
		go rc.Run(evalCtx)
		grp, err := incidents.New(incidents.Options{DB: db, Clock: l.Clock().Now, Logger: logger, Registerer: reg, Progress: evalProgress(ev),
			OnCommit: rc.Enqueue})
		if err != nil {
			stopEval()
			return nil, err
		}
		rcaEndTerm = rc.EndTerm
		var dispWork, hbWork leader.WorkFunc
		if disp != nil {
			// The dispatcher (#601) after the grouper, on the lease's Postgres clock.
			pgClock.set(l.Clock().Now)
			dispWork = disp.Work
			if hb != nil {
				// The deployment heartbeat's provisioning (#645 §3.8) last: leader-only, fenced.
				hbWork = hb.Work
			}
		}
		grpWork := leader.WorkFunc(grp.Work)
		if e.HoldGrouper != nil {
			grpWork = func(ctx context.Context, w *leader.Writer) error {
				if e.HoldGrouper() {
					return nil
				}
				return grp.Work(ctx, w)
			}
		}
		work = leaderWork(ev.Work, ev.Step, grpWork, dispWork, hbWork, rc.Work)
	}
	// With the evaluator wired, the lease's liveness is its progress (ADR-0084): only its commits
	// and confirmed idles mark it, never the other steps' return.
	deps := leader.Deps{DB: db, Lease: l, Org: install.BootstrapOrg, Work: work, Self: self, Logger: logger,
		SyncStandby: db.SyncStandby, SchedulerProgress: source != nil, SignInStats: signInStats}
	if prober != nil {
		// The PulsusDB-partition yield (#593): the watcher reads the health window; the members row
		// carries the prober's okAtMs.
		deps.Partition, deps.PulsusDBStats = health, prober.Stats
	}
	if disp != nil || rcaEndTerm != nil {
		// A term that ends between passes zeroes the dispatcher's gauges (code review r1 #7) and the
		// deployment heartbeat's, and drops stage 1's queue and runs (#706).
		deps.OnTermEnd = func() {
			if disp != nil {
				disp.EndTerm()
				if hb != nil {
					hb.EndTerm()
				}
			}
			if rcaEndTerm != nil {
				rcaEndTerm()
			}
		}
	}
	c = leader.New(deps)
	done := make(chan struct{})
	go func() {
		defer close(done)
		c.Run(context.WithoutCancel(ctx))
	}()
	return &candidate{c: c, done: done, stopEval: stopEval}, nil
}

// pulsusdbHealthWindow is the PulsusDB health window (#593, T16 §4.2): no headers for 60 s with at
// least one call in it is a partition.
const pulsusdbHealthWindow = 60 * time.Second

// selfMember describes this process for its members row: a new instance id per start (also the
// lease holder id), the host name (unknown when it cannot be read), the roles, the version and the
// capabilities (#633: this binary obeys rate limits, host limits and email digest mode; #602: it
// sends webhooks with client certificates and OAuth2; #60: it knows sign-in and keeps Personal boards to their owner, and checks access tokens, and, with proxiesSet, it can tell
// clients apart by address).
func selfMember(roles []string, proxiesSet bool) (core.Member, error) {
	id, err := core.NewID()
	if err != nil {
		return core.Member{}, fmt.Errorf("instance id: %w", err)
	}
	name, err := os.Hostname()
	if err != nil || name == "" {
		name = "unknown"
	}
	caps := []string{core.CapRateLimitsV1, core.CapWebhookAuthV1, core.CapSessionsV1, core.CapSignInV1, core.CapTokensV1}
	if proxiesSet {
		caps = append(caps, core.CapTrustedProxies)
	}
	return core.Member{Instance: id, Name: truncate(name, 253), Version: truncate(core.Version, 64),
		Roles: roles, StartedAt: time.Now(), Capabilities: caps}, nil
}

// truncate shortens s to at most n runes.
func truncate(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

// selfCheckClient is the public-URL self-check's client: a 2 s budget and no redirects.
func selfCheckClient() *http.Client {
	return &http.Client{
		Timeout:       2 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// errNoAssets is the refusal of a binary built without -tags embedassets (plan #59 §3.3).
const errNoAssets = "no embedded client assets: this binary was built without -tags embedassets; use make build, or serve --api-only for development"

// loadAssets is start-up step 3b. It returns the verified set, or nil with --api-only, or the
// exit code and message of the refusal.
func loadAssets(e runEnv, logger *slog.Logger, apiOnly bool) (*static.Set, int, string) {
	if apiOnly {
		logger.Warn("serving the API only (development); no client assets are served")
		return nil, exitOK, ""
	}
	fsys := e.Assets
	if fsys == nil {
		fsys = static.Embedded()
	}
	if fsys == nil {
		return nil, exitRuntime, errNoAssets
	}
	keys := e.AssetKeys
	if keys == nil {
		var err error
		if keys, err = static.PublicKeys(); err != nil {
			return nil, exitRuntime, err.Error()
		}
	}
	set, err := static.Verify(fsys, keys)
	if err != nil {
		var ie *static.IntegrityError
		if errors.As(err, &ie) {
			logger.Error("asset_integrity_failed", "reason", ie.Reason, "path", ie.Path, "expected", ie.Expected, "actual", ie.Actual)
		}
		return nil, exitRuntime, err.Error()
	}
	logger.Info("assets verified", "files", set.Len())
	return set, exitOK, ""
}

// checkDatabase runs start-up steps 4-7. It returns the install state (the organisation every
// request is bound to until authentication lands, D12), or the exit code and message of the
// first failure.
func checkDatabase(ctx context.Context, db *store.Db) (store.InstallState, int, string) {
	pingCtx, cancel := context.WithTimeout(ctx, startupPingTimeout)
	err := db.Ping(pingCtx)
	cancel()
	if err != nil {
		return store.InstallState{}, exitRuntime, "postgres unreachable: " + err.Error()
	}
	role, bypass, err := db.RoleBypassesRLS(ctx)
	if err != nil {
		return store.InstallState{}, exitRuntime, err.Error()
	}
	if bypass {
		return store.InstallState{}, exitRuntime, fmt.Sprintf("postgres role %q bypasses row-level security; serve must connect as pulsus_app", role)
	}
	v, err := db.SchemaVersion(ctx)
	if err != nil {
		return store.InstallState{}, exitRuntime, err.Error()
	}
	if err := store.CheckServeSchema(v, store.SchemaLatest()); err != nil {
		return store.InstallState{}, exitRuntime, err.Error()
	}
	st, err := db.InstallState(ctx)
	if err != nil {
		return store.InstallState{}, exitRuntime, err.Error()
	}
	return st, exitOK, ""
}

// loadKeyring decodes the KEKs and builds the keyring (nil when kek.provider is ""), logging
// which: "secret store disabled" or the KEK ids (#603 gates rotation phases on them).
func loadKeyring(cfg *config.Config, logger *slog.Logger) (*secrets.Keyring, int, string) {
	current, extra, err := cfg.KEKKeys()
	if err != nil {
		return nil, exitUsage, err.Error()
	}
	ring, err := secrets.NewKeyring(current, extra)
	clear(current)
	for _, k := range extra {
		clear(k)
	}
	if err != nil {
		return nil, exitUsage, "config: kek: " + strings.TrimPrefix(err.Error(), "secrets: ")
	}
	if ring == nil {
		logger.Warn("secret store disabled: kek.key_ref is not set")
		return nil, exitOK, ""
	}
	logger.Info(fmt.Sprintf("kek primary=%s extra=%v", ring.CurrentID(), ring.ExtraIDs()),
		"kek_primary", ring.CurrentID(), "kek_extra", ring.ExtraIDs())
	return ring, exitOK, ""
}

// clockRef is the dispatcher's clock: the lease's Postgres clock once the lease exists (the
// dispatcher is built before it, for the retention run), time.Now before.
type clockRef struct {
	f atomic.Pointer[func() time.Time]
}

func (c *clockRef) set(f func() time.Time) { c.f.Store(&f) }

// Now is the lease's Postgres clock, or time.Now before the lease exists.
func (c *clockRef) Now() time.Time {
	if f := c.f.Load(); f != nil {
		return (*f)()
	}
	return time.Now()
}

// statusRef is the status route's dependency: the candidate once it exists (Status before then is
// an error, which the route answers 503).
type statusRef struct {
	c atomic.Pointer[leader.Candidate]
}

// errAlertingStarting is the status before the candidate exists.
var errAlertingStarting = errors.New("alerting is starting")

// Status is gateway.Deps.AlertingStatus.
func (r *statusRef) Status(ctx context.Context, org core.OrgID) (core.AlertingStatus, error) {
	c := r.c.Load()
	if c == nil {
		return core.AlertingStatus{}, errAlertingStarting
	}
	return c.Status(ctx, org)
}

// adminServer is the running admin listener (nil srv when disabled).
type adminServer struct {
	srv  *http.Server
	done chan struct{}
}

// adminShutdown bounds the admin listener's close at process exit.
const adminShutdown = 2 * time.Second

// startAdmin opens the admin listener on addr ("" disables it) and serves reg's metrics on it
// (T19-018). It logs "admin listening" with the bound address, or "admin listener disabled".
func startAdmin(ctx context.Context, addr string, reg *prometheus.Registry, logger *slog.Logger) (*adminServer, error) {
	if addr == "" {
		logger.Info("admin listener disabled", "key", "server.admin_listen")
		return &adminServer{}, nil
	}
	var lc net.ListenConfig
	ln, err := lc.Listen(ctx, "tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("admin listen: %w", err)
	}
	a := &adminServer{done: make(chan struct{}), srv: &http.Server{
		Handler:           telemetry.AdminHandler(reg),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
	}}
	go func() {
		defer close(a.done)
		if err := a.srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("admin_listener_failed", "error", err.Error())
		}
	}()
	logger.Info("admin listening", "addr", ln.Addr().String())
	return a, nil
}

// close shuts the admin listener down within adminShutdown, last of all, so the metrics stay
// readable through the drain.
func (a *adminServer) close() {
	if a.srv == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), adminShutdown)
	defer cancel()
	if err := a.srv.Shutdown(ctx); err != nil {
		_ = a.srv.Close()
	}
	<-a.done
}

// evalProgress is the grouper's view of the evaluator's published progress (#694 §3.3): an
// organisation's frontier and whether the evaluator's last pass wrote it, for the term token only.
func evalProgress(ev *eval.Evaluator) incidents.ProgressFunc {
	return func(org core.OrgID, token int64) (time.Time, bool, bool) {
		p, ok := ev.Progress()
		if !ok || p.Token != token {
			return time.Time{}, false, false
		}
		op, ok := p.Orgs[org]
		return op.Frontier, op.Wrote, ok
	}
}

// leaderWork is the alerting leader's pass: the evaluator, the incident grouper, the dispatcher,
// the heartbeat's provisioning and stage 1's sweep (#706), in this order, with the evaluator's Step
// after each of the grouper, the dispatcher and the heartbeat (ADR-0084: the evaluator keeps
// committing and marking progress while the other steps run), the nil ones skipped (#678 §3.3).
func leaderWork(ev, evStep, grp, disp, hb, rcaSweep leader.WorkFunc) leader.WorkFunc {
	var fs []leader.WorkFunc
	if ev != nil {
		fs = append(fs, ev)
	}
	for _, f := range []leader.WorkFunc{grp, disp, hb} {
		if f == nil {
			continue
		}
		fs = append(fs, f)
		if evStep != nil {
			fs = append(fs, evStep)
		}
	}
	if rcaSweep != nil {
		fs = append(fs, rcaSweep)
	}
	return leader.Sequence(fs...)
}

// refusals is the gatherer of refused attempts with its loop.
type refusals struct {
	*auditlog.Gatherer
	log     *slog.Logger
	endLoop context.CancelFunc
	ended   chan struct{}
	once    sync.Once
}

func newRefusals(ctx context.Context, db *store.Db, org core.OrgID, log *slog.Logger) *refusals {
	ctx, cancel := context.WithCancel(ctx)
	r := &refusals{Gatherer: auditlog.NewGatherer(db, org, log), log: log, endLoop: cancel, ended: make(chan struct{})}
	go func() {
		defer close(r.ended)
		r.Run(ctx)
	}()
	return r
}

// write writes what was refused, within ctx and 5 s.
func (r *refusals) write(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return r.Write(ctx)
}

// stop ends the loop and writes what is left, once. Nothing comes after it, so a failure is a loss.
func (r *refusals) stop(ctx context.Context) {
	r.once.Do(func() {
		r.endLoop()
		<-r.ended
		if err := r.write(ctx); err != nil {
			r.log.WarnContext(ctx, "audit_refusals_not_written", "error", err.Error(), "help", "the server stops: the audit log lacks what was refused since the last write")
		}
	})
}
