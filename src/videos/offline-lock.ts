import { createCipheriv, createHmac } from 'node:crypto';

/**
 * The website's offline MP4 is stored scrambled, so a copied download link
 * gives a file that no player can open. The website gets the key with its
 * grant and unlocks each part before saving it.
 *
 * One key per stored object, derived instead of saved: a rebuilt object gets
 * the same bytes again, so it still matches what the cache server holds.
 */
export function offlineKey(secret: string, objectKey: string): Buffer {
  return createHmac('sha256', secret)
    .update('offline-lock\n' + objectKey)
    .digest();
}

/**
 * AES-256-CTR counted from the first byte, so a part that starts at byte `n`
 * unlocks on its own with the counter at block `n / 16`.
 */
export function offlineCipher(key: Buffer) {
  return createCipheriv('aes-256-ctr', key, Buffer.alloc(16));
}
