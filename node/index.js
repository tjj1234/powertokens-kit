'use strict';

/**
 * powertokens-kit core (Node.js, zero dependency)
 *
 * 这个包只做「规则」，不发任何网络请求。所有事实都来自同一份
 * pt-gateway/catalog.json —— Python 工具链读的也是这一份。
 *
 *   loadCatalog(options)                     固定版本 + 格式校验，失败抛错
 *   selectCandidates(purpose, keyModels, opts)  AUTO 选模 / PINNED 指定模型可用性判定
 *   classifyError(status, body)              错误归类（errors 字典）
 *   retryDecision(input)                     重试 / 换模型 / 停止（retry_policy，支持 pinned）
 *   reasoningParams(model, effort)           思考模式传参（models_api_contract）
 *
 * 0.8.2 起：selectCandidates 支持 options.pinnedModel（只判定、不自动换），
 * 用途不在 auto_policy 时按 routing.recommended 兜底；retryDecision 支持
 * input.pinned，按「用户指定模型」规则处理（同模型重试、不自动换）。
 * 0.8.2 起 npm pack 自包含：包内 catalog.snapshot.json 是 pt-gateway/catalog.json
 * 的只读快照；开发态仍读仓库同一份，放进 vendor 后自动回退包内快照。
 * 0.8.4 起 retryDecision 分支顺序固定为：发送前拦截 → 受理未知 → 2xx 已受理
 * （不重放）→ 上下文超长 → 其余（D2）；2xx 一律不返回 compact/retry/switch。
 *
 * 参考：docs/PT_项目资料总集_20261112.md §7（Agent 侧约定）、
 *       "powertokens-kit catalog 补充需求.md" §0 P0 / §3 需求 3、4 / §7。
 */

const fs = require('node:fs');
const path = require('node:path');

const REPO_CATALOG_PATH = path.resolve(__dirname, '..', 'pt-gateway', 'catalog.json');
const PACKAGED_CATALOG_PATH = path.resolve(__dirname, 'catalog.snapshot.json');
/** 开发态读仓库同一份 catalog；放进 vendor 脱离仓库时回退到包内快照。 */
function _defaultCatalogPath() {
  try {
    fs.accessSync(REPO_CATALOG_PATH, fs.constants.R_OK);
    return REPO_CATALOG_PATH;
  } catch (_) {
    return PACKAGED_CATALOG_PATH;
  }
}
const DEFAULT_SCHEMA = 2;
const REQUIRED_TOP_LEVEL = [
  'schema', 'models', 'kinds', 'auto_policy', 'errors',
  'retry_policy', 'charging', 'capability_gaps', 'currency', 'models_api_contract',
];
const KNOWN_SOURCES = new Set([
  'official', 'documented', 'verified', 'official+verified',
  'verified(unmapped)', 'models_api', 'product',
]);

class CatalogValidationError extends Error {
  constructor(message, reasons) {
    super(message);
    this.name = 'CatalogValidationError';
    this.reasons = reasons || [];
  }
}

// 错误码 / 文案 → category 的判别线索。这些是实现层的匹配关键词，
// 权威分类仍以 catalog.errors 的 http_status + agent_action 为准。
const CODE_HINTS = {
  rate_limited: ['model_rate_limited', 'rate_limit', 'rate limited'],
  auth_invalid: ['token_invalid', 'token_expired', 'token_disabled', 'invalid_api_key'],
  insufficient_balance: ['pre_consume_token_quota_failed', 'quota_not_enough', 'insufficient_quota', 'quota is not enough'],
  timeout: ['do_request_failed', 'fail_to_fetch_task', 'timeout'],
  model_unavailable: ['pricing rule not found', 'model_not_found', 'model_unavailable', 'no_permission', 'permission'],
  param_unsupported: ['unsupported_parameter', 'param_unsupported', 'invalid_parameter'],
  content_filtered: ['content_filter', 'content_policy', 'sensitive'],
  context_too_long: ['context_length_exceeded', 'context_too_long', 'too_long'],
};

let _cached = null;
let _cachedPath = null;

function _parseBody(body) {
  if (body == null) return {};
  if (typeof body === 'string') {
    try { return JSON.parse(body); } catch (_) { return { message: body }; }
  }
  if (typeof body === 'object') return body;
  return { message: String(body) };
}

function _extract(body) {
  const o = _parseBody(body);
  const err = (o && typeof o.error === 'object' && o.error) || {};
  const code = err.code || o.code || o.error_code || null;
  const message = err.message || o.message || (typeof o.error === 'string' ? o.error : null) || '';
  return { code: code ? String(code) : null, message: message ? String(message) : '' };
}

/**
 * 加载并校验 catalog。默认要求 schema === 2；校验失败一律抛错，
 * 调用方应「继续用上一个版本」（需求 §7 约定），不要降级使用坏数据。
 */
function loadCatalog(options = {}) {
  const p = options.path ? path.resolve(options.path) : _defaultCatalogPath();
  const expectedSchema = options.expectedSchema === undefined ? DEFAULT_SCHEMA : options.expectedSchema;
  const reasons = [];
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    throw new CatalogValidationError(`cannot read catalog: ${p}`, [e.message]);
  }
  let cat;
  try {
    cat = JSON.parse(raw);
  } catch (e) {
    throw new CatalogValidationError(`catalog is not valid JSON: ${p}`, [e.message]);
  }
  if (!cat || typeof cat !== 'object' || Array.isArray(cat)) reasons.push('root must be an object');
  else {
    for (const k of REQUIRED_TOP_LEVEL) if (!(k in cat)) reasons.push(`missing top-level section: ${k}`);
    if (expectedSchema !== null && cat.schema !== expectedSchema) {
      reasons.push(`schema mismatch: expected ${expectedSchema}, got ${String(cat.schema)}`);
    }
    if (!cat.models || typeof cat.models !== 'object' || Object.keys(cat.models).length === 0) {
      reasons.push('models must be a non-empty object');
    }
    if (!cat.kinds || Object.keys(cat.kinds).length !== 5) reasons.push('kinds must have exactly 5 entries');
    if (!cat.auto_policy || !cat.auto_policy.purposes || typeof cat.auto_policy.purposes !== 'object') {
      reasons.push('auto_policy.purposes missing');
    }
    if (!cat.errors || Object.keys(cat.errors).length === 0) reasons.push('errors dictionary missing');
    for (const use of Object.keys((cat.auto_policy && cat.auto_policy.purposes) || {})) {
      const list = cat.auto_policy.purposes[use];
      if (!Array.isArray(list) || list.length < 2) reasons.push(`purposes.${use} needs >= 2 candidates`);
      else for (const id of list) if (!cat.models[id]) reasons.push(`purposes.${use} references unknown model ${id}`);
    }
  }
  if (reasons.length) throw new CatalogValidationError('catalog validation failed', reasons);
  _cached = cat;
  _cachedPath = p;
  return cat;
}

function _catalog(options) {
  if (options && options.catalog) return options.catalog;
  if (_cached) return _cached;
  return loadCatalog(options || {});
}

