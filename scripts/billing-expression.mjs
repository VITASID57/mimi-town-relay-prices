// Interpret the part of New API's billing language that has an exact text-chat
// price. The whole expression must match. Time, request and tool conditions
// need more information than a text-chat estimate can provide.
const DECIMAL = String.raw`(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`;
const FIXED = new RegExp(`^fixed\\(\\s*(${DECIMAL})\\s*\\)$`, 'u');
const TERM = new RegExp(`^(p|c|cr|cc|cc1h|cc12h|img|img_cr|img_o|ai|ao)\\s*\\*\\s*(${DECIMAL})$`, 'u');
const TIER = /^tier\(\s*"(?:[^"\\]|\\.)*"\s*,\s*(fixed\([^()]*\)|[^():?"]+)\s*\)/u;
const CONTEXT = /^len\s*(<=|<)\s*(\d+)\s*\?\s*/u;

export function unpriced(reason) {
  return { mode: 'unpriced', reason };
}

export function money(value) {
  return Number(value.toPrecision(12));
}

function parseTextPrice(body, multiplier) {
  const fixed = body.match(FIXED);
  if (fixed) {
    const perCall = Number(fixed[1]) * multiplier;
    return Number.isFinite(perCall) ? { mode: 'call', perCall: money(perCall) } : null;
  }
  const prices = new Map();
  for (const term of body.split(/(?<![eE])\+/u)) {
    const match = TERM.exec(term.trim());
    if (!match || prices.has(match[1])) return null;
    const rate = Number(match[2]) * multiplier;
    if (!Number.isFinite(rate)) return null;
    prices.set(match[1], money(rate));
  }
  if (!prices.has('p') || !prices.has('c')) return null;
  const input = prices.get('p');
  return { mode: 'token', input, output: prices.get('c'), cacheRead: prices.get('cr') ?? input };
}

// Each tier is expressed using an inclusive maximum full prompt length.
// A null maximum covers all remaining requests. Keep the first tier's prices
// on the offer for clients that display a base unit price.
export function tieredPrice(entries) {
  const first = entries[0];
  if (!first || entries.at(-1).maxTokens !== null) return null;
  let previous = -1;
  for (const { maxTokens, price } of entries) {
    if (!price || price.mode !== first.price?.mode || price.mode === 'unpriced') return null;
    if (maxTokens !== null && (!Number.isSafeInteger(maxTokens) || maxTokens <= previous)) return null;
    previous = maxTokens;
  }
  if (entries.length === 1) return first.price;
  const tiers = entries.map(({ maxTokens, price: { mode, ...rates } }) => ({ maxTokens, ...rates }));
  return { ...first.price, tiers };
}

export function expressionPrice(expression, multiplier) {
  const unknown = unpriced('计费公式包含未能核实的条件或用量');
  if (typeof expression !== 'string' || expression.length > 8192) return unknown;
  let rest = expression.trim().replace(/^v1:\s*/u, '');
  const entries = [];
  while (entries.length < 32) {
    const condition = CONTEXT.exec(rest);
    let maxTokens = null;
    if (condition) {
      maxTokens = Number(condition[2]) - (condition[1] === '<' ? 1 : 0);
      rest = rest.slice(condition[0].length);
    }
    const tier = TIER.exec(rest);
    if (!tier) return unknown;
    const price = parseTextPrice(tier[1].trim(), multiplier);
    if (!price) return unknown;
    entries.push({ maxTokens, price });
    rest = rest.slice(tier[0].length).trim();
    if (!condition) return rest === '' ? tieredPrice(entries) ?? unknown : unknown;
    if (!rest.startsWith(':')) return unknown;
    rest = rest.slice(1).trim();
  }
  return unknown;
}
