/** The log page's API: the lines come before the volume, and that before what is beside them (T09 §4.10). */
import type { Api } from '../../api/Api';
import type { LogFieldsApi } from '../../api/logFields';
import { withOwn, type ReadGate } from '../query/readGate';

/** The API with the page's reads behind the gate. */
export function gatedApi(api: Api, gate: ReadGate): Api {
  const own: Partial<Api> = {
    queryLogs: (tenant, req, signal) =>
      gate.run(0, signal, () => api.queryLogs(tenant, req, signal)),
    queryVolume: (tenant, req, signal) =>
      gate.run(1, signal, () => api.queryVolume(tenant, req, signal)),
    queryPatterns: (tenant, req, signal) =>
      gate.run(1, signal, () => api.queryPatterns(tenant, req, signal)),
    logLabels: (tenant, req, signal) =>
      gate.run(2, signal, () => api.logLabels(tenant, req, signal)),
    logLabelValues: (tenant, name, req, signal) =>
      gate.run(2, signal, () => api.logLabelValues(tenant, name, req, signal)),
    logFields: async (): Promise<LogFieldsApi> => {
      const f = await api.logFields();
      return {
        begin: (tenant, req, signal) => gate.run(0, signal, () => f.begin(tenant, req, signal)),
        fields: (tenant, req, signal) => gate.run(1, signal, () => f.fields(tenant, req, signal)),
        values: (tenant, req, signal) => gate.run(2, signal, () => f.values(tenant, req, signal)),
        places: (tenant, req, signal) => gate.run(2, signal, () => f.places(tenant, req, signal)),
      };
    },
  };
  return withOwn(api, own);
}
