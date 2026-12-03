// Single source of truth for LLM calls. Mistral (free tier) is primary for
// EVERYTHING — chat, tool-calling, and feature helpers. DeepSeek is only a
// fallback when Mistral errors or rate-limits (429). This keeps normal usage
// free; DeepSeek (pay-as-you-go) only costs money when Mistral is unavailable.
//
// Flip the order with PRIMARY_AI=deepseek in .env if you ever want to.

const PRIMARY = (process.env.PRIMARY_AI || 'mistral').toLowerCase();

const PROVIDERS = {
  mistral: {
    url: 'https://api.mistral.ai/v1/chat/completions',
    model: () => process.env.MISTRAL_MODEL || 'mistral-large-latest',
    key: () => process.env.MISTRAL_API_KEY,
  },
  deepseek: {
    url: 'https://api.deepseek.com/v1/chat/completions',
    model: () => process.env.DEEPSEEK_MODEL || 'deepseek-chat',
    key: () => process.env.DEEPSEEK_API_KEY,
  },
};

// Lightweight in-memory usage counters so you can verify who's being used.
const usage = {
  mistral: 0, deepseek: 0, mistralFail: 0, deepseekFail: 0, fallbacks: 0,
  mistralIn: 0, mistralOut: 0, deepseekIn: 0, deepseekOut: 0, sinceReset: Date.now(),
};

// $/million tokens (input, output) — current public rates, June 2026. Update if
// you switch models. Keyed by the model alias actually in use.
const PRICES = {
  'mistral-large-latest': { in: 0.50, out: 1.50 },
  'mistral-medium-latest': { in: 1.50, out: 7.50 },
  'mistral-small-latest': { in: 0.10, out: 0.30 },
  'ministral-8b-latest': { in: 0.15, out: 0.15 },
  'deepseek-chat': { in: 0.14, out: 0.28 }, // cache-miss input; cache hits are ~50x cheaper
};
function priceFor(provider) {
  const model = PROVIDERS[provider].model();
  return PRICES[model] || (provider === 'mistral' ? PRICES['mistral-large-latest'] : PRICES['deepseek-chat']);
}

