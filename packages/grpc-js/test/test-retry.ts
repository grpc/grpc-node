/*
 * Copyright 2022 gRPC authors.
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
import * as path from 'path';
import * as grpc from '../src';
import { loadProtoFile } from './common';

const protoFile = path.join(__dirname, 'fixtures', 'echo_service.proto');
const EchoService = loadProtoFile(protoFile)
  .EchoService as grpc.ServiceClientConstructor;

/* Counts every echo request received by the test server, including
 * retries and hedged attempts. */
let echoRequestCount = 0;

const serviceImpl = {
  echo: (
    call: grpc.ServerUnaryCall<any, any>,
    callback: grpc.sendUnaryData<any>
  ) => {
    echoRequestCount += 1;
    const respond = () => {
      const succeedOnRetryAttempt = call.metadata.get(
        'succeed-on-retry-attempt'
      );
      const previousAttempts = call.metadata.get('grpc-previous-rpc-attempts');
      if (
        succeedOnRetryAttempt.length === 0 ||
        (previousAttempts.length > 0 &&
          previousAttempts[0] === succeedOnRetryAttempt[0])
      ) {
        callback(null, call.request);
      } else {
        const statusCode = call.metadata.get('respond-with-status');
        const code = statusCode[0]
          ? Number.parseInt(statusCode[0] as string)
          : grpc.status.UNKNOWN;
        callback({
          code: code,
          details: `Failed on retry ${previousAttempts[0] ?? 0}`,
        });
      }
    };
    /* Test-only: delay the response by the requested number of
     * milliseconds, so hedging behaviour can be observed. */
    const delayMs = call.metadata.get('delay-ms');
    if (delayMs.length > 0) {
      setTimeout(respond, Number.parseInt(delayMs[0] as string));
    } else {
      respond();
    }
  },
};

