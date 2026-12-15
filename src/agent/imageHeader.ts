import { MAX_IMAGE_BYTES } from '../engine-common';
import { buf as crc } from 'crc-32';

function exif(v: DataView) {
  const le = v.getUint16(0) === 0x4949;
  if ((!le && v.getUint16(0) !== 0x4d4d) || v.getUint16(2, le) !== 42) throw Error();
  const start = v.getUint32(4, le),
    count = v.getUint16(start, le);
  if (start < 8 || start + 2 + 12 * count > v.byteLength) throw Error();
  for (let i = 0; i < count; i++) {
    const p = start + 2 + 12 * i;
    if (v.getUint16(p, le) === 274) {
      if (v.getUint16(p + 2, le) !== 3 || v.getUint32(p + 4, le) !== 1) throw Error();
      return v.getUint16(p + 8, le);
    }
  }
  return 1;
}
function jpeg(b: Uint8Array, v: DataView) {
  let i = 2,
    orientation = 1;
  while (i < b.length) {
    if (b[i++] !== 255) break;
    while (b[i] === 255) i++;
    const code = b[i++];
    if (code === 217 || code === 218) break;
    if (code === 1 || (code >= 208 && code <= 215)) continue;
    const n = v.getUint16(i);
    if (n < 2 || i + n > b.length) break;
    if (code === 225 && n >= 8 && Buffer.from(b.subarray(i + 2, i + 8)).toString('latin1') === 'Exif\0\0')
      orientation = exif(new DataView(b.buffer, b.byteOffset + i + 8, n - 8));
    if (code >= 192 && code <= 207 && ![196, 200, 204].includes(code)) {
      if (n < 11 || n !== 8 + 3 * b[i + 7]) break;
      const h = v.getUint16(i + 3),
        w = v.getUint16(i + 5);
      return orientation >= 5 && orientation <= 8 ? [h, w] : [w, h];
    }
    i += n;
  }
  throw Error();
}
export function imageHeader(
  b: Uint8Array,
  extension?: string,
): { reason: string } | { widthPx: number; heightPx: number } {
  if (b.length > MAX_IMAGE_BYTES) return { reason: 'image_too_large' };
  try {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let format: string, w: number, h: number;
    if (v.getUint32(0) === 0x89504e47 && v.getUint32(4) === 0x0d0a1a0a) {
      format = 'png';
      if (v.getUint32(8) !== 13 || v.getUint32(12) !== 0x49484452 || v.getUint32(29) !== crc(b.subarray(12, 29)) >>> 0)
        throw Error();
      w = v.getUint32(16);
      h = v.getUint32(20);
    } else if (v.getUint16(0) === 0xffd8) {
      format = 'jpg';
      [w, h] = jpeg(b, v);
    } else if (/^GIF8[79]a$/.test(Buffer.from(b.subarray(0, 6)).toString('latin1')) && b.length >= 13) {
      format = 'gif';
      w = v.getUint16(6, true);
      h = v.getUint16(8, true);
    } else if (v.getUint16(0) === 0x424d) {
      format = 'bmp';
      const size = v.getUint32(14, true);
      if (b.length < 14 + size || (size < 40 && size !== 12)) throw Error();
      w = size === 12 ? v.getUint16(18, true) : v.getInt32(18, true);
      h = size === 12 ? v.getUint16(20, true) : Math.abs(v.getInt32(22, true));
    } else throw Error();
    if (extension && extension.replace(/^jpeg$/, 'jpg') !== format) return { reason: 'image_extension_mismatch' };
    if (w <= 0 || h <= 0) throw Error();
    if (Math.max(w, h) > 100000) return { reason: 'image_dimension_limit' };
    if (w * h > 50000000) return { reason: 'image_pixel_limit' };
    if (Math.max(w, h) > 100 * Math.min(w, h)) return { reason: 'image_aspect_ratio' };
    return { widthPx: w, heightPx: h };
  } catch {
    return { reason: 'image_unreadable' };
  }
}
