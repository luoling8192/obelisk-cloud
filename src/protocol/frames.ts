// Length-prefixed frames: [u32 BE header length][header JSON][body].
// The body length is the header's `blobLen`, so one HTTP body carries many chunks.

const MAX_HEADER_BYTES = 64 * 1024;

export function encodeFrame(header: { blobLen: number }, body: Uint8Array): Buffer {
  if (body.byteLength !== header.blobLen) {
    throw new Error(`frame body is ${body.byteLength} bytes but header says ${header.blobLen}`);
  }
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(json.byteLength, 0);
  return Buffer.concat([prefix, json, body]);
}

export function decodeFrames<H extends { blobLen: number }>(buffer: Buffer): { header: H; body: Buffer }[] {
  const frames: { header: H; body: Buffer }[] = [];
  let pos = 0;
  while (pos < buffer.byteLength) {
    if (pos + 4 > buffer.byteLength) throw new Error('truncated frame prefix');
    const headerLen = buffer.readUInt32BE(pos);
    pos += 4;
    if (headerLen === 0 || headerLen > MAX_HEADER_BYTES) throw new Error(`invalid frame header length ${headerLen}`);
    if (pos + headerLen > buffer.byteLength) throw new Error('truncated frame header');
    const header = JSON.parse(buffer.subarray(pos, pos + headerLen).toString('utf8')) as H;
    pos += headerLen;
    const blobLen = header?.blobLen;
    if (!Number.isSafeInteger(blobLen) || blobLen < 0) throw new Error('frame header has no valid blobLen');
    if (pos + blobLen > buffer.byteLength) throw new Error('truncated frame body');
    frames.push({ header, body: buffer.subarray(pos, pos + blobLen) });
    pos += blobLen;
  }
  return frames;
}
