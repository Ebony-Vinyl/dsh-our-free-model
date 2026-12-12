import { deflateSync } from 'node:zlib'

function crc32(bytes) { let crc = 0xffffffff; for (const value of bytes) { crc ^= value; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0) }; return (crc ^ 0xffffffff) >>> 0 }
function chunk(type, bytes) { const output = Buffer.alloc(bytes.length + 12); output.writeUInt32BE(bytes.length); output.write(type, 4); bytes.copy(output, 8); output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4); return output }
export function png() {
  const header = Buffer.alloc(13); header.writeUInt32BE(1); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('tEXt', Buffer.from('Author\0private-metadata')), chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255]))), chunk('IEND', Buffer.alloc(0))])
}
