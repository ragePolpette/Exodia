import test from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";

import { loadPrompt } from "../src/prompts/load-prompt.js";

const names = (await readdir(new URL("../src/prompts/", import.meta.url))).filter((name) => name.endsWith(".md"));

test("the prompts are in English, and the texts for people in the language of the ticket", async () => {
  assert.equal(names.length, 3);
  for (const name of names) {
    const prompt = await loadPrompt(name);
    assert.doesNotMatch(prompt, /\b(?:il|gli|della|degli|sei|puoi|usa|quando|perche|senza|non devi)\b/i, name);
  }
  for (const name of ["triage-agent.md", "execution-agent.md"]) {
    assert.match(await loadPrompt(name), /in the language of the ticket/, name);
  }
});

test("the agents know which changes stop a ticket", async () => {
  for (const name of ["triage-agent.md", "execution-agent.md"]) {
    const prompt = await loadPrompt(name);
    for (const refused of [/delet\w+ (?:a )?test|deleted test/, /symbolic link/, /password/]) {
      assert.match(prompt, refused, name);
    }
  }
});
