// Steward's front: owns the Sprite's web port, serves /steward, forwards everything else to Memos,
// and answers 503 while an update runs.
const http = require("http"), fs = require("fs"), { spawn } = require("child_process");
const { read, DONE, DIR } = require("./run.js");

fs.mkdirSync(DIR, { recursive: true });
const start = (...args) => {
  const out = fs.openSync(`${DIR}/run.log`, "a");
  spawn(process.execPath, [`${__dirname}/run.js`, ...args], { detached: true, stdio: ["ignore", out, out] }).unref();
};

// A restore restarts this service. Finish whatever run it interrupted.
const last = read();
if (last && !DONE.includes(last.state)) start("resume");

function page(run) {
  if (!run) return "Steward has not run yet.\n";
  const lines = [`Memos ${run.to}: ${run.state}`, ""];
  for (const c of run.checks || []) lines.push(`${c.ok ? "pass" : "FAIL"}  ${c.name}  (${c.detail})`);
  return lines.concat("", ...run.log, "").join("\n");
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/steward/run" && req.method === "POST") {
    const to = url.searchParams.get("to") || "";
    const run = read();
    if (!/^\d+\.\d+\.\d+$/.test(to)) { res.writeHead(400); return res.end("Give a version, e.g. ?to=0.31.0\n"); }
    if (run && !DONE.includes(run.state)) { res.writeHead(409); return res.end("A run is already going.\n"); }
    // Take the hold before replying: once the reply is sent, the Sprite may pause before the run can take it.
    const hold = http.request({ socketPath: "/.sprite/api.sock", path: "/v1/tasks/steward-run", method: "PUT",
      headers: { host: "sprite", "content-type": "application/json" } }, (r) => {
      r.resume();
      r.on("end", () => { start(to); res.writeHead(202); res.end(`Updating Memos to ${to}. Follow it at /steward\n`); });
    });
    hold.on("error", () => { res.writeHead(500); res.end("Could not keep the Sprite awake.\n"); });
    return hold.end(JSON.stringify({ expire: "5m" }));
  }
  if (url.pathname === "/steward/run.json") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(read()));
  }
  if (url.pathname === "/steward") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    return res.end(page(read()));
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