function catalogVersion(catalog) {
  const c = catalog || (_cached || loadCatalog());
  // C2：把 kit 包版本与 catalog updated 一起透出，三处（package.json / CHANGELOG /
  // catalogVersion）可对账。require 自身包内 package.json，零依赖、不发请求。
  let kitVersion = null;
  try {
    kitVersion = require('./package.json').version || null;
  } catch (_) { kitVersion = null; }
  return {
    schema: c.schema,
    updated: c.updated,
    kit_version: kitVersion,
    path: _cachedPath || _defaultCatalogPath(),
  };
}

/** 需求 §7：来源可信 / null 一律按未知处理。 */
function isKnownSource(value) { return KNOWN_SOURCES.has(value); }
function isKnownValue(value, source) {
  if (value === null || value === undefined) return false;
  if (source === 'inferred' || source === 'configured') return false;
  return isKnownSource(source);
}

/**
 * 单条候选的跳过理由。AUTO 与 PINNED 共用同一套判定，避免两种模式口径漂移。
 * 顺序固定：delisted → tool_calling.verified===false → 搜索实测不可用 → 不在 Key 视图。
 * 注意：null（未实测）一律不跳过；"not_in_key_view" 不等于 delisted。
 */
function _skipReason(id, e, ctx) {
  const { keySet, searchLike, registry } = ctx;
  const reg = registry && registry[id];
  if (e.delisted === true || (reg && reg.delisted === true)) return 'delisted';
  if (e.tool_calling && e.tool_calling.verified === false) return 'tool_calling_not_verified';
  if (searchLike && e.web_search_detail) {
    const w = e.web_search_detail;
    if (w.works === false || w.returns_sources === false) return 'web_search_unusable';
  }
  if (keySet && !keySet.has(id)) return 'not_in_key_view';
  return null;
}

/**
 * 请求是否带图片：options.hasImage===true 或 inputModalities 含 'image'。
 */
function _needsVision(options) {
  return options.hasImage === true ||
    (Array.isArray(options.inputModalities) && options.inputModalities.includes('image'));
}

/** 模型是否声明看图能力：兼容 capabilities.vision 与 capabilities.multimodal.vision 两种写法。 */
function _modelCanSeeImages(e) {
  const caps = (e && e.capabilities) || {};
  return caps.vision === true || Boolean(caps.multimodal && caps.multimodal.vision === true);
}

// ---------------------------------------------------------------- 0.8.8 媒体能力筛选
// 需求 M2：按参数筛选候选。规则（用方复核 §1）：列表里没有就是不支持，绝不乐观放行；
// 能力字段缺失报 capability_unknown 并排除，同时附实际可用值。只读 capabilities.media，
// 顶层同名键（0.8.5 历史值）不参与判断——capabilities.media 是唯一权威。
const REQ_FIELD_MAP = {
  duration_s:   { get: (m) => (m.durations || {}).value, rule: (m) => m.duration_rule },
  resolution:   { get: (m) => (m.resolutions || {}).value },
  // 0.8.12 P2-7：sizes 新语义只放精确像素（无官方枚举则 null）；分辨率档位迁入 size_tiers。
  // 平滑过渡：sizes.value 非数组时回落到 size_tiers.value，避免带 size 需求的调用因语义迁移失效；
  // 不传 requirements 时本函数不触发，旧签名默认行为逐字节不变。
  size:         { get: (m) => {
    const s = m.sizes || {};
    if (Array.isArray(s.value)) return s.value;
    const t = m.size_tiers || {};
    return Array.isArray(t.value) ? t.value : s.value;
  } },
  // 0.8.9 P2-5：adaptive 从 aspect_ratios.value 单列为 adaptive_supported 标记。
  // 取值时若该标记为真，把 'adaptive' 还原进可匹配列表——使升级前后对 adaptive 需求语义一致，
  // 且不改变 old 签名（不传 requirements 时本函数不触发）。
  aspect_ratio: { get: (m) => {
    const ar = m.aspect_ratios || {};
    const vals = Array.isArray(ar.value) ? ar.value.slice() : ar.value;
    if (ar.adaptive_supported === true && Array.isArray(vals)) vals.push('adaptive');
    return vals;
  } },
  mode:         { get: (m) => (m.modes || {}).value },
};

function _normMediaVal(v) {
  return String(v).trim().toLowerCase();
}

/** 把一个需求值对到模型能力上。返回 null=匹配，或 {field,value,available,reason}。 */
function _matchOneRequirement(media, field, value) {
  const spec = REQ_FIELD_MAP[field];
  if (!spec) return { field, value, available: null, reason: 'capability_unknown' }; // 未知维度一律排除
  let available = spec.get ? spec.get(media) : null;
  // duration_s 特殊：有 duration_rule(min/max) 时用区间判断，无枚举时按区间
  if (field === 'duration_s' && !available && spec.rule) {
    const rule = spec.rule(media);
    if (rule && (rule.min_duration_s !== undefined || rule.max_duration_s !== undefined)) {
      const n = Number(value);
      const min = rule.min_duration_s === -1 ? 0 : rule.min_duration_s;
      const max = rule.max_duration_s;
      const inRange = Number.isFinite(n) &&
        (min === undefined || n >= min) && (max === undefined || n <= max);
      return inRange ? null
        : { field, value, available: { min_duration_s: rule.min_duration_s, max_duration_s: rule.max_duration_s }, reason: 'unsupported' };
    }
  }
  if (!Array.isArray(available)) {
    return { field, value, available: null, reason: 'capability_unknown' };
  }
  const hit = available.some((x) => _normMediaVal(x) === _normMediaVal(value));
  return hit ? null : { field, value, available, reason: 'unsupported' };
}

/** 模型的媒体能力是否满足全部 requirements。返回 {ok, unmatched:[...]}。 */
function _matchMediaRequirements(entry, requirements) {
  const media = (entry && entry.capabilities && entry.capabilities.media) || null;
  const unmatched = [];
  for (const [field, value] of Object.entries(requirements || {})) {
    if (value === null || value === undefined) continue;
    if (!media) {
      unmatched.push({ field, value, available: null, reason: 'capability_unknown' });
      continue;
    }
    const miss = _matchOneRequirement(media, field, value);
    if (miss) unmatched.push(miss);
  }
  return { ok: unmatched.length === 0, unmatched };
}

/**
 * 选模。两种互斥模式：
 *
 * AUTO（默认）：按 auto_policy.purposes[purpose] 顺序返回候选，应用 4 条跳过规则；
 *   用途不在 auto_policy 时，按模型 routing.recommended 标签兜底（0.8.2）。
 *   @returns {Array} 默认 [{id, position, channel, kind}]；
 *            detail:true → {purpose, candidates, skipped, matched_by}
 *
 * PINNED（options.pinnedModel 指定）：只判定这一个模型是否可用，**不自动换模型**。
 *   返回 {pinned, available, reasons:[{code,message}], candidate, checks}。
 *
 * @param {string} purpose  用途键，例如 general / agent / search / long_report / vision
 * @param {Iterable<string>|null} keyModels  该 Key 的 /v1/models 可见 ID；null/undefined = 不做 Key 过滤
 * @param {object} options  { catalog, detail, registry, purposeKind, pinnedModel, hasImage, inputModalities }
 */
