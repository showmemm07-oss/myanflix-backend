import { offlineCipher, offlineKey } from './offline-lock';

const lock = (key: Buffer, bytes: Buffer) => {
  const cipher = offlineCipher(key);
  return Buffer.concat([cipher.update(bytes), cipher.final()]);
};
const range = (length: number) =>
  Buffer.from(Array.from({ length }, (_, i) => i));

it('locks a file exactly as the website expects to unlock it', () => {
  // The same example is checked from the other side in the website's
  // lib/downloads.test.ts. Change both together.
  expect(lock(range(32), range(48)).toString('hex')).toBe(
    'f29102b52e4c99d7a1fa9061d123798fe04c64bd5eac89f2beef812a54df2822' +
      '2e9d97fd9109a59a2081831e3401bfb6',
  );
});

it('gives each stored object its own key, the same one every time', () => {
  const key = offlineKey('secret', 'videos/a.mp4');
  expect(key).toHaveLength(32);
  expect(offlineKey('secret', 'videos/a.mp4')).toEqual(key);
  expect(offlineKey('secret', 'videos/b.mp4')).not.toEqual(key);
  expect(offlineKey('other', 'videos/a.mp4')).not.toEqual(key);
});
