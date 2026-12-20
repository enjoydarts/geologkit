export async function readBoundedJson(req: Request | Response, limit: number) {
  if (Number(req.headers.get('Content-Length') ?? 0) > limit) return null;
  const reader = req.body?.getReader();
  if (!reader) return null;
  let bytes = 0;
  const parts: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        return null;
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return JSON.parse(parts.join(''));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
