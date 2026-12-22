import { Readable } from 'node:stream';
import { Request } from 'express';
import { MAX_PHOTO_BYTES, mealJpeg, readMealJpeg } from '../src/lab/meal-photo-jpeg';

// A single 8x8 neutral grayscale block: DC difference 0, then end-of-block.
const table = (id: string) => id + '01' + '00'.repeat(15) + '00';
const jpeg = Buffer.from('ffd8ffdb004300' + '01'.repeat(64) + 'ffc0000b080008000801011100'
  + 'ffc40026' + table('00') + table('10') + 'ffda0008010100003f003fffd9', 'hex');
function req(chunks: Buffer[], headers: Record<string, string> = {'content-type': 'image/jpeg'}) {
  return Object.assign(Readable.from(chunks), { headers }) as unknown as Request;
}

it('accepts a standalone JPEG and removes private APP and COM data', async () => {
  const meta = Buffer.from('ffe10008507269766174fffe000578797a', 'hex');
  expect(await readMealJpeg(req([jpeg.subarray(0, 2), meta, jpeg.subarray(2)]))).toEqual(jpeg);
  expect(mealJpeg(jpeg)).toEqual(jpeg);
});

it('rejects signatures alone, truncated segments/scans and appended payloads', () => {
  for (const b of [Buffer.from('ffd8ffd9', 'hex'), Buffer.alloc(2), jpeg.subarray(0, -2),
    jpeg.subarray(0, 10), Buffer.concat([jpeg, Buffer.alloc(1)])]) expect(() => mealJpeg(b)).toThrow();
});

it('enforces both advertised and streamed size and media type', async () => {
  for (const request of [req([], {'content-type':'image/jpeg', 'content-length':String(MAX_PHOTO_BYTES+1)}),
    req([Buffer.alloc(MAX_PHOTO_BYTES), Buffer.alloc(1)])]) {
    await expect(readMealJpeg(request)).rejects.toMatchObject({status:413});
  }
  await expect(readMealJpeg(req([jpeg], {'content-type':'text/plain'}))).rejects.toMatchObject({status:415});
});
