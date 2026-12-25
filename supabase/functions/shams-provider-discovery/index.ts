import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://segvezobgcguucugmgwi.supabase.co";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const CATALOG_URL = "https://catalog.endpoints.ai.ovh.net/rest/v1/models_v2";
const INFERENCE_URL = "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" }
  });
}

function extractJson(raw: string): any {
  const clean = raw.replace(/^\s*\`\`\`(?:json)?/i, "").replace(/\`\`\`\s*$/, "").trim();
  try { return JSON.parse(clean); } catch {}
  const start = clean.indexOf("{");
  if (start < 0) throw new Error("No JSON object in model response");
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < clean.length; i++) {
    const ch = clean[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return JSON.parse(clean.slice(start, i + 1));
  }
  throw new Error("Incomplete JSON object in model response");
}

function firstPositiveNumber(value: any, depth = 0): number {
  if (depth > 5 || value == null) return 0;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : 0;
  if (typeof value === "string") {
    const match = value.match(/\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : 0;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const n = firstPositiveNumber(item, depth + 1);
      if (n > 0) return n;
    }
  } else if (typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (/limit|rpm|minute|request|rate|value|count/i.test(key)) {
        const n = firstPositiveNumber(item, depth + 1);
        if (n > 0) return n;
      }
    }
    for (const item of Object.values(value)) {
      const n = firstPositiveNumber(item, depth + 1);
      if (n > 0) return n;
    }
  }
  return 0;
}

async function adminFetch(path: string, init: RequestInit = {}) {
  if (!SERVICE_KEY) throw new Error("Supabase service key unavailable");
  const headers = new Headers(init.headers || {});
  headers.set("apikey", SERVICE_KEY);
  headers.set("Authorization", "Bearer " + SERVICE_KEY);
  if (!headers.has("Content-Type") && init.body) headers.set("Content-Type", "application/json");
  return fetch(SUPABASE_URL + path, { ...init, headers });
}

async function discoverModels() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(CATALOG_URL, { signal: controller.signal });
    if (!response.ok) throw new Error("OVH catalog HTTP " + response.status);
    const catalog = await response.json();
    if (!Array.isArray(catalog)) throw new Error("OVH catalog format changed");

    const discoveredAt = new Date().toISOString();
    const rows = catalog.flatMap((m: any) => {
      const category = String(m?.category || "");
      const modelName = String(m?.name || "");
      const modelId = String(m?.id || "");
      const anonymousLimit = m?.metadata?.usage_information?.rate_limit?.rate_limit_api_anonymous;
      const rpm = firstPositiveNumber(anonymousLimit);
      const isLanguageModel = /LLM/i.test(category);
      if (m?.available !== true || !isLanguageModel || !rpm) return [];
      if (!/^[A-Za-z0-9._:/@+-]{1,160}$/.test(modelName) || !/^[A-Za-z0-9._:-]{1,160}$/.test(modelId)) return [];
      return [{
        provider_id: "ovhcloud:" + modelId,
        provider: "ovhcloud",
        model_id: modelId,
        model_name: modelName,
        base_url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1",
        protocol: "openai-chat-completions",
        anonymous_rpm: Math.floor(rpm),
        status: "discovered",
        cooldown_until: null,
        metadata: {
          category,
          tags: Array.isArray(m.tags) ? m.tags.slice(0, 12) : [],
          context: m?.metadata?.context || null,
          description: String(m?.description || "").slice(0, 500),
          anonymous_access: true,
          catalog_source: CATALOG_URL
        },
        discovered_at: discoveredAt
      }];
    }).slice(0, 80);

    if (rows.length) {
      const upsert = await adminFetch("/rest/v1/shams_discovered_providers?on_conflict=provider_id", {
        method: "POST",
        headers: { "Prefer": "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(rows)
      });
      if (!upsert.ok) throw new Error("Provider registry write failed: " + upsert.status + " " + (await upsert.text()).slice(0, 250));
    }
    return { discovered: rows.length, checked_at: discoveredAt };
  } finally {
    clearTimeout(timer);
  }
}

async function readCandidates() {
  const query = "/rest/v1/shams_discovered_providers?select=provider_id,model_id,model_name,anonymous_rpm,status,last_used_at,cooldown_until,failure_count,discovered_at&provider=eq.ovhcloud&status=neq.unavailable&order=last_used_at.asc.nullsfirst&limit=60";
  const response = await adminFetch(query);
  if (!response.ok) throw new Error("Provider registry read failed: " + response.status);
  const rows = await response.json();
  return Array.isArray(rows) ? rows : [];
}

async function updateProvider(providerId: string, patch: Record<string, unknown>) {
  const response = await adminFetch(
    "/rest/v1/shams_discovered_providers?provider_id=eq." + encodeURIComponent(providerId),
    { method: "PATCH", headers: { "Prefer": "return=minimal" }, body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }) }
  );
  if (!response.ok) console.error("Provider status update failed:", response.status, (await response.text()).slice(0, 180));
}

async function completeWithDiscoveredProvider(prompt: string) {
  let candidates = await readCandidates();
  const newestDiscovery = candidates.reduce((max: number, row: any) => Math.max(max, Date.parse(row.discovered_at || "1970-01-01T00:00:00Z")), 0);
  const needsRefresh = candidates.length === 0 || Date.now() - newestDiscovery > 24 * 60 * 60 * 1000;
  if (needsRefresh) {
    await discoverModels();
    candidates = await readCandidates();
  }
  const now = Date.now();
  const ready = candidates.filter((row: any) =>
    (!row.cooldown_until || Date.parse(row.cooldown_until) <= now) &&
    (!row.last_used_at || now - Date.parse(row.last_used_at) >= 35000)
  );
  if (!ready.length) return { ok: false, error: "All discovered anonymous models are in their rate-limit cooldown" };

  const tried: string[] = [];
  for (const model of ready.slice(0, 2)) {
    tried.push(model.model_name);
    await updateProvider(model.provider_id, { last_used_at: new Date().toISOString() });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const response = await fetch(INFERENCE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model: model.model_name,
          messages: [
            { role: "system", content: "Return only one valid JSON object matching the exact keys requested by the user. No markdown, no code fences, no commentary." },
            { role: "user", content: prompt + "\n\nReturn compact, complete JSON only." }
          ],
          max_tokens: 1400,
          temperature: 0
        })
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 250);
        const isGone = response.status === 404 || response.status === 410;
        const waitMs = response.status === 429 ? 65000 : 5 * 60 * 1000;
        await updateProvider(model.provider_id, {
          status: isGone ? "unavailable" : "cooldown",
          cooldown_until: isGone ? null : new Date(Date.now() + waitMs).toISOString(),
          failure_count: Number(model.failure_count || 0) + 1,
          last_error: response.status + " " + detail,
          last_checked_at: new Date().toISOString()
        });
        continue;
      }
      const payload = await response.json();
      const raw = String(payload?.choices?.[0]?.message?.content || "").trim();
      if (!raw) throw new Error("Empty model response");
      const result = extractJson(raw);
      await updateProvider(model.provider_id, {
        status: "active",
        cooldown_until: null,
        failure_count: 0,
        last_error: null,
        last_checked_at: new Date().toISOString()
      });
      return { ok: true, provider: "OVHcloud AI Endpoints (anonymous)", model: model.model_name, result };
    } catch (error) {
      await updateProvider(model.provider_id, {
        status: "cooldown",
        cooldown_until: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        failure_count: Number(model.failure_count || 0) + 1,
        last_error: error instanceof Error ? error.message.slice(0, 250) : "request_failed",
        last_checked_at: new Date().toISOString()
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: "Discovered models did not return valid JSON", tried };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!SERVICE_KEY || req.headers.get("Authorization") !== "Bearer " + SERVICE_KEY) {
    return json({ error: "Unauthorized" }, 401);
  }
  try {
    const body = await req.json();
    const action = String(body?.action || "");
    if (action === "discover") return json({ ok: true, source: "OVHcloud public catalog", ...(await discoverModels()) });
    if (action !== "complete") return json({ error: "Unsupported action" }, 400);
    const prompt = String(body?.prompt || "").trim();
    if (!prompt || prompt.length > 12000) return json({ error: "prompt is required and must be <= 12000 characters" }, 400);
    const result = await completeWithDiscoveredProvider(prompt);
    return json(result, result.ok ? 200 : 503);
  } catch (error) {
    console.error("SHAMS PROVIDER DISCOVERY:", error);
    return json({ ok: false, error: error instanceof Error ? error.message : "Unknown error" }, 500);
  }
});
