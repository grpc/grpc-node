/*
 * Copyright 2026 gRPC authors.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 */

import * as assert from 'assert';
import * as http2 from 'http2';

import * as grpc from '../src';
import { Client, Server, ServerCredentials } from '../src';
import { ConnectivityState } from '../src/connectivity-state';

const clientInsecureCreds = grpc.credentials.createInsecure();
const serverInsecureCreds = ServerCredentials.createInsecure();

/**
 * Http2Transport only leaves READY when the session emits close, goaway, or
 * error. Issue 3154 is a session that is already destroyed without those
 * events. Drop the transport's listeners so the test can reproduce that.
 */
function silenceTransportTeardown(session: http2.ClientHttp2Session): number {
  const dropIfTransport = (source: string) =>
    source.includes('handleDisconnect') ||
    source.includes('reportDisconnectToOwner');
  let removed = 0;
  for (const event of ['close', 'goaway', 'error'] as const) {
    for (const listener of session.listeners(event)) {
      if (dropIfTransport(Function.prototype.toString.call(listener))) {
        session.removeListener(event, listener as (...args: any[]) => void);
        removed += 1;
      }
    }
  }
  const socket = session.socket;
  for (const listener of socket.listeners('close')) {
    if (
      Function.prototype.toString.call(listener).includes('handleDisconnect')
    ) {
      socket.removeListener('close', listener as (...args: any[]) => void);
      removed += 1;
    }
  }
  return removed;
}

function sessionOf(client: Client): http2.ClientHttp2Session {
  const channel = client.getChannel() as any;
  const subchannel = channel.internalChannel.currentPicker.subchannel;
  assert.ok(subchannel, 'picker has no subchannel');
  const transport = subchannel.getRealSubchannel().transport;
  assert.ok(transport, 'subchannel has no transport');
  return transport.session;
}

describe('HTTP/2 session destroyed without close', () => {
  let server: Server;
  let client: Client;

  before(done => {
    server = new Server();
    server.bindAsync('127.0.0.1:0', serverInsecureCreds, (err, port) => {
      assert.ifError(err);
      client = new Client(`127.0.0.1:${port}`, clientInsecureCreds, {
        'grpc.enable_channelz': 0,
      });
      server.start();
      done();
    });
  });

  after(done => {
    client?.close();
    server?.tryShutdown(done);
  });

  it('should replace a session destroyed without close or goaway', function (done) {
    this.timeout(10000);
    client.waitForReady(Date.now() + 4000, waitError => {
      // The subchannel assigns its transport after it announces READY.
      setImmediate(() => {
        try {
          assert.ifError(waitError);
          assert.strictEqual(
            client.getChannel().getConnectivityState(false),
            ConnectivityState.READY
          );
          const deadSession = sessionOf(client);
          const removed = silenceTransportTeardown(deadSession);
          assert.ok(removed > 0, 'transport teardown listeners were not found');
          deadSession.on('error', () => {});
          deadSession.destroy();
          assert.strictEqual(deadSession.destroyed, true);

          client.makeUnaryRequest(
            '/grpc.test/NotImplemented',
            (message: Buffer) => message,
            (message: Buffer) => message,
            Buffer.alloc(0),
            callError => {
              try {
                const replacement = sessionOf(client);
                assert.notStrictEqual(
                  replacement,
                  deadSession,
                  'still using the destroyed session'
                );
                assert.strictEqual(replacement.destroyed, false);
                assert.strictEqual(
                  callError && callError.code,
                  grpc.status.UNIMPLEMENTED
                );
                done();
              } catch (error) {
                done(error);
              }
            }
          );
        } catch (error) {
          done(error);
        }
      });
    });
  });
});