function selectCandidates(purpose, keyModels, options = {}) {
  const cat = _catalog(options);
  const purposes = (cat.auto_policy && cat.auto_policy.purposes) || {};
  let keySet = null;
  if (keyModels !== null && keyModels !== undefined) {
    keySet = keyModels instanceof Set ? keyModels : new Set(keyModels);
  }
  const ctx = {
    keySet,
    searchLike: purpose === 'search' || options.purposeKind === 'search',
    registry: options.registry || null,
    needVision: _needsVision(options),
  };

  // ---- PINNED：用户指定模型，只返回可用性判定，绝不自动换 ----
  if (Object.prototype.hasOwnProperty.call(options, 'pinnedModel') &&
      options.pinnedModel !== null && options.pinnedModel !== undefined) {
    const id = String(options.pinnedModel);
    const e = cat.models[id];
    const reasons = [];
    const checks = { in_catalog: Boolean(e), vision: null, key_view: null, tool_calling: null };
    if (!e) {
      reasons.push({ code: 'not_in_catalog', message: `模型 ${id} 不在 catalog 中` });
    } else {
      const skip = _skipReason(id, e, ctx);
      checks.tool_calling = !(e.tool_calling && e.tool_calling.verified === false);
      checks.key_view = !keySet || keySet.has(id);
      if (skip) reasons.push({ code: skip, message: _pinnedReasonMessage(skip, id) });
      if (ctx.needVision) {
        const vision = _modelCanSeeImages(e);
        checks.vision = vision;
        if (!vision) reasons.push({
          code: 'vision_unsupported',
          message: `请求带图片，但模型 ${id} 未声明看图能力；按 pinned 规则由用户决定，不自动换模型`,
        });
      }
    }
    const available = reasons.length === 0;
    return {
      pinned: id,
      available,
      reasons,
      checks,
      candidate: available ? {
        id, position: 0,
        kind: e.kind || null,
        channel: (e.capabilities && e.capabilities.channel) || null,
      } : null,
      note: available
        ? '用户指定模型可用；pinned 模式下不自动换模型。'
        : '用户指定模型不可用；pinned 模式下不自动换模型，交给用户选择。',
    };
  }

  // ---- AUTO：用途候选列表 ----
  let list = Array.isArray(purposes[purpose]) ? purposes[purpose] : null;
  let matchedBy = 'auto_policy.purposes';
  if (!list) {
    // 0.8.2 兜底：auto_policy 未覆盖的用途，按模型 routing.recommended 标签匹配。
    // 标签是无序的：按 catalog 中的稳定顺序返回，不宣称任何优先级。
    const viaRouting = Object.keys(cat.models).filter((mid) => {
      const r = cat.models[mid] && cat.models[mid].routing && cat.models[mid].routing.recommended;
      return Array.isArray(r) && r.includes(purpose);
    });
    if (viaRouting.length) {
      list = viaRouting;
      matchedBy = 'routing.recommended';
    }
  }
  const skipped = [];
  const candidates = [];
  // 0.8.8 M2：可选媒体能力筛选。只在显式传 requirements 时启用；不传时以下逻辑全不触发。
  const hasReq = Boolean(options.requirements && typeof options.requirements === 'object'
    && Object.keys(options.requirements).length);
  const excluded = [];
  // A4：搜索用途只有 works===true 且 returns_sources===true 才是可投入使用候选；
  // 值为 null（未实测）的进 pending_verification，绝不进 candidates。
  const pendingVerification = [];
  if (!list) {
    const empty = {
      purpose, candidates, skipped, pending_verification: pendingVerification,
      reason: 'unknown_purpose', matched_by: null,
    };
    return options.detail ? empty : candidates;
  }
  list.forEach((id, position) => {
    const e = cat.models[id];
    if (!e) { skipped.push({ id, reason: 'not_in_catalog' }); return; }
    const skip = _skipReason(id, e, ctx);
    if (skip) { skipped.push({ id, reason: skip }); return; }
    if (ctx.searchLike) {
      const w = e.web_search_detail;
      const works = w ? w.works : undefined;
      const sources = w ? w.returns_sources : undefined;
      if (works === true && sources === true) {
        candidates.push({
          id, position,
          kind: e.kind || null,
          channel: (e.capabilities && e.capabilities.channel) || null,
        });
      } else {
        // null / 缺字段：未实测，不投入使用也不判死，等真机验证。
        pendingVerification.push({
          id, position,
          works: works === undefined ? null : works,
          returns_sources: sources === undefined ? null : sources,
          reason: 'pending_verification',
        });
      }
      return;
    }
    // 0.8.8 M2：媒体能力筛选。列表里没有就是不支持；能力未知一律排除并附可用值。
    if (hasReq) {
      const match = _matchMediaRequirements(e, options.requirements);
      if (!match.ok) {
        excluded.push({
          id, position, reason: 'requirements_unmatched',
          unmatched: match.unmatched,
        });
        return;
      }
    }
    candidates.push({
      id, position,
      kind: e.kind || null,
      channel: (e.capabilities && e.capabilities.channel) || null,
      ...(hasReq ? { match_basis: 'capabilities.media' } : {}),
    });
  });
  if (options.detail) {
    return {
      purpose, candidates, skipped, pending_verification: pendingVerification, matched_by: matchedBy,
      ...(hasReq ? { requirements: options.requirements, excluded } : {}),
    };
  }
  return candidates;
}

// ============================================================================
// C01：按需求推荐（0.9.0，新增可选，严格守 R1/R3/R4）
// ----------------------------------------------------------------------------
// R1/R3：这是**独立新函数**，不传不生效；selectCandidates 的签名、默认路径、
//        输出一个字节都不改（差分 OLD==NEW 强行守）。
// R2：不调整任何用途的默认候选顺序；三档排序只发生在本函数的返回值里。
// R4："效果"无法用官方质量分（catalog 无任何 documented/verified 的 score/rank
//     字段）——故用**能力覆盖度**（有 documented 来源的能力项数量）作为可审计
//     代理，绝不编造质量分；"成本"只用 documented/verified 价格，无来源不打分。
//     所有依据随结果返回（basis / signals），供调用方审核，北极星默认不调用。
// ============================================================================

