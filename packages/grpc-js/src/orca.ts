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

import { OrcaLoadReport, OrcaLoadReport__Output } from "./generated/xds/data/orca/v3/OrcaLoadReport";

import type { loadSync } from '@grpc/proto-loader';
import { ProtoGrpcType as OrcaProtoGrpcType } from "./generated/orca";
import { loadPackageDefinition } from "./make-client";
import { OpenRcaServiceClient, OpenRcaServiceHandlers } from "./generated/xds/service/orca/v3/OpenRcaService";
import { durationMessageToDuration, durationToMs, msToDuration } from "./duration";
import { Server } from "./server";
import { ChannelCredentials } from "./channel-credentials";
import { Channel } from "./channel";
import { OnCallEnded } from "./picker";
import { DataProducer, Subchannel } from "./subchannel";
import { BaseSubchannelWrapper, DataWatcher, SubchannelInterface } from "./subchannel-interface";
import { ClientReadableStream, ServiceError } from "./call";
import { Status } from "./constants";
import { BackoffTimeout } from "./backoff-timeout";
import { ConnectivityState } from "./connectivity-state";

const loadedOrcaProto: OrcaProtoGrpcType | null = null;
function loadOrcaProto(): OrcaProtoGrpcType {
  if (loadedOrcaProto) {
    return loadedOrcaProto;
  }
  /* The purpose of this complexity is to avoid loading @grpc/proto-loader at
   * runtime for users who will not use/enable ORCA. */
  const loaderLoadSync = require('@grpc/proto-loader')
    .loadSync as typeof loadSync;
  const loadedProto = loaderLoadSync('xds/service/orca/v3/orca.proto', {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
    includeDirs: [
      `${__dirname}/../../proto/xds`,
      `${__dirname}/../../proto/protoc-gen-validate`
    ],
  });
  return loadPackageDefinition(loadedProto) as unknown as OrcaProtoGrpcType;
}

/**
 * ORCA metrics recorder for a single request
 */
export class PerRequestMetricRecorder {
  private message: OrcaLoadReport = {};

  /**
   * Records a request cost metric measurement for the call.
   * @param name
   * @param value
   */
  recordRequestCostMetric(name: string, value: number) {
    if (!this.message.request_cost) {
      this.message.request_cost = {};
    }
    this.message.request_cost[name] = value;
  }

  /**
   * Records a request cost metric measurement for the call.
   * @param name
   * @param value
   */
  recordUtilizationMetric(name: string, value: number) {
    if (!this.message.utilization) {
      this.message.utilization = {};
    }
    this.message.utilization[name] = value;
  }

  /**
   * Records an opaque named metric measurement for the call.
   * @param name
   * @param value
   */
  recordNamedMetric(name: string, value: number) {
    if (!this.message.named_metrics) {
      this.message.named_metrics = {};
    }
    this.message.named_metrics[name] = value;
  }

  /**
   * Records the CPU utilization metric measurement for the call.
   * @param value
   */
  recordCPUUtilizationMetric(value: number) {
    this.message.cpu_utilization = value;
  }

  /**
   * Records the memory utilization metric measurement for the call.
   * @param value
   */
  recordMemoryUtilizationMetric(value: number) {
    this.message.mem_utilization = value;
  }

  /**
   * Records the memory utilization metric measurement for the call.
   * @param value
   */
  recordApplicationUtilizationMetric(value: number) {
    this.message.application_utilization = value;
  }

  /**
   * Records the queries per second measurement.
   * @param value
   */
  recordQpsMetric(value: number) {
    this.message.rps_fractional = value;
  }

  /**
   * Records the errors per second measurement.
   * @param value
   */
  recordEpsMetric(value: number) {
    this.message.eps = value;
  }

  serialize(): Buffer {
    const orcaProto = loadOrcaProto();
    return orcaProto.xds.data.orca.v3.OrcaLoadReport.serialize(this.message);
  }
}

/* Default minimum OOB metrics report interval (30 seconds), per A51. */
const DEFAULT_MIN_REPORT_INTERVAL_MS = 30_000;

export class ServerMetricRecorder {
  private message: OrcaLoadReport = {};

