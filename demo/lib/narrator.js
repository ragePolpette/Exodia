import { redactText } from "../../src/security/redaction.js";

const styles = { title: "1;36", good: "32", bad: "31", quiet: "2" };

/** Tells the story on the terminal and keeps a transcript without colors and local paths. */
export class Narrator {
  constructor({ write = (text) => process.stdout.write(text), color = false, hidden = [] } = {}) {
    this.write = write;
    this.color = color;
    this.hidden = hidden;
    this.lines = [];
  }

  line(text = "", style = "") {
    const safe = redactText(text, { redactUrls: false, redactPhones: false, redactTaxIds: false });
    this.lines.push(this.hidden.reduce((current, { value, name }) => current.replaceAll(value, name), safe));
    this.write(`${this.color && style ? `\u001b[${styles[style]}m${safe}\u001b[0m` : safe}\n`);
  }

  title(text) {
    this.line();
    this.line(`== ${text}`, "title");
  }

  say(text) {
    this.line(`   ${text}`);
  }

  /** Something a person wrote: a ticket or a comment. */
  quote(author, text) {
    this.line(`   ${author}:`);
    for (const row of text.split("\n")) {
      this.line(`   | ${row}`);
    }
  }

  detail(text) {
    this.line(`   ${text}`, "quiet");
  }

  check(passed, text) {
    this.line(`   [${passed ? "ok" : "FAILED"}] ${text}`, passed ? "good" : "bad");
  }

  transcript() {
    return `${this.lines.join("\n")}\n`;
  }
}
