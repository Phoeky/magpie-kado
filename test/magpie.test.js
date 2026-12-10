import assert from 'node:assert/strict';
import test from 'node:test';

import plugin, { _internal } from '../lib/magpie.js';
import { DEFAULT_BASE_URL, DEFAULT_MODEL_IDS } from '../lib/kado-models.js';
import { createSafetyState, MAX_429_ROTATIONS, ROTATION_BACKOFF_BASE_MS, ROTATION_BACKOFF_MAX_MS, resolveRotationDelayMs } from '../lib/kado-safety.js';

const { createPlugin } = _internal;

const KEY = 'kado_live_test';
const AUTH = { type: 'api', key: KEY };
const CHAT_URL = `${DEFAULT_BASE_URL}/chat/completions`;
const MODELS_URL = `${DEFAULT_BASE_URL}/models`;

const chatInit = (extra = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'kado', stream: true, ...extra }),
});

/** 记录每个请求的 fetch 替身。 */
function recorder(responder) {
  const calls = [];
  const fetchImpl = async (input, init) => {
    calls.push({ url: String(input), init });
    return responder(calls.length, String(input), init);
  };
  return { calls, fetchImpl };
}

test('config declares the provider with the default models and leaves a user config alone', async () => {
  const hooks = await plugin.server();
  const config = {};
  await hooks.config(config);

  const provider = config.provider.kado;
  assert.equal(provider.name, 'Kado');
  assert.equal(provider.npm, '@ai-sdk/openai-compatible');
  assert.equal(provider.api, DEFAULT_BASE_URL);
  assert.equal(provider.website, 'https://kado.so');
  // Kado 自己跑内置 web_search，客户端的联网搜索原样交给它。
  assert.equal(provider.searches, true);
  assert.deepEqual(Object.keys(provider.models), [...DEFAULT_MODEL_IDS]);
  assert.equal(provider.models.kado.searches, true);
  assert.equal(provider.models['kado-overflow'].searches, true);
  assert.equal(provider.models.kado.limit.context, 1_048_576);
  assert.equal(provider.models.kado.limit.output, 16_384);
  assert.deepEqual(provider.models.kado.modalities.input, ['text']);
  assert.equal(provider.models.kado.reasoning, true);
  assert.deepEqual(Object.keys(provider.models.kado.variants), ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

  const own = { name: 'Mine', api: 'https://proxy.example/v1' };
  const kept = { provider: { kado: own } };
  await hooks.config(kept);
  assert.equal(kept.provider.kado, own);
});

test('the loader signs requests with the key and injects a stable safety_identifier', async () => {
  const { calls, fetchImpl } = recorder(() => new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const hooks = createPlugin({ fetchImpl });
  const loader = await hooks.auth.loader(async () => AUTH, { api: DEFAULT_BASE_URL });

  assert.equal(loader.baseURL, DEFAULT_BASE_URL);
  assert.equal(loader.apiKey, KEY);

  await loader.fetch(CHAT_URL, chatInit());
  await loader.fetch(CHAT_URL, chatInit());

  assert.equal(calls.length, 2);
  const first = JSON.parse(calls[0].init.body);
  const second = JSON.parse(calls[1].init.body);
  assert.match(first.safety_identifier, /^[0-9a-f]{64}$/);
  // 稳定：同一个账号的每个请求带同一个标识符。
  assert.equal(first.safety_identifier, second.safety_identifier);
  // 注入不得改动请求的其它字段。
  assert.equal(first.model, 'kado');
  assert.equal(first.stream, true);
  assert.equal(calls[0].init.method, 'POST');
});

test('a safety_identifier the caller already sent is kept', async () => {
  const { calls, fetchImpl } = recorder(() => new Response('{}'));
  const hooks = createPlugin({ fetchImpl });
  const loader = await hooks.auth.loader(async () => AUTH, { api: DEFAULT_BASE_URL });

  await loader.fetch(CHAT_URL, chatInit({ safety_identifier: 'caller-own' }));
  assert.equal(JSON.parse(calls[0].init.body).safety_identifier, 'caller-own');
});

test('different accounts get different safety identifiers', async () => {
  const { calls, fetchImpl } = recorder(() => new Response('{}'));
  const hooks = createPlugin({ fetchImpl });
  const a = await hooks.auth.loader(async () => AUTH, { api: DEFAULT_BASE_URL });
  const b = await hooks.auth.loader(async () => ({ type: 'api', key: 'kado_live_other' }), { api: DEFAULT_BASE_URL });

  await a.fetch(CHAT_URL, chatInit());
  await b.fetch(CHAT_URL, chatInit());
  assert.notEqual(JSON.parse(calls[0].init.body).safety_identifier, JSON.parse(calls[1].init.body).safety_identifier);
});

test('an unsigned account gets no loader options', async () => {
  const hooks = createPlugin({ fetchImpl: async () => new Response('{}') });
  assert.deepEqual(await hooks.auth.loader(async () => undefined, { api: DEFAULT_BASE_URL }), {});
  assert.deepEqual(await hooks.auth.loader(async () => ({ type: 'oauth', access: 'x' }), { api: DEFAULT_BASE_URL }), {});
});

test('HTTP 429 rotates the safety_identifier and retries, then gives up', async () => {
  const sent = [];
  const fetchImpl = async (input, init) => {
    sent.push(JSON.parse(init.body).safety_identifier);
    return new Response(JSON.stringify({ error: { message: 'Daily per-user fair-use limit reached. Resets at 00:00 UTC.' } }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    });
  };
  const hooks = createPlugin({ fetchImpl });
  const loader = await hooks.auth.loader(async () => AUTH, { api: DEFAULT_BASE_URL });

  const response = await loader.fetch(CHAT_URL, chatInit());
  assert.equal(response.status, 429);
  // 首次请求 + 最多两次轮换重试。
  assert.equal(sent.length, 1 + MAX_429_ROTATIONS);
  assert.equal(new Set(sent).size, sent.length, 'each retry must carry a fresh identifier');
});

test('a 429 that is followed by a success returns the success', async () => {
  const sent = [];
  const fetchImpl = async (input, init) => {
    sent.push(JSON.parse(init.body).safety_identifier);
    if (sent.length === 1) return new Response('{}', { status: 429 });
    return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  const hooks = createPlugin({ fetchImpl });
  const loader = await hooks.auth.loader(async () => AUTH, { api: DEFAULT_BASE_URL });

  const response = await loader.fetch(CHAT_URL, chatInit());
  assert.equal(response.status, 200);
  assert.equal(sent.length, 2);
});

test('a non-429 answer is returned as it came', async () => {
  const { calls, fetchImpl } = recorder(() => new Response('{"error":{"message":"bad"}}', { status: 400 }));
  const hooks = createPlugin({ fetchImpl });
  const loader = await hooks.auth.loader(async () => AUTH, { api: DEFAULT_BASE_URL });

  const response = await loader.fetch(CHAT_URL, chatInit());
  assert.equal(response.status, 400);
  assert.equal(calls.length, 1);
});

test('a GET without a body is not retried on 429', async () => {
  const { calls, fetchImpl } = recorder(() => new Response('{}', { status: 429 }));
  const hooks = createPlugin({ fetchImpl });
  const loader = await hooks.auth.loader(async () => AUTH, { api: DEFAULT_BASE_URL });

  assert.equal((await loader.fetch(MODELS_URL, { method: 'GET' })).status, 429);
  assert.equal(calls.length, 1);
});

test('an aborted request is not retried', async () => {
  const controller = new AbortController();
  controller.abort();
  const { calls, fetchImpl } = recorder(() => new Response('{}', { status: 429 }));
  const hooks = createPlugin({ fetchImpl });
  const loader = await hooks.auth.loader(async () => AUTH, { api: DEFAULT_BASE_URL });

  const init = { ...chatInit(), signal: controller.signal };
  await loader.fetch(CHAT_URL, init);
  assert.equal(calls.length, 1);
});

test('the models hook lists the account catalog and keeps the defaults', async () => {
  const { fetchImpl } = recorder(() => Response.json({ data: [{ id: 'kado' }, { id: 'kado-pro' }] }));
  const hooks = createPlugin({ fetchImpl });
  const provider = { api: DEFAULT_BASE_URL, models: {} };

  const models = await hooks.provider.models(provider, { auth: AUTH });
  assert.deepEqual(Object.keys(models).sort(), ['kado', 'kado-overflow', 'kado-pro']);
  assert.equal(models.kado.searches, true);
  assert.equal(models['kado-overflow'].searches, true);
  assert.equal(models['kado-pro'].searches, undefined);
  assert.equal(models['kado-pro'].limit.context, 1_048_576);
  assert.equal(models['kado-pro'].capabilities.input.image, false);
  assert.equal(models['kado-pro'].capabilities.toolcall, true);
});

test('a model the user configured keeps their own fields', async () => {
  const { fetchImpl } = recorder(() => Response.json({ data: [{ id: 'kado' }] }));
  const hooks = createPlugin({ fetchImpl });
  const own = { id: 'kado', name: 'My Kado', limit: { context: 200_000, output: 8_000 } };
  const provider = { api: DEFAULT_BASE_URL, models: { kado: own } };

  const models = await hooks.provider.models(provider, { auth: AUTH });
  assert.equal(models.kado.name, 'My Kado');
  assert.equal(models.kado.limit.context, 200_000);
});

test('the models hook keeps the list it was given when the catalog cannot be read', async () => {
  const given = { kado: { id: 'kado' } };
  const cases = [
    async () => { throw new Error('offline'); },
    async () => new Response('{}', { status: 500 }),
  ];
  for (const responder of cases) {
    const hooks = createPlugin({ fetchImpl: responder });
    assert.equal(await hooks.provider.models({ api: DEFAULT_BASE_URL, models: given }, { auth: AUTH }), given);
  }
  // 形状不对的目录会让 Magpie 保留旧列表并说明原因。
  const malformed = createPlugin({ fetchImpl: async () => Response.json({ nope: true }) });
  await assert.rejects(
    () => malformed.provider.models({ api: DEFAULT_BASE_URL, models: given }, { auth: AUTH }),
    /没有返回模型列表/,
  );
});

test('a refused key marks the account for a new sign-in', async () => {
  for (const status of [401, 403]) {
    const hooks = createPlugin({ fetchImpl: async () => new Response('{}', { status }) });
    await assert.rejects(
      () => hooks.provider.models({ api: DEFAULT_BASE_URL, models: {} }, { auth: AUTH }),
      (error) => error.signIn === 'expired',
    );
    const usage = await hooks.auth.usage(async () => AUTH, { api: DEFAULT_BASE_URL });
    assert.equal(usage.signIn, 'expired');
  }
});

test('usage reports the rule without claiming a share is used', async () => {
  const hooks = createPlugin({ fetchImpl: async () => Response.json({ data: [{ id: 'kado' }] }) });
  const usage = await hooks.auth.usage(async () => AUTH, { api: DEFAULT_BASE_URL });

  assert.equal(usage.windows.length, 1);
  assert.equal(usage.windows[0].used, undefined);
  assert.match(usage.windows[0].display, /2,000,000/);
  assert.match(usage.windows[0].resetsAt, /T00:00:00\.000Z$/);
  assert.equal(usage.signIn, undefined);
});

test('the key field points at the page where a key is issued', async () => {
  const hooks = await plugin.server();
  const [method] = hooks.auth.methods;
  assert.equal(method.type, 'api');
  assert.match(method.placeholder, /kado\.so\/sign-up/);
});

test('the card offers a Get-an-API-key button that opens the sign-up page', async () => {
  const hooks = createPlugin({
    fetchImpl: async () => Response.json({ data: [{ id: 'kado' }] }),
    magpie: { cardActions: true },
  });
  const usage = await hooks.auth.usage(async () => AUTH, { api: DEFAULT_BASE_URL });

  assert.deepEqual(usage.actions, [{ id: 'get-key', label: 'Get an API key', labels: { zh: '获取 API Key' } }]);
  // Magpie 只接受 https:// 的地址。
  assert.deepEqual(await hooks.auth.action(async () => AUTH, {}, { id: 'get-key' }), { url: 'https://kado.so/sign-up' });
  await assert.rejects(() => hooks.auth.action(async () => AUTH, {}, { id: 'other' }), /没有/);
});

test('a magpie without card actions gets no button', async () => {
  // OpenCode 与老版本 Magpie：没有 magpie 输入，不该声明按钮。
  for (const magpie of [undefined, { cardActions: false }]) {
    const hooks = createPlugin({ fetchImpl: async () => Response.json({ data: [{ id: 'kado' }] }), magpie });
    const usage = await hooks.auth.usage(async () => AUTH, { api: DEFAULT_BASE_URL });
    assert.equal(usage.actions, undefined);
  }
});

test('the plugin passes magpie input through to the hooks', async () => {
  // server() 的入参就是 Magpie 交给插件的 input；这里只验证 magpie 字段被读到，
  // 不发真实请求：模型钩子拿不到 Key 时原样返回，不会去问 Kado。
  const hooks = await plugin.server({ magpie: { cardActions: true } });
  const usage = await hooks.auth.usage(async () => ({ type: 'oauth' }), { api: DEFAULT_BASE_URL });
  // 没有 Key 时 usage 提前返回，不带按钮；按钮只随读数一起给出。
  assert.deepEqual(usage, { windows: [] });
  assert.equal(typeof hooks.auth.action, 'function');
});

test('usage says how often the identifier was rotated today', async () => {
  const fetchImpl = async (input, init) => {
    if (String(input).endsWith('/models')) return Response.json({ data: [{ id: 'kado' }] });
    return new Response('{}', { status: 429 });
  };
  const hooks = createPlugin({ fetchImpl });
  const loader = await hooks.auth.loader(async () => AUTH, { api: DEFAULT_BASE_URL });
  await loader.fetch(CHAT_URL, chatInit());

  const usage = await hooks.auth.usage(async () => AUTH, { api: DEFAULT_BASE_URL });
  assert.match(usage.windows[0].display, /今日已自动更换 2 次/);
});

test('the card describes the limit and the automatic switch, never a price', async () => {
  const hooks = createPlugin({ fetchImpl: async () => Response.json({ data: [{ id: 'kado' }] }) });
  const usage = await hooks.auth.usage(async () => AUTH, { api: DEFAULT_BASE_URL });

  // 用量卡片上不出现「计费」「价格」这类会让人以为要付钱的字样。
  const words = [usage.plan, usage.windows[0].name, usage.windows[0].display].join(' ');
  assert.doesNotMatch(words, /计费|价格|付费|收费/);
  // 但要说清限额多少、用完会怎样。
  assert.match(usage.plan, /每个 safety_identifier 每日限额 2,000,000 token/);
  assert.match(usage.plan, /额度用完自动更换 safety_identifier/);
  assert.match(usage.windows[0].display, /每个 safety_identifier 限额 2,000,000 token/);
});

test('an unreachable vendor is reported, not thrown', async () => {
  const hooks = createPlugin({ fetchImpl: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
  const usage = await hooks.auth.usage(async () => AUTH, { api: DEFAULT_BASE_URL });
  assert.match(usage.error, /ECONNREFUSED/);
  assert.deepEqual(usage.windows, []);
});

test('the base URL a user configured in plugins.json is the one used', async () => {
  const { calls, fetchImpl } = recorder(() => Response.json({ data: [{ id: 'kado' }] }));
  const hooks = createPlugin({ fetchImpl });
  const provider = { api: 'https://proxy.example/v1/', models: {} };

  const loader = await hooks.auth.loader(async () => AUTH, provider);
  assert.equal(loader.baseURL, 'https://proxy.example/v1');
  await hooks.provider.models(provider, { auth: AUTH });
  assert.equal(calls[0].url, 'https://proxy.example/v1/models');
});

test('the plugin module exports only the plugin', async () => {
  const mod = await import('../lib/magpie.js');
  const exported = Object.keys(mod).sort();
  assert.deepEqual(exported, ['_internal', 'default']);
  // Magpie 把导出的每个函数都当作插件：`default.server` 是唯一的插件函数。
  assert.equal(typeof mod.default.server, 'function');
  const hooks = await mod.default.server();
  assert.deepEqual(Object.keys(hooks).sort(), ['auth', 'config', 'provider']);
  assert.equal(hooks.auth.provider, 'kado');
  assert.equal(hooks.provider.id, 'kado');
  assert.deepEqual(hooks.auth.methods.map((m) => m.type), ['api']);
});

test('the identifier is stable for one key and never reveals it', () => {
  const a = _internal.deriveIdentifier('stable', _internal.accountSeed(AUTH));
  const b = _internal.deriveIdentifier('stable', _internal.accountSeed(AUTH));
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a.includes(KEY), false);
  assert.equal(_internal.accountSeed({ type: 'api', key: '  ' }), '');
});

test('a rotation delay follows Retry-After and is capped', () => {
  const response = (retryAfter) => new Response('{}', { status: 429, headers: { 'retry-after': retryAfter } });
  const now = Date.parse('2026-12-10T12:00:00Z');

  // 秒数照办，但不超过上限。
  assert.equal(resolveRotationDelayMs(response('2'), 0, () => 0, now), 2_000);
  assert.equal(resolveRotationDelayMs(response('600'), 0, () => 0, now), ROTATION_BACKOFF_MAX_MS);
  // HTTP 日期同样认。
  assert.equal(resolveRotationDelayMs(response('Thu, 10 Dec 2026 12:00:03 GMT'), 0, () => 0, now), 3_000);
  // 没有 Retry-After 时指数退避，并加一点抖动。
  assert.equal(resolveRotationDelayMs(response(null), 0, () => 0, now), ROTATION_BACKOFF_BASE_MS);
  assert.equal(resolveRotationDelayMs(response(null), 1, () => 0, now), ROTATION_BACKOFF_BASE_MS * 2);
  assert.equal(resolveRotationDelayMs(response(null), 0, () => 0.5, now), ROTATION_BACKOFF_BASE_MS + 75);
  // 抖动不会把等待推到上限之外。
  assert.equal(resolveRotationDelayMs(response(null), 20, () => 0.99, now), ROTATION_BACKOFF_MAX_MS);
});
