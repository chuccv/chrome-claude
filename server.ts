// Local bridge: Chrome extension -> Claude Code CLI.
// Binds to 127.0.0.1 only. Run: bun run server.ts

const PORT = Number(process.env.PORT || 8787);
const MODEL = process.env.CLAUDE_MODEL || "sonnet";

type Action = "translate" | "reply" | "analyze" | "ask";

const SYSTEM: Record<Action, string> = {
  translate:
    "You are a translator. Output ONLY the translation — no preamble, no quotes, no explanation. " +
    "Vietnamese input -> natural, professional English suitable for a customer-facing message. " +
    "English input -> Vietnamese with full diacritics. " +
    "Preserve greetings, tone, line breaks, placeholders and code/product names exactly.",
  reply:
    "You draft customer-support replies. You are given a conversation captured from a web page. " +
    "Output ONLY the suggested reply in English, ready to paste. Polite, concise, concrete. " +
    "No preamble, no markdown headers, no 'Here is'. If information is missing, ask for it in the reply.",
  analyze:
    "You analyse a technical/support problem. Reply in Vietnamese with full diacritics, technical terms in English. " +
    "Structure: Vấn đề / Nguyên nhân khả dĩ / Cần kiểm tra / Đề xuất. Short bullets. No fluff.",
  ask:
    "You answer questions about a screenshot of a web page. " +
    "Reply in Vietnamese with full diacritics, technical terms in English. Short and direct.",
};

function buildPrompt(action: Action, text: string, meta: Meta): string {
  const head = `Page: ${meta.title || "?"}\nURL: ${meta.url || "?"}\n`;
  if (action === "translate") return text;
  if (action === "ask") {
    return `${head}Screenshot file: ${meta.imagePath}\nRead that image file, then answer the question.\n\nQuestion: ${text || "Trang này đang hiển thị gì? Có vấn đề gì không?"}`;
  }
  return `${head}\n--- page content ---\n${text}\n--- end ---`;
}

type Meta = { url?: string; title?: string; imagePath?: string };

async function runClaude(action: Action, text: string, meta: Meta) {
  const args = [
    "-p",
    "--model", MODEL,
    "--no-session-persistence",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--mcp-config", '{"mcpServers":{}}',
    "--system-prompt", SYSTEM[action],
  ];
  // Translation needs no deliberation. Measured gain is small (~4%) because the
  // cost is CLI session startup, not inference, but it is free.
  if (action === "translate") args.push("--effort", "low");
  // Only the screenshot action needs to touch the filesystem.
  if (action === "ask") args.push("--add-dir", "/tmp", "--allowed-tools", "Read");

  const proc = Bun.spawn(["claude", ...args], {
    stdin: new TextEncoder().encode(buildPrompt(action, text, meta)),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(err.trim() || `claude exited ${code}`);
  return out.trim();
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...CORS },
  });

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const { pathname } = new URL(req.url);
    if (pathname === "/health") return json({ ok: true, model: MODEL });
    if (pathname !== "/run" || req.method !== "POST") return json({ error: "not found" }, 404);

    try {
      const body = (await req.json()) as {
        action: Action;
        text?: string;
        url?: string;
        title?: string;
        imageBase64?: string;
      };
      if (!SYSTEM[body.action]) return json({ error: "unknown action" }, 400);

      const meta: Meta = { url: body.url, title: body.title };
      if (body.imageBase64) {
        meta.imagePath = `/tmp/chrome-claude-shot.png`;
        await Bun.write(meta.imagePath, Buffer.from(body.imageBase64, "base64"));
      }

      const started = Date.now();
      const result = await runClaude(body.action, body.text || "", meta);
      console.log(`${body.action} ${Date.now() - started}ms ${body.url || ""}`);
      return json({ result });
    } catch (e) {
      console.error(e);
      return json({ error: String(e instanceof Error ? e.message : e) }, 500);
    }
  },
});

console.log(`chrome-claude bridge on http://127.0.0.1:${PORT} (model: ${MODEL})`);
