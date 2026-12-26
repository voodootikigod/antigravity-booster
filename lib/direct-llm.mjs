// Zero-dependency direct HTTPS LLM fallback for read-only prosecution, review, and handoff.
// Reuses Node 22 fetch, pinned endpoint validation, secret redaction, and JSON schema checks.
// Disabled when AGB_DIRECT_LLM=0; forced without spawning `agy` when AGB_DIRECT_LLM=1.

import { validateDecisionUrl, scrubSecrets } from './decision-engine.mjs';
import { validateJsonSchema } from './schemas.mjs';
import { DIRECT_LLM_MODELS, familyOf } from './models.mjs';

const DEFAULT_TIMEOUT_MS = 120_000;
const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_MAX_TOKENS = 4096;

function scrubDirectSecrets(text, secrets = []) {
  return scrubSecrets(text, secrets).replace(/sk-ant-[A-Za-z0-9_-]{10,}/g, '[REDACTED]');
}

function nonEmptyEnv(env, key) {
  const raw = env?.[key];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mapGeminiModel(model, env) {
  const override = nonEmptyEnv(env, 'AGB_DIRECT_GEMINI_MODEL');
  if (override) return override;
  return /gemini-helium|gemini-4-hydrogen|flash/i.test(String(model ?? ''))
    ? DIRECT_LLM_MODELS.geminiFast
    : DIRECT_LLM_MODELS.geminiPro;
}

function mapAnthropicModel(model, env) {
  const override = nonEmptyEnv(env, 'AGB_DIRECT_ANTHROPIC_MODEL');
  if (override) return override;
  return /claude-opus/i.test(String(model ?? ''))
    ? DIRECT_LLM_MODELS.anthropicOpus
    : DIRECT_LLM_MODELS.anthropicSonnet;
}

/**
 * Resolve direct HTTPS provider, mapped model ID, validated endpoint URL, and API key.
 * Internal helper — callers checking availability should use `isDirectLlmAvailable()`.
 */
export function resolveDirectProvider({ model, builderModel, env = process.env } = {}) {
  if (env?.AGB_DIRECT_LLM === '0') {
    return { available: false, reason: 'disabled' };
  }
  const geminiKey = nonEmptyEnv(env, 'GEMINI_API_KEY');
  const anthropicKey = nonEmptyEnv(env, 'ANTHROPIC_API_KEY');
  if (!geminiKey && !anthropicKey) {
    return { available: false, reason: 'missing_api_key' };
  }

  let requestedFamily = null;
  if (model) {
    try {
      const fam = familyOf(String(model));
      if (fam === 'claude' || fam === 'gemini') requestedFamily = fam;
    } catch {}
    if (!requestedFamily) {
      if (/claude/i.test(String(model))) requestedFamily = 'claude';
      else if (/gemini/i.test(String(model))) requestedFamily = 'gemini';
    }
  }

  let builderFamily = null;
  if (builderModel) {
    try {
      const fam = familyOf(String(builderModel));
      if (fam === 'claude' || fam === 'gemini') builderFamily = fam;
    } catch {}
    if (!builderFamily) {
      if (/claude/i.test(String(builderModel))) builderFamily = 'claude';
      else if (/gemini/i.test(String(builderModel))) builderFamily = 'gemini';
    }
  }

  let provider;
  if (geminiKey && anthropicKey) {
    if (requestedFamily === 'claude') provider = 'anthropic';
    else if (requestedFamily === 'gemini') provider = 'gemini';
    else if (builderFamily === 'gemini') provider = 'anthropic';
    else if (builderFamily === 'claude') provider = 'gemini';
    else provider = 'gemini';
  } else if (requestedFamily === 'claude') {
    provider = anthropicKey ? 'anthropic' : 'gemini';
  } else {
    provider = geminiKey ? 'gemini' : 'anthropic';
  }

  const directModel = provider === 'anthropic'
    ? mapAnthropicModel(model, env)
    : mapGeminiModel(model, env);
  const apiKey = provider === 'anthropic' ? anthropicKey : geminiKey;
  const rawUrl = nonEmptyEnv(env, 'AGB_DIRECT_LLM_URL') ?? (
    provider === 'anthropic'
      ? 'https://api.anthropic.com/v1/messages'
      : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(directModel)}:generateContent`
  );

  let url;
  try {
    url = validateDecisionUrl(rawUrl);
  } catch (err) {
    return {
      available: false,
      reason: 'invalid_url',
      error: scrubDirectSecrets(err?.message ?? String(err), [apiKey]),
    };
  }

  return { available: true, provider, directModel, url, apiKey };
}

/**
 * Public availability check without exposing secrets or raw API keys.
 */
export function isDirectLlmAvailable(opts = {}) {
  const res = resolveDirectProvider(opts);
  if (!res.available) {
    return {
      available: false,
      provider: null,
      directModel: null,
      reason: res.reason,
      ...(res.error ? { error: res.error } : {}),
    };
  }
  return {
    available: true,
    provider: res.provider,
    directModel: res.directModel,
    reason: null,
  };
}

/**
 * Strip keywords unsupported by Gemini's `responseSchema` subset (such as `additionalProperties`
 * and `$schema`) and convert JSON Schema nullable type arrays into `{ type, nullable: true }`.
 */
export function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const out = {};
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.filter((t) => t !== 'null');
    if (nonNull.length === 1 && schema.type.includes('null')) {
      out.type = nonNull[0];
      out.nullable = true;
    } else if (nonNull.length > 0) {
      out.type = nonNull[0];
    }
  } else if (typeof schema.type === 'string') {
    out.type = schema.type;
  }
  if (schema.nullable === true) out.nullable = true;
  if (typeof schema.description === 'string') out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = [...schema.enum];
  if (Array.isArray(schema.required)) out.required = [...schema.required];
  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
    const props = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = sanitizeGeminiSchema(v);
    }
    out.properties = props;
  }
  if (schema.items && typeof schema.items === 'object') {
    out.items = sanitizeGeminiSchema(schema.items);
  }
  return out;
}

function stripJsonFences(text) {
  const trimmed = String(text ?? '').trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function toNonNegInt(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.round(val) : 0;
}

/**
 * Invoke Gemini or Anthropic directly over HTTPS using Node 22 fetch.
 * Always degrades cleanly to `{ ok: false, ... }` instead of throwing.
 */
export async function callDirectLlm({
  model,
  builderModel,
  prompt,
  jsonSchema,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const resolved = resolveDirectProvider({ model, builderModel, env });
  if (!resolved.available) {
    return {
      ok: false,
      output: '',
      data: null,
      error: resolved.error ?? `direct-llm unavailable (${resolved.reason})`,
      kind: 'unavailable',
      rateLimited: false,
      telemetry: null,
      provider: 'direct-https',
      directModel: null,
    };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      output: '',
      data: null,
      error: 'direct-llm unavailable (fetch not available)',
      kind: 'unavailable',
      rateLimited: false,
      telemetry: null,
      provider: 'direct-https',
      directModel: resolved.directModel,
    };
  }

  const { provider, directModel, url, apiKey } = resolved;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);

  let headers;
  let body;
  if (provider === 'anthropic') {
    headers = {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
    };
    body = JSON.stringify({
      model: directModel,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      temperature: 0,
      ...(jsonSchema
        ? { system: 'Return ONLY valid JSON matching the requested schema. No markdown fences or prose.' }
        : {}),
      messages: [{ role: 'user', content: String(prompt ?? '') }],
    });
  } else {
    headers = {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
    };
    body = JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: String(prompt ?? '') }] }],
      generationConfig: {
        temperature: 0,
        ...(jsonSchema
          ? {
              responseMimeType: 'application/json',
              responseSchema: sanitizeGeminiSchema(jsonSchema),
            }
          : {}),
      },
    });
  }

  let response;
  let rawText = '';
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
    });
    rawText = await response.text();
  } catch (err) {
    clearTimeout(timer);
    const isTimeout = err?.name === 'AbortError' || controller.signal.aborted;
    const msg = scrubDirectSecrets(err?.message ?? String(err), [apiKey]);
    return {
      ok: false,
      output: '',
      data: null,
      error: isTimeout ? `direct-llm request timed out after ${timeoutMs}ms` : `direct-llm network error: ${msg}`,
      kind: isTimeout ? 'timeout' : 'network',
      rateLimited: false,
      telemetry: null,
      provider: 'direct-https',
      directModel,
    };
  }
  clearTimeout(timer);

  if (!response.ok) {
    const rateLimited = response.status === 429 || response.status === 529;
    const snippet = scrubDirectSecrets(rawText.slice(0, 400), [apiKey]);
    return {
      ok: false,
      output: '',
      data: null,
      error: `direct-llm HTTP ${response.status}: ${snippet}`,
      kind: rateLimited ? 'rate_limit' : 'http_error',
      rateLimited,
      telemetry: null,
      provider: 'direct-https',
      directModel,
    };
  }

  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      output: scrubDirectSecrets(rawText.slice(0, 400), [apiKey]),
      data: null,
      error: `direct-llm invalid JSON envelope: ${scrubDirectSecrets(err?.message ?? String(err), [apiKey])}`,
      kind: 'schema_violation',
      rateLimited: false,
      telemetry: null,
      provider: 'direct-https',
      directModel,
    };
  }

  let output = '';
  let telemetry = null;
  if (provider === 'anthropic') {
    const blocks = Array.isArray(payload?.content) ? payload.content : [];
    output = blocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
    if (payload?.usage && typeof payload.usage === 'object') {
      telemetry = {
        uncachedInputTokens: toNonNegInt(payload.usage.input_tokens),
        cachedTokens: toNonNegInt(payload.usage.cache_read_input_tokens),
        outputTokens: toNonNegInt(payload.usage.output_tokens),
      };
    }
  } else {
    const parts = Array.isArray(payload?.candidates?.[0]?.content?.parts)
      ? payload.candidates[0].content.parts
      : [];
    output = parts
      .filter((p) => p && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
    if (payload?.usageMetadata && typeof payload.usageMetadata === 'object') {
      const promptTok = toNonNegInt(payload.usageMetadata.promptTokenCount);
      const cachedTok = toNonNegInt(payload.usageMetadata.cachedContentTokenCount);
      const outTok = toNonNegInt(payload.usageMetadata.candidatesTokenCount);
      telemetry = {
        uncachedInputTokens: Math.max(0, promptTok - cachedTok),
        cachedTokens: cachedTok,
        outputTokens: outTok,
      };
    }
  }

  let data = null;
  if (jsonSchema) {
    let parsed;
    try {
      parsed = JSON.parse(stripJsonFences(output));
    } catch (err) {
      return {
        ok: false,
        output,
        data: null,
        error: `direct-llm schema validation failed: unparseable JSON (${scrubDirectSecrets(err?.message ?? String(err), [apiKey])})`,
        kind: 'schema_violation',
        rateLimited: false,
        telemetry,
        provider: 'direct-https',
        directModel,
      };
    }
    const validation = validateJsonSchema(parsed, jsonSchema);
    if (!validation.valid) {
      return {
        ok: false,
        output,
        data: null,
        error: `direct-llm schema validation failed: ${validation.errors.join('; ')}`,
        kind: 'schema_violation',
        rateLimited: false,
        telemetry,
        provider: 'direct-https',
        directModel,
      };
    }
    data = parsed;
  }

  return {
    ok: true,
    output,
    data,
    error: null,
    kind: null,
    rateLimited: false,
    telemetry,
    provider: 'direct-https',
    directModel,
  };
}
