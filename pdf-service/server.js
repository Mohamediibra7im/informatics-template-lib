// PDF service: POST /generate {payload} -> application/pdf, GET /health.
// Builds a .tex from the payload, compiles with tectonic (shell-escape off),
// streams the PDF back. Stateless; each request uses its own temp dir.

const http = require("http");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { buildLatex } = require("./latex");

const PORT = process.env.PORT || 8080;
// Bind loopback only by default — on a VPS this must not face the internet.
const HOST = process.env.HOST || "127.0.0.1";
const MAX_BODY = 8 * 1024 * 1024; // 8 MB payload cap
// Each compile keeps one core busy. The container gets two (see compose.yaml).
const MAX_RUNNING = 2;
const MAX_WAITING = 10; // more than this get a 503
// Shared secret. When set, /generate requires "Authorization: Bearer <token>".
// Required for public hosting (Fly/Railway); optional for loopback/dev.
const TOKEN = process.env.PDF_SERVICE_TOKEN || "";

// constant-time bearer check; returns true when TOKEN unset (local/dev)
function authorized(req) {
  if (!TOKEN) return true;
  const header = req.headers["authorization"] || "";
  const got = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(got);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function validate(p) {
  if (!p || typeof p !== "object") return "invalid payload";
  if (!Array.isArray(p.sections)) return "sections must be an array";
  const total = p.sections.reduce((n, s) => n + ((s.topics || []).length), 0);
  if (total === 0) return "no topics to render";
  return null;
}

let running = 0;
const waiting = [];

// Resolves when it is this request's turn. Rejects if the caller leaves first.
function takeTurn(signal) {
  if (running < MAX_RUNNING) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const next = () => {
      signal.removeEventListener("abort", leave);
      resolve();
    };
    const leave = () => {
      waiting.splice(waiting.indexOf(next), 1);
      reject(signal.reason);
    };
    waiting.push(next);
    signal.addEventListener("abort", leave, { once: true });
  });
}

// Hands the place to the next in line, or frees it.
function endTurn() {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

function runTectonic(dir, signal) {
  return new Promise((resolve, reject) => {
    // tectonic: offline (cached), no shell-escape (default). Untrusted TeX safe.
    const proc = spawn("tectonic", ["main.tex", "--outdir", dir, "--chatter", "minimal"], {
      cwd: dir,
      env: { ...process.env },
      signal, // kills the compile when the caller leaves
      killSignal: "SIGKILL",
    });
    let stderr = "";
    proc.stderr.on("data", (d) => (stderr += d.toString()));
    proc.stdout.on("data", () => {});
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.split("\n").slice(-20).join("\n")));
    });
  });
}

async function generate(payload, signal) {
  const err = validate(payload);
  if (err) return { status: 400, error: err };

  const { tex, snippets } = buildLatex(payload);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ref-"));
  try {
    await fs.mkdir(path.join(dir, "snippets"), { recursive: true });
    await fs.writeFile(path.join(dir, "main.tex"), tex, "utf8");
    await Promise.all(
      snippets.map((s) => fs.writeFile(path.join(dir, s.name), s.code, "utf8"))
    );
    await runTectonic(dir, signal);
    const pdf = await fs.readFile(path.join(dir, "main.pdf"));
    return { status: 200, pdf };
  } catch (e) {
    if (signal.aborted) throw e;
    // Extract line number from error message and dump context
    const lineMatch = e.message.match(/main\.tex:(\d+)/);
    if (lineMatch) {
      const errorLine = parseInt(lineMatch[1], 10);
      const texLines = tex.split("\n");
      const start = Math.max(0, errorLine - 10);
      const end = Math.min(texLines.length, errorLine + 5);
      console.error(`=== TeX ERROR at line ${errorLine} ===`);
      for (let i = start; i < end; i++) {
        const marker = i + 1 === errorLine ? " >>>" : "    ";
        console.error(`${marker} ${i + 1}: ${texLines[i]}`);
      }
      console.error("=== END TeX CONTEXT ===");
    }
    console.error("compile failed:", e.message);
    return { status: 500, error: "LaTeX compilation failed", details: e.message };
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }
  if (req.method === "POST" && req.url === "/generate") {
    if (!authorized(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const caller = new AbortController();
    res.on("close", () => caller.abort());
    try {
      const raw = await readBody(req);
      const payload = JSON.parse(raw);
      if (running >= MAX_RUNNING && waiting.length >= MAX_WAITING) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "busy" }));
        return;
      }
      await takeTurn(caller.signal);
      let result;
      try {
        result = await generate(payload, caller.signal);
      } finally {
        endTurn();
      }
      if (result.status === 200) {
        res.writeHead(200, {
          "Content-Type": "application/pdf",
          "Content-Length": result.pdf.length,
        });
        res.end(result.pdf);
      } else {
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: result.error, details: result.details }));
      }
    } catch (e) {
      if (caller.signal.aborted) return; // nobody is listening any more
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "bad request" }));
    }
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(PORT, HOST, () => console.log(`pdf-service listening on ${HOST}:${PORT}`));
