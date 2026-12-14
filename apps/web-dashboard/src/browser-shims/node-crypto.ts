/**
 * Browser-safe shim for node:crypto so shared contract schemas that include
 * server-only checksum helpers can be bundled cleanly for the browser.
 */
export function createHash(): never {
  throw new Error('node:crypto createHash is not supported in browser runtime');
}

export function randomUUID(): string {
  return globalThis.crypto.randomUUID();
}

export default {
  createHash,
  randomUUID,
};
