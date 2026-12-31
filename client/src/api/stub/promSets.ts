/**
 * The two made-up sources of the stub: a shop and a factory. No label and no metric is in both, so whatever the PromQL page
 * knows by name shows at once (T09-021).
 */
import type { MetricKind } from '../../explore/metricKind';

export interface StubMetric {
  readonly name: string;
  readonly type: MetricKind;
  readonly help: string;
  readonly unit: string;
  readonly uses: number;
  readonly labels: readonly string[];
  /** Of them, one that has a single value for the others, as where a pod runs. */
  readonly told?: string;
}
export interface StubSet {
  readonly metrics: readonly StubMetric[];
  readonly values: Readonly<Record<string, readonly string[]>>;
  /** Labels by the queries on boards that name them. */
  readonly uses: Readonly<Record<string, number>>;
}

const many = (n: number, name: (i: number) => string): string[] =>
  Array.from({ length: n }, (_, i) => name(i));

/** A label in brackets is told by the others: one value for each of their series. */
type Row = readonly [name: string, type: MetricKind, labels: string, help: string, unit?: string];
const told = (labels: string) => {
  const [, name] = /\((\w+)\)/.exec(labels) ?? [];
  return name === undefined ? {} : { told: name };
};
/** In the order of their use on boards, as far as `used` goes. */
const metricsOf = (rows: readonly Row[], used: number): StubMetric[] =>
  rows.map(([name, type, labels, help, unit = ''], i) => ({
    name,
    type,
    help,
    unit,
    uses: Math.max(0, used - i),
    labels: labels.replace(/[()]/g, '').split(' '),
    ...told(labels),
  }));

const SHOP: StubSet = {
  values: {
    cluster: ['eu-1', 'us-1'],
    namespace: ['shop', 'platform', 'monitoring', 'data'],
    service: [
      'catalogue',
      'checkout',
      'search',
      'cart',
      'payments',
      'accounts',
      'gateway',
      'notify',
      'shipping',
    ],
    route: [
      '/',
      '/api/basket',
      '/api/orders',
      '/checkout',
      '/login',
      '/pay',
      '/products',
      '/search',
    ],
    method: ['GET', 'POST'],
    code: ['200', '204', '404', '500'],
    pod: many(24, (i) => `pod-${String(i + 10)}`),
    node: many(6, (i) => `node-${String(i + 1)}`),
    instance: many(40, (i) => `10.0.${String(i % 4)}.${String(i + 10)}:9100`),
    device: ['sda', 'sdb', 'nvme0n1'],
    mode: ['idle', 'user', 'system', 'iowait'],
    version: ['v2.14.0', 'v2.14.1'],
    job: ['shop'],
    state: ['active', 'idle', 'waiting'],
  },
  uses: { cluster: 90, namespace: 74, pod: 60, service: 51, instance: 40, route: 12, method: 7 },
  metrics: metricsOf(
    [
      [
        'http_requests_total',
        'counter',
        'job namespace service route method code',
        'Total HTTP requests.',
      ],
      [
        'http_request_duration_seconds',
        'histogram',
        'job namespace service route',
        'HTTP request duration.',
        'seconds',
      ],
      [
        'http_requests_in_flight',
        'gauge',
        'job namespace service',
        'Requests that are being answered.',
      ],
      [
        'http_response_size_bytes',
        'histogram',
        'job namespace service',
        'Size of the answers.',
        'bytes',
      ],
      [
        'gateway_client_requests_total',
        'counter',
        'job service code',
        'Requests that the gateway passed on.',
      ],
      [
        'container_memory_working_set_bytes',
        'gauge',
        'cluster namespace pod node',
        'Memory in use that can’t be given back.',
        'bytes',
      ],
      [
        'container_memory_cache',
        'gauge',
        'cluster namespace pod node',
        'Memory that holds file contents.',
        'bytes',
      ],
      [
        'container_cpu_usage_seconds_total',
        'counter',
        'cluster namespace pod node',
        'Processor time used.',
        'seconds',
      ],
      [
        'container_network_receive_bytes_total',
        'counter',
        'cluster namespace pod',
        'Bytes received.',
        'bytes',
      ],
      [
        'container_network_transmit_bytes_total',
        'counter',
        'cluster namespace pod',
        'Bytes sent.',
        'bytes',
      ],
      ['kube_pod_info', 'gauge', 'cluster namespace pod (node)', 'Where each pod runs.'],
      ['node_memory_free_bytes', 'gauge', 'instance cluster', 'Free memory in bytes.', 'bytes'],
      [
        'node_cpu_seconds_total',
        'counter',
        'instance cluster mode',
        'Seconds the processors spent in each mode.',
        'seconds',
      ],
      [
        'node_disk_io_time_seconds_total',
        'counter',
        'instance device',
        'Seconds spent on disk work.',
        'seconds',
      ],
      ['payments_pool_waiting', 'gauge', 'service state', 'Payments that wait for a connection.'],
      ['checkout_orders_total', 'counter', 'job service', 'Orders placed.'],
      ['cache_hits_total', 'counter', 'service', 'Answers found in the cache.'],
      ['cache_misses_total', 'counter', 'service', 'Answers not found in the cache.'],
      ['app_build_info', 'gauge', 'service (version)', 'The version that runs.'],
      [
        'process_resident_memory_bytes',
        'gauge',
        'job service pod',
        'Memory of the process.',
        'bytes',
      ],
      ['go_goroutines', 'gauge', 'job service pod', 'Goroutines that exist now.'],
      [
        'go_gc_duration_seconds',
        'summary',
        'service',
        'How long the program stood still.',
        'seconds',
      ],
      ['queue_depth', 'unknown', 'service', ''],
      ['up', 'gauge', 'instance job', 'Target up.'],
      ...many(1_200, String).map((i): Row => [
        `batch_task_${i.padStart(4, '0')}_seconds`,
        'gauge',
        'job',
        'How long a task took.',
        'seconds',
      ]),
    ],
    24,
  ),
};

const FACTORY: StubSet = {
  values: {
    hall: ['north', 'south', 'west'],
    belt: ['belt-1', 'belt-2', 'belt-3', 'belt-4'],
    press: many(8, (i) => `press-${String(i + 1)}`),
    probe: many(18, (i) => `probe-${String(i + 1)}`),
    shift: ['early', 'late', 'night'],
    alloy: ['a-36', 'b-12'],
    firmware: ['4.1', '4.2'],
  },
  uses: { hall: 31, belt: 22, press: 9 },
  metrics: metricsOf(
    [
      ['press_strokes_total', 'counter', 'hall belt press shift', 'Strokes of each press.'],
      ['weld_duration_seconds', 'histogram', 'hall belt', 'How long a weld took.', 'seconds'],
      [
        'oven_temperature_celsius',
        'gauge',
        'hall belt probe',
        'Temperature in the ovens.',
        'celsius',
      ],
      ['paint_level_ratio', 'gauge', 'hall belt alloy', 'Paint left in the tanks.'],
      ['parts_rejected_total', 'counter', 'hall belt shift alloy', 'Parts that failed the check.'],
      ['press_firmware_info', 'gauge', 'press (firmware)', 'The firmware of each press.'],
      ['conveyor_speed_metres', 'gauge', 'hall belt', 'Speed of the belts.', 'metres'],
    ],
    6,
  ),
};

/** The first tenant has the shop, any other the factory. */
export const setOf = (tenant: string): StubSet => (tenant === 'demo' ? SHOP : FACTORY);
