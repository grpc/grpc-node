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

import { CallCredentials, isEmptyCallCredentials } from './call-credentials';
import {
  Call,
  DeadlineInfoProvider,
  InterceptingListener,
  MessageContext,
  StatusObject,
} from './call-interface';
import { SubchannelCall } from './subchannel-call';
import { ConnectivityState } from './connectivity-state';
import { LogVerbosity, Status } from './constants';
import { Deadline, formatDateDifference, getDeadlineTimeoutString } from './deadline';
import { InternalChannel } from './internal-channel';
import { Metadata } from './metadata';
import { OnCallEnded, PickResultType } from './picker';
import { CallConfig } from './resolver';
import * as logging from './logging';
import { restrictControlPlaneStatusCode } from './control-plane-status';
import * as http2 from 'http2';
import { AuthContext } from './auth-context';
import { SubchannelInterface } from './subchannel-interface';

const TRACER_NAME = 'load_balancing_call';
const RESOLVED_EMPTY_METADATA: Promise<Metadata | undefined> =
  Promise.resolve(undefined);

export type RpcProgress = 'NOT_STARTED' | 'DROP' | 'REFUSED' | 'PROCESSED';

export interface StatusObjectWithProgress extends StatusObject {
  progress: RpcProgress;
}

export interface LoadBalancingCallInterceptingListener
  extends InterceptingListener {
  onReceiveStatus(status: StatusObjectWithProgress): void;
}

export class LoadBalancingCall implements Call, DeadlineInfoProvider {
  private child: SubchannelCall | null = null;
  private readPending = false;
  private pendingMessage: { context: MessageContext; message: Buffer } | null =
    null;
  private pendingHalfClose = false;
  private ended = false;
  private serviceUrl: string;
  private metadata: Metadata | null = null;
  private listener: InterceptingListener | null = null;
  private onCallEnded: OnCallEnded | null = null;
  private startTime: number;
  private childStartTime: number | null = null;
  constructor(
    private readonly channel: InternalChannel,
    private readonly callConfig: CallConfig,
    private readonly methodName: string,
    private readonly host: string,
    private readonly credentials: CallCredentials,
    private readonly deadline: Deadline,
    private readonly callNumber: number
  ) {
    this.serviceUrl = this.channel.getServiceUrl(this.host, this.methodName);
    this.startTime = Date.now();
  }
  getDeadlineInfo(): string[] {
    const deadlineInfo: string[] = [];
    if (this.childStartTime !== null) {
      if (this.childStartTime > this.startTime) {
        if (this.metadata?.getOptions().waitForReady) {
          deadlineInfo.push('wait_for_ready');
        }
        deadlineInfo.push(`LB pick: ${formatDateDifference(this.startTime, this.childStartTime)}`);
      }
      deadlineInfo.push(...this.child!.getDeadlineInfo());
      return deadlineInfo;
    } else {
      if (this.metadata?.getOptions().waitForReady) {
        deadlineInfo.push('wait_for_ready');
      }
      deadlineInfo.push('Waiting for LB pick');
    }
    return deadlineInfo;
  }

  private get traceEnabled(): boolean {
    return logging.isTracerEnabled(TRACER_NAME);
  }

  private trace(text: string): void {
    if (this.traceEnabled) {
      logging.trace(
        LogVerbosity.DEBUG,
        TRACER_NAME,
        '[' + this.callNumber + '] ' + text
      );
    }
  }

  private getSubchannelString(
    subchannel: SubchannelInterface | null | undefined
  ): string {
    return subchannel
      ? '(' +
        subchannel.getChannelzRef().id +
        ') ' +
        subchannel.getAddress()
      : '' + subchannel;
  }

  private outputStatus(status: StatusObject, progress: RpcProgress) {
    if (!this.ended) {
      this.ended = true;
      if (this.traceEnabled) {
        this.trace(
          'ended with status: code=' +
            status.code +
            ' details="' +
            status.details +
            '" start time=' +
            new Date(this.startTime).toISOString()
        );
      }
      const finalStatus = { ...status, progress };
      this.listener?.onReceiveStatus(finalStatus);
      this.onCallEnded?.(finalStatus.code, finalStatus.details, finalStatus.metadata);
    }
  }