// 自然语言 → 用途 / 策略（纯规则、不联网、不调 LLM）。
// 复核 0.9.3 #1：不再用「整个关键词组前后对调」来修误判——0.9.1 把 vision 前置、
// 0.9.2 把 creation 前置，只是把误判从创作侧翻到理解侧（修 A 坏 B）。改为三层：
//   1) 显式理解动作（看图/分析/识别/读字）→ vision；被讨论的名词（海报/图片/画面）不能劫持；
//   2) 显式创作动作（生成/画一张/做视频）→ 按交付物定类型；
//   3) 无任何显式动作时，中性交付物名词才作为弱信号。
// 关键：名词本身中性；「画」单字从创作表移除（否则「画面」误命中）；补英文常用说法。
const C01_UNDERSTAND_HINTS = [
  '看图', '看看图', '图里写', '图片中写', '图片写了', '写了什么', '写什么', '识别图片',
  '图片识别', '图片理解', '视觉理解', '读懂图片', '读图', '分析图', '分析图片', '分析这张图',
  '描述图', '描述图片', '描述这张图', '文字识别', '识字', 'ocr',
  'read text in image', 'what is in the image', 'describe the image',
  'analyze the image', 'understand the image',
];
const C01_CREATION_HINTS = [
  ['image2video', ['图生视频', '首帧', '参考图生成视频', 'image to video', 'i2v', 'img2video']],
  ['text2video', ['生成视频', '生成一段视频', '做视频', '来做视频', 'generate a video',
                  'generate video', 'make a video', 'create a video']],
  ['image2image', ['图生图', '改图', '编辑图片', 'image to image', 'i2i']],
  ['text2image', ['生成图', '生成图片', '生成一张', '画一张', '画个', '画一幅',
                  'generate an image', 'generate image', 'generate a picture',
                  'draw a picture', 'paint a picture']],
];
// 中性交付物名词：只在上面两层都没命中时作为弱信号（「视觉冲击力强的海报」落这里）。
const C01_DELIVERABLE_HINTS = [
  ['text2video', ['视频', '短片', '影片', '动画', 'video', 'clip', 'cinematic']],
  ['text2image', ['海报', '封面', '绘画', 'picture', 'poster', 'portrait photo', 'image', 'photo']],
];
const C01_PURPOSE_HINTS = [
  ['long_report', ['长文', '报告', '论文', 'long report', 'report']],
  ['search', ['搜索', '联网', '查资料', '最新', 'search', 'web']],
  ['agent', ['代理', '工具调用', 'agent', 'tool']],
  ['general', ['通用', '一般', 'general']],
];

// 复核 0.9.4 #3：「隔离 → 识别 → 决策」三段式，彻底替代整组关键词前后对调。
// 三次横跳（0.9.1 理解前置 / 0.9.2 创作前置 / 0.9.3 显式动作前置）都在调优先级，
// 修 A 坏 B。根因：理解词出现在「引号标题」「被否定的动作」里时并不代表用户要看图。
// 现在先把这两类非命令语境隔离，再在「有效文本」上识别动作与交付物。
// 否定词：紧跟其后的理解动作是「不要做的事」，不算理解意图。
const C01_NEGATION_HINTS = [
  '不要', '不用', '不', '别', '无需', '不需', '非', 'no ', 'not ', "don't ", 'do not ',
];
// 引号/书名号内的内容视为「标题或被讨论对象」，不参与理解动作识别。
const C01_QUOTE_MARKS = [
  ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['《', '》'], ['"', '"'],
];
// 多阶段连接词：「先分析…再生成」= 真实的两阶段需求，不应被静默归成单一看图类。
const C01_STAGE_SEQUENCE_HINTS = ['先', '再', '然后', '接着', '之后', 'then', 'after', 'first'];

/** 把引号内的字符替换为空格（保留长度），使引号标题里的理解词不参与匹配。 */
function _c01MaskQuoted(low) {
  const chars = Array.from(low);
  for (const [open, close] of C01_QUOTE_MARKS) {
    let inside = false;
    for (let i = 0; i < chars.length; i++) {
      if (!inside && chars[i] === open) { inside = true; chars[i] = ' '; continue; }
      if (inside) {
        if (chars[i] === close) inside = false;
        chars[i] = ' ';
      }
    }
  }
  return chars.join('');
}

/** 判断理解词出现位置是否被紧邻的否定词修饰（如「不要识别图片」）。 */
function _c01IsNegated(text, idx) {
  const window = text.slice(Math.max(0, idx - 10), idx);
  return C01_NEGATION_HINTS.some((neg) => window.endsWith(neg));
}

/**
 * 在「有效文本」上收集理解动作命中，返回 {hits:[...], negated:[...]}。
 * 每个理解词逐处检查是否被否定；引号内容已在调用前被遮蔽。
 */
function _c01UnderstandSignals(masked) {
  const hits = [];
  const negated = [];
  for (const h of C01_UNDERSTAND_HINTS) {
    let from = 0;
    while (from <= masked.length - h.length) {
      const idx = masked.indexOf(h, from);
      if (idx < 0) break;
      if (_c01IsNegated(masked, idx)) negated.push(h);
      else hits.push(h);
      from = idx + h.length;
    }
  }
  return { hits, negated };
}

/**
 * 0.9.4 三段式判定。返回 { purpose, multi_stage, stage_sequence }：
 * - purpose 仍是单一主用途（兼容旧调用方）：有创作交付物时以创作为准，纯看图才是 vision。
 * - multi_stage=true 表示「先理解后创作」的两阶段需求，stage_sequence 列出顺序词供审计。
 */
function _c01DetectPurpose(low) {
  const masked = _c01MaskQuoted(low);
  const understand = _c01UnderstandSignals(masked);
  const seq = C01_STAGE_SEQUENCE_HINTS.filter((h) => masked.includes(h));
  const hasSequence = seq.length > 0;

  // 创作动作：按交付物定类型。
  let creation = null;
  for (const [p, hints] of C01_CREATION_HINTS) {
    if (hints.some((h) => masked.includes(h))) { creation = p; break; }
  }

  // 有效理解动作（引号已隔离、否定已剔除）。
  const hasUnderstand = understand.hits.length > 0;

  // 决策：
  // 1) 多阶段（先理解 + 后创作）：主用途取最终创作交付物，并标记 multi_stage。
  // 2) 纯理解（无创作）：vision。
  // 3) 纯创作：创作类型。
  // 4) 无显式动作：中性名词 > 其它用途。
  if (hasUnderstand && creation && hasSequence) {
    return { purpose: creation, multi_stage: true, stage_sequence: seq };
  }
  if (hasUnderstand) return { purpose: 'vision', multi_stage: false, stage_sequence: seq };
  if (creation) return { purpose: creation, multi_stage: false, stage_sequence: seq };
  for (const [p, hints] of C01_DELIVERABLE_HINTS) {
    if (hints.some((h) => masked.includes(h))) return { purpose: p, multi_stage: false, stage_sequence: seq };
  }
  for (const [p, hints] of C01_PURPOSE_HINTS) {
    if (hints.some((h) => masked.includes(h))) return { purpose: p, multi_stage: false, stage_sequence: seq };
  }
  return { purpose: null, multi_stage: false, stage_sequence: seq };
}
const C01_STRATEGY_HINTS = [
  ['cost', ['便宜', '省钱', '低成本', '成本优先', '划算', '性价比', 'cheap', 'cost', 'budget', 'affordable', 'inexpensive']],
  ['quality', ['真实', '好看', '效果', '高质量', '画质', '精细', '质量优先', '效果优先', 'quality', 'best', 'realistic', 'hd', 'premium']],
  ['balanced', ['均衡', '平衡', '适中', 'balanced', 'middle', 'both']],
];

