const TIMEOUT_MS = 20_000;
const MAX_BYTES = 8_000_000;

async function readJsonOnce(url) {
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'mimi-town-relay-prices (+https://github.com/VITASID57/mimi-town-relay-prices)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { error: `HTTP ${response.status}`, retryable: [408, 502, 503, 504].includes(response.status) };
    }
    const text = await response.text();
    if (text.length > MAX_BYTES) return { error: '返回内容过大' };
    try { return { value: JSON.parse(text) }; }
    catch { return { error: '公开接口未返回 JSON' }; }
  } catch (error) {
    const detail = error?.cause?.code ?? error?.message ?? '网络错误';
    return { error: error?.name === 'TimeoutError' ? '连接超时' : String(detail), retryable: true };
  }
}

/** Retry transient transport failures once, including a status request whose price list succeeded. */
export async function getJson(url) {
  const result = await readJsonOnce(url);
  if (!result.retryable) return result;
  await new Promise((resolve) => setTimeout(resolve, 300));
  return readJsonOnce(url);
}

export async function mapLimit(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function round(value, digits = 4) {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}
