/** Prints an amount in euros with two decimals. */
export function formatAmount(amount) {
  return `EUR ${amount.toFixed(2)}`;
}
