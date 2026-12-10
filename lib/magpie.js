// Kado（https://api.kado.so/v1）接入 Magpie 的供应商插件。
//
// 移植自 dsh-kado-connect：DSH 侧的「设置 → Kado」页面、凭据管理与代理探测由
// Magpie 自身承担（登录、供应商页、账号路由、代理），这里保留 Kado 特有的三件事：
//
//   1. 给每个请求体顶层注入稳定的非 PII `safety_identifier`（商业 Key 强制要求）；
//   2. 上游返回 HTTP 429（该标识符当日额度用尽）时换一个新标识符重试；
//   3. 用账号的 Key 同步 /v1/models，扩充默认模型表。
//
// 插件只导出 `default { id, server }`：Magpie 会把它导出的每个函数都当作插件调用，
// 所以工具函数都放在 `_internal` 上，测试从那里取。

import { createHash } from 'node:crypto';

import {
  CHAT_API,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL_IDS,
  PROVIDER_ID,
  PROVIDER_NAME,
  SIGN_UP_URL,
  THINKING_LEVEL_MAP,
  WEBSITE_URL,
  buildModel,
  modelsFor,
  normalizeBaseUrl,
  parseCatalog,
} from './kado-models.js';
import {
  DAILY_TOKEN_QUOTA,
  clampIdentifier,
  createRotatedIdentifier,
  createSafetyState,
  deriveIdentifier,
  injectSafetyIdentifier,
  isAbortLike,
} from './kado-safety.js';

const CATALOG_TIMEOUT_MS = 15_000;
const USAGE_TIMEOUT_MS = 15_000;

/**
 * 账号登录方式：API Key。
 *
 * Magpie 的登录对话框由它自己绘制，插件只能给到 `label` 与 `placeholder`：
 * 密钥输入框旁没有可放链接的字段，所以这里把申请地址写在提示里，
 * 真正可点击的入口在供应商卡片（官网）和用量卡片（「获取 API Key」按钮）。
 */
const apiMethod = {
  type: 'api',
  label: 'Kado API Key',
  placeholder: `kado_live_…  （在 ${SIGN_UP_URL} 申请）`,
};

/** 用量卡片上「获取 API Key」按钮的 id。 */
const GET_KEY_ACTION = 'get-key';

/** 供应商的 API 根地址：用户在 plugins.json 里覆写的优先。 */
function baseUrlOf(provider) {
  const configured = typeof provider?.api === 'string' ? provider.api : '';
  return normalizeBaseUrl(configured || DEFAULT_BASE_URL);
}

/**
 * 账号的稳定标识符种子。
 *
 * 不从主机名、用户名派生：Magpie 的账号可以在多台机器间迁移，种子必须跟着账号
 * 走，同一个 Key 在哪台机器上都要得到同一个标识符。
 */
function accountSeed(auth) {
  const key = keyOf(auth);
  if (!key) return '';
  // 种子只用于派生哈希，不保存、不外发。
  return createHash('sha256').update(`kado-account-seed:v1:${key}`).digest('hex');
}

function keyOf(auth) {
  return auth?.type === 'api' && typeof auth.key === 'string' && auth.key.trim() ? auth.key.trim() : '';
}