  private generateCallCredentialsMetadata(
    callCredentials: CallCredentials
  ): Promise<Metadata | undefined> {
    return isEmptyCallCredentials(callCredentials)
      ? RESOLVED_EMPTY_METADATA
      : callCredentials.generateMetadata({
          method_name: this.methodName,
          service_url: this.serviceUrl,
        });
  }

  doPick() {
    if (this.ended) {
      return;
    }
    if (!this.metadata) {
      throw new Error('doPick called before start');
    }
    this.trace('Pick called');
    const finalMetadata = this.metadata.clone();
    const pickResult = this.channel.doPick(
      finalMetadata,
      this.callConfig.pickInformation
    );

    if (this.traceEnabled) {
      this.trace(
        'Pick result: ' +
          PickResultType[pickResult.pickResultType] +
          ' subchannel: ' +
          this.getSubchannelString(pickResult.subchannel) +
          ' status: ' +
          pickResult.status?.code +
          ' ' +
          pickResult.status?.details
      );
    }
    switch (pickResult.pickResultType) {
      case PickResultType.COMPLETE:
        this.generateCallCredentialsMetadata(
          this.credentials.compose(pickResult.subchannel!.getCallCredentials())
        )
          .then(
            credsMetadata => {
              /* If this call was cancelled (e.g. by the deadline) before
               * metadata generation finished, we shouldn't do anything with
               * it. */
              if (this.ended) {
                this.trace(
                  'Credentials metadata generation finished after call ended'
                );
                return;
              }
              if (credsMetadata) {
                finalMetadata.merge(credsMetadata);
              }
              if (finalMetadata.get('authorization').length > 1) {
                this.outputStatus(
                  {
                    code: Status.INTERNAL,
                    details:
                      '"authorization" metadata cannot have multiple values',
                    metadata: new Metadata(),
                  },
                  'PROCESSED'
                );
              }
              if (
                pickResult.subchannel!.getConnectivityState() !==
                ConnectivityState.READY
              ) {
                if (this.traceEnabled) {
                  this.trace(
                    'Picked subchannel ' +
                      this.getSubchannelString(pickResult.subchannel) +
                      ' has state ' +
                      ConnectivityState[
                        pickResult.subchannel!.getConnectivityState()
                      ] +
                      ' after getting credentials metadata. Retrying pick'
                  );
                }
                this.doPick();
                return;
              }

              try {
                if (this.deadline !== Infinity) {
                  finalMetadata.set(
                    'grpc-timeout',
                    getDeadlineTimeoutString(this.deadline)
                  );
                }
              } catch (error) {
                /* getDeadlineTimeoutString throws for deadlines too far
                 * in the future to express as a grpc-timeout header
                 * (e.g. a service-config timeout of ~4e11 seconds with no
                 * caller deadline). This throw must not escape the
                 * enclosing .then() callback: it has no .catch(), so an
                 * uncaught throw here is an unhandled promise rejection
                 * that crashes the client process. Report it as
                 * PROCESSED, not NOT_STARTED: the failure is
                 * deterministic for this call, and the retry layer
                 * transparently retries NOT_STARTED statuses forever
                 * (RetryingCall.handleChildStatus), which would turn
                 * the crash into an unbounded retry loop. This matches
                 * the duplicate-'authorization'-metadata failure just
                 * above, which is likewise reported INTERNAL/PROCESSED. */
                this.outputStatus(
                  {
                    code: Status.INTERNAL,
                    details:
                      'Failed to start call: deadline is too far in the ' +
                      'future to express as a grpc-timeout header: ' +
                      (error as Error).message,
                    metadata: new Metadata(),
                  },
                  'PROCESSED'
                );
                return;
              }
              try {
                this.child = pickResult
                  .subchannel!.getRealSubchannel()
                  .createCall(
                    finalMetadata,
                    this.host,
                    this.methodName,
                    {
                      onReceiveMetadata: metadata => {
                        this.trace('Received metadata');
                        this.listener!.onReceiveMetadata(metadata);
                      },
                      onReceiveMessage: message => {
                        this.trace('Received message');
                        this.listener!.onReceiveMessage(message);
                      },
                      onReceiveStatus: status => {
                        this.trace('Received status');
                        if (
                          status.rstCode ===
                          http2.constants.NGHTTP2_REFUSED_STREAM
                        ) {
                          this.outputStatus(status, 'REFUSED');
                        } else {
                          this.outputStatus(status, 'PROCESSED');
                        }
                      },
                    },
                    this.callNumber
                  );
                this.childStartTime = Date.now();
              } catch (error) {
                if (this.traceEnabled) {
                  this.trace(
                    'Failed to start call on picked subchannel ' +
                      this.getSubchannelString(pickResult.subchannel) +
                      ' with error ' +
                      (error as Error).message
                  );
                }
                this.outputStatus(
                  {
                    code: Status.INTERNAL,
                    details:
                      'Failed to start HTTP/2 stream with error ' +
                      (error as Error).message,
                    metadata: new Metadata(),
                  },
                  'NOT_STARTED'
                );
                return;
              }
              pickResult.onCallStarted?.();
              this.onCallEnded = pickResult.onCallEnded;
              if (this.traceEnabled) {
                this.trace(
                  'Created child call [' + this.child.getCallNumber() + ']'
                );
              }
              if (this.readPending) {
                this.child.startRead();
              }
              if (this.pendingMessage) {
                this.child.sendMessageWithContext(
                  this.pendingMessage.context,
                  this.pendingMessage.message
                );
              }
              if (this.pendingHalfClose) {
                this.child.halfClose();
              }
            },
            (error: Error & { code: number }) => {
              // We assume the error code isn't 0 (Status.OK)
              const { code, details } = restrictControlPlaneStatusCode(
                typeof error.code === 'number' ? error.code : Status.UNKNOWN,
                `Getting metadata from plugin failed with error: ${error.message}`
              );
              this.outputStatus(
                {
                  code: code,
                  details: details,
                  metadata: new Metadata(),
                },
                'PROCESSED'
              );
            }
          );
        break;
      case PickResultType.DROP:
        const { code, details } = restrictControlPlaneStatusCode(
          pickResult.status!.code,
          pickResult.status!.details
        );
        setImmediate(() => {
          this.outputStatus(
            { code, details, metadata: pickResult.status!.metadata },
            'DROP'
          );
        });
        break;
      case PickResultType.TRANSIENT_FAILURE:
        if (this.metadata.getOptions().waitForReady) {
          this.channel.queueCallForPick(this);
        } else {
          const { code, details } = restrictControlPlaneStatusCode(
            pickResult.status!.code,
            pickResult.status!.details
          );
          setImmediate(() => {
            this.outputStatus(
              { code, details, metadata: pickResult.status!.metadata },
              'PROCESSED'
            );
          });
        }
        break;
      case PickResultType.QUEUE:
        this.channel.queueCallForPick(this);
    }
  }

