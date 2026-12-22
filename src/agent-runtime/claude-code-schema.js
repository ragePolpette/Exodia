import { buildPhaseOutputSchema } from "./codex-cli-wrapper.js";
import {
  analysisFeasibilities,
  analysisStatuses,
  auditVerdicts,
  implementationStatuses,
  implementationVerificationStatuses
} from "./agent-runtime-contracts.js";

const enumsByPhase = {
  analysis: { status: analysisStatuses, feasibility: analysisFeasibilities },
  audit: { verdict: auditVerdicts },
  implementation: { status: implementationStatuses },
  implementation_verification: { status: implementationVerificationStatuses }
};

export function buildClaudeCodeSchema(phase) {
  const { $schema: _dialect, ...schema } = buildPhaseOutputSchema(phase);
  const properties = { ...schema.properties };
  for (const [name, values] of Object.entries(enumsByPhase[phase] ?? {})) {
    properties[name] = { type: "string", enum: [...values] };
  }
  return { ...schema, properties };
}