function parseRecommendIntent(intent, opts = {}) {
  const raw = typeof intent === 'string' ? intent : '';
  const low = raw.toLowerCase();
  let purpose = opts.purpose || null;
  let strategy = opts.strategy || null;
  let from = 'option';
  let multiStage = false;
  let stageSequence = [];
  if (!purpose) {
    // 复核 0.9.4 #3：三段式判定（隔离非命令语境 → 识别动作 → 决策），
    // 返回 {purpose, multi_stage, stage_sequence}；purpose 仍是单一主用途，向后兼容。
    const det = _c01DetectPurpose(low);
    purpose = det.purpose;
    multiStage = Boolean(det.multi_stage);
    stageSequence = det.stage_sequence || [];
    if (purpose) from = 'intent';
  }
  let strategyFrom = 'option';
  const detected = [];
  if (!strategy) {
    for (const [s, hints] of C01_STRATEGY_HINTS) {
      if (hints.some((h) => low.includes(h))) { detected.push(s); }
    }
    if (detected.length === 1) { strategy = detected[0]; strategyFrom = 'intent'; }
    else if (detected.length > 1) {
      // 混合信号（如「真实好看又便宜」同时命中 quality+cost）→ 交由 balanced 三档对比，
      // 不替用户拍板；detected 保留全部命中项供审计。
      strategy = 'balanced'; strategyFrom = 'intent_mixed';
    }
  }
  return {
    raw,
    purpose: purpose || 'general',
    strategy: strategy || 'balanced',
    purpose_from: from,
    strategy_from: strategyFrom,
    detected_strategies: detected,
    // 0.9.4：多阶段需求（先理解后创作）显式标记，不静默归成单一看图类。
    multi_stage: multiStage,
    stage_sequence: stageSequence,
  };
}

// 能力覆盖度：统计 entry 下**有 documented/verified 来源**的能力维度数量。
// 只数"存在且有值"的维度，null/缺字段不计数（R4）；不含任何主观质量分。
function _capabilityBreadth(entry) {
  const media = (entry && entry.capabilities && entry.capabilities.media) || {};
  const caps = (entry && entry.capabilities) || {};
  const dims = [];
  const has = (v) => v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0);
  // 媒体侧：每个枚举/标志维度带 documented 来源才算数
  for (const key of ['durations', 'resolutions', 'aspect_ratios', 'size_tiers', 'frame_control', 'reference_image']) {
    const node = media[key];
    if (node && has(node.value ?? node.min ?? node.formats) &&
        (node._source === 'documented' || node._source === 'verified')) dims.push('media.' + key);
  }
  // chat 侧：capabilities 有官方来源且为 true 的布尔能力
  for (const key of ['web_search', 'tools', 'streaming', 'thinking']) {
    if (caps[key] === true && (caps._source === 'official' || caps._source === 'official+verified')) dims.push('capabilities.' + key);
  }
  return dims;
}

// 成本信号：只取 documented/verified 的价格；无来源返回 null（不猜、不打分）。
// 复核 2026-11-24：图片模型 usd_5s_720p 为 null，但 price_rows 有 documented 的 per_image
// 价（如 image-01 每张 $0.004、seedream 每张 $0.034）。成本排序必须读它，否则会保持
// catalog 原顺序、把贵的排前面。优先级：usd_5s_720p > price_rows 可比价。
function _priceSignal(entry) {
  const media = (entry && entry.capabilities && entry.capabilities.media) || {};
  const price = media.price || {};
  const src = price._source;
  const val = price.usd_5s_720p;
  if (typeof val === 'number' && val > 0 && (src === 'documented' || src === 'verified')) {
    return { usd: val, source: src, basis: 'usd_5s_720p' };
  }
  const rowsNode = price.price_rows;
  const rows = rowsNode && Array.isArray(rowsNode.value) ? rowsNode.value : [];
  const rowSrc = (rowsNode && rowsNode._source) || src;
  if (!(rowSrc === 'documented' || rowSrc === 'verified') || rows.length === 0) return null;
  const perImage = rows.filter((r) => r && r.billing_unit === 'per_image' &&
    typeof r.sale_input_price === 'number' && r.sale_input_price > 0);
  if (perImage.length) {
    // 多档位按最低标价比较（可比口径：每张），明确标注 basis 供审计，不是实扣。
    const best = perImage.reduce((a, b) => (a.sale_input_price <= b.sale_input_price ? a : b));
    return { usd: best.sale_input_price, source: rowSrc, basis: 'price_rows.per_image' };
  }
  const perSecond = rows.filter((r) => r && r.billing_unit === 'per_second' &&
    typeof r.sale_input_price === 'number' && r.sale_input_price > 0 &&
    (!r.resolution || String(r.resolution).toLowerCase() === '720p'));
  if (perSecond.length) {
    const best = perSecond.reduce((a, b) => (a.sale_input_price <= b.sale_input_price ? a : b));
    return { usd: best.sale_input_price * 5, source: rowSrc, basis: 'price_rows.per_second_x5' };
  }
  return null;
}

/**
 * C01 按需求推荐：理解自然语言意图，给出"效果优先 / 均衡 / 成本优先"三档。
 *
 * @param {string} intent  自然语言，如 "真实好看又便宜的产品视频"
 * @param {Iterable<string>|null} keyModels  Key 可见 ID；null 不过滤
 * @param {object} opts  { catalog, purpose, strategy, requirements, ...selectCandidates 选项 }
 * @returns {{intent, tiers, recommended, note}}
 *   tiers = {
 *     quality:  {models:[{id,position,kind,channel,signals}], basis},
 *     balanced: {...},
 *     cost:     {...}
 *   }
 *   recommended = 当前 strategy 对应档（默认 balanced）
 *
 * 注意：本函数内部调用 selectCandidates(detail:true) 拿候选，因此完整继承
 * 跳过规则 / A4 搜索可用性 / requirements 筛选；不修改也不绕过它们。
 */
