import { createHash, createHmac } from 'node:crypto';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { BodyLabConfigService } from '../config/config.service';

import type { PhotoStorageConfig } from '../config/photo-config';

const hmac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest();
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

// S3 SigV4 for generated ASCII object keys, path-style, no query or redirects.
export function photoRequest(config: PhotoStorageConfig, method: 'PUT' | 'GET' | 'DELETE',
                             key: string, body?: Buffer, now = new Date()) {
  if (!/^body-lab\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.jpg)?$/.test(key)) {
    throw new Error('Invalid photo key');
  }
  const url = new URL('/' + config.bucket + '/' + key, config.endpoint);
  const time = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = time.slice(0, 8);
  const scope = [day, config.region, 's3', 'aws4_request'].join('/');
  const digest = hash(body ?? '');
  const names = 'host;x-amz-content-sha256;x-amz-date';
  const canonical = [method, url.pathname, '', 'host:' + url.host,
    'x-amz-content-sha256:' + digest, 'x-amz-date:' + time, '', names, digest].join('\n');
  const signingKey = scope.split('/').reduce<Buffer>((k, part) => hmac(k, part), Buffer.from('AWS4' + config.secret));
  const signature = hmac(signingKey, ['AWS4-HMAC-SHA256', time, scope, hash(canonical)].join('\n')).toString('hex');
  const headers = {
    'x-amz-date': time, 'x-amz-content-sha256': digest,
    authorization: 'AWS4-HMAC-SHA256 Credential=' + config.accessKey + '/' + scope +
      ', SignedHeaders=' + names + ', Signature=' + signature,
    ...(body ? { 'content-type': 'image/jpeg' } : {}),
  };
  return { url, headers };
}

@Injectable()
export class LabPhotoStorage {
  constructor(private readonly config: BodyLabConfigService) {}
  get enabled() { return !!this.config.photoStorage; }

  async put(key: string, jpeg: Buffer): Promise<void> { await this.request('PUT', key, jpeg); }
  get(key: string): Promise<Buffer> { return this.request('GET', key); }
  async delete(key: string): Promise<void> { await this.request('DELETE', key); }

  private async request(method: 'PUT' | 'GET' | 'DELETE', key: string, body?: Buffer): Promise<Buffer> {
    const config = this.config.photoStorage;
    if (!config) throw new ServiceUnavailableException('Photo storage is disabled');
    const { url, headers } = photoRequest(config, method, key, body);
    try {
      const response = await fetch(url, {
        method, headers, body: body ? new Uint8Array(body) : undefined,
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok || method !== 'GET') {
        await response.body?.cancel();
        if (response.ok || (method === 'DELETE' && response.status === 404)) return Buffer.alloc(0);
        throw new Error('Storage request failed');
      }
      if (!response.body) throw new Error('Missing photo');
      const reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 6 * 1024 * 1024) {
          await reader.cancel();
          throw new Error('Photo exceeds limit');
        }
        chunks.push(Buffer.from(value));
      }
      if (!size) throw new Error('Empty photo');
      return Buffer.concat(chunks, size);
    } catch {
      throw new ServiceUnavailableException('Photo storage unavailable');
    }
  }
}