describe('Retries', () => {
  let server: grpc.Server;
  let port: number;
  const originalClone = grpc.Metadata.prototype.clone;

  before(done => {
    server = new grpc.Server();
    server.addService(EchoService.service, serviceImpl);
    server.bindAsync(
      'localhost:0',
      grpc.ServerCredentials.createInsecure(),
      (error, portNumber) => {
        if (error) {
          done(error);
          return;
        }
        port = portNumber;
        server.start();
        done();
      }
    );
  });

  afterEach(() => {
    grpc.Metadata.prototype.clone = originalClone;
  });

  after(() => {
    server.forceShutdown();
  });

  describe('Client with retries disabled', () => {
    let client: InstanceType<grpc.ServiceClientConstructor>;
    before(() => {
      client = new EchoService(
        `localhost:${port}`,
        grpc.credentials.createInsecure(),
        { 'grpc.enable_retries': 0 }
      );
    });

    after(() => {
      client.close();
    });

    it('Should be able to make a basic request', done => {
      client.echo(
        { value: 'test value', value2: 3 },
        (error: grpc.ServiceError, response: any) => {
          assert.ifError(error);
          assert.deepStrictEqual(response, { value: 'test value', value2: 3 });
          done();
        }
      );
    });

    it('Should fail if the server fails the first request', done => {
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '1');
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert(error);
          assert.strictEqual(error.details, 'Failed on retry 0');
          done();
        }
      );
    });
  });

  describe('Client with retries enabled but not configured', () => {
    let client: InstanceType<grpc.ServiceClientConstructor>;
    before(() => {
      client = new EchoService(
        `localhost:${port}`,
        grpc.credentials.createInsecure()
      );
    });

    after(() => {
      client.close();
    });

    it('Should be able to make a basic request', done => {
      client.echo(
        { value: 'test value', value2: 3 },
        (error: grpc.ServiceError, response: any) => {
          assert.ifError(error);
          assert.deepStrictEqual(response, { value: 'test value', value2: 3 });
          done();
        }
      );
    });

    it('Should fail if the server fails the first request', done => {
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '1');
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert(error);
          assert.strictEqual(error.details, 'Failed on retry 0');
          done();
        }
      );
    });
  });

  describe('Client with retries configured', () => {
    let client: InstanceType<grpc.ServiceClientConstructor>;
    before(() => {
      const serviceConfig = {
        loadBalancingConfig: [],
        methodConfig: [
          {
            name: [
              {
                service: 'EchoService',
              },
            ],
            retryPolicy: {
              maxAttempts: 3,
              initialBackoff: '0.1s',
              maxBackoff: '10s',
              backoffMultiplier: 1.2,
              retryableStatusCodes: [14, 'RESOURCE_EXHAUSTED'],
            },
          },
        ],
        retryThrottling: {
          maxTokens: 1000,
          tokenRatio: 0.1,
        },
      };
      client = new EchoService(
        `localhost:${port}`,
        grpc.credentials.createInsecure(),
        { 'grpc.service_config': JSON.stringify(serviceConfig) }
      );
    });

    after(() => {
      client.close();
    });

    it('Should be able to make a basic request', done => {
      client.echo(
        { value: 'test value', value2: 3 },
        (error: grpc.ServiceError, response: any) => {
          assert.ifError(error);
          assert.deepStrictEqual(response, { value: 'test value', value2: 3 });
          done();
        }
      );
    });

    it('Should succeed with few required attempts', done => {
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '2');
      metadata.set('respond-with-status', `${grpc.status.RESOURCE_EXHAUSTED}`);
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert.ifError(error);
          assert.deepStrictEqual(response, { value: 'test value', value2: 3 });
          done();
        }
      );
    });

    it('Should fail with many required attempts', done => {
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '4');
      metadata.set('respond-with-status', `${grpc.status.RESOURCE_EXHAUSTED}`);
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert(error);
          assert.strictEqual(error.details, 'Failed on retry 2');
          done();
        }
      );
    });

    it('Should not retry immediately when the configured backoff overflows the timer limit', done => {
      const serviceConfig = {
        loadBalancingConfig: [],
        methodConfig: [
          {
            name: [
              {
                service: 'EchoService',
              },
            ],
            retryPolicy: {
              maxAttempts: 3,
              initialBackoff: '9999999999s',
              maxBackoff: '9999999999s',
              backoffMultiplier: 2,
              retryableStatusCodes: [14, 'RESOURCE_EXHAUSTED'],
            },
          },
        ],
      };
      const client2 = new EchoService(
        `localhost:${port}`,
        grpc.credentials.createInsecure(),
        { 'grpc.service_config': JSON.stringify(serviceConfig) }
      );
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '2');
      metadata.set('respond-with-status', `${grpc.status.RESOURCE_EXHAUSTED}`);
      const requestsBefore = echoRequestCount;
      client2.echo(
        { value: 'test value', value2: 3 },
        metadata,
        { deadline: Date.now() + 1000 },
        (error: grpc.ServiceError, response: any) => {
          assert(error);
          assert.strictEqual(error.code, grpc.status.DEADLINE_EXCEEDED);
          /* The retry backoff is far past the 32-bit timer limit, so the
           * retry must not fire within the deadline: the server should
           * have seen exactly one attempt. */
          assert.strictEqual(echoRequestCount - requestsBefore, 1);
          done();
        }
      );
    });

    it('Should fail with a fatal status code', done => {
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '2');
      metadata.set('respond-with-status', `${grpc.status.NOT_FOUND}`);
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert(error);
          assert.strictEqual(error.details, 'Failed on retry 0');
          done();
        }
      );
    });

    it('Should not be able to make more than 5 attempts', done => {
      const serviceConfig = {
        loadBalancingConfig: [],
        methodConfig: [
          {
            name: [
              {
                service: 'EchoService',
              },
            ],
            retryPolicy: {
              maxAttempts: 10,
              initialBackoff: '0.1s',
              maxBackoff: '10s',
              backoffMultiplier: 1.2,
              retryableStatusCodes: [14, 'RESOURCE_EXHAUSTED'],
            },
          },
        ],
      };
      const client2 = new EchoService(
        `localhost:${port}`,
        grpc.credentials.createInsecure(),
        { 'grpc.service_config': JSON.stringify(serviceConfig) }
      );
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '6');
      metadata.set('respond-with-status', `${grpc.status.RESOURCE_EXHAUSTED}`);
      client2.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert(error);
          assert.strictEqual(error.details, 'Failed on retry 4');
          done();
        }
      );
    });

    it('Should be able to make more than 5 attempts with a channel argument', done => {
      const serviceConfig = {
        loadBalancingConfig: [],
        methodConfig: [
          {
            name: [
              {
                service: 'EchoService',
              },
            ],
            retryPolicy: {
              maxAttempts: 10,
              initialBackoff: '0.1s',
              maxBackoff: '10s',
              backoffMultiplier: 1.2,
              retryableStatusCodes: [14, 'RESOURCE_EXHAUSTED'],
            },
          },
        ],
      };
      const client2 = new EchoService(
        `localhost:${port}`,
        grpc.credentials.createInsecure(),
        {
          'grpc.service_config': JSON.stringify(serviceConfig),
          'grpc-node.retry_max_attempts_limit': 8
        }
      );
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '7');
      metadata.set('respond-with-status', `${grpc.status.RESOURCE_EXHAUSTED}`);
      client2.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert.ifError(error);
          assert.deepStrictEqual(response, { value: 'test value', value2: 3 });
          done();
        }
      );
    });

    it('Should not retry on custom error code', done => {
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '2');
      metadata.set('respond-with-status', '300');
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert(error);
          assert.strictEqual(error.code, 300);
          assert.strictEqual(error.details, 'Failed on retry 0');
          done();
        }
      );
    });

    it('Should not clone metadata in RetryingCall on the initial attempt', done => {
      const metadata = new grpc.Metadata();
      metadata.set('custom-header', 'custom-value');
      const clonedInstances: grpc.Metadata[] = [];
      grpc.Metadata.prototype.clone = function (this: grpc.Metadata) {
        const cloned = originalClone.call(this);
        clonedInstances.push(cloned);
        return cloned;
      };
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        { deadline: Date.now() + 10000 },
        (error: grpc.ServiceError, response: any) => {
          grpc.Metadata.prototype.clone = originalClone;
          assert.ifError(error);
          assert.deepStrictEqual(response, { value: 'test value', value2: 3 });
          // Cloned only in ResolvingCall.start and LoadBalancingCall.doPick
          assert.strictEqual(clonedInstances.length, 2);
          // Caller metadata remains unmutated
          assert.deepStrictEqual(metadata.getMap(), {
            'custom-header': 'custom-value',
          });
          // First clone (RetryingCall.initialMetadata / LoadBalancingCall.metadata)
          // must not be mutated by LoadBalancingCall.doPick (e.g. grpc-timeout)
          const retryingCallInitialMetadata = clonedInstances[0];
          assert.strictEqual(
            retryingCallInitialMetadata.get('grpc-timeout').length,
            0
          );
          // Second clone (finalMetadata in LoadBalancingCall.doPick) receives grpc-timeout
          const loadBalancingFinalMetadata = clonedInstances[1];
          assert.strictEqual(
            loadBalancingFinalMetadata.get('grpc-timeout').length,
            1
          );
          done();
        }
      );
    });

    it('Should clone metadata on retry attempts without mutating RetryingCall initialMetadata', done => {
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '2');
      metadata.set('respond-with-status', `${grpc.status.RESOURCE_EXHAUSTED}`);
      const callCredentials = grpc.credentials.createFromMetadataGenerator(
        (_options, callback) => {
          const credentialsMetadata = new grpc.Metadata();
          credentialsMetadata.set('authorization', 'Bearer test-token');
          callback(null, credentialsMetadata);
        }
      );
      const clonedInstances: grpc.Metadata[] = [];
      grpc.Metadata.prototype.clone = function (this: grpc.Metadata) {
        const cloned = originalClone.call(this);
        clonedInstances.push(cloned);
        return cloned;
      };
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        { credentials: callCredentials, deadline: Date.now() + 10000 },
        (error: grpc.ServiceError, response: any) => {
          grpc.Metadata.prototype.clone = originalClone;
          assert.ifError(error);
          assert.deepStrictEqual(response, { value: 'test value', value2: 3 });
          // 1 in ResolvingCall.start + 2 in RetryingCall (attempts 2 & 3) + 3 in LoadBalancingCall.doPick
          assert.strictEqual(clonedInstances.length, 6);
          assert.strictEqual(
            metadata.get('grpc-previous-rpc-attempts').length,
            0
          );
          assert.strictEqual(metadata.get('authorization').length, 0);
          assert.strictEqual(metadata.get('grpc-timeout').length, 0);
          // First clone (RetryingCall.initialMetadata, passed uncloned to LoadBalancingCall on attempt 1)
          // must not be polluted by RetryingCall, LoadBalancingCall, or post-start caller mutations
          const retryingCallInitialMetadata = clonedInstances[0];
          assert.strictEqual(
            retryingCallInitialMetadata.get('grpc-previous-rpc-attempts')
              .length,
            0
          );
          assert.strictEqual(
            retryingCallInitialMetadata.get('authorization').length,
            0
          );
          assert.strictEqual(
            retryingCallInitialMetadata.get('grpc-timeout').length,
            0
          );
          assert.strictEqual(
            retryingCallInitialMetadata.get('mutated-after-start').length,
            0
          );
          done();
        }
      );
      // Mutate caller metadata while the RPC and its retry attempts are in flight
      metadata.set('mutated-after-start', 'true');
      metadata.set('succeed-on-retry-attempt', '99');
    });
  });

  describe('Client with hedging configured', () => {
    let client: InstanceType<grpc.ServiceClientConstructor>;
    before(() => {
      const serviceConfig = {
        loadBalancingConfig: [],
        methodConfig: [
          {
            name: [
              {
                service: 'EchoService',
              },
            ],
            hedgingPolicy: {
              maxAttempts: 3,
              nonFatalStatusCodes: [14, 'RESOURCE_EXHAUSTED'],
            },
          },
        ],
      };
      client = new EchoService(
        `localhost:${port}`,
        grpc.credentials.createInsecure(),
        { 'grpc.service_config': JSON.stringify(serviceConfig) }
      );
    });

    after(() => {
      client.close();
    });

    it('Should be able to make a basic request', done => {
      client.echo(
        { value: 'test value', value2: 3 },
        (error: grpc.ServiceError, response: any) => {
          assert.ifError(error);
          assert.deepStrictEqual(response, { value: 'test value', value2: 3 });
          done();
        }
      );
    });

    it('Should succeed with few required attempts', done => {
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '2');
      metadata.set('respond-with-status', `${grpc.status.RESOURCE_EXHAUSTED}`);
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert.ifError(error);
          assert.deepStrictEqual(response, { value: 'test value', value2: 3 });
          done();
        }
      );
    });

    it('Should fail with many required attempts', done => {
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '4');
      metadata.set('respond-with-status', `${grpc.status.RESOURCE_EXHAUSTED}`);
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert(error);
          assert(error.details.startsWith('Failed on retry'));
          done();
        }
      );
    });

    it('Should fail with a fatal status code', done => {
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '2');
      metadata.set('respond-with-status', `${grpc.status.NOT_FOUND}`);
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert(error);
          assert(error.details.startsWith('Failed on retry'));
          done();
        }
      );
    });

    it('Should not start hedged attempts immediately when the hedging delay overflows the timer limit', done => {
      const serviceConfig = {
        loadBalancingConfig: [],
        methodConfig: [
          {
            name: [
              {
                service: 'EchoService',
              },
            ],
            hedgingPolicy: {
              maxAttempts: 3,
              hedgingDelay: '9999999999s',
              nonFatalStatusCodes: [14, 'RESOURCE_EXHAUSTED'],
            },
          },
        ],
      };
      const client2 = new EchoService(
        `localhost:${port}`,
        grpc.credentials.createInsecure(),
        { 'grpc.service_config': JSON.stringify(serviceConfig) }
      );
      const metadata = new grpc.Metadata();
      metadata.set('delay-ms', '500');
      const requestsBefore = echoRequestCount;
      client2.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert.ifError(error);
          assert.deepStrictEqual(response, { value: 'test value', value2: 3 });
          /* The hedging delay is far past the 32-bit timer limit, so no
           * hedged attempt may start while the first attempt is in
           * flight: the server should have seen exactly one attempt. */
          assert.strictEqual(echoRequestCount - requestsBefore, 1);
          done();
        }
      );
    });

    it('Should not be able to make more than 5 attempts', done => {
      const serviceConfig = {
        loadBalancingConfig: [],
        methodConfig: [
          {
            name: [
              {
                service: 'EchoService',
              },
            ],
            hedgingPolicy: {
              maxAttempts: 10,
              nonFatalStatusCodes: [14, 'RESOURCE_EXHAUSTED'],
            },
          },
        ],
      };
      const client2 = new EchoService(
        `localhost:${port}`,
        grpc.credentials.createInsecure(),
        { 'grpc.service_config': JSON.stringify(serviceConfig) }
      );
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '6');
      metadata.set('respond-with-status', `${grpc.status.RESOURCE_EXHAUSTED}`);
      client2.echo(
        { value: 'test value', value2: 3 },
        metadata,
        (error: grpc.ServiceError, response: any) => {
          assert(error);
          assert(error.details.startsWith('Failed on retry'));
          done();
        }
      );
    });

    it('Should clone metadata on hedged attempts without mutating RetryingCall initialMetadata', done => {
      const metadata = new grpc.Metadata();
      metadata.set('succeed-on-retry-attempt', '2');
      metadata.set('respond-with-status', `${grpc.status.RESOURCE_EXHAUSTED}`);
      const callCredentials = grpc.credentials.createFromMetadataGenerator(
        (_options, callback) => {
          const credentialsMetadata = new grpc.Metadata();
          credentialsMetadata.set('authorization', 'Bearer test-token');
          callback(null, credentialsMetadata);
        }
      );
      const clonedInstances: grpc.Metadata[] = [];
      grpc.Metadata.prototype.clone = function (this: grpc.Metadata) {
        const cloned = originalClone.call(this);
        clonedInstances.push(cloned);
        return cloned;
      };
      client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        { credentials: callCredentials, deadline: Date.now() + 10000 },
        (error: grpc.ServiceError, response: any) => {
          grpc.Metadata.prototype.clone = originalClone;
          assert.ifError(error);
          assert.deepStrictEqual(response, { value: 'test value', value2: 3 });
          // 1 in ResolvingCall.start + 2 in RetryingCall (hedged attempts 2 & 3) + 3 in LoadBalancingCall.doPick
          assert.strictEqual(clonedInstances.length, 6);
          const retryingCallInitialMetadata = clonedInstances[0];
          assert.strictEqual(
            retryingCallInitialMetadata.get('grpc-previous-rpc-attempts')
              .length,
            0
          );
          assert.strictEqual(
            retryingCallInitialMetadata.get('authorization').length,
            0
          );
          assert.strictEqual(
            retryingCallInitialMetadata.get('grpc-timeout').length,
            0
          );
          done();
        }
      );
    });
  });
});

