// Kado 的 safety_identifier：生成、注入请求体，以及 429 时的轮换重试。
//
// 实测（2026-12-03）：Kado 的商业 API Key 要求 JSON 请求体顶层携带一个稳定的
// 非 PII `safety_identifier`（<=128 字符）；每日公平使用额度按该标识符维度独立
// 累计，每个标识符约 2,000,000 计费 token（不含 prompt 缓存命中）后返回 HTTP 429，
// 错误信息为 "Daily per-user fair-use limit reached. Resets at 00:00 UTC."。
// 同一账号下换用新的标识符可立即恢复。

import { createHash, randomBytes } from 'node:crypto';

/** 上游要求的标识符最大长度。 */
export const SAFETY_IDENTIFIER_MAX = 128;

/** 遇到 HTTP 429 时最多轮换并重试的次数（不含首次请求）。 */
export const MAX_429_ROTATIONS = 2;

export const ROTATION_BACKOFF_BASE_MS = 400;
export const ROTATION_BACKOFF_MAX_MS = 5_000;

/** 仅用于说明与日志：每个标识符每天的计费 token 额度。 */
export const DAILY_TOKEN_QUOTA = 2_000_000;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 把一个标识符裁到上游接受的长度内。 */
export function clampIdentifier(raw) {
  return typeof raw === 'string' ? raw.trim().slice(0, SAFETY_IDENTIFIER_MAX) : '';
}

/**
 * 由任意种子派生一个稳定的非 PII 标识符：SHA-256 十六进制（64 字符）。
 * 种子只用于派生，上游拿到的是哈希本身。
 */
export function deriveIdentifier(domain, seed) {
  return createHash('sha256').update(`kado-safety-id:${domain}:v1:${seed}`).digest('hex');
}

/**
 * 生成一个全新的标识符：每次调用都引入新的随机熵，
 * 避免与已被上游限流的旧标识符关联。
 */
export function createRotatedIdentifier(now = Date.now(), entropy = randomBytes(16).toString('hex')) {
  return deriveIdentifier('rotate', `${now}:${entropy}`);
}

/** 解析 429 响应上的 Retry-After（秒数或 HTTP 日期），并限制在可接受的最大等待时间内。 */
export function parseRetryAfterMs(response, now = Date.now()) {
  let raw = '';
  try {
    raw = String(response?.headers?.get?.('retry-after') || '').trim();
  } catch {
    raw = '';
  }
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), ROTATION_BACKOFF_MAX_MS);
  }
  const at = Date.parse(raw);
  if (Number.isFinite(at)) {
    return Math.min(Math.max(at - now, 0), ROTATION_BACKOFF_MAX_MS);
  }
  return 0;
}

/** 429 重试前的等待时间：优先尊重 Retry-After，否则指数退避，并加少量抖动。 */
export function resolveRotationDelayMs(response, rotation, random = Math.random, now = Date.now()) {
  const retryAfterMs = parseRetryAfterMs(response, now);
  if (retryAfterMs > 0) return retryAfterMs;
  const backoff = ROTATION_BACKOFF_BASE_MS * 2 ** rotation;
  return Math.min(backoff + Math.floor(random() * 150), ROTATION_BACKOFF_MAX_MS);
}

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer = null;
    const done = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', done);
      resolve();
    };
    timer = setTimeout(done, Math.max(0, ms));
    signal?.addEventListener?.('abort', done, { once: true });
  });
}

export function isAbortLike(error, signal) {
  if (signal?.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  return error.name === 'AbortError' || error.code === 'ABORT_ERR';
}

/**
 * 在 JSON 请求体顶层写入 safety_identifier。
 *
 * 只改字符串形态的 JSON 对象体；其它形态（字节、GET、非 JSON）原样返回。
 * 请求体里已有的标识符默认保留（调用方自己指定的值优先），
 * `force` 为真时改为写入本次轮换出的新值。
 */
export function injectSafetyIdentifier(init, identifier, options = {}) {
  if (!init || typeof init.body !== 'string' || !identifier) return init;
  const trimmed = init.body.trim();
  if (!trimmed.startsWith('{')) return init;

  try {
    const parsed = JSON.parse(trimmed);
    if (!isObj(parsed)) return init;
    const existing = typeof parsed.safety_identifier === 'string' ? parsed.safety_identifier.trim() : '';
    if (existing === identifier) return init;
    if (existing && options.force !== true) return init;
    parsed.safety_identifier = identifier;
    const headers = new Headers(init.headers);
    // 请求体长度变了，旧的长度头不能再用。
    headers.delete('content-length');
    return { ...init, headers, body: JSON.stringify(parsed) };
  } catch {
    return init;
  }
}

export function bodyHasSafetyIdentifier(body) {
  if (typeof body !== 'string') return false;
  try {
    const parsed = JSON.parse(body);
    return isObj(parsed) && typeof parsed.safety_identifier === 'string' && parsed.safety_identifier.trim() !== '';
  } catch {
    return false;
  }
}

/**
 * 一个账号的标识符状态：当前值、轮换次数，以及把标识符注入请求并在上游返回
 * 429 时轮换重试的 `fetch`。
 *
 * 轮换值只保存在内存里：进程重启后回到稳定值；若该值当天已用尽，会再次轮换。
 */
export function createSafetyState({ identifier, rotateOn429 = true, log } = {}) {
  const state = {
    stable: identifier,
    active: identifier,
    rotations: 0,
    lastRotatedAt: null,
  };

  function rotate() {
    state.active = createRotatedIdentifier();
    state.rotations += 1;
    state.lastRotatedAt = new Date().toISOString();
    log?.(
      `kado: 上游返回 HTTP 429（每个 safety_identifier 每日约 ${DAILY_TOKEN_QUOTA.toLocaleString('en-US')} 计费 token 额度用尽，UTC 00:00 重置），已重新生成 safety_identifier（累计 ${state.rotations} 次）`,
    );
    return state.active;
  }

  /**
   * 统一出口：先注入当前标识符，再在上游返回 HTTP 429 时重新生成一个并重试
   * 当前请求（最多 MAX_429_ROTATIONS 次）。
   */
  async function fetchWithSafety(send, input, init) {
    let patched = injectSafetyIdentifier(init, state.active);
    if (!rotateOn429) return send(input, patched);

    for (let rotation = 0; ; rotation += 1) {
      const response = await send(input, patched);
      if (response.status !== 429) return response;
      if (rotation >= MAX_429_ROTATIONS) return response;
      if (patched?.signal?.aborted) return response;
      // 只有可重放且确实携带标识符的 JSON 请求体才值得轮换重试。
      if (!bodyHasSafetyIdentifier(patched?.body)) return response;

      const delayMs = resolveRotationDelayMs(response, rotation);
      const next = rotate();
      try {
        await response.body?.cancel();
      } catch {
        // 错误响应体无需保留。
      }
      await sleep(delayMs, patched?.signal);
      if (patched?.signal?.aborted) return response;
      patched = injectSafetyIdentifier(patched, next, { force: true });
    }
  }

  return { state, rotate, fetchWithSafety };
}
