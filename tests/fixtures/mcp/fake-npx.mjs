// Starts another program and stays in between, as npx does. Usage: fake-npx.mjs <pid file> <script> [arguments]
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const [pidFile, script, ...args] = process.argv.slice(2);
const child = spawn(process.execPath, [script, ...args], { stdio: "inherit" });
writeFileSync(pidFile, JSON.stringify([process.pid, child.pid]));
child.on("exit", (code) => process.exit(code ?? 1));
