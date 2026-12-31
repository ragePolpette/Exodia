/** Total of an invoice. Each line is { unitPrice, quantity }, with the price in euros. */
export function invoiceTotal(lines) {
  return lines.reduce((total, { unitPrice, quantity }) => total + unitPrice * quantity, 0);
}
