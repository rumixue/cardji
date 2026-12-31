/**
 * Cloudflare Pages Function — POST /api/v1/chat/completions
 *
 * Same-origin proxy in front of an OpenAI-compatible chat API (the Tongji
 * campus AI gateway by default). It keeps the real API key in the Pages
 * project's environment variables, caps request size / output length, and
 * rate-limits by IP so the public resume link cannot be abused.
 *
 * Environment variables (Pages project > Settings > Variables and Secrets):
 *   AI_KEY        (secret, required)  your Tongji gateway token
 *   AI_BASE       optional, default https://agi.tongji.edu.cn/v1
 *   AI_MODEL      optional, default DeepSeek-V4.1-Flash
 *   DAILY_LIMIT   optional, per-IP requests per day, default 60 (a Chinese
 *                 question uses 2 calls: classify + answer)
 *   GLOBAL_LIMIT  optional, total requests per day, default 3000
 *   RATE_KV       optional KV namespace binding (strongly recommended; the
 *                 in-isolate Map fallback only limits a single worker instance)
 */

const MAX_MESSAGES = 12;
const MAX_INPUT_CHARS_DEFAULT = 24000;
const MAX_TOKENS_CAP = 900;
const ROLES = ['system', 'user', 'assistant'];

/* Fallback counters when no KV namespace is bound (best effort, per isolate). */
const memIp = new Map();
const memGlobal = new Map();

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

/* Daily bucket in Beijing time, so "tomorrow" matches the visitor's midnight. */
function dayKey() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function secondsToReset() {
  const now = Date.now();
  const cst = new Date(now + 8 * 3600 * 1000);
  const next = Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate() + 1) - 8 * 3600 * 1000;
  return Math.max(60, Math.ceil((next - now) / 1000));
}

/**
 * Returns { ok:true, remaining } or { ok:false, scope:'ip'|'global', retryAfter }.
 */
async function takeQuota(ip, ipLimit, globalLimit, env, waitUntil) {
  const day = dayKey();
  const ipKey = `rl:${day}:${ip}`;
  const globalKey = `rl:${day}:__global__`;

  if (env.RATE_KV) {
    const [ipRaw, globalRaw] = await Promise.all([
      env.RATE_KV.get(ipKey),
      env.RATE_KV.get(globalKey),
    ]);
    const ipCount = parseInt(ipRaw || '0', 10) || 0;
    const globalCount = parseInt(globalRaw || '0', 10) || 0;
    if (globalCount >= globalLimit) return { ok: false, scope: 'global', retryAfter: secondsToReset() };
    if (ipCount >= ipLimit) return { ok: false, scope: 'ip', retryAfter: secondsToReset() };
    const writes = Promise.all([
      env.RATE_KV.put(ipKey, String(ipCount + 1), { expirationTtl: 172800 }),
      env.RATE_KV.put(globalKey, String(globalCount + 1), { expirationTtl: 172800 }),
    ]);
    if (waitUntil) waitUntil(writes); else await writes;
    return { ok: true, remaining: ipLimit - ipCount - 1 };
  }

  /* In-memory fallback (not shared across Cloudflare edge locations). */
  const g = memGlobal.get(day) || 0;
  if (g >= globalLimit) return { ok: false, scope: 'global', retryAfter: secondsToReset() };
  const n = memIp.get(ipKey) || 0;
  if (n >= ipLimit) return { ok: false, scope: 'ip', retryAfter: secondsToReset() };
  memIp.set(ipKey, n + 1);
  memGlobal.set(day, g + 1);
  return { ok: true, remaining: ipLimit - n - 1 };
}

