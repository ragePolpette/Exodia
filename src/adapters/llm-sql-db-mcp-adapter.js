export class McpLlmSqlDbAdapter {
  constructor(options = {}) {
    this.options = options;
    this.client = options.client;
    this.kind = "mcp";
  }

  async recordRun(summary) {
    if (!this.options.enabled) {
      return {
        runId: `disabled-${Date.now()}`,
        mode: summary.mode,
        stored: false
      };
    }

    const operation = this.options.operations?.recordRun ?? {};
    if (operation.enabled !== true || !operation.sql || !operation.targetId) {
      return {
        runId: `disabled-${Date.now()}`,
        mode: summary.mode,
        stored: false,
        note: "record run persistence is disabled by local config"
      };
    }

    const runId = `exodia-run-${Date.now()}`;

    return this.client.request({
      server: this.options.server,
      action: "recordHarnessRun",
      payload: {
        targetId: operation.targetId,
        sql: operation.sql,
        runId,
        mode: summary.mode,
        parameters: {
          runId,
          mode: summary.mode,
          dryRun: summary.dryRun,
          ticketCount: summary.ticketCount,
          recordedAt: new Date().toISOString()
        }
      }
    });
  }

  async runDiagnosticQuery(request) {
    const database = request.database ?? this.options.defaultDatabase ?? "prod";
    if (!this.options.enabled) {
      return {
        used: false,
        source: "mcp",
        database,
        rows: [],
        summary: ""
      };
    }

    const target = this.options.targets?.[database];
    if (!target) {
      throw new Error(`Unknown SQL diagnostic database "${database}": use one of ${Object.keys(this.options.targets ?? {}).join(", ")}`);
    }

    return this.client.request({
      server: this.options.server,
      action: "runDiagnosticQuery",
      payload: {
        database,
        targetId: target.targetId ?? "",
        phase: request.phase,
        ticketKey: request.ticketKey,
        query: request.query ?? request.statement,
        parameters: request.parameters ?? {},
        maxRows: request.maxRows ?? target.maxRows
      }
    });
  }
}
