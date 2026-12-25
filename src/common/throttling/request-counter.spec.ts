import { ThrottlerStorageService, minutes, seconds } from '@nestjs/throttler';

/**
 * The counting itself belongs to @nestjs/throttler, so these pin what its
 * version decides. 6.5.0 kept one timer per request in a single list shared
 * by every client, which went wrong twice under real traffic:
 *  - when one blocked client came back, everybody's timers were cleared, so
 *    other people's old requests counted forever and they were refused while
 *    well under the limit;
 *  - the whole list was searched for every request, which made 2,000 people
 *    at once wait about 7 seconds.
 */
describe('request counter (@nestjs/throttler storage)', () => {
  const LIMIT = 300;
  let storage: ThrottlerStorageService;

  beforeEach(() => {
    jest.useFakeTimers();
    storage = new ThrottlerStorageService();
  });

  afterEach(() => {
    storage.onApplicationShutdown();
    jest.useRealTimers();
  });

  const hit = (client: string) =>
    storage.increment(client, minutes(1), LIMIT, minutes(1), 'default');

  async function hitTimes(client: string, times: number) {
    for (let i = 1; i < times; i += 1) {
      await hit(client);
    }
    return hit(client);
  }

  it("still forgets a customer's old requests after somebody else was blocked and came back", async () => {
    expect((await hitTimes('stranger', LIMIT + 1)).isBlocked).toBe(true);

    jest.advanceTimersByTime(seconds(30));
    expect((await hitTimes('customer', 200)).totalHits).toBe(200);

    // The stranger's minute is over and they send one more request.
    jest.advanceTimersByTime(seconds(31));
    expect((await hit('stranger')).isBlocked).toBe(false);

    // By now the customer's 200 requests are long outside the window.
    jest.advanceTimersByTime(minutes(2));
    expect((await hit('customer')).totalHits).toBe(1);
  });

  it('keeps no timer per request', async () => {
    for (let i = 0; i < 1000; i += 1) {
      await hit(`customer-${i % 50}`);
    }
    // One clean-up timer for the whole counter is fine.
    expect(jest.getTimerCount()).toBeLessThanOrEqual(1);
  });

  it('lets go of customers who left', async () => {
    await hitTimes('customer', 5);
    jest.advanceTimersByTime(minutes(3));
    expect(storage.storage.size).toBe(0);
  });
});
