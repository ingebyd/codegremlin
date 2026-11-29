import { config } from "../config.js";
import { formatPrice } from "../money.js";

export function productUrl(sku) {
  return `${config.apiUrl}/products/${sku}`;
}

export function priceTag(product) {
  return `${product.title} - ${formatPrice(product.priceCents)}`;
}