describe('Retries after cancellation', () => {
  /* Counts the attempts started for each call-id. Client streaming handlers
   * run as soon as an attempt's headers arrive, so every attempt is counted. */
  const attemptCounts = new Map<string, number>();
  const cancellationServiceImpl = {
    echo: (
      call: grpc.ServerUnaryCall<any, any>,
      callback: grpc.sendUnaryData<any>
    ) => {
      const id = call.metadata.get('call-id')[0] as string | undefined;
      if (id) {
        attemptCounts.set(id, (attemptCounts.get(id) ?? 0) + 1);
        callback({ code: grpc.status.UNAVAILABLE, details: 'Unavailable' });
      } else {
        callback(null, call.request);
      }
    },
    echoClientStream: (
      call: grpc.ServerReadableStream<any, any>,
      callback: grpc.sendUnaryData<any>
    ) => {
      const id = call.metadata.get('call-id')[0] as string;
      attemptCounts.set(id, (attemptCounts.get(id) ?? 0) + 1);
      callback({ code: grpc.status.UNAVAILABLE, details: 'Unavailable' });
    },
  };
  const serviceConfig = {
    loadBalancingConfig: [],
    methodConfig: [
      {
        name: [{ service: 'EchoService' }],
        retryPolicy: {
          maxAttempts: 3,
          initialBackoff: '0.3s',
          maxBackoff: '0.3s',
          backoffMultiplier: 1,
          retryableStatusCodes: ['UNAVAILABLE'],
        },
      },
    ],
  };
  let server: grpc.Server;
  let client: InstanceType<grpc.ServiceClientConstructor>;
  before(done => {
    server = new grpc.Server({ 'grpc.max_concurrent_streams': 3 });
    server.addService(EchoService.service, cancellationServiceImpl);
    server.bindAsync(
      'localhost:0',
      grpc.ServerCredentials.createInsecure(),
      (error, port) => {
        if (error) {
          done(error);
          return;
        }
        client = new EchoService(
          `localhost:${port}`,
          grpc.credentials.createInsecure(),
          { 'grpc.service_config': JSON.stringify(serviceConfig) }
        );
        done();
      }
    );
  });

  after(() => {
    client.close();
    server.forceShutdown();
  });

  function cancelDuringBackoff(
    id: string,
    streaming: boolean,
    done: () => void
  ) {
    const metadata = new grpc.Metadata();
    metadata.set('call-id', id);
    let call: grpc.ClientWritableStream<any> | grpc.ClientUnaryCall;
    if (streaming) {
      const stream = client.echoClientStream(metadata, () => {});
      stream.write({ value: 'test value', value2: 3 });
      call = stream;
    } else {
      call = client.echo(
        { value: 'test value', value2: 3 },
        metadata,
        () => {}
      );
    }
    const waitForFirstAttempt = () => {
      if (!attemptCounts.get(id)) {
        setTimeout(waitForFirstAttempt, 5);
        return;
      }
      // The first attempt failed; the retry is waiting out its backoff.
      setTimeout(() => {
        call.cancel();
        done();
      }, 50);
    };
    waitForFirstAttempt();
  }

  it('Should not start new attempts after the call is cancelled during backoff', done => {
    cancelDuringBackoff('cancelled', true, () => {
      setTimeout(() => {
        assert.strictEqual(attemptCounts.get('cancelled'), 1);
        done();
      }, 1000);
    });
  });

  it('Should not leak streams when calls are cancelled during backoff', done => {
    let cancelled = 0;
    for (let i = 0; i < 3; i++) {
      /* A unary retry attempt started after cancellation has no message to
       * send, so the server never responds and its stream stays open. */
      cancelDuringBackoff(`leak-${i}`, false, () => {
        cancelled += 1;
        if (cancelled < 3) {
          return;
        }
        // The server allows 3 concurrent streams. Leaked retry attempts would
        // hold all of them, so this call could never start.
        setTimeout(() => {
          client.echo(
            { value: 'test value', value2: 3 },
            { deadline: Date.now() + 2000 },
            (error: grpc.ServiceError, response: any) => {
              assert.ifError(error);
              assert.deepStrictEqual(response, {
                value: 'test value',
                value2: 3,
              });
              done();
            }
          );
        }, 500);
      });
    }
  });
});

