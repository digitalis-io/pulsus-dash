/** The routing routes (#764 §3) for `HttpApi`. */
import type { Client } from 'openapi-fetch';
import type { paths } from '../gen/schema';
import {
  ApiError,
  PolicyConflictError,
  type NotificationPolicy,
  type PolicyImport,
  type PolicySaveResult,
  type PolicyTree,
  type RoutingDestinations,
  type RoutingDestinationsRequest,
  type RoutingSimulateRequest,
  type RoutingSimulation,
} from '../types';
import { call, sig } from './contacts';

const POLICY = '/api/dash/v1/alerting/notification-policy';
const ROUTING = '/api/dash/v1/alerting/routing';

export class HttpRouting {
  constructor(private readonly client: Client<paths>) {}

  get(signal?: AbortSignal): Promise<NotificationPolicy> {
    return call(() => this.client.GET(POLICY, sig(signal)));
  }

  /** `newRoutes=asWritten`: nothing the user did not change is filled in. */
  save(etag: string, body: PolicyTree): Promise<PolicySaveResult> {
    return call(
      () =>
        this.client.PUT(POLICY, {
          params: { header: { 'If-Match': `"${etag}"` }, query: { newRoutes: 'asWritten' } },
          body,
        }),
      (current: NotificationPolicy) => new PolicyConflictError(current),
    );
  }

  import(_yaml: string, _signal?: AbortSignal): Promise<PolicyImport> {
    return Promise.reject(new ApiError('notImplemented', 'not built yet'));
  }

  export(): Promise<string> {
    return Promise.reject(new ApiError('notImplemented', 'not built yet'));
  }

  destinations(
    body: RoutingDestinationsRequest,
    signal?: AbortSignal,
  ): Promise<RoutingDestinations> {
    return call(() => this.client.POST(`${ROUTING}/destinations`, { body, ...sig(signal) }));
  }

  simulate(body: RoutingSimulateRequest, signal?: AbortSignal): Promise<RoutingSimulation> {
    return call(() => this.client.POST(`${ROUTING}/simulate`, { body, ...sig(signal) }));
  }
}
