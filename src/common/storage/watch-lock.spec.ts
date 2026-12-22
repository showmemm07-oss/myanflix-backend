import { watchKey } from './watch-lock';

describe('watchKey', () => {
  // The cache server's script must give the same answer for the same input.
  it('is fixed for a secret and a title', () => {
    expect(
      watchKey('test-secret', '11111111-1111-4111-8111-111111111111'),
    ).toBe('e4ffb2e54336586fb6588dd6671b72fc');
  });

  it('differs between titles', () => {
    expect(watchKey('test-secret', 'a')).not.toBe(watchKey('test-secret', 'b'));
  });
});
