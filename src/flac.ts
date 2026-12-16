export interface FlacInfo {
  sampleRate: number;
  channels: number;
  bitDepth: number;
  totalSamples: number;
  duration: number;
}

export interface ProbedFlac extends FlacInfo {
  bitrate?: number;
}

const FLAC_MARKER = [0x66, 0x4c, 0x61, 0x43];

export function parseFlacInfo(bytes: Uint8Array): FlacInfo | null {
  if (bytes.length < 42) return null;
  if (!FLAC_MARKER.every((byte, index) => bytes[index] === byte)) return null;
  if ((bytes[4]! & 0x7f) !== 0) return null;
  const blockLength = (bytes[5]! << 16) | (bytes[6]! << 8) | bytes[7]!;
  if (blockLength < 34) return null;
  const packed =
    (BigInt(bytes[18]!) << 56n) |
    (BigInt(bytes[19]!) << 48n) |
    (BigInt(bytes[20]!) << 40n) |
    (BigInt(bytes[21]!) << 32n) |
    (BigInt(bytes[22]!) << 24n) |
    (BigInt(bytes[23]!) << 16n) |
    (BigInt(bytes[24]!) << 8n) |
    BigInt(bytes[25]!);
  const sampleRate = Number((packed >> 44n) & 0xfffffn);
  const channels = Number((packed >> 41n) & 7n) + 1;
  const bitDepth = Number((packed >> 36n) & 31n) + 1;
  const totalSamples = Number(packed & 0xfffffffffn);
  if (!sampleRate || !totalSamples || ![16, 20, 24, 32].includes(bitDepth)) return null;
  return {
    sampleRate,
    channels,
    bitDepth,
    totalSamples,
    duration: totalSamples / sampleRate,
  };
}

export async function readLeadingBytes(response: Response, size: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < size) {
      const part = await reader.read();
      if (part.done) break;
      chunks.push(part.value);
      length += part.value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(Math.min(length, size));
  let offset = 0;
  for (const chunk of chunks) {
    const count = Math.min(chunk.length, bytes.length - offset);
    bytes.set(chunk.subarray(0, count), offset);
    offset += count;
    if (offset >= bytes.length) break;
  }
  return bytes;
}

export async function probeFlac(
  url: string,
  headers: Record<string, string> = {},
): Promise<ProbedFlac | null> {
  try {
    const response = await fetch(url, {
      headers: { accept: "audio/*,application/octet-stream,*/*", ...headers, range: "bytes=0-41" },
      redirect: "follow",
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok && response.status !== 206) {
      await response.body?.cancel();
      return null;
    }
    const bytes = await readLeadingBytes(response, 42);
    const info = parseFlacInfo(bytes);
    if (!info) return null;
    const match = response.headers.get("content-range")?.match(/\/(\d+)$/);
    const headerSize = response.headers.get("content-length");
    const contentLength = headerSize && /^\d+$/.test(headerSize) ? Number(headerSize) : undefined;
    const totalBytes = match ? Number(match[1]) : contentLength;
    const bitrate = totalBytes && totalBytes > 0
      ? Math.round(totalBytes * 8 / info.duration / 1000)
      : undefined;
    return { ...info, bitrate };
  } catch {
    return null;
  }
}