/** `/v1/models` 的这个状态码是否表示 Key 被拒绝。 */
function isRefused(status) {
  return status === 401 || status === 403;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function createPlugin({ fetchImpl = globalThis.fetch, log, magpie } = {}) {
  const send = (input, init) => fetchImpl(input, init);

  /**
   * 用量卡片上的按钮：Magpie 只在支持卡片按钮的版本里显示并调用它
   * （`input.magpie.cardActions`），更老的版本和 OpenCode 都忽略这个字段。
   */
  const keyAction = magpie?.cardActions
    ? { actions: [{ id: GET_KEY_ACTION, label: 'Get an API key', labels: { zh: '获取 API Key' } }] }
    : {};

  /** 每个账号当前的 safety_identifier 状态（按种子记，同一个 Key 共用）。 */
  const safetyBySeed = new Map();

  function safetyFor(auth) {
    const seed = accountSeed(auth);
    // 没有 Key 的账号不占位：loader 不会被调用，不该留下空状态。
    if (!seed) return undefined;
    let entry = safetyBySeed.get(seed);
    if (!entry) {
      entry = createSafetyState({ identifier: deriveIdentifier('stable', seed), rotateOn429: true, log });
      safetyBySeed.set(seed, entry);
    }
    return entry;
  }

  return {
    // 未登录时即可用的供应商声明与默认模型。
    async config(config) {
      config.provider ??= {};
      // `??=` 保留用户在 plugins.json 里自己写的供应商配置。
      config.provider[PROVIDER_ID] ??= {
        name: PROVIDER_NAME,
        npm: CHAT_API,
        api: DEFAULT_BASE_URL,
        website: WEBSITE_URL,
        // Kado 的内置 web_search 在服务端自动执行（Managed Free Key 上每个请求都有），
        // 客户端声明的 web_search 工具它也照收（实测两者都返回 200）。这里告诉 Magpie
        // 把客户端的联网搜索原样交给 Kado，而不是自己代做。
        searches: true,
        models: modelsFor([...DEFAULT_MODEL_IDS]),
      };
    },

    auth: {
      provider: PROVIDER_ID,
      methods: [apiMethod],

      /**
       * 每个账号一个 loader。Magpie 会把账号自己的代理套在插件发出的每个请求上，
       * 所以这里不再做 DSH 版的 Windows 代理探测与隧道。
       */
      async loader(getAuth, provider) {
        const auth = await getAuth();
        const key = keyOf(auth);
        if (!key) return {};
        const baseURL = baseUrlOf(provider);
        const safety = safetyFor(auth);

        return {
          baseURL,
          apiKey: key,
          headers: { 'x-kado-client': 'magpie-kado' },
          async fetch(input, init) {
            // 标识符只对聊天请求有意义；/v1/models 是 GET，没有请求体。
            const safetyFetch = safety?.fetchWithSafety;
            if (!safetyFetch) return send(input, init);
            return safetyFetch(send, input, init);
          },
        };
      },

      /**
       * Magpie 自己的钩子：用量卡片。Kado 不提供额度查询接口，这里只确认 Key
       * 是否仍被接受，并把限流规则写在卡片上。
       */
      async usage(getAuth, provider) {
        const auth = await getAuth();
        const key = keyOf(auth);
        if (!key) return { windows: [] };

        let response;
        try {
          response = await send(`${baseUrlOf(provider)}/models`, {
            headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
            signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
            redirect: 'error',
          });
        } catch (error) {
          return { error: `Kado 不可达：${error?.cause?.code || error?.message || 'network error'}`, windows: [] };
        }
        if (isRefused(response.status)) {
          return { error: `Kado 拒绝了这个 Key（HTTP ${response.status}），请重新登录`, signIn: 'expired', windows: [] };
        }
        if (!response.ok) {
          return { error: `Kado 返回 HTTP ${response.status}`, windows: [] };
        }
        await response.body?.cancel().catch(() => {});

        const rotations = safetyFor(auth)?.state.rotations ?? 0;
        const quota = `每个 safety_identifier 限额 ${DAILY_TOKEN_QUOTA.toLocaleString('en-US')} token · UTC 00:00 重置`;
        return {
          // 说清额度是怎么算的、用完会怎样；不写「计费」，Kado 对插件用户是免费的。
          plan: `每个 safety_identifier 每日限额 ${DAILY_TOKEN_QUOTA.toLocaleString('en-US')} token，额度用完自动更换 safety_identifier`,
          // 没有可读的剩余额度，只说明规则；不填 used，路由就不会把它当作已用尽。
          windows: [
            {
              name: '每日额度（每个 safety_identifier）',
              display: rotations > 0 ? `${quota} · 今日已自动更换 ${rotations} 次` : quota,
              span: 24 * 3600,
              resetsAt: nextUtcMidnight(),
            },
          ],
          ...keyAction,
        };
      },

      /** Magpie 自己的钩子：点了卡片上的按钮才会调用，从不自己跑。 */
      async action(_getAuth, _provider, { id } = {}) {
        if (id !== GET_KEY_ACTION) throw new Error(`Kado 没有「${id}」这个操作`);
        // 申请 Key 是 Kado 自己的页面，Magpie 只负责在浏览器里打开它。
        return { url: SIGN_UP_URL };
      },
    },

    provider: {
      id: PROVIDER_ID,
      /** 用账号的 Key 问 Kado 有哪些模型；拿不到就保留 Magpie 手上那份。 */
      async models(provider, { auth } = {}) {
        const key = keyOf(auth);
        if (!key) return provider.models;

        let response;
        try {
          response = await send(`${baseUrlOf(provider)}/models`, {
            headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
            signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
            redirect: 'error',
          });
        } catch {
          // 网络失败时保留上一次的列表。
          return provider.models;
        }
        if (isRefused(response.status)) {
          throw Object.assign(new Error(`Kado 拒绝了这个 Key（HTTP ${response.status}），请重新登录`), { signIn: 'expired' });
        }
        if (!response.ok) return provider.models;

        const ids = parseCatalog(await readJson(response));
        if (!ids) throw new Error('Kado 没有返回模型列表');

        // 上游目录与默认声明合并：默认的 kado / kado-overflow 始终保留。
        // 用户在 plugins.json 里写过的模型行原样保留（同名时用户写的优先）。
        const listed = modelsFor([...new Set([...ids, ...DEFAULT_MODEL_IDS])]);
        return Object.fromEntries(
          Object.entries(listed).map(([id, model]) => [id, { ...model, ...(provider.models?.[id] ?? {}) }]),
        );
      },
    },
  };
}

/** 下一个 UTC 00:00 的 ISO 时间。 */
function nextUtcMidnight(now = new Date()) {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return new Date(next).toISOString();
}

// Magpie 把模块导出的每个函数都当作插件调用，所以只导出这一个默认对象。
export default {
  id: 'kado',
  async server(input) {
    return createPlugin({ log: (message) => console.warn(message), magpie: input?.magpie });
  },
};

export const _internal = {
  createPlugin,
  accountSeed,
  keyOf,
  baseUrlOf,
  nextUtcMidnight,
  buildModel,
  modelsFor,
  parseCatalog,
  normalizeBaseUrl,
  injectSafetyIdentifier,
  clampIdentifier,
  deriveIdentifier,
  createRotatedIdentifier,
  isAbortLike,
  THINKING_LEVEL_MAP,
  DEFAULT_BASE_URL,
  WEBSITE_URL,
  SIGN_UP_URL,
  GET_KEY_ACTION,
};
