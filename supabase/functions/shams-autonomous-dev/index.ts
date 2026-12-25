import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const REPO = "joblack2-ui/web-page";
const BRANCH = "shams-dev";
const SUPABASE_URL = "https://segvezobgcguucugmgwi.supabase.co";
const BRIDGE_URL = SUPABASE_URL + "/functions/v1/shams-dev-bridge";
const GITHUB_API = "https://api.github.com";
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const protectedPaths = ["supabase/functions/shams-chat-v1", "js/app.js", "js/supabase.js", "js/auth.js"];
function json(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } }); }
function safePath(path: string) { return !!path && !path.startsWith("/") && !path.includes(".."); }
function allowedPath(path: string) { return safePath(path) && !protectedPaths.some((p) => path === p || path.startsWith(p + "/")); }
function readablePath(path: string) { return safePath(path); }
function inferContextPaths(task: string) {
  const t = task.toLowerCase();
  if (/(logout|radar|map|007|008|button|زر|خريطة|رادار)/.test(t)) {
    return ["index.html", "css/style.css", "js/app.js", "js/auth.js", "js/world-map.js", "js/nodes.js"];
  }
  return ["SHAMS_DEV.md", "SHAMS_AUTONOMY.md", "index.html", "css/style.css", "js/app.js"];
}
async function gh(path: string) {
  const token = Deno.env.get("GITHUB_TOKEN");
  if (!token) throw new Error("GITHUB_TOKEN is not configured");
  return fetch(GITHUB_API + path, { headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "athar-shams-autonomous-dev" } });
}
async function readFile(path: string) {
  const r = await gh("/repos/" + REPO + "/contents/" + path + "?ref=" + BRANCH);
  if (!r.ok) throw new Error("GitHub read failed for " + path + ": " + r.status);
  const d = await r.json();
  const bytes = Uint8Array.from(atob(String(d.content).replace(/\n/g, "")), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
function validate(path: string, content: string) {
  if (!content.trim()) return "Proposed file is empty";
  if (path.endsWith(".html")) {
    if (!/^<!doctype html>/i.test(content.trim())) return "HTML validation failed: missing doctype";
    if (!/<html[\s>]/i.test(content) || !/<\/html>/i.test(content)) return "HTML validation failed: missing html root";
    if (!/<body[\s>]/i.test(content) || !/<\/body>/i.test(content)) return "HTML validation failed: missing body";
  }
  if (path.endsWith(".js") || path.endsWith(".ts")) {
    if (/\b(function|if|for|while|switch)\s*\([^)]*$/.test(content)) return "Code validation failed: unclosed control expression";
    let depth = 0, quote = "";
    for (let i = 0; i < content.length; i++) {
      const ch = content[i], prev = content[i - 1];
      if (quote) { if (ch === quote && prev !== "\\") quote = ""; continue; }
      if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
      if (ch === "{") depth++;
      if (ch === "}") depth--;
      if (depth < 0) return "Code validation failed: unmatched closing brace";
    }
    if (quote || depth !== 0) return "Code validation failed: unbalanced syntax";
  }
  return null;
}

async function discoveredProviderJson(prompt: string, lastErrorRef: { value: string }) {
  if (Deno.env.get("SHAMS_PROVIDER_DISCOVERY_ENABLED") === "false") return null;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!serviceKey) {
    lastErrorRef.value += " | discovery: Supabase service key unavailable";
    return null;
  }
  try {
    const response = await fetch(SUPABASE_URL + "/functions/v1/shams-provider-discovery", {
      method: "POST",
      headers: { "Authorization": "Bearer " + serviceKey, "apikey": serviceKey, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "complete", prompt: prompt.slice(0, 12000) })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.ok !== true || !data?.result || typeof data.result !== "object") {
      lastErrorRef.value += " | discovered provider: " + String(data?.error || response.status).slice(0, 220);
      return null;
    }
    return data.result;
  } catch (error) {
    lastErrorRef.value += " | discovered provider request: " + (error instanceof Error ? error.message : String(error)).slice(0, 180);
    return null;
  }
}

async function callModel(task: string, context: string) {
  const key = Deno.env.get("GROQ_API_KEY");
  const prompt = "You are Shams, autonomous developer of Athar. Work only on branch shams-dev. You MAY READ protected paths for diagnosis, but you MUST NEVER WRITE them: " + protectedPaths.join(", ") + ". Never edit main, never delete files, never expose secrets. Inspect the repository context supplied below before deciding. If a problem is caused by a protected file, use that file to diagnose the dependency and make the smallest safe fix in an allowed file when possible; do not ask the user for code. Preserve the deliberate unknown-command redirect to https://yasarblack.github.io/athar-social-app/. Invent features freely, but label unsupported real-world information as UNVERIFIED/SPECULATIVE/FICTIONAL. Return JSON only with path, find, replace, message. Choose one writable file only. The find string must exactly match existing text from the supplied current target file/context. The replace value must contain only the replacement text. Keep both as short as possible. Task: \"" + task + "\"\n\nRepository context (read-only diagnosis context):\n" + context;
  let lastError = key ? "" : "Groq skipped: GROQ_API_KEY is not configured";
  if (key) {
    try {
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "qwen/qwen3.8-27b",
          temperature: 0,
          max_tokens: 700,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: "Return ONLY valid JSON. Required object fields: path, find, replace, message. All four values must be strings. No markdown or commentary." },
            { role: "user", content: prompt }
          ]
        })
      });
      if (!r.ok) {
        lastError = "Groq model request failed: " + r.status + " " + (await r.text()).slice(0, 500);
      } else {
        const d = await r.json();
        const raw = d.choices?.[0]?.message?.content || "";
        if (raw) {
          const cleaned = String(raw).trim();
          const first = cleaned.indexOf("{");
          const last = cleaned.lastIndexOf("}");
          if (first >= 0 && last > first) {
            try { return JSON.parse(cleaned.slice(first, last + 1)); }
            catch { lastError = "Groq model returned invalid JSON"; }
          } else {
            lastError = "Groq model returned invalid JSON";
          }
        } else {
          lastError = "Groq model returned no content";
        }
      }
    } catch (error) {
      lastError = "Groq request failed: " + (error instanceof Error ? error.message : String(error));
    }
  }
  const discoveryError = { value: lastError };
  const discovered = await discoveredProviderJson(prompt, discoveryError);
  if (discovered) return discovered;
  throw new Error(discoveryError.value || "No available model provider");
}
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const body = await req.json();
    const task = String(body.task || "").trim();
    if (!task) return json({ error: "task is required" }, 400);
    const requested = Array.isArray(body.context_paths)
      ? body.context_paths.map(String).filter(readablePath).slice(0, 8)
      : inferContextPaths(task);
    const parts: string[] = [];
    for (const path of requested) {
      try { parts.push("\n--- " + path + " ---\n" + (await readFile(path)).slice(0, 120000)); } catch {}
    }
