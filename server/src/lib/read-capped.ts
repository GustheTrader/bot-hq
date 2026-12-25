/** The body, read no further than `max` bytes, so one huge answer can't fill the server's memory. */
export async function readCapped(res: Response, max: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally { reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks).subarray(0, max);
}
