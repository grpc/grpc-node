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
import { AddressInfo } from 'net';
import * as grpc from '../src';

/* A gRPC frame (flag 0, 4-byte length) that holds a
 * google.protobuf.StringValue with the given text. */
function frame(text: string): Buffer {
  const payload = Buffer.from([0x0a, text.length, ...Buffer.from(text)]);
  const out = Buffer.alloc(5 + payload.length);
  out.writeUInt32BE(payload.length, 1);
  payload.copy(out, 5);
  return out;
}

const serialize = (value: Buffer) => value;
const deserialize = (bytes: Buffer) => bytes.subarray(2).toString();

describe('Invalid server responses', () => {
  let server: http2.Http2Server;
  let client: grpc.Client;
  let respond: (stream: http2.ServerHttp2Stream) => void;

  before(done => {
    server = http2.createServer();
    server.on('stream', (stream: http2.ServerHttp2Stream) => {
      stream.on('data', () => {});
      stream.on('end', () => respond(stream));
    });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      client = new grpc.Client(
        `127.0.0.1:${port}`,
        grpc.credentials.createInsecure()
      );
      done();
    });
  });

  after(done => {
    client.close();
    server.close(done);
  });

  function respondWith(
    headers: http2.OutgoingHttpHeaders,
    body: Buffer,
    trailers?: http2.OutgoingHttpHeaders
  ) {
    respond = stream => {
      stream.respond(headers, { waitForTrailers: trailers !== undefined });
      if (trailers !== undefined) {
        stream.on('wantTrailers', () => stream.sendTrailers(trailers));
      }
      stream.end(body);
    };
  }

  function unary(): Promise<{
    error: grpc.ServiceError | null;
    value?: string;
  }> {
    return new Promise(resolve => {
      client.makeUnaryRequest(
        '/test.Service/Unary',
        serialize,
        deserialize,
        Buffer.alloc(0),
        (error, value) => resolve({ error, value })
      );
    });
  }

  function serverStream(): Promise<{
    error: grpc.ServiceError | null;
    values: string[];
  }> {
    return new Promise(resolve => {
      const values: string[] = [];
      const call = client.makeServerStreamRequest(
        '/test.Service/Stream',
        serialize,
        deserialize,
        Buffer.alloc(0)
      );
      call.on('data', value => values.push(value));
      call.on('error', error => resolve({ error, values }));
      call.on('end', () => resolve({ error: null, values }));
    });
  }

  describe('body that ends inside a message', () => {
    const partial = () =>
      Buffer.concat([frame('a'), frame('bb').subarray(0, 4)]);

    beforeEach(() => {
      respondWith(
        { ':status': 200, 'content-type': 'application/grpc' },
        partial(),
        { 'grpc-status': '0' }
      );
    });

    it('fails a server stream with INTERNAL', async () => {
      const { error, values } = await serverStream();
      assert(error);
      assert.strictEqual(error.code, grpc.status.INTERNAL);
      assert.deepStrictEqual(values, ['a']);
    });

    it('fails a unary call with INTERNAL', async () => {
      const { error } = await unary();
      assert(error);
      assert.strictEqual(error.code, grpc.status.INTERNAL);
    });
  });
});
