// Split the server's length-delimited multipart stream across arbitrary network chunks.
export async function* readCameraStream(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  let pending = new Uint8Array(0);
  const decoder = new TextDecoder();
  try {
    while (true) {
      const end = pending.findIndex((v, i) => v === 13 && pending[i+1] === 10 && pending[i+2] === 13 && pending[i+3] === 10);
      if (end > 1024 || (end < 0 && pending.length > 1024)) throw new Error('Invalid camera stream headers');
      if (end >= 0) {
        const header = decoder.decode(pending.subarray(0, end)).trim();
        const field = (name: string) => Number(header.match(new RegExp('^' + name + ': (\\d+)\\r?$', 'mi'))?.[1]);
        const size = field('Content-Length');
        const sequence = field('X-Frame-Sequence');
        const timestamp = field('X-Frame-Timestamp');
        if (!header.startsWith('--sentra\r\n') || !Number.isSafeInteger(size) || size < 1 || size > 512 * 1024 ||
            !Number.isSafeInteger(sequence) || !Number.isSafeInteger(timestamp)) throw new Error('Invalid camera frame');
        const start = end + 4;
        if (pending.length >= start + size) {
          const blob = new Blob([pending.slice(start, start + size)], { type: 'image/jpeg' });
          pending = pending.slice(start + size);
          yield { blob, sequence, timestamp };
          continue;
        }
      }
      const { done, value } = await reader.read();
      if (done) return;
      const joined = new Uint8Array(pending.length + value.length);
      joined.set(pending);
      joined.set(value, pending.length);
      pending = joined;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