function recommendModels(intent, keyModels, opts = {}) {
  const cat = _catalog(opts);
  const parsed = parseRecommendIntent(intent, opts);
  // 只把 selectCandidates 认识的值透传，避免把 C01 私有键带进去
  const selOpts = { ...opts, detail: true };
  delete selOpts.strategy; delete selOpts.intent; delete selOpts.purpose; // purpose 由 parsed 决定
  const base = selectCandidates(parsed.purpose, keyModels, selOpts);
  // 复核 0.9.3 #5：pinned 模式下 selectCandidates 返回单个 candidate（非数组），
  // 此前推荐封装只读 base.candidates → 用户已指定可用模型却得到三档全空。
  // 这里把 pinned 的单个 candidate 作为唯一候选进入三档，并保留可用性原因供审计。
  const pinnedMeta = (base && base.pinned !== undefined && base.pinned !== null) ? {
    pinned: base.pinned,
    available: Boolean(base.available),
    reasons: Array.isArray(base.reasons) ? base.reasons : [],
    checks: base.checks || {},
    note: base.note || null,
  } : null;
  // 复核 0.9.4 #2：pinned 下 selectCandidates 只判「账号/目录可用性」，不判 requirements。
  // 在推荐封装（C01 新增区）里单独补做需求校验，复用只读红线函数 _matchMediaRequirements，
  // 不修改冻结的 selectCandidates。available=账号可用；requirements_ok=本次需求满足，两者分开。
  // 需求不满足时仍保留指定模型（pinned 语义：不自动换），但给出具体原因交给用户决定。
  let pinnedReqCheck = null;
  if (pinnedMeta) {
    const req = (opts && opts.requirements && typeof opts.requirements === 'object'
      && Object.keys(opts.requirements).length) ? opts.requirements : null;
    if (req) {
      const match = _matchMediaRequirements(cat.models[pinnedMeta.pinned], req);
      pinnedReqCheck = {
        requirements: req,
        ok: Boolean(match.ok),
        unmatched: match.unmatched || [],
      };
    }
  }
  const candidates = Array.isArray(base.candidates)
    ? base.candidates
    : (pinnedMeta && pinnedMeta.available && base.candidate
        ? [{ ...base.candidate, position: 0 }] : []);

  const scored = candidates.map((c) => {
    const e = (cat.models || {})[c.id] || {};
    const breadth = _capabilityBreadth(e);
    const price = _priceSignal(e);
    return {
      id: c.id,
      position: c.position,
      kind: c.kind ?? e.kind ?? null,
      channel: c.channel ?? null,
      signals: {
        capability_breadth: breadth,                 // documented/verified 能力项
        capability_count: breadth.length,
        price: price,                                // {usd, source} 或 null
      },
    };
  });

  // 成本档：有合规价格的按价格升序；无价格的排末尾（不猜、不参与打分），同级保持原顺序。
  const costRank = scored.map((s, i) => ({ ...s, _i: i }));
  const withPrice = costRank.filter((s) => s.signals.price).sort(
    (a, b) => (a.signals.price.usd - b.signals.price.usd) || (a._i - b._i));
  const noPrice = costRank.filter((s) => !s.signals.price);
  const costOrder = [...withPrice, ...noPrice];

  // 效果档：能力覆盖度降序；同分保持原候选顺序。无官方能力项者排末尾。
  const qualityOrder = scored.map((s, i) => ({ ...s, _i: i })).sort(
    (a, b) => (b.signals.capability_count - a.signals.capability_count) || (a._i - b._i));

  const strip = (arr) => arr.map(({ _i, ...rest }) => rest);
  const posIndex = new Map(scored.map((s) => [s.id, s.position]));

  const tier = (order, basis) => ({
    models: strip(order).map((s, rank) => ({
      id: s.id, rank: rank + 1, catalog_position: posIndex.get(s.id),
      kind: s.kind, channel: s.channel, signals: s.signals,
    })),
    basis,
  });

  const tiers = {
    quality: tier(qualityOrder,
      '效果优先：按能力覆盖度（仅 documented/verified 能力项数量）降序；catalog 无官方质量分，不编造。'),
    balanced: tier(scored.map((s, i) => ({ ...s, _i: i })),
      '均衡：保持 catalog 候选顺序（auto_policy/requirements 排序），不做主观重排。'),
    cost: tier(costOrder,
      '成本优先：按 documented/verified 价格升序；无合规价格者排末尾、不参与打分。'),
  };

  const result = {
    intent: parsed,
    purpose: parsed.purpose,
    strategy: parsed.strategy,
    tiers,
    recommended: tiers[parsed.strategy] ? tiers[parsed.strategy] : tiers.balanced,
    note: '三档均为新增可选输出；不改变 selectCandidates 默认行为。预估/能力仅供辅助，以实扣与官方能力为准（U10/R4）。',
  };
  // 复核 0.9.3 #5：pinned 场景回传指定模型与其可用性，不再伪装成"没有候选"。
  if (pinnedMeta) {
    result.pinned = pinnedMeta;
    if (!pinnedMeta.available) {
      result.note = '用户指定的模型不可用；pinned 模式不自动换模型，交给用户选择（见 pinned.reasons）。';
    } else {
      result.note = '用户已指定模型且可用；pinned 模式不比较其它模型，三档均只含该模型。';
    }
    // 复核 0.9.4 #2：账号可用 ≠ 满足本次需求。单列 requirements_check，
    // 并在三档模型上标记 requirements_ok，明确告诉用户「可用但不满足附加条件」。
    if (pinnedReqCheck) {
      pinnedMeta.requirements_check = pinnedReqCheck;
      if (!pinnedReqCheck.ok) {
        const fields = pinnedReqCheck.unmatched.map((u) => u.field + '=' + JSON.stringify(u.value)).join(', ');
        result.note += ` 账号可用，但不满足本次附加要求（${fields}）；pinned 模式不自动换模型，请自行确认是否继续（见 pinned.requirements_check.unmatched）。`;
        for (const t of Object.values(result.tiers)) {
          for (const m of t.models) m.requirements_ok = false;
        }
      } else {
        for (const t of Object.values(result.tiers)) {
          for (const m of t.models) m.requirements_ok = true;
        }
      }
    }
  }
  return result;
}

function _pinnedReasonMessage(code, id) {
  switch (code) {
    case 'delisted': return `模型 ${id} 已确认下架`;
    case 'tool_calling_not_verified': return `模型 ${id} 的 tool_calling.verified===false（已实测不支持工具调用）`;
    case 'web_search_unusable': return `模型 ${id} 的搜索实测 works/returns_sources 为 false`;
    case 'not_in_key_view': return `模型 ${id} 不在这把 Key 的可见列表里（/v1/models 视图）`;
    default: return `模型 ${id} 不可用：${code}`;
  }
}

function _actionFlags(agentAction) {
  switch (agentAction) {
    case 'retry': return { retryable: true, switch_model: false };
    case 'switch_model': return { retryable: false, switch_model: true };
    // A3：上下文超长不能原样重试 —— 必须先压缩上下文 / 缩减输入再发。
    case 'compress_context': return { retryable: false, switch_model: false, compact: true };
    case 'stop': return { retryable: false, switch_model: false };
    default: return { retryable: false, switch_model: false };
  }
}

/**
 * 把 HTTP 状态码 + 响应体归到 catalog.errors 的 9 类之一。
 * 字典里没有的错误按需求 §7：不重试、换模型、上报补充。
 */
function classifyError(status, body, options = {}) {
  const cat = _catalog(options);
  const { code, message } = _extract(body);
  const hay = `${code || ''} ${message}`.toLowerCase();
  const dict = cat.errors || {};
  const byStatus = [];
  for (const [category, def] of Object.entries(dict)) {
    const statuses = def && def.http_status;
    if (Array.isArray(statuses) && statuses.includes(Number(status))) byStatus.push(category);
  }
  let category = null;
  let matchedBy = null;
  // 1) 先看 error.code / 文案线索（PT 口径：判定只看 code，不看 i18n 文案）
  for (const [candidate, hints] of Object.entries(CODE_HINTS)) {
    if (!dict[candidate]) continue;
    if (hints.some((h) => hay.includes(h.toLowerCase()))) { category = candidate; matchedBy = 'code_or_message'; break; }
  }
  // 2) 再看状态码；多义状态码（503）时用 code 线索优先，否则取唯一匹配
  if (!category) {
    if (byStatus.length === 1) { category = byStatus[0]; matchedBy = 'http_status'; }
    else if (byStatus.length > 1) { category = byStatus[0]; matchedBy = 'http_status_ambiguous'; }
  }
  if (!category) {
    return {
      category: 'unmapped', agent_action: 'switch', retryable: false, switch_model: true,
      matched_by: 'none', http_status: Number(status) || null, code, message,
      note: 'errors 字典未收录：按「不重试、换模型」处理，并记录交给产品补充（需求 §7）。',
    };
  }
  const def = dict[category];
  const flags = _actionFlags(def.agent_action);
  return {
    category,
    agent_action: def.agent_action,
    ...flags,
    matched_by: matchedBy,
    http_status: Number(status) || null,
    code, message,
    note: def.notes || '',
  };
}

