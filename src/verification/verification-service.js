import { assertAuditVerdict, assertVerificationStatus } from "../contracts/harness-contracts.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildRuntimeProcessEnv } from "../agent-runtime/runtime-process-policy.js";
import { isInsidePaths, listChangedPaths, normalizeGitPath, runGit } from "../process/run-git.js";
import { readAddedLines, readChangedEntries } from "../process/read-change.js";
import { runUntrusted } from "../process/run-untrusted.js";
import { findSecrets } from "../security/secret-scan.js";
import { scanWorkspace } from "../security/public-hygiene.js";
import { createRunCancelledError } from "../agent-runtime/runtime-usage-ledger.js";
import { reviewTests } from "./test-cases.js";
import { resolveNodeToolCommand } from "./resolve-node-tool.js";

const branchNamePattern = /^[A-Za-z0-9]+(?:[/-][A-Za-z0-9]+)*$/;
const maxQuotedOutput = 240;
const maxNamedPlaces = 5;
const defaultPreflightTimeoutMs = 300000;
const defaultPreflightMaxBufferBytes = 10 * 1024 * 1024;
// What build and test tools commonly need and what holds no secret. The rest has to be named in the config.
const preflightEnvKeys = [
  "LANG", "LC_ALL", "TZ", "USER", "LOGNAME", "SHELL", "TERM", "CI",
  "JAVA_HOME", "DOTNET_ROOT", "DOTNET_CLI_HOME", "ANDROID_HOME", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME", "NVM_DIR",
  "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData", "CommonProgramFiles", "SystemDrive", "PUBLIC",
  "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"
];
const defaultDiffGate = {
  maxFiles: 25,
  maxChangedLines: 1000
};

function positiveNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

// With -z and without renames every entry is "added<TAB>deleted<TAB>path".
/** Added and deleted lines per path; both are null for a file git takes for binary. */
function parseNumstatZ(output) {
  return output
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const [added, deleted, ...rest] = entry.split("\t");
      const count = (value) => (value === "-" ? null : Number(value) || 0);
      return { path: normalizeGitPath(rest.join("\t")), added: count(added), deleted: count(deleted) };
    });
}

/** Lines of the patch of one file, without its header. */
function countPatchLines(patch) {
  const lines = patch.slice(patch.indexOf("\n@@")).split("\n");
  const count = (sign) => lines.filter((line) => line.startsWith(sign)).length;
  return { added: count("+"), deleted: count("-") };
}

function countLines(content) {
  if (!content) {
    return 0;
  }

  const lines = content.split(/\r?\n/);
  return lines.at(-1) === "" ? lines.length - 1 : lines.length;
}

function isAllowedCommand(command, args, allowedPrefixes) {
  if (!Array.isArray(allowedPrefixes) || allowedPrefixes.length === 0) {
    return false;
  }

  const sequence = [command, ...args];
  return allowedPrefixes.some((prefix) =>
    Array.isArray(prefix) &&
    prefix.length > 0 &&
    prefix.every((segment, index) => sequence[index] === segment)
  );
}

function normalizeStatus(status) {
  assertVerificationStatus(status);
  return status;
}

function hasConcreteTarget(value) {
  const normalized = `${value ?? ""}`.trim();
  return normalized && normalized !== "unknown" && normalized !== "UNKNOWN";
}

