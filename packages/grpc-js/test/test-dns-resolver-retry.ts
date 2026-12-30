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
import { promises as dns } from 'dns';
import * as grpc from '../src';
import { ConnectivityState } from '../src/connectivity-state';
import { GRPC_NODE_USE_ALTERNATIVE_RESOLVER } from '../src/environment';

const HOST = 'late.invalid';
const ADDRESS = '127.0.0.1';
const options = {
  'grpc.initial_reconnect_backoff_ms': 30,
  'grpc.max_reconnect_backoff_ms': 60,
  'grpc.service_config_disable_resolution': 1,
  'grpc.enable_http_proxy': 0,
};

function delay(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

describe('DNS resolution after lookup failure', function () {
  this.timeout(5000);
  let server: grpc.Server;
  let target: string;
  let client: grpc.Client;
  let lookupCount: number;
  let lookup: () => Promise<string>;
  let lookupTxt: () => Promise<string[][]>;
  let restoreDns: () => void;

  before(done => {
    server = new grpc.Server();
    const echo: grpc.handleUnaryCall<Buffer, Buffer> = (call, callback) =>
      callback(null, call.request);
    server.register<Buffer, Buffer>(
      '/test/echo',
      echo,
      x => x,
      x => x,
      'unary'
    );
    server.bindAsync(
      ADDRESS + ':0',
      grpc.ServerCredentials.createInsecure(),
      (err, port) => {
        target = 'dns:' + HOST + ':' + port;
        done(err);
      }
    );
  });

  after(() => server.forceShutdown());

  beforeEach(() => {
    lookupCount = 0;
    lookup = async () => {
      if (lookupCount <= 2) {
        throw new Error('ENOTFOUND');
      }
      return ADDRESS;
    };
    lookupTxt = async () => [];
    // Count a parallel A/AAAA pair as one resolution attempt.
    if (GRPC_NODE_USE_ALTERNATIVE_RESOLVER) {
      const resolver = dns.Resolver.prototype;
      const { resolve4, resolve6, resolveTxt } = resolver;
      restoreDns = () =>
        Object.assign(resolver, { resolve4, resolve6, resolveTxt });
      Object.assign(resolver, {
        async resolve4() {
          lookupCount++;
          return [await lookup()];
        },
        async resolve6() {
          throw new Error('ENODATA');
        },
        resolveTxt: () => lookupTxt(),
      });
    } else {
      const original = { lookup: dns.lookup, resolveTxt: dns.resolveTxt };
      restoreDns = () => Object.assign(dns, original);
      Object.assign(dns, {
        async lookup() {
          lookupCount++;
          return [{ address: await lookup(), family: 4 }];
        },
        resolveTxt: () => lookupTxt(),
      });
    }
  });

  afterEach(() => {
    if (
      client &&
      client.getChannel().getConnectivityState(false) !==
        ConnectivityState.SHUTDOWN
    ) {
      client.close();
    }
    restoreDns();
  });

  async function assertNoMoreLookups(count: number) {
    // Wait beyond the maximum backoff, including jitter.
    await delay(2 * options['grpc.max_reconnect_backoff_ms']);
    assert.strictEqual(lookupCount, count);
  }

  function openClient(extra?: grpc.ChannelOptions) {
    client = new grpc.Client(target, grpc.credentials.createInsecure(), {
      ...options,
      ...extra,
    });
    return client.getChannel();
  }

  it('reaches READY with only a connectivity watcher after two failures', done => {
    const channel = openClient();
    const deadline = Date.now() + 3000;
    function watch(err?: Error) {
      if (err) {
        return done(err);
      }
      const state = channel.getConnectivityState(true);
      if (state === ConnectivityState.READY) {
        assert.strictEqual(lookupCount, 3);
        return done();
      }
      channel.watchConnectivityState(state, deadline, watch);
    }
    watch();
  });

  it('keeps trying when a lookup outlasts its backoff', done => {
    const channel = openClient();
    const failTwice = lookup;
    lookup = async () => {
      await delay(100);
      return failTwice();
    };
    client.waitForReady(Date.now() + 3000, err => {
      assert.ifError(err);
      assert.strictEqual(
        channel.getConnectivityState(false),
        ConnectivityState.READY
      );
      done();
    });
  });

  function echo(waitForReady: boolean): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      client.makeUnaryRequest(
        '/test/echo',
        x => x,
        x => x,
        Buffer.from('hello'),
        new grpc.Metadata({ waitForReady }),
        { deadline: Date.now() + 3000 },
        (err, response) => (err ? reject(err) : resolve(response!))
      );
    });
  }

  it('completes a single wait-for-ready RPC without another call', async () => {
    openClient();
    assert.deepStrictEqual(await echo(true), Buffer.from('hello'));
    assert.strictEqual(lookupCount, 3);
  });

  it('still fails an ordinary RPC on the first lookup error', async () => {
    openClient();
    await assert.rejects(echo(false), { code: grpc.status.UNAVAILABLE });
  });

  it('backs off repeated connection requests and stops on close', async () => {
    const channel = openClient();
    let inFlight = 0;
    let maxInFlight = 0;
    lookup = async () => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await delay(10);
      inFlight--;
      throw new Error('ENOTFOUND');
    };
    const timer = setInterval(() => channel.getConnectivityState(true), 2);
    const durationMs = 250;
    await delay(durationMs);
    clearInterval(timer);
    client.close();
    const atClose = lookupCount;
    // With these options even the shortest jittered retry exceeds the initial delay.
    const maxAttempts =
      1 + Math.ceil(durationMs / options['grpc.initial_reconnect_backoff_ms']);
    assert.ok(atClose >= 3 && atClose <= maxAttempts, 'lookups: ' + atClose);
    assert.strictEqual(maxInFlight, 1);
    await assertNoMoreLookups(atClose);
  });

  it('does not restart resolution when waitForReady observes SHUTDOWN', async () => {
    const channel = openClient();
    const ready = new Promise<Error | undefined>(resolve =>
      client.waitForReady(Date.now() + 3000, resolve)
    );
    await new Promise<void>(resolve => setImmediate(resolve));
    const atClose = lookupCount;
    client.close();
    assert.match((await ready)!.message, /channel has been closed/i);
    assert.strictEqual(
      channel.getConnectivityState(true),
      ConnectivityState.SHUTDOWN
    );
    await assertNoMoreLookups(atClose);
  });

  it('stays shut down when a CONNECTING watcher closes the channel', async () => {
    const channel = openClient();
    channel.watchConnectivityState(ConnectivityState.IDLE, Infinity, () => {
      client.close();
    });
    channel.getConnectivityState(true);
    await assertNoMoreLookups(1);
    assert.strictEqual(
      channel.getConnectivityState(false),
      ConnectivityState.SHUTDOWN
    );
  });

  it('goes idle again after a watcher reconnects from IDLE', async () => {
    lookup = async () => {
      throw new Error('ENOTFOUND');
    };
    const channel = openClient({ 'grpc.client_idle_timeout_ms': 1000 });
    channel.getConnectivityState(true);
    const deadline = Date.now() + 3500;
    let firstIdleCount: number | undefined;
    await new Promise<void>((resolve, reject) => {
      function watch(err?: Error) {
        if (err) return reject(err);
        const state = channel.getConnectivityState(false);
        if (state === ConnectivityState.IDLE) {
          if (firstIdleCount !== undefined) return resolve();
          firstIdleCount = lookupCount;
          channel.getConnectivityState(true);
          return watch();
        }
        channel.watchConnectivityState(state, deadline, watch);
      }
      watch();
    });
    const atIdle = lookupCount;
    assert.ok(atIdle > firstIdleCount!);
    await assertNoMoreLookups(atIdle);
  });

  it('refreshes the service config after an unsuccessful TXT lookup', async () => {
    const policies: string[] = [];
    lookup = async () => ADDRESS;
    lookupTxt = async () => {
      if (lookupCount === 1) throw new Error('ENOTFOUND');
      return [
        [
          'grpc_config=[{"serviceConfig":{"loadBalancingPolicy":"round_robin"}}]',
        ],
      ];
    };
    const dnsResolver = grpc.experimental.createResolver(
      { scheme: 'dns', path: HOST },
      (endpoints, attributes, config) => {
        if (config?.ok) policies.push(config.value.loadBalancingPolicy!);
        return true;
      },
      { 'grpc.dns_min_time_between_resolutions_ms': 0 }
    );
    dnsResolver.updateResolution();
    await delay(0);
    dnsResolver.updateResolution();
    await delay(0);
    dnsResolver.destroy();
    assert.deepStrictEqual(policies, ['round_robin']);
  });

  it('discards old address and TXT results after destroy and reuse', async () => {
    const addresses: ((address: string) => void)[] = [];
    const configs: ((records: string[][]) => void)[] = [];
    lookup = () => new Promise(resolve => addresses.push(resolve));
    lookupTxt = () => new Promise(resolve => configs.push(resolve));
    const results: unknown[] = [];
    const dnsResolver = grpc.experimental.createResolver(
      { scheme: 'dns', path: HOST },
      (endpoints, attributes, config) => {
        results.push([endpoints.ok && endpoints.value[0].addresses[0], config]);
        return true;
      },
      {}
    );
    dnsResolver.updateResolution();
    dnsResolver.destroy();
    dnsResolver.updateResolution();
    configs[0]([['grpc_config=[{"serviceConfig":{}}]']]);
    addresses[0]('192.0.2.1');
    await delay(0);
    configs[1]([]);
    addresses[1](ADDRESS);
    await delay(0);
    dnsResolver.destroy();
    assert.deepStrictEqual(results, [[{ host: ADDRESS, port: 443 }, null]]);
  });
});
