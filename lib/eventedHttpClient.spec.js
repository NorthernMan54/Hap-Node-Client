// Runs against a local fake bridge on 127.0.0.1 only
const net = require('net');
const { EventEmitter } = require('events');
const hapRequest = require('./hapRequest.js');

const registered = 'HTTP/1.1 204 No Content\r\nConnection: keep-alive\r\n\r\n';
const body = JSON.stringify({ characteristics: [{ aid: 9, iid: 10, ev: true }] });

function eventMessage(value) {
  const json = JSON.stringify({ characteristics: [{ aid: 9, iid: 10, value }] });
  return 'EVENT/1.0 200 OK\r\nContent-Type: application/hap+json\r\nContent-Length: ' + Buffer.byteLength(json) + '\r\n\r\n' + json;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

describe('eventedHttpClient', () => {
  let server, sockets, onRequest, eventBus, n = 0;

  beforeEach(async () => {
    sockets = [];
    eventBus = new EventEmitter();
    server = net.createServer(socket => {
      sockets.push(socket);
      socket.on('error', () => { });
      socket.on('data', data => onRequest(socket, data.toString()));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    sockets.forEach(socket => socket.destroy());
    await new Promise(resolve => server.close(resolve));
  });

  function register(extra) {
    const deviceID = 'EC:' + (n++);
    const events = [];
    const disconnects = [];
    eventBus.on('Event', e => events.push(e));
    eventBus.on('Disconnected', d => disconnects.push(d));
    const done = new Promise(resolve => hapRequest(Object.assign({
      eventBus,
      method: 'PUT',
      deviceID,
      url: 'http://127.0.0.1:' + server.address().port + '/characteristics',
      headers: { 'Content-Type': 'Application/json', 'connection': 'keep-alive' },
      body
    }, extra), (err, response) => resolve({ err, response })));
    return { deviceID, events, disconnects, done };
  }

  test('an event split across two packets is delivered once', async () => {
    const message = eventMessage(1);
    onRequest = async socket => {
      socket.write(registered);
      await sleep(30);
      socket.write(message.slice(0, 60));
      await sleep(50);
      socket.write(message.slice(60));
    };
    const { events, done } = register();
    await done;
    await sleep(200);
    expect(events).toHaveLength(1);
    expect(events[0][0]).toMatchObject({ aid: 9, iid: 10, value: 1 });
  });

  test('two events in one packet are both delivered', async () => {
    onRequest = async socket => {
      socket.write(registered);
      await sleep(30);
      socket.write(eventMessage(1) + eventMessage(2));
    };
    const { events, done } = register();
    await done;
    await sleep(200);
    expect(events.map(e => e[0].value)).toEqual([1, 2]);
  });

  test('an event followed by half of another is completed by the next packet', async () => {
    const second = eventMessage(2);
    onRequest = async socket => {
      socket.write(registered);
      await sleep(30);
      socket.write(eventMessage(1) + second.slice(0, 40));
      await sleep(50);
      socket.write(second.slice(40));
    };
    const { events, done } = register();
    await done;
    await sleep(250);
    expect(events.map(e => e[0].value)).toEqual([1, 2]);
  });

  test('a reset connection emits Disconnected once', async () => {
    onRequest = async socket => {
      socket.write(registered);
      await sleep(30);
      socket.resetAndDestroy();
    };
    const { deviceID, disconnects, done } = register();
    await done;
    await sleep(300);
    expect(disconnects).toEqual([{ server: '127.0.0.1:' + server.address().port, deviceID }]);
  });

  test('a socket closing without an end emits Disconnected', async () => {
    onRequest = async socket => {
      socket.write(registered);
      await sleep(30);
      socket.destroy();
    };
    const { disconnects, done } = register();
    await done;
    await sleep(300);
    expect(disconnects).toHaveLength(1);
  });

  test('registration times out when the bridge never answers', async () => {
    onRequest = () => { };
    const { deviceID, disconnects, done } = register({ timeout: 100 });
    const { err } = await done;
    expect(err).toBeInstanceOf(Error);
    await sleep(100);
    expect(disconnects).toEqual([{ server: '127.0.0.1:' + server.address().port, deviceID }]);
    // the client destroyed its socket so the bridge sees it close
    await new Promise(resolve => sockets[0].destroyed ? resolve() : sockets[0].once('close', resolve));
  });

  test('a registration answered in time does not time out', async () => {
    onRequest = socket => socket.write(registered);
    const { disconnects, done } = register({ timeout: 100 });
    const { err } = await done;
    expect(err).toBeNull();
    await sleep(250);
    expect(disconnects).toHaveLength(0);
  });
});
