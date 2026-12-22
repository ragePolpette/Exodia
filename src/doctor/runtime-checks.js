import { buildAgentRuntime } from "../agent-runtime/build-agent-runtime.js";
import { fail, pass, warn } from "./check-result.js";

const apiKeyVariable = (config) => config.agentRuntime.providers?.[config.agentRuntime.provider]?.apiKeyEnvVar;

async function checkClaudeCode(runtime, { probe }) {
  const results = [];
  try {
    const { capabilities, loggedIn, authMethod } = await runtime.inspectCli();
    results.push(pass("runtime", `Claude Code ${capabilities.version} supports every hardening flag`));
    results.push(
      loggedIn
        ? pass("runtime:auth", `signed in (${authMethod})`)
        : fail("runtime:auth", 'Claude Code is not signed in; run "claude" once with this user')
    );
  } catch (error) {
    return [fail("runtime", error.message)];
  }

  if (probe) {
    try {
      const usage = await runtime.probeCall();
      results.push(pass("runtime:probe", `live call answered in ${usage.durationMs}ms, cost $${usage.costUsd.toFixed(4)}`));
    } catch (error) {
      results.push(fail("runtime:probe", error.message));
    }
  }
  return results;
}

export async function checkRuntime(config, { probe = false, processEnv = process.env } = {}) {
  const { agentRuntime } = config;
  if (!agentRuntime?.enabled || agentRuntime.provider === "mock") {
    return [warn("runtime", "no live agent runtime: analysis is heuristic or mocked")];
  }
  if (agentRuntime.provider === "claude-code") {
    const runtime = buildAgentRuntime(agentRuntime, undefined, {
      fallbackWorkspaceRoot: config.execution?.workspaceRoot,
      processEnv
    });
    return checkClaudeCode(runtime, { probe });
  }

  const results = [];
  const keyVariable = apiKeyVariable(config);
  if (keyVariable) {
    results.push(
      processEnv[keyVariable]
        ? pass("runtime", `${agentRuntime.provider}: ${keyVariable} is set`)
        : fail("runtime", `${agentRuntime.provider}: ${keyVariable} is not set`)
    );
  } else {
    results.push(warn("runtime", `${agentRuntime.provider}: configured, availability is not checked by doctor`));
  }
  if (agentRuntime.budget?.maxUsdPerRun > 0) {
    results.push(warn("runtime:budget", `${agentRuntime.provider} does not report costs, maxUsdPerRun has no effect`));
  }
  if (probe) {
    results.push(warn("runtime:probe", `--probe is available for claude-code only, not for ${agentRuntime.provider}`));
  }
  return results;
}