  putUtilizationMetric(name: string, value: number) {
    if (!this.message.utilization) {
      this.message.utilization = {};
    }
    this.message.utilization[name] = value;
  }

  setAllUtilizationMetrics(metrics: {[name: string]: number}) {
    this.message.utilization = {...metrics};
  }

  deleteUtilizationMetric(name: string) {
    delete this.message.utilization?.[name];
  }

  setCpuUtilizationMetric(value: number) {
    this.message.cpu_utilization = value;
  }

  deleteCpuUtilizationMetric() {
    delete this.message.cpu_utilization;
  }

  setApplicationUtilizationMetric(value: number) {
    this.message.application_utilization = value;
  }

  deleteApplicationUtilizationMetric() {
    delete this.message.application_utilization;
  }

  setQpsMetric(value: number) {
    this.message.rps_fractional = value;
  }

  deleteQpsMetric() {
    delete this.message.rps_fractional;
  }

  setEpsMetric(value: number) {
    this.message.eps = value;
  }

  deleteEpsMetric() {
    delete this.message.eps;
  }

  /**
   * Add the ORCA service to the server.
   * @param server The server to add the service to.
   * @param minReportIntervalMs The minimum OOB metrics report interval, in
   * milliseconds. A client-supplied report_interval below this value (or 0,
   * meaning unspecified) is treated as this minimum. Defaults to 30,000
   * (30 seconds), per A51. There is no upper bound.
   */
  addToServer(server: Server, minReportIntervalMs: number = DEFAULT_MIN_REPORT_INTERVAL_MS) {
    /* Generate the service implementation here so the configured minimum
     * report interval is captured in the closure. Per A51, the minimum
     * report interval is the lower bound of the OOB metrics report period:
     * a client-supplied report_interval below the minimum (or 0, meaning
     * unspecified) is treated as the service minimum. There is no upper
     * bound. durationToMs returns a clamped 32-bit integer, so the
     * interval passed to setInterval never overflows Node's timers. */
    const serviceImplementation: OpenRcaServiceHandlers = {
      StreamCoreMetrics: call => {
        const requestedInterval = call.request.report_interval ?
          durationToMs(durationMessageToDuration(call.request.report_interval)) :
          minReportIntervalMs;
        const reportInterval = Number.isFinite(requestedInterval)
          ? Math.max(requestedInterval, minReportIntervalMs)
          : minReportIntervalMs;
        const reportTimer = setInterval(() => {
          call.write(this.message);
        }, reportInterval);
        call.on('cancelled', () => {
          clearInterval(reportTimer);
        })
      }
    };
    const serviceDefinition = loadOrcaProto().xds.service.orca.v3.OpenRcaService.service;
    server.addService(serviceDefinition, serviceImplementation);
  }
}

export function createOrcaClient(channel: Channel): OpenRcaServiceClient {
  const ClientClass = loadOrcaProto().xds.service.orca.v3.OpenRcaService;
  return new ClientClass('unused', ChannelCredentials.createInsecure(), {channelOverride: channel});
}

export type MetricsListener = (loadReport: OrcaLoadReport__Output) => void;

export const GRPC_METRICS_HEADER = 'endpoint-load-metrics-bin';
const PARSED_LOAD_REPORT_KEY = 'grpc_orca_load_report';

/**
 * Create an onCallEnded callback for use in a picker.
 * @param listener The listener to handle metrics, whenever they are provided.
 * @param previousOnCallEnded The previous onCallEnded callback to propagate
 * to, if applicable.
 * @returns
 */
export function createMetricsReader(listener: MetricsListener, previousOnCallEnded: OnCallEnded | null): OnCallEnded {
  return (code, details, metadata) => {
    let parsedLoadReport = metadata.getOpaque(PARSED_LOAD_REPORT_KEY) as (OrcaLoadReport__Output | undefined);
    if (parsedLoadReport) {
      listener(parsedLoadReport);
    } else {
      const serializedLoadReport = metadata.get(GRPC_METRICS_HEADER);
      if (serializedLoadReport.length > 0) {
        const orcaProto = loadOrcaProto();
        parsedLoadReport = orcaProto.xds.data.orca.v3.OrcaLoadReport.deserialize(serializedLoadReport[0] as Buffer);
        listener(parsedLoadReport);
        metadata.setOpaque(PARSED_LOAD_REPORT_KEY, parsedLoadReport);
      }
    }
    if (previousOnCallEnded) {
      previousOnCallEnded(code, details, metadata);
    }
  }
}

