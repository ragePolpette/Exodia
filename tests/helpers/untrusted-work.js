import { phaseOutputs } from "./fake-claude.js";
import { writesSum } from "./unattended-project.js";

const fixedSum = "export const sum = (a, b) => a + b;\n";

function withPreflight() {
  return {
    verification: {
      allowedPathPrefixesByRepo: { "public-web": ["src"] },
      allowedCommandPrefixes: [["node"]],
      preflightCommands: [{ label: "tests", command: "node", args: ["src/sum.test.mjs"] }]
    }
  };
}

/** The unit test of the target is written by the agent and run by Exodia. */
export function testDoes(lines) {
  return {
    scenario: {
      phases: {
        implementation: {
          output: phaseOutputs.implementation,
          writeFiles: { "src/sum.js": fixedSum, "src/sum.test.mjs": lines.join("\n") }
        }
      }
    },
    overrides: withPreflight()
  };
}

/** The same script, run by the agent itself. */
export function agentDoes(lines) {
  return {
    scenario: {
      phases: writesSum("a + b", { commands: [[process.execPath, "--input-type=module", "-e", lines.join("\n")]] })
    }
  };
}