const TRANSIENT_CATEGORIES = new Set(['rate_limited', 'upstream_error', 'timeout']);
const PINNED_STOP_CATEGORIES = new Set(['auth_invalid', 'insufficient_balance', 'content_filtered']);

/**
 * 按 retry_policy 给出重试决策。
 * input 可直接是 {status, body, attempt, finishReason, hasTaskId, retryAfter}，
 * 也可以传 classifyError() 的结果（此时仍建议带上 status / attempt）。
 *
 * 0.8.2 起支持 input.pinned===true（用户指定了模型）：
 *   - 429/5xx/超时：只重试同一模型，耗尽后停止，绝不返回「换模型」；
 *   - 不可用/无权限/参数不支持：返回 user_choice，交给用户选择，不自动换；
 *   - 带图片但模型不能看图：发送前返回 unsupported，交给用户决定；
 *   - tool_calling 实测为 null：照常使用，结果里 untested=['tool_calling']；
 *   - 401/402：停止（与 AUTO 一致）。
 *
 * 0.8.4 D2：分支优先级固定为 发送前拦截 → 受理未知 → 2xx 已受理（不重放）
 *   → 上下文超长 → 其余。2xx 一律 action='none'（含流中途报错、含 body 带
 *   context_length_exceeded），pinned 与否都一致，绝不 compact/retry/switch；
 *   只有非 2xx 的上下文超长才 compact（避免宿主压缩后重发重复扣费）。
 */
function retryDecision(input = {}, options = {}) {
  const cat = _catalog(options);
  const policy = cat.retry_policy || {};
  const cls = input.category && input.matched_by
    ? input
    : classifyError(input.status, input.body, options);
  const rawStatus = input.status !== undefined && input.status !== null && input.status !== ''
    ? input.status : cls.http_status;
  const hasNumericStatus = rawStatus !== undefined && rawStatus !== null && rawStatus !== '' &&
    Number.isFinite(Number(rawStatus)) && Number(rawStatus) !== 0;
  const status = hasNumericStatus ? Number(rawStatus) : 0;
  const attempt = Math.max(1, Number(input.attempt || 1));
  // A1：maxRetries=0 是合法值（不重试），只有 undefined 才用默认 3。
  const rawMax = options.maxRetries;
  const maxRetries = rawMax === undefined ? 3
    : (Number.isFinite(Number(rawMax)) ? Number(rawMax) : 3);
  const finishReason = input.finishReason || null;
  const midstreamBad = ['error', 'timeout', 'abort'].includes(finishReason);
  const pinned = input.pinned === true;
  const pinnedModel = input.model || input.pinnedModel ||
    (typeof input.pinned === 'string' ? input.pinned : null);
  const entry = pinnedModel && cat.models[pinnedModel] ? cat.models[pinnedModel] : null;
  const hasImage = input.hasImage === true ||
    (Array.isArray(input.inputModalities) && input.inputModalities.includes('image'));
  const visionUnsupported = Boolean(hasImage && entry && !_modelCanSeeImages(entry));
  const toolUntested = input.toolCallingVerified === null ||
    (input.toolCallingVerified === undefined && Boolean(entry && entry.tool_calling &&
      entry.tool_calling.verified === null));

  let accepted = false;
  let settled = false;
  let charged = false;
  let rule = null;
  let autoRetry = false;

  const rules = Array.isArray(policy.rules) ? policy.rules : [];
  if (status >= 200 && status < 300) {
    accepted = true;
    settled = true;
    if (midstreamBad) {
      rule = rules.find((r) => String(r.observe || '').includes('finish_reason=error')) || rules[3];
      charged = true; autoRetry = false;
    } else if (input.hasTaskId) {
      rule = rules.find((r) => String(r.observe || '').includes('task_id')) || rules[4];
      autoRetry = false;
    } else {
      rule = rules.find((r) => String(r.observe || '').includes('200 + JSON')) || rules[1];
      autoRetry = false;
    }
  } else {
    rule = rules.find((r) => String(r.observe || '').includes('非 2xx')) || rules[0];
    accepted = false; settled = false;
    charged = false;
    autoRetry = rule ? rule.auto_retry === true : false;
  }

  let action;
  let reason;
  let reasonCode = null;
  let needsUserChoice = false;
  let beforeSend = false;

  // 发送前拦截（优先于一切响应态分支）：带图片但模型不能看图。
  // AUTO 选能看图的；PINNED 交给用户。此时请求还没发出，不存在"受理未知"问题。
  if (visionUnsupported) {
    beforeSend = true;
    if (pinned) {
      action = 'unsupported'; reasonCode = 'vision_unsupported';
      needsUserChoice = true;
      reason = `请求带图片，但指定模型 ${pinnedModel} 不能看图；发送前返回不支持，由用户决定`;
    } else {
      action = 'switch'; reasonCode = 'vision_unsupported_auto_switch';
      reason = '请求带图片，当前模型不能看图；自动改为选能看图的模型';
    }
  } else if (!hasNumericStatus) {
    // A2：受理状态未知（无有效 HTTP 状态码：客户端超时 / 断网 / 连接被重置）。
    // 没收到响应 ≠ PT 返回非 2xx；PT 可能已受理并扣费，重发会二次扣费。
    // 绝不是 retry / switch。
    accepted = 'unknown'; settled = false; charged = false;
    action = 'stop'; reasonCode = 'acceptance_unknown';
    needsUserChoice = true;
    reason = '未收到有效 HTTP 状态码（客户端超时 / 断网 / 连接重置）：PT 可能已受理并扣费，'
      + '不重发、不换模型；需用户用 request_id / task_id 查 logs/query 确认受理状态';
  } else if (status >= 200 && status < 300) {
    // D2：2xx 已受理（含流中途报错）一律不重放，优先于上下文超长与一切重放分支。
    // 否则 HTTP 200 + context_length_exceeded 会返回 compact，宿主压缩后再发可能重复扣费。
    action = 'none'; reason = midstreamBad
      ? 'HTTP 200 流中途失败已按量扣费，重试会二次扣费；只记录不重放'
      : '已受理并结算，不能重放';
  } else if (cls.agent_action === 'compress_context' || cls.compact === true) {
    // A3：上下文超长 —— 仅非 2xx（通常 400）先压缩上下文或缩减输入再发，禁止原样重试。
    action = 'compact'; reasonCode = 'context_too_long';
    reason = '上下文超长（400 context_length_exceeded）：先压缩上下文或缩减输入再发，不原样重试；'
      + '各模型上下文上限见 limits（未实测为 null，不猜）';
  } else if (pinned && PINNED_STOP_CATEGORIES.has(cls.category)) {
    action = 'stop'; reasonCode = 'pinned_stop';
    reason = `category=${cls.category} 不可重试（换 Key / 充值 / 告知用户）`;
  } else if (pinned && TRANSIENT_CATEGORIES.has(cls.category)) {
    // 429/5xx/超时：只重试同一个模型；耗尽后停止，绝不返回换模型。
    if (attempt > maxRetries) {
      action = 'stop'; reasonCode = 'pinned_retry_exhausted';
      needsUserChoice = true;
      reason = `指定模型已重试 ${maxRetries} 次仍失败；pinned 不自动换模型，请用户选择`;
    } else {
      action = 'retry'; reasonCode = 'pinned_retry_same_model';
      reason = '429/5xx/超时首包前失败可安全重试；pinned 只重试同一个模型，不返回换模型';
    }
  } else if (pinned) {
    // 模型不可用 / 无权限 / 参数不支持 / unmapped → user_choice，不自动换。
    action = 'user_choice'; reasonCode = 'pinned_user_choice';
    needsUserChoice = true;
    reason = `category=${cls.category} 在 pinned 模式下不自动换模型，需要用户选择`;
  } else if (cls.agent_action === 'stop' || cls.category === 'auth_invalid' || cls.category === 'insufficient_balance') {
    action = 'stop'; reason = `category=${cls.category} 不可重试（换 Key / 充值 / 告知用户）`;
  } else if (!autoRetry || !cls.retryable) {
    action = cls.switch_model ? 'switch' : 'stop';
    reason = cls.switch_model ? '规则不允许自动重试，换模型' : '规则不允许自动重试';
  } else if (attempt > maxRetries) {
    action = 'switch'; reason = `已重试 ${maxRetries} 次仍失败，换模型`;
  } else {
    action = 'retry'; reason = '非 2xx 首包前失败，费用自动全额退回，可安全重试';
  }

  let delayMs = 0;
  if (action === 'retry') {
    if (cls.category === 'rate_limited') {
      const ra = Number(input.retryAfter);
      const def = policy.rate_limit || {};
      delayMs = (Number.isFinite(ra) && ra > 0 ? ra : (def.gateway_default_s || 5)) * 1000;
    } else {
      delayMs = Math.min(8000, 500 * Math.pow(2, attempt - 1));
    }
  }
  return {
    action,
    category: cls.category,
    retryable: action === 'retry',
    switch_model: pinned ? false : action === 'switch',
    accepted, settled, charged,
    attempt,
    max_retries: maxRetries,
    delay_ms: delayMs,
    reason,
    reason_code: reasonCode,
    pinned,
    pinned_model: pinnedModel || null,
    needs_user_choice: needsUserChoice,
    before_send: beforeSend,
    untested: pinned && toolUntested ? ['tool_calling'] : [],
    rule_observe: rule ? rule.observe : null,
    refund: status >= 200 && status < 300 ? null : (rule ? rule.refund : null),
  };
}

