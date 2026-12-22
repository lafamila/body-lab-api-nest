export interface PhotoStorageConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKey: string;
  secret: string;
}

export function photoConfig(env: NodeJS.ProcessEnv): PhotoStorageConfig | undefined {
  const backend = env.STORAGE_BACKEND?.trim() || 'disabled';
  if (backend === 'disabled') return undefined;
  const invalid = () => new Error('Invalid BodyLab private photo storage configuration');
  if (backend !== 'r2' && backend !== 'localstack') throw invalid();
  let endpoint: URL;
  try { endpoint = new URL(env.S3_ENDPOINT_URL ?? ''); } catch { throw invalid(); }
  const bucket = env.S3_BUCKET_NAME ?? '';
  const region = env.S3_REGION || (backend === 'r2' ? 'auto' : 'ap-northeast-2');
  const accessKey = env.AWS_ACCESS_KEY_ID ?? '';
  const secret = env.AWS_SECRET_ACCESS_KEY ?? '';
  if (endpoint.href !== endpoint.origin + '/' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)
    || bucket.includes('..') || !/^[a-z0-9-]+$/.test(region) || !/^[a-zA-Z0-9_-]+$/.test(accessKey)
    || !secret.trim() || env.S3_PUBLIC_BASE_URL || /^(1|true|yes)$/i.test(env.S3_AUTO_CREATE_BUCKET ?? '')) throw invalid();
  if (backend === 'r2') {
    if (!/^https:\/\/[a-f0-9]{32}(?:\.(?:eu|fedramp|us))?\.r2\.cloudflarestorage\.com$/.test(endpoint.origin)
      || region !== 'auto' || accessKey === 'test' || secret === 'test' || secret.startsWith('<')) throw invalid();
  } else if (env.NODE_ENV === 'production' || !['http:', 'https:'].includes(endpoint.protocol)) {
    throw invalid();
  }
  return { endpoint: endpoint.origin, bucket, region, accessKey, secret };
}
