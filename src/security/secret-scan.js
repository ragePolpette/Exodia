import { secretPatterns } from "./redaction.js";

/** Values with a form of their own. The first group, when there is one, is the secret itself. */
const knownForms = [
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ["a token of a known service", ...secretPatterns.slice(1)],
  [
    "a token of a known service",
    /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
    /\bgl(?:pat|ptt|rt)-[A-Za-z0-9_-]{20,}/g,
    /\bAIza[A-Za-z0-9_-]{35}/g,
    /\bnpm_[A-Za-z0-9]{36}/g,
    /\b[sr]k_live_[A-Za-z0-9]{16,}/g,
    /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g,
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g
  ],
  ["a password in an address", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'`]+:([^\s/@"'`]{3,})@/gi],
  ["a password in a connection string", /\b(?:password|pwd|accountkey|sharedaccesskey)\s*=\s*([^\s;"'`]{6,})\s*(?:;|["'`])/gi]
];

const secretName = String.raw`[\w.-]*(?:passw(?:or)?d|passphrase|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[\w-]*`;
const quotedValue = new RegExp(String.raw`(?:^|[^\w.-])["'\x60]?${secretName}["'\x60]?\s*(?::(?:\s*[\w<>|]+\s*=)?|=>?|:=)\s*[@$]?(["'\x60])((?:(?!\1).){8,})\1`, "gi");
const plainValue = new RegExp(String.raw`^\s*(?:-\s+|export\s+|set\s+)?${secretName}\s*[:=]\s*([^\s"'\x60#;]{8,})\s*(?:[#;].*)?$`, "i");
const plainValueFile = /(?:^|\/)\.env[^/]*$|\.(?:env|ya?ml|properties|ini|cfg|conf|config|toml|tfvars)$/i;

// Written for people to replace, or read from somewhere else.
const placeholder = /example|sample|placeholder|change[_-]?me|replace|your[_-]|dummy|fake|redacted|xxx|\*\*\*|\.\.\.|^<.*>$|[$%]\{|\$\(|\{\{|^\$|^%.*%$|^vault:|process\.env|os\.environ/i;

function measureEntropy(value) {
  const counts = new Map();
  for (const character of value) {
    counts.set(character, (counts.get(character) ?? 0) + 1);
  }
  return [...counts.values()].reduce((sum, count) => sum - (count / value.length) * Math.log2(count / value.length), 0);
}

/** A name such as "password" is not enough: its value must also look like nobody could guess it. */
function looksSecret(value) {
  if (/\s/.test(value) || placeholder.test(value)) {
    return false;
  }
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^\w\s]/].filter((kind) => kind.test(value)).length;
  // A path, the key of a translation or the name of a class: words, perhaps with a number behind them.
  const isName = /^[A-Za-z]+\d{0,3}(?:[./:\\_-][A-Za-z]*\d{0,3})*$/.test(value);
  const isLongAndRandom = value.length >= 20 && /[a-z]/i.test(value) && measureEntropy(value) >= 3.5;
  return /\d/.test(value) && !isName && (kinds >= 3 || isLongAndRandom);
}

function* findInLine(filePath, text) {
  for (const [kind, ...patterns] of knownForms) {
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        const value = match[1] ?? match[0];
        if (match[1] === undefined || !placeholder.test(value)) {
          yield { kind, value };
        }
      }
    }
  }
  for (const match of text.matchAll(quotedValue)) {
    if (looksSecret(match[2])) {
      yield { kind: "a password or key in a value", value: match[2] };
    }
  }
  const plain = plainValueFile.test(filePath) && plainValue.exec(text);
  if (plain && looksSecret(plain[1])) {
    yield { kind: "a password or key in a value", value: plain[1] };
  }
}

/**
 * Looks for passwords and keys in the lines a change adds, as { path, line, text }. The result says
 * where and what kind, never the value: it ends up in logs and on the ticket. `allowedValues` are
 * exact values that are known to be harmless, such as the example keys of a provider.
 */
export function findSecrets(lines, { allowedValues = [] } = {}) {
  const findings = [];
  for (const { path, line, text } of lines) {
    // Very long lines are data or generated code, and slow to search with the patterns above.
    const [found] = [...findInLine(path, text.slice(0, 5000))].filter(({ value }) => !allowedValues.includes(value));
    if (found) {
      findings.push({ path, line, kind: found.kind });
    }
  }
  return findings;
}
