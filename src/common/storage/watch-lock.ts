import { createHmac } from 'node:crypto';

/**
 * The AES-128 key the cache server locks one title's video pieces with while
 * it sends them on a `/k/` link. Stored pieces stay as they are.
 *
 * The cache server derives the same key (myanflix-cache-server
 * nginx/templates/watch-lock.js); the two must change together.
 */
export function watchKey(secret: string, movieId: string): string {
  return createHmac('sha256', secret)
    .update(`watch-lock\n${movieId}`)
    .digest()
    .subarray(0, 16)
    .toString('hex');
}