describe('Transparent retries for queued HTTP/2 streams', function () {
  this.timeout(5000);

  let server: http2.Http2Server;
  let client: InstanceType<grpc.ServiceClientConstructor>;
  let sessions: Set<http2.ServerHttp2Session>;
  let settingsAcknowledged: Promise<void>;

  beforeEach(done => {
    sessions = new Set();
    server = http2.createServer({ settings: { maxConcurrentStreams: 1 } });
    settingsAcknowledged = new Promise(resolve => {
      server.once('session', session => {
        session.once('localSettings', () => resolve());
      });
    });
    server.on('session', session => {
      sessions.add(session);
      session.on('close', () => sessions.delete(session));
    });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      client = new EchoService(
        `127.0.0.1:${port}`,
        grpc.credentials.createInsecure()
      );
      done();
    });
  });

  afterEach(done => {
    client.close();
    for (const session of sessions) {
      session.destroy();
    }
    server.close(done);
  });

  function respond(stream: http2.ServerHttp2Stream, body: Buffer) {
    stream.respond(
      { ':status': 200, 'content-type': 'application/grpc' },
      { waitForTrailers: true }
    );
    stream.on('wantTrailers', () => {
      stream.sendTrailers({ 'grpc-status': '0' });
    });
    stream.end(body);
  }

  function request(id: string) {
    const metadata = new grpc.Metadata();
    metadata.set('request-id', id);
    return new Promise<{ error: grpc.ServiceError | null; response: any }>(
      resolve => {
        client.echo(
          { value: id, value2: 3 },
          metadata,
          { deadline: Date.now() + 2000 },
          (error: grpc.ServiceError | null, response: any) => {
            resolve({ error, response });
          }
        );
      }
    );
  }

  async function startQueuedCalls() {
    const receivedRequests = new Map<string, number>();
    let firstStream!: http2.ServerHttp2Stream;
    let firstBody!: Buffer;
    let resolveFirstRequest!: () => void;
    const firstRequest = new Promise<void>(resolve => {
      resolveFirstRequest = resolve;
    });
    server.on('stream', (stream: http2.ServerHttp2Stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        const id = headers['request-id'] as string;
        receivedRequests.set(id, (receivedRequests.get(id) ?? 0) + 1);
        const body = Buffer.concat(chunks);
        if (id === 'first') {
          firstStream = stream;
          firstBody = body;
          resolveFirstRequest();
        } else {
          respond(stream, body);
        }
      });
    });
    const first = request('first');
    await firstRequest;
    await settingsAcknowledged;
    const queued = request('queued');
    // Let the second request reach the HTTP/2 queue while the first is open.
    await new Promise<void>(resolve => setImmediate(resolve));
    return { first, queued, firstStream, firstBody, receivedRequests };
  }

  it('Should transparently retry a queued request refused by GOAWAY', async () => {
    const calls = await startQueuedCalls();
    // The first GOAWAY of graceful shutdown uses the maximum stream ID.
    calls.firstStream.session!.goaway(
      http2.constants.NGHTTP2_NO_ERROR,
      0x7fffffff
    );
    respond(calls.firstStream, calls.firstBody);

    const [first, queued] = await Promise.all([calls.first, calls.queued]);
    assert.ifError(first.error);
    assert.ifError(queued.error);
    assert.deepStrictEqual(first.response, { value: 'first', value2: 3 });
    assert.deepStrictEqual(queued.response, { value: 'queued', value2: 3 });
    assert.strictEqual(calls.receivedRequests.get('first'), 1);
    assert.strictEqual(calls.receivedRequests.get('queued'), 1);
  });

  it('Should respect disabled retries for a queued request refused by GOAWAY', async () => {
    client.close();
    const port = (server.address() as AddressInfo).port;
    client = new EchoService(
      `127.0.0.1:${port}`,
      grpc.credentials.createInsecure(),
      { 'grpc.enable_retries': 0 }
    );
    const calls = await startQueuedCalls();
    calls.firstStream.session!.goaway(
      http2.constants.NGHTTP2_NO_ERROR,
      0x7fffffff
    );
    respond(calls.firstStream, calls.firstBody);

    const [first, queued] = await Promise.all([calls.first, calls.queued]);
    assert.ifError(first.error);
    assert(queued.error);
    assert.strictEqual(queued.error.code, grpc.status.UNAVAILABLE);
    assert.strictEqual(calls.receivedRequests.get('first'), 1);
    assert.strictEqual(calls.receivedRequests.has('queued'), false);
  });

  it('Should not retry processed requests when the connection drops', async () => {
    const calls = await startQueuedCalls();
    calls.firstStream.session!.destroy();

    const [first, queued] = await Promise.all([calls.first, calls.queued]);
    assert(first.error);
    assert(queued.error);
    assert.strictEqual(calls.receivedRequests.get('first'), 1);
    assert.strictEqual(calls.receivedRequests.has('queued'), false);
  });
});
