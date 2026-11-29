import { config } from "../config.js";
import { logger } from "../logger.js";
import { formatPrice } from "../money.js";

export function orderUrl(id) {
  return `${config.apiUrl}/orders/${id}`;
}

export function orderSummary(order) {
  logger.info(`summary for ${order.id}`);
  return `Order ${order.id}: ${formatPrice(order.totalCents)}`;
}

// TODO: support partial refunds
export function refundable(order) {
  if (order.status === "shipped") {
    logger.warn(`order ${order.id} already shipped`);
    return false;
  }
  return order.status === "paid";
}