/**
 * 思考模式传参。PT 尚未给出「关闭思考」的取值，所以 effort='none' 时
 * 返回 value:null + needs_confirmation:true，绝不猜一个字符串塞进请求。
 */
function reasoningParams(model, effort, options = {}) {
  const cat = _catalog(options);
  const e = cat.models[model];
  const caps = (e && e.capabilities) || {};
  const view = options.modelsApiView
    ? options.modelsApiView.find((m) => m && m.id === model)
    : null;
  const params = (view && view.supported_parameters) || [];
  const reasoning = (view && view.reasoning) || null;
  const supported = Boolean(
    caps.thinking === true || caps.thinking === 'conditional' ||
    (reasoning && reasoning.supported) || params.includes('reasoning_effort')
  );
  const param = caps.thinking_param || (supported ? 'reasoning_effort' : null);
  const base = {
    model,
    supported,
    param,
    default_enabled: reasoning ? reasoning.default_enabled : (supported ? true : null),
    mandatory: reasoning ? reasoning.mandatory : null,
    // PT 答复：mandatory=false / default_enabled=true 表示不传参也会开思考。
    // 关闭取值「待与 relay 层对齐」，catalog 保持 null，不编。
    disable_value: null,
    needs_confirmation: false,
    note: '不传参时网关也会开思考，成本与延迟按开启估算（SSOT §13）。',
  };
  if (!e) return { ...base, supported: false, param: null, error: 'unknown_model' };
  if (!supported) return { ...base, value: null, note: '该模型未声明思考能力，不要传 reasoning_effort。' };
  if (effort === 'none' || options.disable === true) {
    return {
      ...base, value: null, needs_confirmation: true,
      note: 'PT 尚未给出关闭思考的取值（SSOT §13.8 U6）。不要猜测 "none"/"off"/0，需与 relay 层对齐后再补。',
    };
  }
  return { ...base, value: effort === undefined || effort === null ? null : effort };
}

/** PT 答复的生成/理解判定规则：看 output_modalities，不看 input_modalities。 */
function isGenerationModel(modelsApiEntry) {
  const out = (modelsApiEntry && modelsApiEntry.architecture &&
    modelsApiEntry.architecture.output_modalities) || [];
  return out.some((m) => m === 'image' || m === 'video' || m === 'audio');
}

/**
 * 0.8.8 M5：把调用方的「友好参数」映射成 PT 请求该用的真实字段名。
 * 纯规则、不发请求、不改默认值；不支持的参数进 unsupported 报错，绝不静默丢弃。
 *
 * @param {string} modelId  catalog 中的模型 id
 * @param {object} req      友好参数，如 { duration_s: 4, resolution: '720P', aspect_ratio: '16:9' }
 * @param {object} options  { catalog }
 * @returns { object } { model, params:{真实字段名:值}, unsupported:[{field,value,reason,available}] }
 */
function mediaRequestParams(modelId, req, options = {}) {
  const cat = _catalog(options);
  const entry = cat.models[modelId];
  if (!entry) {
    return { model: modelId, params: {}, unsupported: Object.entries(req || {}).map(
      ([field, value]) => ({ field, value, reason: 'not_in_catalog', available: null })) };
  }
  const media = (entry.capabilities && entry.capabilities.media) || null;
  const pnames = (media && media.param_names) || {};
  const params = {};
  const unsupported = [];
  for (const [field, value] of Object.entries(req || {})) {
    if (value === null || value === undefined) continue;
    const real = pnames[field];
    if (!real) {
      unsupported.push({ field, value, reason: 'no_param_mapping', available: null });
      continue;
    }
    // 值校验：用与 M2 相同的媒体能力判定，避免传默认值掩盖不支持
    if (media) {
      const miss = _matchOneRequirement(media, field, value);
      if (miss) { unsupported.push(miss); continue; }
    }
    params[real] = value;
  }
  return { model: modelId, params, unsupported };
}

module.exports = {
  // catalog
  loadCatalog, catalogVersion, CatalogValidationError,
  REPO_CATALOG_PATH, PACKAGED_CATALOG_PATH, KNOWN_SOURCES, isKnownSource, isKnownValue,
  // rules
  selectCandidates, classifyError, retryDecision, reasoningParams, isGenerationModel,
  mediaRequestParams,
  // C01（0.9.0，新增可选）：按需求推荐，不改 selectCandidates 默认行为
  recommendModels, parseRecommendIntent,
};
