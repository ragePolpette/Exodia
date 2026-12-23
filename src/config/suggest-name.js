/** How many characters differ, with a swap of neighbours counted once: "exceute" is one step from "execute". */
function measureDistance(left, right) {
  const rows = [Array.from({ length: right.length + 1 }, (_value, index) => index)];
  for (let i = 1; i <= left.length; i += 1) {
    rows[i] = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const isSame = left[i - 1] === right[j - 1];
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (isSame ? 0 : 1));
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
      }
    }
  }
  return rows[left.length][right.length];
}

/** The known name that was probably meant, or an empty string. */
export function suggestName(name, knownNames) {
  const plain = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wanted = plain(name);
  const [best] = knownNames
    .map((known) => {
      const candidate = plain(known);
      const isPart = wanted.length >= 4 && candidate.length >= 4 && (candidate.startsWith(wanted) || wanted.startsWith(candidate));
      return { known, distance: isPart ? 1 : measureDistance(wanted, candidate) };
    })
    .sort((left, right) => left.distance - right.distance);
  return best && best.distance <= Math.max(1, Math.floor(wanted.length / 3)) ? best.known : "";
}

/** `; did you mean "x"?`, to end a message about an unknown name. */
export function describeSuggestion(name, knownNames) {
  const suggestion = suggestName(name, knownNames);
  return suggestion ? `; did you mean "${suggestion}"?` : "";
}
