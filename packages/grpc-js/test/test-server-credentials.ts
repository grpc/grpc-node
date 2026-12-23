/*
 * Copyright 2019 gRPC authors.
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

// Allow `any` data type for testing runtime type checking.
// tslint:disable no-any
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as tls from 'tls';
import { Server, ServerCredentials } from '../src';
import { FileWatcherCertificateProvider } from '../src/certificate-provider';
import { createCertificateProviderServerCredentials } from '../src/server-credentials';

const ca = readFileSync(join(__dirname, 'fixtures', 'ca.pem'));
const key = readFileSync(join(__dirname, 'fixtures', 'server1.key'));
const cert = readFileSync(join(__dirname, 'fixtures', 'server1.pem'));

describe('Server Credentials', () => {
  describe('createInsecure', () => {
    it('creates insecure credentials', () => {
      const creds = ServerCredentials.createInsecure();

      assert.strictEqual(creds._isSecure(), false);
      assert.strictEqual(creds._getSecureContextOptions(), null);
    });
  });

  describe('createSsl', () => {
    it('accepts a buffer and array as the first two arguments', () => {
      const creds = ServerCredentials.createSsl(ca, []);

      assert.strictEqual(creds._isSecure(), true);
      assert.strictEqual(creds._getSecureContextOptions()?.ca, ca);
    });

    it('accepts a boolean as the third argument', () => {
      const creds = ServerCredentials.createSsl(ca, [], true);

      assert.strictEqual(creds._isSecure(), true);
      const constructorOptions = creds._getConstructorOptions();
      const contextOptions = creds._getSecureContextOptions();
      assert.strictEqual(contextOptions?.ca, ca);
      assert.strictEqual(constructorOptions?.requestCert, true);
    });

    it('accepts an object with two buffers in the second argument', () => {
      const keyCertPairs = [{ private_key: key, cert_chain: cert }];
      const creds = ServerCredentials.createSsl(null, keyCertPairs);

      assert.strictEqual(creds._isSecure(), true);
      const contextOptions = creds._getSecureContextOptions();
      assert.deepStrictEqual(contextOptions?.cert, [cert]);
      assert.deepStrictEqual(contextOptions?.key, [key]);
    });

    it('accepts multiple objects in the second argument', () => {
      const keyCertPairs = [
        { private_key: key, cert_chain: cert },
        { private_key: key, cert_chain: cert },
      ];
      const creds = ServerCredentials.createSsl(null, keyCertPairs, false);

      assert.strictEqual(creds._isSecure(), true);
      const contextOptions = creds._getSecureContextOptions();
      assert.deepStrictEqual(contextOptions?.cert, [cert, cert]);
      assert.deepStrictEqual(contextOptions?.key, [key, key]);
    });

    it('fails if the second argument is not an Array', () => {
      assert.throws(() => {
        ServerCredentials.createSsl(ca, 'test' as any);
      }, /TypeError: keyCertPairs must be an array/);
    });

    it('fails if the first argument is a non-Buffer value', () => {
      assert.throws(() => {
        ServerCredentials.createSsl('test' as any, []);
      }, /TypeError: rootCerts must be null or a Buffer/);
    });

    it('fails if the third argument is a non-boolean value', () => {
      assert.throws(() => {
        ServerCredentials.createSsl(ca, [], 'test' as any);
      }, /TypeError: checkClientCertificate must be a boolean/);
    });

    it('fails if the array elements are not objects', () => {
      assert.throws(() => {
        ServerCredentials.createSsl(ca, ['test'] as any);
      }, /TypeError: keyCertPair\[0\] must be an object/);

      assert.throws(() => {
        ServerCredentials.createSsl(ca, [null] as any);
      }, /TypeError: keyCertPair\[0\] must be an object/);
    });

    it('fails if the object does not have a Buffer private key', () => {
      const keyCertPairs: any = [{ private_key: 'test', cert_chain: cert }];

      assert.throws(() => {
        ServerCredentials.createSsl(null, keyCertPairs);
      }, /TypeError: keyCertPair\[0\].private_key must be a Buffer/);
    });

    it('fails if the object does not have a Buffer cert chain', () => {
      const keyCertPairs: any = [{ private_key: key, cert_chain: 'test' }];

      assert.throws(() => {
        ServerCredentials.createSsl(null, keyCertPairs);
      }, /TypeError: keyCertPair\[0\].cert_chain must be a Buffer/);
    });
  });

  describe('createCertificateProviderServerCredentials', () => {
    // GRPC_SSL_CIPHER_SUITES is only read when this module is loaded.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const tlsHelpers = require('../src/tls-helpers');
    const originalCipherSuites = tlsHelpers.CIPHER_SUITES;
    let server: Server;
    let port: number;

    before(done => {
      tlsHelpers.CIPHER_SUITES = 'ECDHE-RSA-AES256-GCM-SHA384';
      const provider = new FileWatcherCertificateProvider({
        certificateFile: join(__dirname, 'fixtures', 'server1.pem'),
        privateKeyFile: join(__dirname, 'fixtures', 'server1.key'),
        refreshIntervalMs: 1000,
      });
      const creds = createCertificateProviderServerCredentials(
        provider,
        null,
        false
      );
      server = new Server();
      server.bindAsync('localhost:0', creds, (error, boundPort) => {
        port = boundPort;
        done(error);
      });
    });

    after(() => {
      tlsHelpers.CIPHER_SUITES = originalCipherSuites;
      server.forceShutdown();
    });

    function connect(ciphers: string): Promise<string> {
      return new Promise((resolve, reject) => {
        const socket = tls.connect(
          {
            host: 'localhost',
            port,
            ca,
            ciphers,
            maxVersion: 'TLSv1.2',
            servername: 'foo.test.google.fr',
            ALPNProtocols: ['h2'],
          },
          () => {
            resolve(socket.getCipher().name);
            socket.destroy();
          }
        );
        socket.on('error', reject);
      });
    }

    async function connectWhenReady(ciphers: string): Promise<string> {
      // Connections are dropped until the provider has loaded the certificate.
      for (;;) {
        try {
          return await connect(ciphers);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ECONNRESET') {
            throw e;
          }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
    }

    it('accepts only the configured cipher suites', async () => {
      assert.strictEqual(
        await connectWhenReady('ECDHE-RSA-AES256-GCM-SHA384'),
        'ECDHE-RSA-AES256-GCM-SHA384'
      );
      await assert.rejects(
        connect('ECDHE-RSA-AES128-GCM-SHA256'),
        /alert handshake failure/
      );
    });
  });
});