async function callOne(provider, messages, { tools, maxTokens, temperature, json }) {
  const p = PROVIDERS[provider];
  const key = p.key();
  if (!key) throw new Error(`${provider}: no API key`);

  const body = { model: p.model(), messages, max_tokens: maxTokens, temperature };
  if (tools && tools.length) { body.tools = tools; body.tool_choice = 'auto'; }
  if (json) body.response_format = { type: 'json_object' };

  const res = await fetch(p.url, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    const err = new Error(`${provider} ${res.status}: ${txt.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Retry the same provider once on a 429 (rate limit) before failing over.
// Keeps transient rate-limits on the FREE provider instead of paying DeepSeek.
async function callWithRetry(provider, messages, opts) {
  try {
    return await callOne(provider, messages, opts);
  } catch (e) {
    if (e.status === 429) {
      await new Promise(r => setTimeout(r, 900));
      return callOne(provider, messages, opts); // one retry
    }
    throw e;
  }
}

function hasDSMLToolCall(text) {
  // Keep this aligned with toolRouter's DSML fallback. Empty markers and
  // incomplete invocations must not let unreceipted model prose through.
  const normalized = (text || '')
    .replace(/｜/g, '|').replace(/＜/g, '<').replace(/＞/g, '>')
    .replace(/＝/g, '=').replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
    .replace(/\|+\s*DSML\s*\|+/gi, '');
  return /invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/\s*invoke>/i.test(normalized);
}

const UNCONFIRMED_ACTION = "i couldn't confirm whether that action completed.";
const NO_ACTION = "i haven't performed any action. please clarify the action and target.";

// On the tool path, no executable call means no action receipt. Only bounded
// greetings, refusals, and target questions may bypass that requirement during
// action-context follow-ups. Ordinary chat is not subject to this whitelist.
const SAFE_NO_CALL_REPLIES = [
  /^(?:hello|hi|hey)(?: there| again)?[.!]?$/i,
  /^(?:you(?:'re| are) welcome|no problem|thanks|thank you|nothing else)[.!]?$/i,
  /^i (?:(?:can't|cannot) do that|(?:don't|do not) know)[.!]?$/i,
  /^(?:which|what) (?:member|channel|role|action|target)(?: (?:should i|do you want me to) (?:kick|ban|mute|warn|remove|use))?\?$/i,
];
function isSafeNoCallReply(content) {
  return typeof content === 'string' && SAFE_NO_CALL_REPLIES.some(pattern => pattern.test(content.trim()));
}

export function guardNoCallReply(content, allowConversation = false) {
  return allowConversation && isSafeNoCallReply(content) ? content : NO_ACTION;
}

// Receipt text can contain member names, parameters, and transport errors.
// Quote all of it as data, including same-line clauses and the router's
// single-success shortcut. No punctuation blacklist can separate those fields.
export function formatToolResult(content) {
  if (typeof content !== 'string' || !content.trim()) return UNCONFIRMED_ACTION;
  if (content === NO_ACTION || isSafeNoCallReply(content)) return content;
  const prefix = 'tool result (quoted): ';
  // Both the provider and display boundary format receipts. Canonicalize only
  // a complete JSON string; a forged delimiter with trailing text stays data.
  if (content.startsWith(prefix)) {
    try {
      const decoded = JSON.parse(content.slice(prefix.length));
      if (typeof decoded === 'string') content = decoded;
    } catch { /* quote the entire unstructured result */ }
  }
  const quoted = JSON.stringify(content).replace(/[\u007f-\u009f\u2028\u2029`]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return prefix + quoted;
}

// The chat router may allow ordinary no-call replies during an action context.
// Key the guard by the exact user turn, so concurrent requests and later action
// requests cannot inherit that exception. This metadata never goes on the wire.
const toolReplyGuards = new WeakMap();
export function setToolReplyGuard(userTurn, allowConversation) {
  toolReplyGuards.set(userTurn, allowConversation);
}

/**
 * Run a chat completion with automatic Mistral→DeepSeek failover.
 * @returns {{ provider: string, response: object }}
 */
export async function chatCompletion(messages, opts = {}) {
  // Tool receipts are the evidence for this turn. Relay them directly rather
  // than letting a synthesis call turn a denial, failure, or pending action
  // into a success claim (or expand the scope of a successful action).
  let firstReceipt = messages.length;
  while (firstReceipt > 0 && messages[firstReceipt - 1].role === 'tool') firstReceipt--;
  if (firstReceipt < messages.length) {
    const issuer = messages[firstReceipt - 1];
    const calls = issuer?.role === 'assistant' && Array.isArray(issuer.tool_calls) ? issuer.tool_calls : [];
    const receipts = messages.slice(firstReceipt);
    const issuedIds = new Set(calls.map(call => call?.id));
    const receiptIds = new Set(receipts.map(receipt => receipt.tool_call_id));
    // Only a complete, one-to-one result set for the immediately preceding
    // assistant call batch is evidence. An orphan or stale ID is not a receipt.
    const linked = calls.length > 0 && calls.length === receipts.length
      && issuedIds.size === calls.length && receiptIds.size === receipts.length
      && calls.every(call => typeof call?.id === 'string' && call.id.trim()
        && call.type === 'function' && typeof call.function?.name === 'string' && call.function.name.trim())
      && receipts.every(receipt => issuedIds.has(receipt.tool_call_id));
    const content = linked ? formatToolResult(receipts.map(receipt =>
      typeof receipt.content === 'string' && receipt.content.trim() ? receipt.content : UNCONFIRMED_ACTION
    ).join('\n')) : UNCONFIRMED_ACTION;
    return {
      provider: 'tool-results',
      response: { choices: [{ message: { role: 'assistant', content } }] },
    };
  }

  const { tools = null, maxTokens = 600, temperature = 0.7, json = false } = opts;
  const userTurn = [...messages].reverse().find(message => message.role === 'user');
  const allowConversation = toolReplyGuards.get(userTurn) === true;
  const order = PRIMARY === 'deepseek' ? ['deepseek', 'mistral'] : ['mistral', 'deepseek'];

  let lastErr;
  for (let i = 0; i < order.length; i++) {
    const provider = order[i];
    if (!PROVIDERS[provider].key()) continue; // skip unconfigured provider
    try {
      const response = await callWithRetry(provider, messages, { tools, maxTokens, temperature, json });
      const message = response.choices?.[0]?.message;
      if (tools?.length && message && !message.tool_calls?.length && !hasDSMLToolCall(message.content)) {
        // The router returns no-call text directly. With no executable call,
        // there can be no action receipt, regardless of the model's wording.
        message.content = guardNoCallReply(message.content, allowConversation);
      }
      usage[provider]++;
      const u = response.usage;
      if (u) {
        usage[`${provider}In`] += u.prompt_tokens || 0;
        usage[`${provider}Out`] += u.completion_tokens || 0;
      }
      if (i > 0) {
        usage.fallbacks++;
        console.warn(`[AI] used ${provider} as fallback (primary unavailable)`);
      }
      return { provider, response };
    } catch (e) {
      usage[`${provider}Fail`]++;
      lastErr = e;
      const more = i < order.length - 1 ? ' → trying fallback' : '';
      console.warn(`[AI] ${provider} failed: ${e.message}${more}`);
    }
  }
  throw lastErr || new Error('no AI provider available');
}

// Convenience: return just the assistant text (or '' on total failure).
export async function chatText(messages, opts = {}) {
  try {
    const { response } = await chatCompletion(messages, opts);
    return response.choices?.[0]?.message?.content ?? '';
  } catch (e) {
    console.error('[AI] all providers failed:', e.message);
    return '';
  }
}

export function getUsageStats() {
  const total = usage.mistral + usage.deepseek;
  const mp = priceFor('mistral'), dp = priceFor('deepseek');
  const mistralCost = (usage.mistralIn / 1e6) * mp.in + (usage.mistralOut / 1e6) * mp.out;
  const deepseekCost = (usage.deepseekIn / 1e6) * dp.in + (usage.deepseekOut / 1e6) * dp.out;
  const calls = total || 1;
  const costPerCall = (mistralCost + deepseekCost) / calls;
  return {
    ...usage,
    total,
    deepseekShare: total ? Math.round((usage.deepseek / total) * 100) : 0,
    uptimeMin: Math.round((Date.now() - usage.sinceReset) / 60000),
    primary: PRIMARY,
    mistralModel: PROVIDERS.mistral.model(),
    mistralCost, deepseekCost,
    totalCost: mistralCost + deepseekCost,
    costPerCall,
    projMonthly10k: costPerCall * 20000, // ~2 calls per command × 10k commands
  };
}

export function resetUsage() {
  Object.assign(usage, { mistral: 0, deepseek: 0, mistralFail: 0, deepseekFail: 0, fallbacks: 0, sinceReset: Date.now() });
}
