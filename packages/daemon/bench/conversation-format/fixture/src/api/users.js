import { config } from "../config.js";
import { logger } from "../logger.js";

export function userUrl(id) {
  return `${config.apiUrl}/users/${id}`;
}

export function displayName(user) {
  if (!user.name) {
    logger.warn(`user ${user.id} has no name`);
    return `user-${user.id}`;
  }
  return user.name;
}