async function workersAnswer(env, body) {
  try {
    const result = await env.AI.run('@cf/meta/llama-3.1-8b-instruct-fast', {
      messages: body.messages,
      temperature: body.temperature,
      max_tokens: body.max_tokens,
      stream: false,
    });
    const content = result.response?.trim();
    if (!content) throw new Error('Empty response');
    const headers = { 'Cache-Control': 'no-store', 'X-CardJi-Provider': 'workers-ai' };
    if (!body.stream) {
      return json({ choices: [{ message: { role: 'assistant', content } }] }, 200, headers);
    }
    const chunk = JSON.stringify({ choices: [{ delta: { content } }] });
    return new Response('data: ' + chunk + '\n\ndata: [DONE]\n\n', {
      headers: { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8' },
    });
  } catch (error) {
    console.warn('Workers AI unavailable', error.code || 'no_result');
    return json({ message: 'Model temporarily unavailable' }, 503);
  }
}

export async function onRequestPost(context) {
  const { request, env, waitUntil } = context;
  const reqUrl = new URL(request.url);

  /* Same-origin only: cross-site browser calls either fail preflight (no
     OPTIONS handler) or carry a foreign Origin header and are rejected here. */
  const origin = request.headers.get('origin');
  if (origin && origin !== reqUrl.origin) {
    return json({ message: 'Forbidden origin' }, 403);
  }

  const apiKey = String(env.AI_KEY || '').trim().replace(/^Bearer +/i, '').trim();
  if (!apiKey && !env.AI) {
    return json({ message: 'Model is not configured on the server' }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ message: 'Invalid JSON body' }, 400);
  }
  if (!body || !Array.isArray(body.messages) || !body.messages.length) {
    return json({ message: 'messages is required' }, 400);
  }

  /* Keep only well-formed chat turns, bounded in count and total size. */
  const maxInput = parseInt(env.MAX_INPUT_CHARS || '', 10) || MAX_INPUT_CHARS_DEFAULT;
  const messages = [];
  let totalChars = 0;
  for (const m of body.messages.slice(-MAX_MESSAGES)) {
    if (!m || !ROLES.includes(m.role) || typeof m.content !== 'string' || !m.content) continue;
    totalChars += m.content.length;
    if (totalChars > maxInput) return json({ message: 'Input is too long' }, 413);
    messages.push({ role: m.role, content: m.content });
  }
  if (!messages.some((m) => m.role === 'user')) {
    return json({ message: 'A user message is required' }, 400);
  }

  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const ipLimit = Math.max(1, parseInt(env.DAILY_LIMIT || '', 10) || 60);
  const globalLimit = Math.max(1, parseInt(env.GLOBAL_LIMIT || '', 10) || 3000);
  let quota;
  try {
    quota = await takeQuota(ip, ipLimit, globalLimit, env, waitUntil);
  } catch (e) {
    /* KV failure must not take the demo down: allow the request, cap by fetch. */
    quota = { ok: true, remaining: null };
  }
  if (!quota.ok) {
    const retryAfter = String(quota.retryAfter || 3600);
    const msg = quota.scope === 'global'
      ? 'The demo has reached its question budget for today. Please come back tomorrow.'
      : `You have reached today's limit of ${ipLimit} questions. Please come back tomorrow.`;
    return json({ message: msg }, 429, { 'Retry-After': retryAfter });
  }

  const base = String(env.AI_BASE || 'https://agi.tongji.edu.cn/v1').replace(/\/+$/, '');
  const model = env.AI_MODEL || 'DeepSeek-V4.1-Flash';
  const stream = body.stream !== false;
  const requestedMax = parseInt(body.max_tokens, 10) || 700;
  const maxTokens = Math.min(Math.max(requestedMax, 16), MAX_TOKENS_CAP);
  const rawTemp = Number(body.temperature);
  const temperature = Number.isFinite(rawTemp) ? Math.min(Math.max(rawTemp, 0), 1) : 0.2;

  const upstreamBody = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
    stream,
  };

  if (!apiKey) return workersAnswer(env, upstreamBody);
  let upstream;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    upstream = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(upstreamBody),
      signal: controller.signal,
    });
  } catch (e) {
    if (env.AI) return workersAnswer(env, upstreamBody);
    return json({ message: 'Upstream network error' }, 502);
  } finally {
    clearTimeout(timer);
  }

  if (!upstream.ok) {
    if (env.AI && ([401, 403, 404, 408, 429].includes(upstream.status) || upstream.status >= 500)) {
      await upstream.body?.cancel().catch(() => {});
      return workersAnswer(env, upstreamBody);
    }
    let detail = '';
    try { detail = (await upstream.text()).slice(0, 300); } catch (e) {}
    const status = upstream.status === 429 ? 429 : (upstream.status >= 500 ? 502 : upstream.status);
    let reason = 'unspecified';
    if (/invalid (api|key|token)|expired|unauthori[sz]ed|无效|过期|认证失败/i.test(detail)) reason = 'authentication';
    else if (/quota|insufficient|余额|额度/i.test(detail)) reason = 'quota';
    else if (/model.*(access|permission|denied|not found)|模型.*(权限|不存在)/i.test(detail)) reason = 'model_access';
    else if (/region|country|ip address|白名单|校园网|地区/i.test(detail)) reason = 'network_policy';
    else if (/<!doctype|<html/i.test(detail)) reason = 'html_error_page';
    console.warn('upstream error', upstream.status, reason);
    return json({ message: 'Upstream error (' + upstream.status + ')', reason }, status);
  }

  if (!stream) {
    const data = await upstream.json();
    return json(data, 200);
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}