const DATA_PRODUCER_KEY = 'orca_oob_metrics';

class OobMetricsDataWatcher implements DataWatcher {
  private dataProducer: DataProducer | null = null;
  constructor(private metricsListener: MetricsListener, private intervalMs: number) {}
  setSubchannel(subchannel: Subchannel): void {
    const producer = subchannel.getOrCreateDataProducer(DATA_PRODUCER_KEY, createOobMetricsDataProducer);
    this.dataProducer = producer;
    producer.addDataWatcher(this);
  }
  destroy(): void {
    this.dataProducer?.removeDataWatcher(this);
  }
  getInterval(): number {
    return this.intervalMs;
  }
  onMetricsUpdate(metrics: OrcaLoadReport__Output) {
    this.metricsListener(metrics);
  }
}

class OobMetricsDataProducer implements DataProducer {
  private dataWatchers: Set<OobMetricsDataWatcher> = new Set();
  private orcaSupported = true;
  private client: OpenRcaServiceClient;
  private metricsCall: ClientReadableStream<OrcaLoadReport__Output> | null = null;
  private currentInterval = Infinity;
  private backoffTimer = new BackoffTimeout(() => this.updateMetricsSubscription());
  private subchannelStateListener = () => this.updateMetricsSubscription();
  constructor(private subchannel: Subchannel) {
    const channel = subchannel.getChannel();
    this.client = createOrcaClient(channel);
    subchannel.addConnectivityStateListener(this.subchannelStateListener);
  }
  addDataWatcher(dataWatcher: OobMetricsDataWatcher): void {
    this.dataWatchers.add(dataWatcher);
    this.updateMetricsSubscription();
  }
  removeDataWatcher(dataWatcher: OobMetricsDataWatcher): void {
    this.dataWatchers.delete(dataWatcher);
    if (this.dataWatchers.size === 0) {
      this.subchannel.removeDataProducer(DATA_PRODUCER_KEY);
      this.metricsCall?.cancel();
      this.metricsCall = null;
      this.client.close();
      this.subchannel.removeConnectivityStateListener(this.subchannelStateListener);
    } else {
      this.updateMetricsSubscription();
    }
  }
  private updateMetricsSubscription() {
    if (this.dataWatchers.size === 0 || !this.orcaSupported || this.subchannel.getConnectivityState() !== ConnectivityState.READY) {
      return;
    }
    const newInterval = Math.min(...Array.from(this.dataWatchers).map(watcher => watcher.getInterval()));
    if (!this.metricsCall || newInterval !== this.currentInterval) {
      this.metricsCall?.cancel();
      this.currentInterval = newInterval;
      const metricsCall = this.client.streamCoreMetrics({report_interval: msToDuration(newInterval)});
      this.metricsCall = metricsCall;
      metricsCall.on('data', (report: OrcaLoadReport__Output) => {
        this.dataWatchers.forEach(watcher => {
          watcher.onMetricsUpdate(report);
        });
      });
      metricsCall.on('error', (error: ServiceError) => {
        this.metricsCall = null;
        if (error.code === Status.UNIMPLEMENTED) {
          this.orcaSupported = false;
          return;
        }
        if (error.code === Status.CANCELLED) {
          return;
        }
        this.backoffTimer.runOnce();
      });
    }
  }
}

export class OrcaOobMetricsSubchannelWrapper extends BaseSubchannelWrapper {
  constructor(child: SubchannelInterface, metricsListener: MetricsListener, intervalMs: number) {
    super(child);
    this.addDataWatcher(new OobMetricsDataWatcher(metricsListener, intervalMs));
  }

  getWrappedSubchannel(): SubchannelInterface {
    return this.child;
  }
}

function createOobMetricsDataProducer(subchannel: Subchannel) {
  return new OobMetricsDataProducer(subchannel);
}
