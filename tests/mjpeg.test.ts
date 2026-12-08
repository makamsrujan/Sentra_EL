import { expect, it } from 'vitest';
import { readCameraStream } from '../src/services/mjpeg';

it('keeps frame bytes and metadata together across split multipart headers and payloads', async () => {
  const jpeg = Buffer.from([255, 216, 13, 10, 13, 10, 255, 217]);
  const parts = [4, 9].map(sequence => Buffer.concat([
    Buffer.from(`--sentra\r\nContent-Type: image/jpeg\r\nContent-Length: 8\r\nX-Frame-Sequence: ${sequence}\r\nX-Frame-Timestamp: 1000\r\n\r\n`),
    jpeg, Buffer.from('\r\n'),
  ]));
  const bytes = Buffer.concat(parts);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.subarray(i, i + 3));
      controller.close();
    },
  });
  const sequences: number[] = [];
  for await (const frame of readCameraStream(body)) {
    expect(Buffer.from(await frame.blob.arrayBuffer())).toEqual(jpeg);
    expect(frame.timestamp).toBe(1000);
    sequences.push(frame.sequence);
  }
  expect(sequences).toEqual([4, 9]);
});