function isPathInside(basePath, candidatePath) {
  const relativePath = path.relative(basePath, candidatePath);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

function decorateResult(base, extras = {}) {
  return {
    ...base,
    auditVerdict: extras.auditVerdict ?? base.auditVerdict ?? "",
    auditSummary: extras.auditSummary ?? base.auditSummary ?? "",
    auditIssues: extras.auditIssues ?? base.auditIssues ?? [],
    refinementRequests: extras.refinementRequests ?? base.refinementRequests ?? [],
    refinementIterations: extras.refinementIterations ?? base.refinementIterations ?? 0,
    refinedDecision: extras.refinedDecision ?? base.refinedDecision ?? null,
    analysisArtifact: extras.analysisArtifact ?? base.analysisArtifact ?? null
  };
}

export class VerificationService {
  constructor(config = {}, { abortSignal = null, childRegistry = null, runGitHooks = false } = {}) {
    this.abortSignal = abortSignal;
    this.childRegistry = childRegistry;
    this.runGitHooks = runGitHooks;
    this.config = {
      enabled: config.enabled ?? true,
      minConfidence: config.minConfidence ?? 0.75,
      maxCommitMessageLength: config.maxCommitMessageLength ?? 120,
      maxPullRequestTitleLength: config.maxPullRequestTitleLength ?? 120,
      allowedPathPrefixesByRepo: config.allowedPathPrefixesByRepo ?? {},
      allowDeletedTestFiles: config.allowDeletedTestFiles === true,
      preflightCommands: config.preflightCommands ?? [],
      allowNoChecks: config.allowNoChecks === true,
      allowedCommandPrefixes: config.allowedCommandPrefixes ?? [],
      envPassthrough: Array.isArray(config.envPassthrough) ? config.envPassthrough : [],
      preflightTimeoutMs: positiveNumber(config.preflightTimeoutMs, defaultPreflightTimeoutMs),
      preflightMaxBufferBytes: positiveNumber(config.preflightMaxBufferBytes, defaultPreflightMaxBufferBytes),
      diffGate: {
        enabled: config.diffGate?.enabled ?? true,
        maxFiles: positiveNumber(config.diffGate?.maxFiles, defaultDiffGate.maxFiles),
        maxChangedLines: positiveNumber(config.diffGate?.maxChangedLines, defaultDiffGate.maxChangedLines)
      },
      secretScan: {
        enabled: config.secretScan?.enabled !== false,
        allowedValues: Array.isArray(config.secretScan?.allowedValues) ? config.secretScan.allowedValues : []
      },
      sensitiveScan: config.sensitiveScan ?? { enabled: false }
    };
  }

  buildResult(item, status, reason, payload = {}, extras = {}) {
    const normalizedStatus = normalizeStatus(status);
    return decorateResult(
      {
        ticketKey: item.ticket.key,
        projectKey: item.ticket.projectKey,
        productTarget: item.decision.product_target,
        repoTarget: item.decision.repo_target,
        status: normalizedStatus,
        reason,
        branchName: payload.branchName ?? "",
        commitMessage: payload.commitMessage ?? "",
        pullRequestTitle: payload.pullRequestTitle ?? ""
      },
      extras
    );
  }

  applyAuditVerdict(item, payload, result, audit = null, extras = {}) {
    if (!audit) {
      return decorateResult(result, extras);
    }

    assertAuditVerdict(audit.verdict);
    const auditExtras = {
      ...extras,
      auditVerdict: audit.verdict,
      auditSummary: audit.summary ?? "",
      auditIssues: audit.issues ?? [],
      refinementRequests: audit.refinementRequests ?? []
    };

    if (audit.verdict === "blocked") {
      return this.buildResult(
        item,
        "blocked",
        audit.summary || "audit blocked the proposal",
        payload,
        auditExtras
      );
    }

    if (audit.verdict === "needs_refinement") {
      return this.buildResult(
        item,
        result.status === "blocked" ? "blocked" : "needs_review",
        audit.summary || "audit requires refinement before implementation",
        payload,
        auditExtras
      );
    }

    return decorateResult(result, auditExtras);
  }

  verify(item, payload) {
    const { ticket, decision } = item;
    const branchName = payload.branchName ?? "";
    const commitMessage = payload.commitMessage ?? "";
    const pullRequestTitle = payload.pullRequestTitle ?? "";

    if (decision.status_decision === "blocked" || decision.status_decision === "not_feasible") {
      return this.buildResult(item, "blocked", decision.short_reason || `the analysis marks the ticket as ${decision.status_decision}`, payload);
    }

    if (decision.status_decision === "feasible_low_confidence") {
      return this.buildResult(item, "needs_review", decision.short_reason || "the analysis is not sure enough to go on", payload);
    }

    if (!decision.product_target || decision.product_target === "unknown") {
      return this.buildResult(item, "blocked", "verification requires a concrete product target", payload);
    }

    if (!decision.repo_target || decision.repo_target === "UNKNOWN") {
      return this.buildResult(item, "blocked", "verification requires a concrete repository target", payload);
    }

    if (
      hasConcreteTarget(ticket.productTarget) &&
      ticket.productTarget !== decision.product_target
    ) {
      return this.buildResult(
        item,
        "needs_review",
        `ticket product target (${ticket.productTarget}) conflicts with triage target (${decision.product_target})`,
        payload
      );
    }

    if (hasConcreteTarget(ticket.repoTarget) && ticket.repoTarget !== decision.repo_target) {
      return this.buildResult(
        item,
        "needs_review",
        `ticket repository target (${ticket.repoTarget}) conflicts with triage target (${decision.repo_target})`,
        payload
      );
    }

    if ((decision.confidence ?? 0) < this.config.minConfidence) {
      return this.buildResult(
        item,
        "needs_review",
        `the plan has a confidence of ${decision.confidence ?? 0}, verification requires confidence >= ${this.config.minConfidence}`,
        payload
      );
    }

    if (!branchName || !branchNamePattern.test(branchName)) {
      return this.buildResult(item, "blocked", "planned branch name is not policy-compliant", payload);
    }

    if (!commitMessage || commitMessage.includes("\n")) {
      return this.buildResult(item, "blocked", "commit message must stay on a single line", payload);
    }

    if (commitMessage.length > this.config.maxCommitMessageLength) {
      return this.buildResult(
        item,
        "blocked",
        `commit message exceeds ${this.config.maxCommitMessageLength} characters`,
        payload
      );
    }

    if (!pullRequestTitle || pullRequestTitle.includes("\n")) {
      return this.buildResult(item, "blocked", "pull request title must stay on a single line", payload);
    }

    if (pullRequestTitle.length > this.config.maxPullRequestTitleLength) {
      return this.buildResult(
        item,
        "blocked",
        `pull request title exceeds ${this.config.maxPullRequestTitleLength} characters`,
        payload
      );
    }

    return this.buildResult(item, "approved", "verification approved execution payload", payload);
  }

  resolveAllowedPathPrefixes(repoTarget) {
    const entries = this.config.allowedPathPrefixesByRepo ?? {};
    const explicit = entries[repoTarget] ?? entries.default ?? [];
    return explicit.map((value) => normalizeGitPath(`${value ?? ""}`.trim()).replace(/\/+$/, "")).filter(Boolean);
  }

  async collectChangedPaths(workspaceRoot) {
    try {
      return await listChangedPaths(workspaceRoot);
    } catch (error) {
      throw new Error(
        `verification path policy requires a readable git workspace at ${workspaceRoot}: ${error.message}`,
        { cause: error }
      );
    }
  }

  /**
   * Every check compares with HEAD, so a commit made by the agent or by a test would escape them
   * all. The branch must still be where Exodia started from.
   */
  async enforceStartingPoint({ item, workspaceRoot, payload }) {
    if (!payload.startSha) {
      return null;
    }

    const [head, branchName] = await Promise.all([
      runGit(workspaceRoot, ["rev-parse", "HEAD"]),
      runGit(workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"])
    ]);
    if (head === payload.startSha && branchName === payload.branchName) {
      return null;
    }
    return this.buildResult(
      item,
      "blocked",
      `the branch moved during the work: commits Exodia did not make are never published (expected ${payload.branchName} at ${payload.startSha.slice(0, 12)}, found ${branchName} at ${head.slice(0, 12)})`,
      payload
    );
  }

  async enforcePathPolicy({ item, workspaceRoot, payload, executionMode = "" }) {
    const repoTarget = item.decision.repo_target;
    const allowedPrefixes = this.resolveAllowedPathPrefixes(repoTarget);
    if (allowedPrefixes.length === 0 && executionMode === "real") {
      return this.buildResult(
        item,
        "blocked",
        `path policy denies all changes: no allowedPathPrefixesByRepo entry for ${repoTarget}`,
        payload
      );
    }

    let changedPaths;
    try {
      changedPaths = await this.collectChangedPaths(workspaceRoot);
    } catch (error) {
      // Dry-run workspaces without git have nothing to commit, so an empty allowlist has nothing to deny.
      if (allowedPrefixes.length === 0) {
        return null;
      }
      throw error;
    }

    const disallowedPaths = changedPaths.filter((entry) => !isInsidePaths(entry, allowedPrefixes));

    if (disallowedPaths.length === 0) {
      return null;
    }

    return this.buildResult(
      item,
      "blocked",
      allowedPrefixes.length === 0
        ? `changed paths outside allowlist (no allowedPathPrefixesByRepo entry for ${repoTarget}): ${disallowedPaths.join(", ")}`
        : `changed paths outside allowlist: ${disallowedPaths.join(", ")}`,
      payload
    );
  }

  /**
   * Looks at what would be committed, and not only at where it is. `testNotes` say what the change
   * takes away from the tests without deleting a file: a person should read that first.
   */
  async reviewChange({ item, workspaceRoot, payload, executionMode = "" }) {
    const prefixes = this.resolveAllowedPathPrefixes(item.decision.repo_target);
    if (prefixes.length === 0) {
      return { result: null };
    }

    try {
      const { entries, linkProblem } = await readChangedEntries(workspaceRoot, prefixes);
      if (linkProblem) {
        return { result: this.buildResult(item, "blocked", linkProblem, payload) };
      }

      const { deleted, weakened } = await reviewTests(workspaceRoot, entries);
      if (deleted.length > 0 && !this.config.allowDeletedTestFiles) {
        const reason = `the change deletes tests: ${deleted.join(", ")}; a person has to decide that`;
        return { result: { ...this.buildResult(item, "blocked", reason, payload), needsHuman: true } };
      }

      const secrets = this.config.secretScan.enabled
        ? findSecrets(await readAddedLines(workspaceRoot, prefixes), this.config.secretScan)
        : [];
      if (secrets.length > 0) {
        const places = secrets.slice(0, maxNamedPlaces).map((entry) => `${entry.path}:${entry.line} (${entry.kind})`);
        return { result: this.buildResult(item, "blocked", `secret scan failed: ${places.join(", ")}`, payload) };
      }
      return { result: null, testNotes: [...deleted.map((entry) => `${entry}: deleted`), ...weakened] };
    } catch (error) {
      if (executionMode === "real") {
        throw new Error(`the change could not be read at ${workspaceRoot}: ${error.message}`, { cause: error });
      }
      return { result: null };
    }
  }

  /** `paths` limits the summary to what will be committed. */
  async collectDiffSummary(workspaceRoot, { paths = null } = {}) {
    const run = (args) => runGit(workspaceRoot, ["--literal-pathspecs", ...args], { raw: true });
    const scope = paths ? ["--", ...paths] : [];
    const diff = ["diff", "--text", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=dirty"];
    const hasHead = await run(["rev-parse", "--verify", "HEAD"]).then(() => true, () => false);
    const tracked = hasHead ? parseNumstatZ(await run([...diff, "--numstat", "-z", "HEAD", ...scope])) : [];
    // The worktree can declare any file binary, and --numstat believes it: those are counted by hand.
    for (const file of tracked.filter(({ added }) => added === null)) {
      Object.assign(file, countPatchLines(await run([...diff, "HEAD", "--", file.path])));
    }
    const statText = hasHead ? (await run([...diff, "--stat", "HEAD", ...scope])).trimEnd() : "";
    const untrackedPaths = (await run(["ls-files", "--others", "--exclude-standard", "-z", ...scope]))
      .split("\0")
      .filter(Boolean);
    const untracked = [];
    for (const entry of untrackedPaths) {
      const content = await readFile(path.join(workspaceRoot, entry), "utf8").catch(() => "");
      untracked.push({ path: entry, added: countLines(content), deleted: 0 });
    }

    const files = [...tracked, ...untracked];
    const changedLines = files.reduce((total, file) => total + file.added + file.deleted, 0);
    const stat = [
      statText,
      ...untracked.map((file) => ` ${file.path} | ${file.added} + (new file)`),
      `${files.length} file(s) changed, ${changedLines} line(s) changed`
    ]
      .filter(Boolean)
      .join("\n");

    return { files, changedLines, stat };
  }

  async enforceDiffGate({ item, workspaceRoot, payload, executionMode = "", paths = null }) {
    if (this.config.diffGate.enabled === false) {
      return { result: null, diffStat: "" };
    }

    let summary;
    try {
      summary = await this.collectDiffSummary(workspaceRoot, { paths });
    } catch (error) {
      if (executionMode === "real") {
        throw new Error(`diff gate requires a readable git workspace at ${workspaceRoot}: ${error.message}`, {
          cause: error
        });
      }
      return { result: null, diffStat: "" };
    }

    const { maxFiles, maxChangedLines } = this.config.diffGate;
    if (summary.files.length > maxFiles) {
      return {
        diffStat: summary.stat,
        result: this.buildResult(
          item,
          "blocked",
          `diff gate: ${summary.files.length} changed files exceed the limit of ${maxFiles}`,
          payload
        )
      };
    }

    if (summary.changedLines > maxChangedLines) {
      return {
        diffStat: summary.stat,
        result: this.buildResult(
          item,
          "blocked",
          `diff gate: ${summary.changedLines} changed lines exceed the limit of ${maxChangedLines}`,
          payload
        )
      };
    }

    return { result: null, diffStat: summary.stat };
  }

  async runPreflightCommands({ item, workspaceRoot, payload, executionMode = "" }) {
    const resolvedWorkspaceRoot = path.resolve(workspaceRoot);
    const activeCommands = this.config.preflightCommands.filter((command) => command?.enabled !== false);
    const hasAllowlist =
      Array.isArray(this.config.allowedCommandPrefixes) && this.config.allowedCommandPrefixes.length > 0;

    if (executionMode === "real" && !hasAllowlist) {
      return this.buildResult(
        item,
        "blocked",
        "real execution requires a non-empty verification.allowedCommandPrefixes allowlist",
        payload
      );
    }

    if (activeCommands.length > 0 && !hasAllowlist) {
      return this.buildResult(
        item,
        "blocked",
        "preflight commands require a non-empty verification.allowedCommandPrefixes allowlist",
        payload
      );
    }

    for (const command of this.config.preflightCommands) {
      if (command?.enabled === false) {
        continue;
      }

      const label = command.label ?? command.command ?? "unnamed preflight command";
      const args = Array.isArray(command.args) ? command.args : [];
      const allowedExitCodes = Array.isArray(command.allowedExitCodes)
        ? command.allowedExitCodes
        : [0];

      if (!isAllowedCommand(command.command, args, this.config.allowedCommandPrefixes)) {
        return this.buildResult(
          item,
          "blocked",
          `preflight command is not allowed by policy (${label})`,
          payload
        );
      }

      const resolvedCommandCwd = command.cwd
        ? path.resolve(resolvedWorkspaceRoot, command.cwd)
        : resolvedWorkspaceRoot;

      if (!isPathInside(resolvedWorkspaceRoot, resolvedCommandCwd)) {
        return this.buildResult(
          item,
          "blocked",
          `preflight command cwd escapes workspace root (${label})`,
          payload
        );
      }

      const executable = resolveNodeToolCommand(command.command, args);
      if (!executable.command) {
        return this.buildResult(item, "blocked", `preflight command was not found on PATH (${label})`, payload);
      }
      const outcome = await runUntrusted({
        hooks: this.runGitHooks,
        ...executable,
        cwd: resolvedCommandCwd,
        env: buildRuntimeProcessEnv({
          providerConfig: { envPassthrough: [...preflightEnvKeys, ...this.config.envPassthrough] }
        }),
        timeoutMs: positiveNumber(command.timeoutMs, this.config.preflightTimeoutMs),
        maxOutputBytes: this.config.preflightMaxBufferBytes,
        signal: this.abortSignal,
        childRegistry: this.childRegistry
      });
      if (outcome.incident) {
        throw outcome.incident;
      }
      if (this.abortSignal?.aborted) {
        throw createRunCancelledError({ phase: "preflight" });
      }

      if (outcome.timedOut) {
        // A busy machine is enough for this: the ticket gets another chance.
        return {
          ...this.buildResult(item, "blocked", `preflight command timed out (${label})`, payload),
          reasonCode: "preflight_timeout"
        };
      }

      if (outcome.outputLimitExceeded) {
        return this.buildResult(item, "blocked", `preflight command exceeded the output limit (${label})`, payload);
      }

      if (outcome.exitCode === null || !allowedExitCodes.includes(outcome.exitCode)) {
        const output = [outcome.stdout, outcome.stderr, outcome.spawnError?.message]
          .filter(Boolean)
          .join(" ")
          .trim()
          // Test runners say at the end what failed.
          .slice(-maxQuotedOutput);

        return {
          ...this.buildResult(
            item,
            "blocked",
            output ? `preflight command failed (${label}): ${output}` : `preflight command failed (${label})`,
            payload
          ),
          ...(outcome.spawnError ? { reasonCode: "preflight_not_started" } : {})
        };
      }
    }

    return null;
  }

  async enforceSensitiveScan({ item, workspaceRoot, payload }, isRelevant = () => true) {
    const scanWorkspaceRoot = this.config.sensitiveScan?.workspaceRoot || workspaceRoot;
    const scanResult = await scanWorkspace(scanWorkspaceRoot, this.config.sensitiveScan);
    const issues = scanResult.issues.filter((issue) => isRelevant(normalizeGitPath(issue.filePath)));
    if (issues.length === 0) {
      return null;
    }

    const topIssues = issues
      .slice(0, 3)
      .map((issue) => `${issue.filePath}: ${issue.reason}`)
      .join(", ");
    return this.buildResult(item, "blocked", `public hygiene scan failed: ${topIssues}`, payload);
  }

  /**
   * The commands ran code of the target, which may have changed what the first checks saw. Only
   * the allowed paths count here: reports left elsewhere are not committed and are removed later.
   */
  async recheckAfterCommands(request) {
    const startResult = await this.enforceStartingPoint(request);
    if (startResult) {
      return { result: startResult };
    }

    const allowedPrefixes = this.resolveAllowedPathPrefixes(request.item.decision.repo_target);
    const changedPaths = await this.collectChangedPaths(request.workspaceRoot).catch((error) => {
      // Only a dry run may look at a directory that is not a git worktree: it commits nothing.
      if (request.executionMode === "real") {
        throw error;
      }
      return [];
    });
    const paths = changedPaths.filter((entry) => isInsidePaths(entry, allowedPrefixes));
    if (paths.length === 0) {
      return { result: null };
    }

    const review = await this.reviewChange(request);
    const result =
      review.result ??
      (await this.enforceSensitiveScan(request, (filePath) => isInsidePaths(filePath, allowedPrefixes)));
    return result ? { result } : { ...review, ...(await this.enforceDiffGate({ ...request, paths })) };
  }

  async runPreflight({ item, workspaceRoot, payload, executionMode = "" }) {
    const request = { item, workspaceRoot, payload, executionMode };
    const earlyResult =
      (await this.enforceStartingPoint(request)) ??
      (await this.enforceSensitiveScan(request)) ??
      (await this.enforcePathPolicy(request));
    if (earlyResult) {
      return earlyResult;
    }
    const review = await this.reviewChange(request);
    if (review.result) {
      return review.result;
    }

    const diffGate = await this.enforceDiffGate(request);
    if (diffGate.result) {
      return { ...diffGate.result, diffStat: diffGate.diffStat };
    }

    const commandResult = await this.runPreflightCommands(request);
    if (commandResult) {
      return { ...commandResult, diffStat: diffGate.diffStat };
    }

    const recheck = this.config.preflightCommands.length > 0 ? await this.recheckAfterCommands(request) : { result: null };
    const diffStat = recheck.diffStat || diffGate.diffStat;
    const testNotes = recheck.testNotes ?? review.testNotes ?? [];
    return { ...(recheck.result ?? this.buildResult(item, "approved", "preflight checks passed", payload)), diffStat, testNotes };
  }
}
