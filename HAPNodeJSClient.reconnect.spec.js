// Runs against local sockets only: no Homebridge instance or mDNS discovery is needed
const net = require('net');

jest.mock('bonjour-hap', () => () => ({
  find: () => ({ stop: () => { } }),
  destroy: () => { }
}));

const { HAPNodeJSClient } = require('./HAPNodeJSClient.js');

const characteristic = { aid: 9, iid: 10, ev: true };
const body = JSON.stringify({ characteristics: [characteristic] });
const registered = 'HTTP/1.1 204 No Content\r\nConnection: keep-alive\r\n\r\n';

describe('Homebridge disconnects', () => {
  let client, server, sockets, onRequest;

  beforeEach(async () => {
    // Only intervals are faked, so the 60 second reregister timer can be advanced while sockets keep working
    jest.useFakeTimers({
      doNotFake: ['Date', 'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout']
    });
    sockets = [];
    server = net.createServer(socket => {
      sockets.push(socket);
      socket.on('error', () => { });
      socket.on('data', data => onRequest(socket, data.toString()));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    client = new HAPNodeJSClient({ timeout: 0.01 });
  });

  afterEach(async () => {
    client._eventBus.removeAllListeners(); // closing the sockets below must not start a reconnect timer
    client.destroy();
    sockets.forEach(socket => socket.destroy());
    await new Promise(resolve => server.close(resolve));
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  function addInstance(deviceID) {
    const { port } = server.address();
    const instance = { host: '127.0.0.1', port, url: 'http://127.0.0.1:' + port, deviceID, txt: { id: deviceID } };
    client.mdnsCache()[deviceID] = instance;
    return instance;
  }

  const nextEvent = () => new Promise(resolve => client.once('hapEvent', resolve));

  test('before event registration completes', async () => {
    addInstance('AA:01');
    onRequest = socket => socket.end();
    const hapEvent = jest.fn();
    client.on('hapEvent', hapEvent);
    const disconnected = new Promise(resolve => client._eventBus.on('Disconnected', resolve));

    client.HAPeventByDeviceID('AA:01', body, () => { });

    await expect(disconnected).resolves.toMatchObject({ deviceID: 'AA:01' });
    expect(hapEvent).not.toHaveBeenCalled();
  });

  test('can register again after an early disconnect', async () => {
    addInstance('AA:02');
    onRequest = socket => socket.end();
    const disconnected = new Promise(resolve => client._eventBus.on('Disconnected', resolve));
    client.HAPeventByDeviceID('AA:02', body, () => { });
    await disconnected;

    onRequest = socket => socket.write(registered);
    const err = await new Promise(resolve => client.HAPeventByDeviceID('AA:02', body, resolve));

    expect(err).toBeNull();
    expect(client.eventRegistry['AA:02']).toEqual([characteristic]);
  });

  test('after registration by deviceID: reports not responding, then reregisters', async () => {
    addInstance('AA:03');
    onRequest = socket => socket.write(registered);
    await new Promise(resolve => client.HAPeventByDeviceID('AA:03', body, resolve));

    const lost = nextEvent();
    sockets[0].end();
    await expect(lost).resolves.toEqual([{ deviceID: 'AA:03', aid: 9, iid: 10, status: -70402 }]);

    const back = nextEvent();
    jest.advanceTimersByTime(60000);
    await expect(back).resolves.toEqual([{ deviceID: 'AA:03', aid: 9, iid: 10, status: true }]);
    expect(sockets).toHaveLength(2);
  });

  test('after registration by address: reports not responding, then reregisters', async () => {
    const { host, port, url } = addInstance('AA:04');
    const key = host + ':' + port;
    client.RegisterPin(key, '111-11-111');
    const requests = [];
    onRequest = (socket, data) => {
      requests.push(data);
      socket.write(registered);
    };
    await new Promise(resolve => client.HAPevent(host, port, body, resolve, { url, deviceID: key }));

    const lost = nextEvent();
    sockets[0].end();
    await expect(lost).resolves.toEqual([{ host, port, aid: 9, iid: 10, status: -70402 }]);

    const back = nextEvent();
    jest.advanceTimersByTime(60000);
    await expect(back).resolves.toEqual([{ host, port, aid: 9, iid: 10, status: true }]);
    expect(requests[1]).toContain('authorization: 111-11-111');
  });

  test('after registration: a reset connection reports not responding, then reregisters', async () => {
    addInstance('AA:05');
    onRequest = socket => socket.write(registered);
    await new Promise(resolve => client.HAPeventByDeviceID('AA:05', body, resolve));

    const lost = nextEvent();
    sockets[0].resetAndDestroy();
    await expect(lost).resolves.toEqual([{ deviceID: 'AA:05', aid: 9, iid: 10, status: -70402 }]);

    const back = nextEvent();
    jest.advanceTimersByTime(60000);
    await expect(back).resolves.toEqual([{ deviceID: 'AA:05', aid: 9, iid: 10, status: true }]);
  });

  test('a reregister that times out is retried after a minute, without extra timers', async () => {
    addInstance('AA:06');
    client.reqTimeout = 100;
    onRequest = socket => socket.write(registered);
    await new Promise(resolve => client.HAPeventByDeviceID('AA:06', body, resolve));

    const lost = nextEvent();
    sockets[0].end();
    await lost;

    onRequest = () => { }; // bridge accepts but no longer answers
    const failed = nextEvent();
    jest.advanceTimersByTime(60000);
    await expect(failed).resolves.toEqual([{ deviceID: 'AA:06', aid: 9, iid: 10, status: -70402 }]);

    addInstance('AA:06'); // a failed registration drops the mDNS cache entry
    onRequest = socket => socket.write(registered);
    const back = nextEvent();
    jest.advanceTimersByTime(60000);
    await expect(back).resolves.toEqual([{ deviceID: 'AA:06', aid: 9, iid: 10, status: true }]);
  });
});
