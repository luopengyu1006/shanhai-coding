import { createHash, createHmac } from 'node:crypto';

export function sha256Hex(input: string | Uint8Array): string {
  const h = createHash('sha256');
  h.update(input);
  return h.digest('hex');
}

export function sha256Bytes(input: string | Uint8Array): Uint8Array {
  const h = createHash('sha256');
  h.update(input);
  return new Uint8Array(h.digest());
}

export function hmacSha256Hex(secret: string, message: string): string {
  return createHmac('sha256', secret).update(message).digest('hex');
}
