export function flacHeader(bitDepth: number, sampleRate: number, totalSamples = sampleRate * 180): Uint8Array {
  const bytes = new Uint8Array(42);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[7] = 34;
  const packed =
    (BigInt(sampleRate) << 44n) |
    (BigInt(1) << 41n) |
    (BigInt(bitDepth - 1) << 36n) |
    BigInt(totalSamples);
  for (let index = 0; index < 8; index += 1) {
    bytes[18 + index] = Number((packed >> BigInt(56 - index * 8)) & 0xffn);
  }
  return bytes;
}
