// Runs without any network: bonjour-hap is mocked to behave like 3.11, which throws from find() after destroy()
let mockDestroyed = false;

jest.mock('bonjour-hap', () => () => ({
  find: () => {
    if (mockDestroyed) throw new Error('Cannot find on a destroyed Bonjour instance');
    return { stop: () => { } };
  },
  destroy: () => { mockDestroyed = true; }
}));

const { HAPNodeJSClient } = require('./HAPNodeJSClient.js');

describe('HAPNodeJSClient after destroy()', () => {
  test('a lookup after shutdown reports the instance as not found instead of throwing', async () => {
    const client = new HAPNodeJSClient({ timeout: 0.01 });
    // let the first discovery finish, so the next lookup reaches bonjour-hap
    await new Promise(resolve => setTimeout(resolve, 100));
    client.destroy();
    await new Promise(resolve => {
      expect(() => client.HAPcontrolByDeviceID('76:59:CE:25:B9:6E', '[]', err => {
        expect(err).toBeInstanceOf(Error);
        resolve();
      })).not.toThrow();
    });
  });
});
