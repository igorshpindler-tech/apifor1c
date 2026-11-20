import { createHash } from 'node:crypto';
import { RequestError } from './errors.ts';

export interface ImageData {
  contentType: 'image/jpeg' | 'image/png' | 'image/gif';
  data: Uint8Array;
}

export function catalogImage(data: Uint8Array): ImageData & { id: string } {
  const bytes = Buffer.from(data);
  if (bytes.length > 16 * 1024 * 1024) throw new RequestError(413, 'Изображение превышает допустимые 16 МиБ');
  let contentType: ImageData['contentType'];
  if (bytes.length >= 12 && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
    && bytes.subarray(-2).equals(Buffer.from([0xff, 0xd9]))) contentType = 'image/jpeg';
  else if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    && bytes.subarray(-12).equals(Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]))) contentType = 'image/png';
  else if (bytes.length >= 14 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))
    && bytes.at(-1) === 0x3b) contentType = 'image/gif';
  else throw new RequestError(422, 'Ожидается изображение JPEG, PNG или GIF');
  return { id: createHash('sha256').update(bytes).digest('hex'), contentType, data: bytes };
}
