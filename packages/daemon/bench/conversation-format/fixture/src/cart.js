import { logger } from "./logger.js";
import { formatPrice } from "./money.js";

export function createCart() {
  return { items: [] };
}

export function addItem(cart, item) {
  if (item.qty <= 0) {
    logger.warn(`ignored item ${item.sku} with qty ${item.qty}`);
    return cart;
  }
  cart.items.push(item);
  return cart;
}

export function subtotal(cart) {
  return cart.items.reduce((sum, item) => sum + item.price * item.qty, 0);
}

/** Total in cents after a percent discount (0-100). */
export function total(cart, discountPercent = 0) {
  const base = subtotal(cart);
  // TODO: round half to even
  return Math.round(base - discountPercent / 100);
}

export function describeCart(cart) {
  return `${cart.items.length} items, ${formatPrice(subtotal(cart))}`;
}
