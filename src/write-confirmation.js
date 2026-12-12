import { setTimeout as delay } from 'node:timers/promises';

// The service may have committed a write even if the reply was lost.
export async function writeOnce(send) {
  try {
    return await send();
  } catch (error) {
    if (error.code !== 'NOT_CONFIRMED') throw error;
  }
}

// Only repeat the read, allowing for a short cloud propagation delay.
export async function readBack(check) {
  for (const wait of [0, 500]) {
    if (wait) await delay(wait);
    try {
      const match = await check();
      if (match) return match;
    } catch (error) {
      if (['AUTH_EXPIRED', 'AUTH_REQUIRED', 'VAULT_LOCKED'].includes(error.code)) break;
    }
  }
}

export function unconfirmed(message) {
  return Object.assign(new Error(message), { code: 'NOT_CONFIRMED' });
}
