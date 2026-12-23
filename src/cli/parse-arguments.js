import { describeSuggestion } from "../config/suggest-name.js";

const runs = ["run", "triage", "execute"];

export const commands = {
  run: "triage and execution",
  triage: "triage only, with its report",
  execute: "triage and execution, with the execution report",
  audit: "public hygiene scan for tracked source, tests and config",
  review: "publish-readiness review for docs, examples and hygiene",
  questions: "list pending human-in-the-loop questions",
  monitor: "aggregate local run summaries and JSONL logs",
  doctor: "check node, git, agent runtime, target worktree, policies and MCP servers",
  cycle: "one unattended cycle: open pull requests first, then new tickets",
  serve: "repeat the cycle every unattended.intervalMinutes, with a loopback admin interface",
  "schedule-run": "run a configured manual scheduling profile with a lock file"
};

// `value` names the argument an option takes, `for` the commands that use it: every one without it.
const options = {
  "--config": { key: "configPath", value: "<path>", help: "config json path" },
  "--dry-run": { key: "dryRun", set: true, for: [...runs, "cycle", "serve"], help: "force safe mode" },
  "--real-run": {
    key: "dryRun",
    set: false,
    for: [...runs, "cycle", "serve"],
    help: "disable dry-run and allow config to request real execution"
  },
  "--execution-enabled": { key: "executionEnabled", set: true, for: [...runs, "cycle", "serve"], help: "force execution on" },
  "--execution-disabled": { key: "executionEnabled", set: false, for: [...runs, "cycle", "serve"], help: "force execution off" },
  "--report": { key: "report", value: "<name>", for: runs, oneOf: ["default", "execution", "final"], help: "default | execution | final" },
  "--limit": { key: "limit", value: "<n>", for: ["monitor"], number: true, help: "number of recent runs for monitor" },
  "--profile": { key: "profile", value: "<name>", for: ["schedule-run"], help: "scheduling profile name for schedule-run" },
  "--ignore-lock": { key: "ignoreLock", set: true, for: [...runs, "schedule-run"], help: "bypass run lock protection" },
  "--probe": { key: "probe", set: true, for: ["doctor"], help: "also make one minimal paid runtime call" },
  "--json": { key: "json", set: true, for: ["doctor", "cycle"], help: "machine-readable output" },
  "--help": { key: "help", set: true, help: "show this help" },
  "--version": { key: "version", set: true, help: "show the version" }
};
const shortOptions = { "-h": "--help", "-v": "--version" };

/** A mistake on the command line: nothing is started and the exit code is 2. */
export class UsageError extends Error {
  constructor(message) {
    super(`${message}. "node src/cli.js --help" lists the commands and options`);
    this.name = "UsageError";
  }
}

function readValue(name, option, given, rest) {
  const value = given ?? rest.shift();
  if (value === undefined || value === "" || (given === undefined && value.startsWith("--"))) {
    throw new UsageError(`${name} needs a value: ${name} ${option.value}`);
  }
  if (option.oneOf && !option.oneOf.includes(value)) {
    throw new UsageError(`${name} must be one of ${option.oneOf.join(", ")}, not "${value}"${describeSuggestion(value, option.oneOf)}`);
  }
  if (option.number && !(Number.isInteger(Number(value)) && Number(value) > 0)) {
    throw new UsageError(`${name} must be a whole number above 0, not "${value}"`);
  }
  return option.number ? Number(value) : value;
}

/** Reads the command line. A name it does not know stops it: a mistyped `--dry-run` must not start real work. */
export function parseArguments(argv) {
  const result = {
    command: "",
    configPath: "./config/harness.config.example.json",
    dryRun: undefined,
    executionEnabled: undefined,
    report: undefined,
    limit: 20,
    profile: "",
    ignoreLock: false,
    probe: false,
    json: false,
    help: argv.length === 0,
    version: false
  };
  const rest = [...argv];
  const used = new Map();
  while (rest.length > 0) {
    const argument = rest.shift();
    if (!argument.startsWith("-")) {
      if (result.command) {
        throw new UsageError(`unexpected argument "${argument}" after the command ${result.command}`);
      }
      if (!Object.hasOwn(commands, argument)) {
        throw new UsageError(`unknown command "${argument}"${describeSuggestion(argument, Object.keys(commands))}`);
      }
      result.command = argument;
      continue;
    }

    const [, written, given] = /^([^=]*)(?:=(.*))?$/s.exec(argument);
    const name = shortOptions[written] ?? written;
    if (!Object.hasOwn(options, name)) {
      throw new UsageError(`unknown option "${written}"${describeSuggestion(written, Object.keys(options))}`);
    }
    const option = options[name];
    if (!option.value && given !== undefined) {
      throw new UsageError(`${name} takes no value`);
    }
    const value = option.value ? readValue(name, option, given, rest) : option.set;
    const contrary = [...used].find(([other]) => other !== name && options[other].key === option.key);
    if (contrary) {
      throw new UsageError(`${contrary[0]} and ${name} exclude each other`);
    }
    used.set(name, value);
    result[option.key] = value;
  }

  if (result.help || result.version) {
    return result;
  }
  if (!result.command) {
    throw new UsageError(`a command is missing before ${argv[0]}`);
  }
  for (const name of used.keys()) {
    const { for: users } = options[name];
    if (users && !users.includes(result.command)) {
      throw new UsageError(`${result.command} does not use ${name}`);
    }
  }
  return result;
}

function renderTable(rows) {
  const width = Math.max(...rows.map(([name]) => name.length)) + 2;
  return rows.map(([name, text]) => `  ${name.padEnd(width)}${text}`);
}

export function renderHelp() {
  const example = "--config ./config/harness.config.example.json";
  return [
    "Usage:",
    "  node src/cli.js <command> [options]",
    "",
    "Commands:",
    ...renderTable(Object.entries(commands)),
    "",
    "Options:",
    ...renderTable(
      Object.entries(options).map(([name, { value, help, for: users }]) => [
        value ? `${name} ${value}` : name,
        users ? `${help} (${users.join(", ")})` : help
      ])
    ),
    "",
    "Examples:",
    `  node src/cli.js run ${example} --dry-run`,
    `  node src/cli.js triage ${example} --dry-run`,
    "  node src/cli.js execute --config ./config/harness.config.real.example.json --real-run --report execution",
    `  node src/cli.js cycle ${example} --dry-run`,
    `  node src/cli.js serve ${example} --dry-run`,
    "  node src/cli.js doctor --config ./config/harness.config.claude-code.example.json --probe",
    `  node src/cli.js schedule-run ${example} --profile triage`,
    `  node src/cli.js monitor ${example} --limit 20`
  ].join("\n");
}
