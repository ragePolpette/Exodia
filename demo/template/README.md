# invoice-kit

Small helpers to compute and print invoice amounts. Every amount is a number of euros.

- `invoiceTotal(lines)`: sum of `unitPrice * quantity`
- `applyDiscount(amount, percent)`: the amount after a percentage discount
- `formatAmount(amount)`: an amount as text, for example `EUR 12.50`

Run the tests with `npm test`.
