import { createServer } from 'node:http';
import { once } from 'node:events';
import { AddressInfo } from 'node:net';
import { BodyLabConfigService } from '../src/config/config.service';
import { photoConfig } from '../src/config/photo-config';
import { LabPhotoStorage, photoRequest } from '../src/lab/photo-storage';

const env = {
  STORAGE_BACKEND: 'r2', S3_ENDPOINT_URL: 'https://00000000000000000000000000000000.r2.cloudflarestorage.com',
  S3_BUCKET_NAME: 'body-lab-test', AWS_ACCESS_KEY_ID: 'example', AWS_SECRET_ACCESS_KEY: 'example-secret',
};
const key = 'body-lab/fixture.jpg';

test('R2 requires private scoped configuration and never signs arbitrary paths', () => {
  expect(photoConfig({})).toBeUndefined();
  for (const change of [{ AWS_SECRET_ACCESS_KEY: '' }, { S3_PUBLIC_BASE_URL: 'https://public.example' },
    { S3_ENDPOINT_URL: env.S3_ENDPOINT_URL + '.example' }, { S3_ENDPOINT_URL: env.S3_ENDPOINT_URL + '/bucket' },
    { S3_AUTO_CREATE_BUCKET: 'true' }, { STORAGE_BACKEND: 'localstack', NODE_ENV: 'production' }]) {
    expect(() => photoConfig({ ...env, ...change })).toThrow('Invalid BodyLab');
  }
  expect(() => photoRequest(photoConfig(env)!, 'GET', 'body-lab/../file')).toThrow('Invalid photo key');
});

// Reference requests from Travel's botocore S3SigV4Auth with the same synthetic credentials.
test.each([
  ['PUT', '5452dfcab8c228d4c608924ae9c55438228bdf97df4e550dc3c866c9478ced33'],
  ['GET', 'aee6add5410710a82dfdd18a8f76b1fda6ee4e9a53dab1be6a3537a5c5f911cc'],
  ['DELETE', 'eea75ffff8be5b5bb47ef8ab6d82ac830bdc6a5cc13438d9aefb82bfa3e62ddd'],
] as const)('R2 %s matches botocore', (method, signature) => {
  const result = photoRequest(photoConfig(env)!, method, key, method === 'PUT' ? Buffer.from('test-body') : undefined,
    new Date('2026-12-23T03:04:05Z'));
  expect(result.url.href).toBe(env.S3_ENDPOINT_URL + '/body-lab-test/' + key);
  expect(result.headers.authorization).toContain('Signature=' + signature);
});

test('storage transfers bytes over HTTP and does not follow redirects', async () => {
  let object: Buffer | undefined;
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    requests.push(req.method + ' ' + req.url);
    if (!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) return res.writeHead(403).end();
    if (req.method === 'PUT' && req.headers['content-type'] === 'image/jpeg') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      object = Buffer.concat(chunks);
      res.end();
    } else if (req.method === 'DELETE') {
      object = undefined;
      res.writeHead(204).end();
    } else if (object) res.end(object);
    else res.writeHead(307, { location: '/other' }).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const photoStorage = photoConfig({ ...env, STORAGE_BACKEND: 'localstack',
      S3_ENDPOINT_URL: 'http://127.0.0.1:' + (server.address() as AddressInfo).port });
    const client = new LabPhotoStorage({ photoStorage } as BodyLabConfigService);
    const jpeg = Buffer.from([255, 216, 0, 255, 217]);
    await client.put(key, jpeg);
    expect(await client.get(key)).toEqual(jpeg);
    await client.delete(key);
    expect(object).toBeUndefined();
    await expect(client.get(key)).rejects.toThrow('Photo storage unavailable');
    expect(requests).toEqual(['PUT', 'GET', 'DELETE', 'GET'].map(m => m + ' /body-lab-test/' + key));
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
