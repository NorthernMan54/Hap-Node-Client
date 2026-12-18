// Monkey patch before you require http for the first time.
const parser = require('./httpParser.js');
var once = require('once');
var URL = require('url');
var debug = require('debug')('hapHttpClient');
const net = require('net');
var Queue = require('better-queue');

module.exports = eventedHttpClient;

function eventedHttpClient(request) {
  //
  // Queue requests to a single homebridge instance
  //
  this.q = new Queue(function (request, cb) {
    processRequest.call(request.context, request.request, cb);
  }, {
    concurrent: 1,
    autoResume: true
  });

  this.context = URL.parse(request.url);
  this.url = request.url;
  this.connected = false;
  this.chunked = false;
  this.reconnect = request['reconnect'] || false;
  this.callback = once(request.callback);
  this.client = net.createConnection({
    host: this.context.hostname,
    port: this.context.port
  }, () => {
    this.connected = true;
    this.client.write(_buildMessage(request));
  });

  // Data is buffered, and only complete messages are parsed
  var received = Buffer.alloc(0);
  var established = false;
  var disconnected = false;
  var timer = null;

  var clearRequestTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  // Single route for a connection going away (end, close, reset or timeout), so Disconnected is emitted once
  var disconnect = () => {
    clearRequestTimer();
    this.connected = false;
    if (disconnected) {
      return;
    }
    disconnected = true;
    debug('Disconnected from server', this.context.host, request.deviceID);
    if (request.eventBus) {
      request.eventBus.emit('Disconnected', { server: this.context.host, deviceID: request.deviceID });
    }
  };

  // Don't wait forever for a bridge that accepts the connection, but never answers
  if (request.timeout > 0) {
    timer = setTimeout(() => {
      timer = null;
      debug('Request timeout', this.context.host, request.deviceID);
      if (!this.callback.called) {
        this.callback(new Error('Request timeout'));
      }
      this.client.destroy();
      disconnect();
    }, request.timeout);
  }

  var respond = (response) => {
    clearRequestTimer();
    this.callback(null, response);
  };

  this.client.on('connect', () => {
    established = true;
  });

  this.client.on('data', (data) => {
    received = Buffer.concat([received, data]);
    var message;
    while ((message = _nextMessage(received)) !== null) {
      received = received.slice(message.length);
      var response = parser(message);
      if (response.protocol === 'EVENT') {
        _sendHapEvent(request, response, this.context);
      } else {
        respond(response);
      }
    }
  });

  this.client.on('error', (err) => {
    clearRequestTimer();
    console.log('Error: from server', this.context.host, err);
    if (!this.callback.called) {
      this.callback(new Error("Error:", err));
    }
    // A reset on a live connection is a disconnect, a refused connection is not
    if (established) {
      disconnect();
    } else {
      this.connected = false;
    }
  });

  this.client.on('end', disconnect);

  this.client.on('close', () => {
    if (established) {
      disconnect();
    } else {
      clearRequestTimer();
      this.connected = false;
    }
  });
}

/**
 * _nextMessage - Returns the first complete HTTP/EVENT message in buffer, or null when more data is needed
 *
 * @param  {Buffer} buffer received data
 * @return {Buffer}        the complete message
 */

function _nextMessage(buffer) {
  if (buffer.length === 0) {
    return null;
  }
  var headerEnd = buffer.indexOf('\r\n\r\n');
  if (headerEnd < 0) {
    return null;
  }
  var headers = buffer.slice(0, headerEnd).toString();
  var headerLength = headerEnd + 4;

  if (/^Transfer-Encoding:\s*chunked/im.test(headers)) {
    var end = buffer.indexOf('0\r\n\r\n', headerLength - 2);
    return end < 0 ? null : buffer.slice(0, end + 5);
  }
  var match = headers.match(/^Content-Length:\s*(\d+)/im);
  if (!match) {
    if (/^HTTP\/1\.[01] (204|304)/.test(headers)) {
      return buffer.slice(0, headerLength);
    }
    // No length, so the message is whatever has arrived
    return buffer;
  }
  var total = headerLength + parseInt(match[1], 10);
  return buffer.length < total ? null : buffer.slice(0, total);
}

function _sendHapEvent(request, response) {
  // Event messages are never the result of a callback
  try {
    var context = URL.parse(request.url);
    response.url = 'http://' + context.hostname + ':' + context.port + '/';
    if (request.eventBus) {
      // debug("EVENT", request);
      var url = URL.parse(response.url);
      var message = JSON.parse(response.body);
      if (message && message.characteristics) {
        var events = [];
        message.characteristics.forEach(function (key, element) {
          // debug("char", key, element);
          var event = {
            'host': url.hostname,
            'port': parseInt(url.port),
            'deviceID': request.deviceID,
            'aid': key.aid,
            'iid': key.iid,
            'value': key.value,
            'status': true
          };
          events.push(event);
        });
        request.eventBus.emit('Event', events);
      } else {
        debug("Incomplete EVENT", url, message, response.body);
      }
    }
  } catch (err) {
    console.log('Error: _sendHapEvent', err.message, request.url, response);
  }
}

function _headersToString(headers) {
  var response = "";

  for (var header in headers) {
    response = response + header + ': ' + headers[header] + '\r\n';
  }
  return (response);
}

function processRequest(request, cb) {
  this.callback = cb;
  this.client.write(_buildMessage(request));
}

eventedHttpClient.prototype.request = function (request) {
  // debug("QRequest", request);
  this.q.push({
    request: request,
    context: this
  }, once(request.callback));
};

function _buildMessage(request) {
  var context = URL.parse(request.url);
  var message;

  message = request.method + ' ' + context.pathname;
  if (context.search) {
    message = message + context.search;
  }
  message = message + ' HTTP/1.1\r\nHost: ' + context.host + '\r\n' + _headersToString(request.headers);
  if (request.body) {
    message = message + 'Content-Length: ' + request.body.length + '\r\n\r\n' + request.body + '\r\n\r\n';
  } else {
    message = message + '\r\n\r\n';
  }
  // debug("Message ->", message);
  return (message);
}
