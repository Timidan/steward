// Steward's front: owns the Sprite's web port, serves /steward, forwards everything else to Memos,
// and answers 503 while an update runs.
const http = require("http"), fs = require("fs"), crypto = require("crypto"), { spawn } = require("child_process");
const { read, history, facts, DONE, DIR } = require("./run.js");
const KEY_FILE = `${__dirname}/owner-key`;

fs.mkdirSync(DIR, { recursive: true });
const start = (...args) => {
  const out = fs.openSync(`${DIR}/run.log`, "a");
  spawn(process.execPath, [`${__dirname}/run.js`, ...args], { detached: true, stdio: ["ignore", out, out] }).unref();
};

// A restore restarts this service. Finish whatever run it interrupted.
const last = read();
if (last && !DONE.includes(last.state)) start("resume");

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const isOwner = (key) => {
  try {
    const want = Buffer.from(fs.readFileSync(KEY_FILE, "utf8").trim()), got = Buffer.from(key || "");
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch { return false; }
};
const cookieKey = (req) => (req.headers.cookie || "").match(/(?:^|;\s*)steward_key=([^;]+)/)?.[1];
const when = (iso) => iso ? iso.slice(0, 16).replace("T", " ") + " UTC" : "";

const CSS = `
:root{--bg:#f6f4ef;--ink:#1d1c1a;--muted:#6b675f;--line:#dcd7cc;--act:#1f4d3a;--bad:#9a2e1f;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#161614;--ink:#ecE8df;--muted:#9c978c;--line:#34322d;--act:#8fc7a8;--bad:#e58a78;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans","Helvetica Neue",Arial,sans-serif}
main{max-width:44rem;margin:0 auto;padding:2.5rem 1rem 4rem}
header{display:flex;justify-content:space-between;align-items:baseline;gap:1rem;flex-wrap:wrap}
h1{font-size:1.25rem;margin:0}header p{margin:.2rem 0 0;color:var(--muted)}a{color:var(--act)}
.report{font:1.35rem/1.5 Charter,"Bitstream Charter","Sitka Text",Cambria,serif;margin:2.25rem 0 1.5rem}
.version{font-variant-numeric:tabular-nums}
form{display:flex;gap:.75rem;flex-wrap:wrap;margin:0 0 2.5rem}
button{font:inherit;padding:.6rem 1.1rem;border-radius:6px;border:1px solid var(--act);background:var(--act);color:var(--bg);cursor:pointer}
button.quiet{background:transparent;color:var(--act)}button:disabled{opacity:.45;cursor:default}
button:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
h2{font-size:1rem;margin:2.25rem 0 .5rem}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
td,th{text-align:left;padding:.45rem .5rem .45rem 0;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:600;color:var(--muted)}.bad{color:var(--bad)}.muted{color:var(--muted)}
code,pre{font:.85rem/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}pre{white-space:pre-wrap;color:var(--muted)}
ul{padding-left:1.1rem;margin:.25rem 0}`;

async function page(key) {
  const run = read(), owner = isOwner(key), busy = run && !run.finished;
  const now = busy ? null : await facts().catch(() => null);
  const report = !run ? "Steward has not run yet." : busy ? `Working: ${esc(run.log[run.log.length - 1] || "starting")}` : esc(run.report);
  const steps = (run?.steps || []).map((s) => `<tr><td class="version">${esc(s.to)}</td><td><code>${esc(s.checkpoint)}</code></td>
    <td class="${s.result === "undone" ? "bad" : ""}">${esc(s.result || "installing")}</td>
    <td><ul>${(s.checks || []).map((c) => `<li class="${c.ok ? "" : "bad"}">${esc(c.name)}: ${esc(c.detail)}</li>`).join("")}</ul></td></tr>`).join("");
  const risks = (run?.risks || []).map((r) => `<tr><td class="version">${esc(r.release)}</td><td>${esc(r.request)}</td>
    <td class="${r.p >= 0.5 ? "bad" : ""}">${r.p >= 0.5 ? "may break" : "fine"} (${r.p.toFixed(2)})</td></tr>`).join("");
  const past = history().reverse().filter((r) => r.started !== run?.started).slice(0, 8).map((r) => `<tr><td>${esc(when(r.started))}</td><td>${esc(r.kind)}</td>
    <td class="${r.state === "undone" ? "bad" : ""}">${esc(r.state)}</td><td>${esc(r.report)}</td></tr>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Steward</title><style>${CSS}</style></head><body><main>${busy ? `<script>
// Reload on each new log line. Polling rides out the few seconds a restore takes the Sprite away.
(function poll(){setTimeout(async()=>{try{const j=await(await fetch("/steward/run.json",{cache:"no-store"})).json();
if(!j||j.finished||j.log.length!==${run.log.length})return location.reload()}catch(e){}poll()},1500)})();</script>` : ""}
<header><div><h1>Steward</h1><p>Updates your self-hosted Memos and undoes any update that breaks it.</p></div>
<p><span class="version">${now?.version ? `Memos ${esc(now.version)}` : "Memos updating"}</span> · <a href="/">Open Memos</a></p></header>
<p class="report">${report}</p>
${owner ? `<form method="post"><button formaction="/steward/update" ${busy ? "disabled" : ""}>Update Memos</button>
<button class="quiet" formaction="/steward/undo" ${busy ? "disabled" : ""}>Undo last update</button></form>` : ""}
${steps ? `<h2>Steps, each under a whole-machine checkpoint</h2><table><tr><th>Version</th><th>Checkpoint</th><th>Result</th><th>Checks</th></tr>${steps}</table>` : ""}
${risks ? `<h2>Release notes read by Jev</h2><table><tr><th>Release</th><th>Saved request</th><th>Jev</th></tr>${risks}</table>` : ""}
${run?.box ? `<h2>Copied to Box</h2><ul>${run.box.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}
${run ? `<h2>Log</h2><pre>${esc(run.log.join("\n"))}</pre>` : ""}
${past ? `<h2>Earlier runs</h2><table><tr><th>Started</th><th>Run</th><th>Result</th><th>Report</th></tr>${past}</table>` : ""}
</main></body></html>`;
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (req.method === "POST" && ["/steward/update", "/steward/undo"].includes(url.pathname)) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const key = cookieKey(req) || new URLSearchParams(body).get("key");
    const run = read();
    if (!isOwner(key)) { res.writeHead(403); return res.end("Only the owner can do that.\n"); }
    if (run && !DONE.includes(run.state)) { res.writeHead(409); return res.end("A run is already going.\n"); }
    const to = url.searchParams.get("to");
    if (to && !/^\d+\.\d+\.\d+$/.test(to)) { res.writeHead(400); return res.end("Not a version.\n"); }
    // Take the hold before replying: once the reply is sent, the Sprite may pause before the run can take it.
    const hold = http.request({ socketPath: "/.sprite/api.sock", path: "/v1/tasks/steward-run", method: "PUT",
      headers: { host: "sprite", "content-type": "application/json" } }, (r) => {
      r.resume();
      r.on("end", () => {
        url.pathname === "/steward/undo" ? start("undo") : start("update", ...(to ? [to] : []));
        res.writeHead(303, { location: "/steward" });
        res.end();
      });
    });
    hold.on("error", () => { res.writeHead(500); res.end("Could not keep the Sprite awake.\n"); });
    return hold.end(JSON.stringify({ expire: "5m" }));
  }
  if (url.pathname === "/steward/run.json") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(read()));
  }
  if (url.pathname === "/steward") {
    const key = url.searchParams.get("key");
    if (key && isOwner(key)) { // swap the key in the address for a cookie, so it never shows on screen
      res.writeHead(303, { location: "/steward",
        "set-cookie": `steward_key=${key}; Path=/steward; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000` });
      return res.end();
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return res.end(await page(cookieKey(req)));
  }
  if (fs.existsSync(`${DIR}/updating`)) {
    res.writeHead(503, { "retry-after": "30", "content-type": "text/plain" });
    return res.end("Updating Memos, back in a minute.\n");
  }
  const up = http.request({ host: "127.0.0.1", port: 5230, path: req.url, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on("error", () => { res.writeHead(502, { "content-type": "text/plain" }); res.end("Memos is not answering.\n"); });
  req.pipe(up);
}).listen(8080, "0.0.0.0");
