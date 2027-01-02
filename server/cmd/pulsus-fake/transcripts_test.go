package main

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
)

const e2eTranscripts = "../../../client/e2e/transcripts"

// ci:go-test e2e transcripts: the explore e2e set loads, and its copies match the fake's testdata.
func TestE2ETranscripts(t *testing.T) {
	ts, err := pulsusfake.Load(os.DirFS(e2eTranscripts))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, tr := range ts {
		names = append(names, tr.Name)
	}
	// Load sorts by file name.
	want := []string{
		// The application-worker leg of e2e:csp-violations (#450, ADR-0042): a 10 000-row table
		// and a histogram of about 10^6 samples, generated.
		"app-worker-rows", "app-worker-samples",
		// The board bar gauge's 300 hosts (#415 e2e:bargauge-panel).
		"bargauge-disk",
		// The board bar chart set (plan #173 Part 3b §3.2).
		"bars-by-version-base", "bars-by-version", "bars-keys", "bars-many", "bars-trunc", "bars-warn",
		// The board LogQL frame panel's kind probe (plan #67 §5.3).
		"board-logs-probe-checkout",
		// The board gauge and bullet (#431 e2e:board-gauge).
		"bullet-rps",
		// The SLO burn drawer (#684 e2e:alert-drawer-burn): refs A and B, and the ratio C = A / B.
		"burn-counts", "burn-ratio",
		// The context gate (#562 e2e:board-context): a wave at once, after 3 s and after 12 s.
		"context-crawl", "context-slow", "context-wave",
		"counter-rate", "counter-raw",
		// The engine's DSF cases (plan #68 D2): a matrix cut after its first series (E5), a slow
		// answer and a stream that stalls after its first series (E4).
		"dsf-cut", "dsf-slow", "dsf-stall",
		"empty",
		// The Explore alert overlays (#647 e2e:viewport-firing-bands): the ratio of an error rate.
		"explore-alerts-ratio",
		// The field overrides (#421 e2e:panel-field-overrides): a line in bytes and a stat with
		// a series of no finite sample.
		"fields-net", "fields-stat",
		// The board gauge with its baseline run (#431 e2e:board-gauge).
		"gauge-disk-base", "gauge-disk",
		// The stat tiles (#468 e2e:stat-tiles): one gauge range.
		"gauge-one-range", "gauge-range",
		// The instant stat (#292): the gauge's instant answer, a copy of the fake's testdata.
		"gauge",
		"histogram",
		// The Inspector set (#192).
		"inspector-hist-sel", "inspector-hist", "inspector-logs-checkout", "inspector-logs-pivot-prod",
		"inspector-logs-pivot", "inspector-logs-sel", "inspector-p99-prod", "inspector-p99", "inspector-two",
		// The instant bar chart and histogram (#551 e2e:board-instant-kinds).
		"instant-bars", "instant-pods",
		// $__range on the instant route (#727 e2e:board-instant-kinds).
		"instant-range-bars-range", "instant-range-bars",
		"labels",
		// The list legend at 6 rows (#295).
		"legend-list-twelve",
		// The Explore › Logs set (plan #66 Part C §3.13).
		"logs-checkout-1h", "logs-checkout-brushed",
		// The pipeline query of e2e:log-patterns' loaded-lines patterns (#736).
		"logs-checkout-pipeline-range",
		// The board Logs panel of e2e:log-patterns (#376): its lines, copies of the fake's testdata.
		"logs-checkout-range",
		"logs-checkout-volume-1h", "logs-checkout-volume-brushed",
		// Context lines on a board Logs panel (#373).
		"logs-context-1h",
		// The JSON tree on a board Logs panel (#369).
		"logs-json-1h",
		"logs-label-values-app", "logs-labels", "logs-metric-checkout",
		// Lines with a time of their own (T26-012 e2e:board-logql-own-time).
		"logs-own-time-1h",
		"logs-paging-1", "logs-paging-2", "logs-paging-volume", "logs-parse-error",
		// The patterns route of e2e:log-patterns (#375, #376): copies of the fake's testdata.
		"logs-patterns-baseline-7d", "logs-patterns-baseline-prev",
		"logs-patterns-count-pipeline", // the patterns route over a pipeline query (#736)
		"logs-patterns-count", "logs-patterns-window",
		"logs-slow-volume",
		"logs-slow", "logs-too-broad", "logs-truncated-volume", "logs-truncated",
		"metadata", "metric-names",
		// Requests of one length per step (#811): the level by the request's length.
		"one-level-step", "one-level",
		// The range store's set (#304 §A.4): generated waves.
		"overscan-slow", "overscan-spike", "overscan-wave",
		"parse-error-nopos", "parse-error-position",
		// The pie guard (#470): negative parts, nine parts and small parts.
		"pie-most", "pie-negative", "pie-nine", "pie-pods", "pie-small",
		// The multi-query panel set (#204 e2e:board-two-queries): A, B and A / B expanded.
		"queries-insert", "queries-ratio", "queries-select",
		// The board refresh follow (ADR-0048 e2e:board-refresh-follow, ADR-0055 an answer slower than
		// the hold) and the refresh glide bench (ADR-0054): waves answered late.
		"refresh-follow-fast", "refresh-follow-late", "refresh-follow-mid", "refresh-follow-slow",
		"refresh-follow-wide",
		// The rule editor's Explore prefill with rate off and a label filter (#528 e2e:standalone-rule-editor).
		"rule-editor-filtered",
		"runtimeinfo",
		"scalar", "slow-final-chromium", "slow-final-firefox", "slow-final-webkit", "slow",
		// The stat tiles (#468): bounds, a rate and a series without a baseline, with their baselines.
		"stat-bounds", "stat-nobase-base", "stat-nobase", "stat-rate-base", "stat-rate",
		// The table panel's join fixture (#414 e2e:table-panel): A and B.
		"table-cpu", "table-mem", "tile-fields",
		"too-broad",
		// The line tooltip's mode and sort (#583 e2e:panel-tooltip): a = 10, b = 30, c = 20.
		"tooltip-three",
		// Stable top-k (#543 e2e:board-stable-topk, #549 e2e:board-stable-topk-categorical): the
		// per-step answers and the inner expressions.
		"topk-cat-step", "topk-cat-x", "topk-pods-step", "topk-pods-x",
		"truncated",
		// The panel units set (#290 §5 E1–E2).
		"units-rx-bytes", "units-uptime",
		// The board variables set (#289 §5 e2e:board-variables; the listed All, #888).
		"variables-listed-every", "variables-listed-two", "variables-memory-all", "variables-memory-n1", "variables-node-values", "variables-queries-all",
		"variables-queries-n1", "variables-targets", "variables-up", "variables-uptime-all", "variables-uptime-n1",
		"zoom-wave",
	}
	if !slices.Equal(names, want) {
		t.Errorf("transcripts %v, want %v", names, want)
	}
	for _, name := range []string{"runtimeinfo", "histogram", "scalar", "too-broad", "logs-parse-error", "logs-too-broad", "gauge",
		"logs-checkout-range", "logs-patterns-baseline-7d", "logs-patterns-baseline-prev", "logs-patterns-count", "logs-patterns-window"} {
		// #nosec G304 -- fixed test paths under the repository.
		got, err := os.ReadFile(filepath.Join(e2eTranscripts, name+".json"))
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		// #nosec G304 -- fixed test paths under the repository.
		src, err := os.ReadFile(filepath.Join("../../internal/pulsusfake/testdata", name+".json"))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, src) {
			t.Errorf("%s.json differs from internal/pulsusfake/testdata", name)
		}
	}
}
