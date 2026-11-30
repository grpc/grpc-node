/*
 * Copyright 2025 gRPC authors.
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
import * as path from 'path';

import * as grpc from '../src';
import { loadProtoFile } from './common';
import { EchoServiceClient } from './generated/EchoService';
import { ProtoGrpcType } from './generated/echo_service'
import {
  WeightedPicker,
  WeightedRoundRobinLoadBalancingConfig,
  WeightedRoundRobinPicker,
} from '../src/load-balancer-weighted-round-robin';
import { PickArgs, PickResult, PickResultType } from '../src/picker';

const protoFile = path.join(__dirname, 'fixtures', 'echo_service.proto');
const EchoService = (loadProtoFile(protoFile) as unknown as ProtoGrpcType).EchoService;

function makeNCalls(client: EchoServiceClient, count: number): Promise<{[serverId: string]: number}> {
  const result: {[serverId: string]: number} = {};
  const promises: Promise<void>[] = [];
  for (let index = 0; index < count; index++) {
    promises.push(
      new Promise<void>((resolve, reject) => {
        const deadline = new Date();
        deadline.setSeconds(deadline.getSeconds() + 2);
        const call = client.echo({}, {deadline}, (error, value) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
        call.on('metadata', metadata => {
          const serverEntry = metadata.get('server');
          if (serverEntry.length > 0) {
            const serverId = serverEntry[0] as string;
            if (!(serverId in result)) {
              result[serverId] = 0;
            }
            result[serverId] += 1;
          }
        });
      })
    );
  }
  return Promise.all(promises).then(() => result);
}

function warmupAllServers(client: EchoServiceClient, serverCount = 2): Promise<void> {
  const seenServers = new Set<string>();
  const deadline = new Date();
  deadline.setSeconds(deadline.getSeconds() + 5);

  return new Promise<void>((resolve, reject) => {
    function sendNextCall() {
      if (seenServers.size >= serverCount) {
        resolve();
        return;
      }
      const call = client.echo({}, {deadline}, error => {
        if (error) {
          reject(error);
          return;
        }
        sendNextCall();
      });
      call.on('metadata', metadata => {
        const serverEntry = metadata.get('server');
        if (serverEntry.length > 0) {
          const serverId = serverEntry[0] as string;
          if (serverId) {
            seenServers.add(serverId);
          }
        }
      });
    }
    sendNextCall();
  });
}

function waitForPickerUpdate(client: EchoServiceClient, timeoutMs = 2000): Promise<void> {
  const internalChannel = (client.getChannel() as any).internalChannel;
  const initialPicker = internalChannel.currentPicker;
  const startTime = Date.now();

  return new Promise<void>((resolve, reject) => {
    const checkPicker = () => {
      if (internalChannel.currentPicker !== initialPicker) {
        resolve();
      } else if (Date.now() - startTime > timeoutMs) {
        reject(new Error('Timed out waiting for WeightedRoundRobinPicker to update'));
      } else {
        setTimeout(checkPicker, 10);
      }
    };
    checkPicker();
  });
}

function createServiceConfig(wrrConfig: object): grpc.ServiceConfig {
  return {
    methodConfig: [],
    loadBalancingConfig: [
      {'weighted_round_robin': wrrConfig}
    ]
  };
}

function createClient(ports: number[], serviceConfig: grpc.ServiceConfig) {
  return new EchoService(`ipv4:${ports.map(port => `127.0.0.1:${port}`).join(',')}`, grpc.credentials.createInsecure(), {'grpc.service_config': JSON.stringify(serviceConfig)});
}

function waitForClientReady(client: EchoServiceClient): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = new Date();
    deadline.setSeconds(deadline.getSeconds() + 5);
    client.waitForReady(deadline, error => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

function asyncTimeout(delay: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, delay);
  });
}

function countPickerSelections(
  weights: number[],
  totalPicks: number
): number[] {
  const counts = new Array<number>(weights.length).fill(0);
  const children: WeightedPicker[] = weights.map((weight, index) => ({
    endpointName: `endpoint-${index}`,
    weight,
    picker: {
      pick(): PickResult {
        counts[index] += 1;
        return {
          pickResultType: PickResultType.COMPLETE,
          subchannel: null,
          status: null,
          onCallStarted: null,
          onCallEnded: null,
        };
      },
    },
  }));
  const picker = new WeightedRoundRobinPicker(children, () => {});
  const pickArgs: PickArgs = {
    metadata: new grpc.Metadata(),
    extraPickInfo: {},
  };
  for (let i = 0; i < totalPicks; i++) {
    picker.pick(pickArgs);
  }
  return counts;
}

describe('Weighted round robin LB policy', function () {
  this.timeout(process.platform === 'win32' ? 10000 : 5000);
  describe('Config parsing', () => {
    it('Should have default values with an empty object', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({});
      assert.strictEqual(config.getEnableOobLoadReport(), false);
      assert.strictEqual(config.getBlackoutPeriodMs(), 10_000);
      assert.strictEqual(config.getErrorUtilizationPenalty(), 1);
      assert.strictEqual(config.getOobLoadReportingPeriodMs(), 10_000);
      assert.strictEqual(config.getWeightExpirationPeriodMs(), 180_000);
      assert.strictEqual(config.getWeightUpdatePeriodMs(), 1_000);
    });
    it('Should handle enable_oob_load_report', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({
        enable_oob_load_report: true
      });
      assert.strictEqual(config.getEnableOobLoadReport(), true);
    });
    it('Should handle error_utilization_penalty', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({
        error_utilization_penalty: 0.5
      });
      assert.strictEqual(config.getErrorUtilizationPenalty(), 0.5);
    });
    it('Should reject negative error_utilization_penalty', () => {
      const loadBalancingConfig = {
        error_utilization_penalty: -1
      };
      assert.throws(() => {
        WeightedRoundRobinLoadBalancingConfig.createFromJson(loadBalancingConfig);
      }, /error_utilization_penalty < 0/);
    });
    it('Should handle blackout_period as a string', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({
        blackout_period: '1s'
      });
      assert.strictEqual(config.getBlackoutPeriodMs(), 1_000);
    });
    it('Should handle blackout_period as an object', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({
        blackout_period: {
          seconds: 1,
          nanos: 0
        }
      });
      assert.strictEqual(config.getBlackoutPeriodMs(), 1_000);
    });
    it('Should handle oob_load_reporting_period as a string', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({
        oob_load_reporting_period: '1s'
      });
      assert.strictEqual(config.getOobLoadReportingPeriodMs(), 1_000);
    });
    it('Should handle oob_load_reporting_period as an object', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({
        oob_load_reporting_period: {
          seconds: 1,
          nanos: 0
        }
      });
      assert.strictEqual(config.getOobLoadReportingPeriodMs(), 1_000);
    });
    it('Should handle weight_expiration_period as a string', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({
        weight_expiration_period: '1s'
      });
      assert.strictEqual(config.getWeightExpirationPeriodMs(), 1_000);
    });
    it('Should handle weight_expiration_period as an object', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({
        weight_expiration_period: {
          seconds: 1,
          nanos: 0
        }
      });
      assert.strictEqual(config.getWeightExpirationPeriodMs(), 1_000);
    });
    it('Should handle weight_update_period as a string', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({
        weight_update_period: '2s'
      });
      assert.strictEqual(config.getWeightUpdatePeriodMs(), 2_000);
    });
    it('Should handle weight_update_period as an object', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({
        weight_update_period: {
          seconds: 2,
          nanos: 0
        }
      });
      assert.strictEqual(config.getWeightUpdatePeriodMs(), 2_000);
    });
    it('Should cap weight_update_period to a minimum of 0.1s', () => {
      const config = WeightedRoundRobinLoadBalancingConfig.createFromJson({
        weight_update_period: '0.01s'
      });
      assert.strictEqual(config.getWeightUpdatePeriodMs(), 100);
    });
  });
  describe('WeightedRoundRobinPicker', () => {
    it('Should assign average weight period to unweighted endpoints with large weights', () => {
      const counts = countPickerSelections([100, 100, 0], 300);
      for (const count of counts) {
        assert(
          Math.abs(count - 100) <= 2,
          `Expected ~100 picks each, got [${counts.join(', ')}]`
        );
      }
    });
    it('Should assign average weight period to unweighted endpoints with small weights', () => {
      const counts = countPickerSelections([0.01, 0.01, 0], 300);
      for (const count of counts) {
        assert(
          Math.abs(count - 100) <= 2,
          `Expected ~100 picks each, got [${counts.join(', ')}]`
        );
      }
    });
    it('Should weight unweighted endpoints at the mean of mixed positive weights', () => {
      // Mean of [200, 100] is 150 -> ratios 200:100:150 = 4:2:3
      const counts = countPickerSelections([200, 100, 0], 900);
      assert(
        Math.abs(counts[0] - 400) <= 3 &&
          Math.abs(counts[1] - 200) <= 3 &&
          Math.abs(counts[2] - 300) <= 3,
        `Expected ~[400, 200, 300], got [${counts.join(', ')}]`
      );
    });
  });
  describe('Per-call metrics', () => {
    const server1Metrics = {
      qps: 0,
      utilization: 0,
      eps: 0
    };
    const server2Metrics = {
      qps: 0,
      utilization: 0,
      eps: 0
    };
    const server1 = new grpc.Server({'grpc.server_call_metric_recording': 1});
    const server2 = new grpc.Server({'grpc.server_call_metric_recording': 1});
    const server1Impl = {
      echo: (
        call: grpc.ServerUnaryCall<any, any>,
        callback: grpc.sendUnaryData<any>
      ) => {
        const metricsRecorder = call.getMetricsRecorder();
        metricsRecorder.recordQpsMetric(server1Metrics.qps);
        metricsRecorder.recordApplicationUtilizationMetric(server1Metrics.utilization);
        metricsRecorder.recordEpsMetric(server1Metrics.eps);
        const metadata = new grpc.Metadata();
        metadata.set('server', '1');
        call.sendMetadata(metadata);
        callback(null, call.request);
      },
    };
    const server2Impl = {
      echo: (
        call: grpc.ServerUnaryCall<any, any>,
        callback: grpc.sendUnaryData<any>
      ) => {
        const metricsRecorder = call.getMetricsRecorder();
        metricsRecorder.recordQpsMetric(server2Metrics.qps);
        metricsRecorder.recordApplicationUtilizationMetric(server2Metrics.utilization);
        metricsRecorder.recordEpsMetric(server2Metrics.eps);
        const metadata = new grpc.Metadata();
        metadata.set('server', '2');
        call.sendMetadata(metadata);
        callback(null, call.request);
      },
    };
    let port1: number;
    let port2: number;
    let client: EchoServiceClient | null = null;
    before(done => {
      const creds = grpc.ServerCredentials.createInsecure();
      server1.addService(EchoService.service, server1Impl);
      server2.addService(EchoService.service, server2Impl);
      server1.bindAsync('localhost:0', creds, (error1, server1Port) => {
        if (error1) {
          done(error1);
          return;
        }
        port1 = server1Port;
        server2.bindAsync('localhost:0', creds, (error2, server2Port) => {
          if (error2) {
            done(error2);
            return;
          }
          port2 = server2Port;
          done();
        });
      });
    });
    beforeEach(() => {
      server1Metrics.qps = 0;
      server1Metrics.utilization = 0;
      server1Metrics.eps = 0;
      server2Metrics.qps = 0;
      server2Metrics.utilization = 0;
      server2Metrics.eps = 0;
    });
    afterEach(() => {
      client?.close();
      client = null;
    });
    after(() => {
      server1.forceShutdown();
      server2.forceShutdown();
    });
    it('Should evenly balance among endpoints with no weight', async () => {
      const serviceConfig = createServiceConfig({});
      client = createClient([port1, port2], serviceConfig);
      await waitForClientReady(client);
      await warmupAllServers(client);
      const result = await makeNCalls(client, 30);
      assert(Math.abs(result['1'] - result['2']) < 3, `server1: ${result['1']}, server2: ${result[2]}`);
    });
    it('Should send more requests to endpoints with higher QPS', async () => {
      const serviceConfig = createServiceConfig({
        blackout_period: '0.01s',
        weight_update_period: '0.1s'
      });
      client = createClient([port1, port2], serviceConfig);
      await waitForClientReady(client);
      server1Metrics.qps = 3;
      server1Metrics.utilization = 1;
      server2Metrics.qps = 1;
      server2Metrics.utilization = 1;
      await warmupAllServers(client);
      await waitForPickerUpdate(client);
      const result = await makeNCalls(client, 40);
      assert(Math.abs(result['1'] - 30) < 3, `server1: ${result['1']}, server2: ${result['2']}`);
    });
    // Calls aren't fast enough for this to work consistently
    it.skip('Should wait for the blackout period to apply weights', async () => {
      const serviceConfig = createServiceConfig({
        blackout_period: '0.5s'
      });
      client = createClient([port1, port2], serviceConfig);
      server1Metrics.qps = 3;
      server1Metrics.utilization = 1;
      server2Metrics.qps = 1;
      server2Metrics.utilization = 1;
      await makeNCalls(client, 10);
      await asyncTimeout(100);
      const result1 = await makeNCalls(client, 20);
      assert(Math.abs(result1['1'] - result1['2']) < 3, `result1: server1: ${result1['1']}, server2: ${result1[2]}`);
      await asyncTimeout(400);
      const result2 = await makeNCalls(client, 40);
      assert(Math.abs(result2['1'] - 30) < 2, `result2: server1: ${result2['1']}, server2: ${result2['2']}`);
    })
    // Calls aren't fast enough for this to work consistently
    it.skip('Should wait for the weight update period to apply weights', async () => {
      const serviceConfig = createServiceConfig({
        blackout_period: '0.01s',
        weight_update_period: '1s'
      });
      client = createClient([port1, port2], serviceConfig);
      server1Metrics.qps = 3;
      server1Metrics.utilization = 1;
      server2Metrics.qps = 1;
      server2Metrics.utilization = 1;
      await makeNCalls(client, 10);
      await asyncTimeout(100);
      const result1 = await makeNCalls(client, 20);
      assert(Math.abs(result1['1'] - result1['2']) < 3, `result1: server1: ${result1['1']}, server2: ${result1[2]}`);
      await asyncTimeout(400);
      const result2 = await makeNCalls(client, 40);
      assert(Math.abs(result2['1'] - 30) < 2, `result2: server1: ${result2['1']}, server2: ${result2['2']}`);
    })
    it('Should send more requests to endpoints with lower EPS', async () => {
      const serviceConfig = createServiceConfig({
        blackout_period: '0.01s',
        weight_update_period: '0.1s',
        error_utilization_penalty: 1
      });
      client = createClient([port1, port2], serviceConfig);
      await waitForClientReady(client);
      server1Metrics.qps = 2;
      server1Metrics.utilization = 1;
      server1Metrics.eps = 0;
      server2Metrics.qps = 2;
      server2Metrics.utilization = 1;
      server2Metrics.eps = 2;
      await warmupAllServers(client);
      await waitForPickerUpdate(client);
      const result = await makeNCalls(client, 30);
      assert(Math.abs(result['1'] - 20) < 3, `server1: ${result['1']}, server2: ${result['2']}`);
    });
  });
  describe('Out of band metrics', () => {
    const server1MetricRecorder = new grpc.ServerMetricRecorder();
    const server2MetricRecorder = new grpc.ServerMetricRecorder();
    const server1 = new grpc.Server();
    const server2 = new grpc.Server();
    const server1Impl = {
      echo: (
        call: grpc.ServerUnaryCall<any, any>,
        callback: grpc.sendUnaryData<any>
      ) => {
        const metadata = new grpc.Metadata();
        metadata.set('server', '1');
        call.sendMetadata(metadata);
        callback(null, call.request);
      },
    };
    const server2Impl = {
      echo: (
        call: grpc.ServerUnaryCall<any, any>,
        callback: grpc.sendUnaryData<any>
      ) => {
        const metadata = new grpc.Metadata();
        metadata.set('server', '2');
        call.sendMetadata(metadata);
        callback(null, call.request);
      },
    };
    let port1: number;
    let port2: number;
    let client: EchoServiceClient | null = null;
    before(done => {
      const creds = grpc.ServerCredentials.createInsecure();
      server1.addService(EchoService.service, server1Impl);
      server2.addService(EchoService.service, server2Impl);
      server1MetricRecorder.addToServer(server1);
      server2MetricRecorder.addToServer(server2);
      server1.bindAsync('localhost:0', creds, (error1, server1Port) => {
        if (error1) {
          done(error1);
          return;
        }
        port1 = server1Port;
        server2.bindAsync('localhost:0', creds, (error2, server2Port) => {
          if (error2) {
            done(error2);
            return;
          }
          port2 = server2Port;
          done();
        });
      });
    });
    beforeEach(() => {
      server1MetricRecorder.deleteQpsMetric();
      server1MetricRecorder.deleteEpsMetric();
      server1MetricRecorder.deleteApplicationUtilizationMetric();
      server2MetricRecorder.deleteQpsMetric();
      server2MetricRecorder.deleteEpsMetric();
      server2MetricRecorder.deleteApplicationUtilizationMetric();
    });
    afterEach(() => {
      client?.close();
      client = null;
    });
    after(() => {
      server1.forceShutdown();
      server2.forceShutdown();
    });
    it('Should evenly balance among endpoints with no weight', async () => {
      const serviceConfig = createServiceConfig({
        enable_oob_load_report: true,
        oob_load_reporting_period: '0.01s',
        blackout_period: '0.01s'
      });
      client = createClient([port1, port2], serviceConfig);
      await waitForClientReady(client);
      await warmupAllServers(client);
      const result = await makeNCalls(client, 30);
      assert(Math.abs(result['1'] - result['2']) < 3, `server1: ${result['1']}, server2: ${result[2]}`);
    });
    it('Should send more requests to endpoints with higher QPS', async () => {
      const serviceConfig = createServiceConfig({
        enable_oob_load_report: true,
        oob_load_reporting_period: '0.01s',
        blackout_period: '0.01s',
        weight_update_period: '0.1s'
      });
      client = createClient([port1, port2], serviceConfig);
      await waitForClientReady(client);
      server1MetricRecorder.setQpsMetric(3);
      server1MetricRecorder.setApplicationUtilizationMetric(1);
      server2MetricRecorder.setQpsMetric(1);
      server2MetricRecorder.setApplicationUtilizationMetric(1);
      await warmupAllServers(client);
      await waitForPickerUpdate(client);
      const result = await makeNCalls(client, 40);
      assert(Math.abs(result['1'] - 30) < 3, `server1: ${result['1']}, server2: ${result['2']}`);
    });
  });
});
