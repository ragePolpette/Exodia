import { LlmMemoryAdapter } from "./llm-memory-adapter.js";
import { McpLlmMemoryAdapter } from "./llm-memory-mcp-adapter.js";
import { ResilientLlmMemoryAdapter } from "./resilient-llm-memory-adapter.js";

export function buildGenericAdapters({ config, mcpClient, logger, runId, silent = false }) {
  return {
    llmMemory: {
      mock: () => new LlmMemoryAdapter(config.adapters.llmMemory.mock),
      mcp: () => {
        const primaryAdapter = new McpLlmMemoryAdapter({
          ...config.adapters.llmMemory.mcp,
          redaction: config.security?.redaction,
          runId,
          client: mcpClient
        });

        if (config.adapters.llmMemory.mcp?.fallbackToMockOnError === false) {
          return primaryAdapter;
        }

        return new ResilientLlmMemoryAdapter({ primaryAdapter, logger, dryRun: silent });
      }
    }
  };
}