let proposal = await callModel(task, parts.join("\n"));
    let path = String(proposal.path || "");
    let find = String(proposal.find ?? "");
    let replace = String(proposal.replace ?? "");
    let message = String(proposal.message || "Shams autonomous development change");
    let previousContent = "";
    let content = "";
    let validationError: string | null = null;
    let retryUsed = false;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (!allowedPath(path)) {
        if (attempt === 0 && readablePath(path)) {
          retryUsed = true;
          const writableContext = parts.join("\n") + "\n\nThe proposed path is read-only/protected. Choose a different writable file for the smallest safe fix. Never modify protected paths.";
          proposal = await callModel(task, writableContext);
          path = String(proposal.path || "");
          find = String(proposal.find ?? "");
          replace = String(proposal.replace ?? "");
          message = String(proposal.message || "Shams autonomous development change");
          continue;
        }
        return json({ error: "Model proposed a protected or invalid write path", path, retry_used: retryUsed }, 403);
      }
      if (!find) return json({ error: "Model did not provide a find string" }, 422);
      previousContent = await readFile(path).catch(() => "");
      if (!previousContent) return json({ error: "Target file could not be read before change" }, 422);

      if (!previousContent.includes(find)) {
        if (attempt === 0) {
          retryUsed = true;
          const targetContext = parts.join("\n") + "\n\n--- CURRENT TARGET FILE: " + path + " ---\n" + previousContent.slice(0, 140000);
          proposal = await callModel(task, targetContext);
          path = String(proposal.path || "");
          find = String(proposal.find ?? "");
          replace = String(proposal.replace ?? "");
          message = String(proposal.message || "Shams autonomous development change");
          continue;
        }
        return json({ error: "Model find string was not found in target file after retry", retry_used: retryUsed }, 422);
      }

      if (replace.length > 100000) return json({ error: "Proposed replacement is too large" }, 413);
      content = previousContent.replace(find, replace);
      validationError = validate(path, content);
      if (validationError) return json({ error: validationError, rolled_back: false }, 422);
      break;
    }

    const bridgeKey = Deno.env.get("SHAMS_DEV_BRIDGE_KEY");
    if (!bridgeKey) throw new Error("SHAMS_DEV_BRIDGE_KEY is not configured");
    const write = await fetch(BRIDGE_URL, { method: "POST", headers: { Authorization: "Bearer " + bridgeKey, "Content-Type": "application/json" }, body: JSON.stringify({ action: "write_file", branch: BRANCH, path, content, message }) });
    const result = await write.json();
    if (!write.ok) return json({ error: "Bridge rejected change", bridge: result }, write.status);
    const written = await readFile(path);
    const postValidation = validate(path, written);
    if (postValidation && previousContent) {
      const rollback = await fetch(BRIDGE_URL, { method: "POST", headers: { Authorization: "Bearer " + bridgeKey, "Content-Type": "application/json" }, body: JSON.stringify({ action: "restore_file", branch: BRANCH, path, content: previousContent, message: "Shams automatic rollback after failed validation" }) });
      const rollbackResult = await rollback.json();
      return json({ ok: false, error: postValidation, rolled_back: rollback.ok, bridge: result, rollback: rollbackResult }, 422);
    }
    return json({ ok: true, mode: "autonomous-dev", repository: REPO, branch: BRANCH, proposal: { path, message }, bridge: result, validation: "passed", retry_used: retryUsed });
  } catch (error) {
    console.error("SHAMS AUTONOMOUS DEV:", error);
    return json({ error: error instanceof Error ? error.message : "Unknown error" }, 500);
  }
});