  cancelWithStatus(status: Status, details: string): void {
    if (this.traceEnabled) {
      this.trace(
        'cancelWithStatus code: ' + status + ' details: "' + details + '"'
      );
    }
    this.child?.cancelWithStatus(status, details);
    this.outputStatus(
      { code: status, details: details, metadata: new Metadata() },
      'PROCESSED'
    );
  }
  getPeer(): string {
    return this.child?.getPeer() ?? this.channel.getTarget();
  }
  start(
    metadata: Metadata,
    listener: LoadBalancingCallInterceptingListener
  ): void {
    this.trace('start called');
    this.listener = listener;
    this.metadata = metadata;
    this.doPick();
  }
  sendMessageWithContext(context: MessageContext, message: Buffer): void {
    if (this.traceEnabled) {
      this.trace('write() called with message of length ' + message.length);
    }
    if (this.child) {
      this.child.sendMessageWithContext(context, message);
    } else {
      this.pendingMessage = { context, message };
    }
  }
  startRead(): void {
    this.trace('startRead called');
    if (this.child) {
      this.child.startRead();
    } else {
      this.readPending = true;
    }
  }
  halfClose(): void {
    this.trace('halfClose called');
    if (this.child) {
      this.child.halfClose();
    } else {
      this.pendingHalfClose = true;
    }
  }
  setCredentials(credentials: CallCredentials): void {
    throw new Error('Method not implemented.');
  }

  getCallNumber(): number {
    return this.callNumber;
  }

  getAuthContext(): AuthContext | null {
    if (this.child) {
      return this.child.getAuthContext();
    } else {
      return null;
    }
  }
}
