import { BadRequestException, PayloadTooLargeException, UnsupportedMediaTypeException } from '@nestjs/common';
import { Request } from 'express';

export const MAX_PHOTO_BYTES = 6 * 1024 * 1024;
function invalid(): never { throw new BadRequestException('Invalid meal JPEG'); }

// Accept standalone 8-bit baseline/progressive JPEGs. Drop APP and comment
// segments (including EXIF, thumbnails and GPS) rather than interpreting them.
export function mealJpeg(input: Buffer): Buffer {
  if (input.length > MAX_PHOTO_BYTES) throw new PayloadTooLargeException();
  if (input.length < 4 || input.readUInt16BE(0) !== 0xffd8) invalid();
  const chunks = [input.subarray(0, 2)];
  const components = new Map<number, number>(), quant = new Set<number>(), huffman = new Set<number>();
  let frame = 0, scanned = false, segments = 0;
  let pos = 2;
  while (pos < input.length && ++segments <= 4096) {
    const start = pos;
    if (input[pos++] !== 0xff) invalid();
    while (input[pos] === 0xff) pos++;
    const marker = input[pos++];
    if (marker === 0xd9) {
      if (!scanned || pos !== input.length) invalid();
      return Buffer.concat([...chunks, input.subarray(start, pos)]);
    }
    if (pos + 2 > input.length) invalid();
    const length = input.readUInt16BE(pos), end = pos + length;
    if (length < 2 || end > input.length) invalid();
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      pos = end;
      continue;
    }
    if (marker === 0xc0 || marker === 0xc2) {
      if (frame || length < 11 || input[pos + 2] !== 8) invalid();
      const pixels = input.readUInt16BE(pos + 3) * input.readUInt16BE(pos + 5);
      const count = input[pos + 7];
      if (!pixels || pixels > 64_000_000 || ![1, 3].includes(count) || length !== 8 + 3 * count) invalid();
      for (let i = pos + 8; i < end; i += 3) {
        const id = input[i], h = input[i + 1] >> 4, v = input[i + 1] & 15;
        if (components.has(id) || !h || h > 4 || !v || v > 4 || input[i + 2] > 3) invalid();
        components.set(id, input[i + 2]);
      }
      frame = marker;
    } else if (marker === 0xdb) {
      // Only 8-bit quantization tables in this 8-bit JPEG subset.
      if (length < 67 || (length - 2) % 65 !== 0) invalid();
      for (let i = pos + 2; i < end; i += 65) {
        if (input[i] > 3 || input.subarray(i + 1, i + 65).includes(0)) invalid();
        quant.add(input[i]);
      }
    } else if (marker === 0xc4) {
      if (length < 20) invalid();
      for (let i = pos + 2; i < end;) {
        const table = input[i++];
        if ((table & 0xec) || i + 16 > end) invalid();
        let symbols = 0, available = 1;
        for (let n = 0; n < 16; n++) {
          const count = input[i++];
          available = available * 2 - count;
          if (available <= 0) invalid();
          symbols += count;
        }
        if (!symbols || symbols > 256 || i + symbols > end) invalid();
        i += symbols;
        huffman.add(table);
      }
    } else if (marker === 0xda) {
      const count = input[pos + 2], lo = input[end - 3], hi = input[end - 2], approx = input[end - 1];
      if (!frame || ![1, 2, 3].includes(count) || length !== 6 + 2 * count || lo > hi || hi > 63) invalid();
      if (frame === 0xc0 ? (lo !== 0 || hi !== 63 || approx !== 0) : (lo === 0 ? hi !== 0 : count !== 1)) invalid();
      const ids = new Set<number>();
      for (let i = pos + 3; i < end - 3; i += 2) {
        const id = input[i], q = components.get(id), tables = input[i + 1];
        if (ids.has(id) || q === undefined || !quant.has(q)) invalid();
        if ((lo === 0 && (approx >> 4) === 0 && !huffman.has(tables >> 4))
          || (hi > 0 && !huffman.has(0x10 | (tables & 15)))) invalid();
        ids.add(id);
      }
    } else if (marker !== 0xdd || length !== 4) invalid();
    pos = end;
    if (marker === 0xda) {
      // Entropy-coded scans may contain escaped FF and restart markers.
      for (;;) {
        const next = input.indexOf(0xff, pos);
        if (next < 0) invalid();
        const code = input[next + 1];
        if (code !== 0 && !(code >= 0xd0 && code <= 0xd7)) { pos = next; break; }
        pos = next + 2;
      }
      if (pos === end) invalid();
      scanned = true;
    }
    chunks.push(input.subarray(start, pos));
  }
  return invalid();
}

export async function readMealJpeg(req: Request): Promise<Buffer> {
  if (req.headers['content-type']?.toLowerCase() !== 'image/jpeg' || req.headers['content-encoding']) {
    throw new UnsupportedMediaTypeException();
  }
  if (Number(req.headers['content-length']) > MAX_PHOTO_BYTES) throw new PayloadTooLargeException();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_PHOTO_BYTES) throw new PayloadTooLargeException();
    chunks.push(chunk);
  }
  return mealJpeg(Buffer.concat(chunks, bytes));
}
