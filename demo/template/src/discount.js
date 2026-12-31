/** Price in euros after a percentage discount, for example 10 for 10%. */
export function applyDiscount(amount, percent) {
  return amount - (amount * percent) / 100;
}
