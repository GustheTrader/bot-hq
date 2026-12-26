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
      // Copied when cut: a view would keep the whole chunk in memory.
      const part = value.byteLength > max - size ? value.slice(0, max - size) : value;
      chunks.push(part);
      size += part.byteLength;
    }
  } finally { reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}
