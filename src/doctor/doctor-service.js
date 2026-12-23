import { createBridgeEnv } from "../security/bridge-credentials.js";
import { fail, pass } from "./check-result.js";
import { checkMcpServers } from "./mcp-checks.js";
import { checkRuntime } from "./runtime-checks.js";
import { checkGitIdentity, checkTargetChecks } from "./target-checks.js";
import { checkExecutionPolicies, checkGit, checkWorkspace } from "./workspace-checks.js";

const minimumNodeMajor = 22;

function checkNode(version) {
  return Number(version.split(".")[0]) >= minimumNodeMajor
    ? pass("node", `node ${version}`)
    : fail("node", `node ${version} is too old, ${minimumNodeMajor} or later is required`);
}

async function checkTarget(config) {
  const workspace = await checkWorkspace(config);
  return [workspace, ...(await checkGitIdentity(config)), ...(await checkTargetChecks(config, workspace))];
}

export async function runDoctor(
  config,
  { probe = false, processEnv = process.env, cwd = process.cwd(), listTools, nodeVersion = process.versions.node } = {}
) {
  const groups = await Promise.all([
    checkNode(nodeVersion),
    checkGit(),
    checkRuntime(config, { probe, processEnv }),
    checkTarget(config),
    checkExecutionPolicies(config),
    checkMcpServers(config, { cwd, processEnv: createBridgeEnv(processEnv), listTools })
  ]);
  const checks = groups.flat();

  return { status: checks.some((check) => check.status === "fail") ? "failed" : "passed", checks };
}

export function renderDoctorReport(result) {
  const count = (status) => result.checks.filter((check) => check.status === status).length;
  return [
    "Exodia Doctor",
    `Status: ${result.status} (${count("pass")} passed, ${count("warn")} warnings, ${count("fail")} failed)`,
    ...result.checks.map((check) => `- ${check.status.toUpperCase()} ${check.name}: ${check.detail}`)
  ].join("\n");
}
