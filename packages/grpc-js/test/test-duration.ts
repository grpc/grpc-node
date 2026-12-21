/*
 * Copyright 2024 gRPC authors.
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
import * as duration from '../src/duration';

describe('Duration', () => {
  describe('parseDuration', () => {
    const expectationList: {
      input: string,
      result: duration.Duration | null
    }[] = [
      {
        input: '1.0s',
        result: { seconds: 1, nanos: 0 }
      },
      {
        input: '1.5s',
        result: { seconds: 1, nanos: 500_000_000 }
      },
      {
        input: '1s',
        result: { seconds: 1, nanos: 0 }
      },
      {
        input: '1',
        result: null
      }
    ];
    for (const {input, result} of expectationList) {
      it(`${input} -> ${JSON.stringify(result)}`, () => {
        assert.deepStrictEqual(duration.parseDuration(input), result);
      });
    }
  });
  describe('durationToMs', () => {
    const expectationList: {
      input: duration.Duration,
      result: number
    }[] = [
      {
        input: { seconds: 0, nanos: 0 },
        result: 0
      },
      {
        input: { seconds: 1, nanos: 500_000_000 },
        result: 1500
      },
      {
        input: { seconds: 10, nanos: 0 },
        result: 10_000
      },
      // Values that used to wrap through the signed 32-bit `| 0` must
      // come back clamped to the signed 32-bit range instead.
      {
        input: { seconds: 2 ** 31, nanos: 0 },
        result: 2 ** 31 - 1
      },
      {
        input: { seconds: 2_592_000, nanos: 0 },
        result: 2 ** 31 - 1
      },
      {
        input: { seconds: 2 ** 29, nanos: 1_500_000 },
        result: 2 ** 31 - 1
      },
      {
        input: { seconds: -(2 ** 31) - 1000, nanos: 0 },
        result: -(2 ** 31)
      }
    ];
    for (const {input, result} of expectationList) {
      it(`${JSON.stringify(input)} -> ${result}`, () => {
        assert.strictEqual(duration.durationToMs(input), result);
      });
    }
  });
});
