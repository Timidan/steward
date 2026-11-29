// One Steward run on the Sprite.
//   node run.js update [version]  update Memos (to the latest release by default), one checkpoint per step
//   node run.js undo              put back the machine as it was before the last kept update
//   node run.js resume            finish a run that a restore (or a crash) interrupted
//   node run.js fetch <version>   download a Memos build
const fs = require("fs"), http = require("http");
const { execFileSync, spawn } = require("child_process");
const { DatabaseSync } = require("node:sqlite");

const APP = "/home/sprite/apps/memos";
const DIR = "/tmp/steward"; // /tmp is outside the checkpoint, so the journal survives a restore
const RUN = `${DIR}/run.json`, UPDATING = `${DIR}/updating`, HISTORY = `${DIR}/history.jsonl`;
const DONE = ["kept", "undone", "failed", "current"];
const GATEWAY = "https://api.sprites.dev/v1/gateway";
// The person's saved requests: what their own tools call, and a read-only way to check it still works.
const SAVED = [{ name: "Save to Memos page", call: "POST /api/v1/memos", check: "/api/v1/memos?pageSize=1" }];

const sh = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" });
// Every network call gives up after a minute, so a stalled service can't keep a run (and its hold) alive.
const net = (url, opts = {}) => fetch(url, { signal: AbortSignal.timeout(60000), ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = () => { try { return JSON.parse(fs.readFileSync(RUN, "utf8")); } catch { return null; } };
const save = (run) => { fs.writeFileSync(RUN + ".tmp", JSON.stringify(run, null, 2)); fs.renameSync(RUN + ".tmp", RUN); };
const note = (run, text) => { run.log.push(`${new Date().toISOString().slice(11, 19)} ${text}`); save(run); };
const history = () => { try { return fs.readFileSync(HISTORY, "utf8").trim().split("\n").map(JSON.parse); } catch { return []; } };
const newer = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

const get = (path, port = 5230) => new Promise((res) => {
  const r = http.get({ host: "127.0.0.1", port, path, timeout: 5000 }, (x) => {
    let body = ""; x.on("data", (d) => (body += d)); x.on("end", () => res({ status: x.statusCode, body }));
  });
  r.on("timeout", () => r.destroy()); r.on("error", () => res({ status: 0, body: "" }));
});

// The Tasks API keeps the Sprite awake while a run works: PUT holds it for 5 minutes, DELETE lets it sleep.
const hold = (method) => new Promise((res) => {
  const r = http.request({ socketPath: "/.sprite/api.sock", path: "/v1/tasks/steward-run", method,
    headers: { host: "sprite", "content-type": "application/json" } }, (x) => { x.resume(); x.on("end", () => res(x.statusCode)); });
  r.on("error", () => res(0));
  r.end(method === "PUT" ? JSON.stringify({ expire: "5m" }) : undefined);
});

// Connectors: the gateway adds the credentials, so the Sprite never holds a Box or TypeSafe key.
async function connector(provider) {
  const list = await (await net(`${GATEWAY}/list`)).json();
  const c = list.connections.find((x) => x.provider === provider);
  if (!c) throw new Error(`no ${provider} connector for this Sprite`);
  return `${GATEWAY}/${provider}/${c.id}`;
}

function fetchBuild(v) {
  const dir = `${APP}/bin/${v}`;
  if (fs.existsSync(`${dir}/memos`)) return dir;
  const tag = v.startsWith("0.") ? `v${v}` : v; // 0.x tags carry a "v", calendar tags don't
  fs.mkdirSync(dir, { recursive: true });
  sh("curl", ["-fsSL", "-o", `${dir}/m.tgz`, `https://github.com/usememos/memos/releases/download/${tag}/memos_${v}_linux_amd64.tar.gz`]);
  sh("tar", ["-xzf", `${dir}/m.tgz`, "-C", dir]);
  fs.unlinkSync(`${dir}/m.tgz`);
  return dir;
}

async function healthy(seconds, port = 5230) {
  for (let i = 0; i < seconds * 2; i++) { if ((await get("/healthz", port)).status === 200) return true; await sleep(500); }
  return false;
}

async function facts() {
  let version = null;
  for (const p of ["/api/v1/instance/profile", "/api/instance/profile"]) { // 26.10 dropped /api/v1
    const r = await get(p);
    if (r.status === 200) { version = JSON.parse(r.body).version.replace(/^v/, ""); break; }
  }
  const db = new DatabaseSync(`${APP}/data/memos_prod.db`, { readOnly: true });
  const notes = db.prepare("select count(*) as n from memo").get().n;
  db.close();
  const saved = [];
  for (const s of SAVED) saved.push({ name: s.name, check: s.check, status: (await get(s.check)).status });
  return { health: (await get("/healthz")).status, version, notes, saved };
}

const checks = (b, a, to) => [
  { name: "Memos answers", ok: a.health === 200, detail: `healthz ${a.health}` },
  { name: `Runs ${to}`, ok: a.version === to, detail: `version ${a.version}` },
  { name: "All notes there", ok: a.notes === b.notes, detail: `${a.notes} of ${b.notes}` },
  ...a.saved.map((s) => ({ name: `${s.name} works`, ok: s.status === 200, detail: `GET ${s.check} → ${s.status}` })),
];

// Memos says itself when a build needs an earlier step first. Ask each build on a copy of the data.
async function refusal(v) {
  const tmp = `${DIR}/preflight`;
  fs.rmSync(tmp, { recursive: true, force: true });
  sh("cp", ["-a", `${APP}/data`, tmp]);
  const p = spawn(`${fetchBuild(v)}/memos`, ["--addr", "127.0.0.1", "--port", "5299", "--data", tmp]);
  let out = "";
  p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
  const ended = new Promise((r) => p.on("exit", r));
  for (let i = 0; i < 30 && p.exitCode === null; i++) { if ((await get("/healthz", 5299)).status === 200) break; await sleep(500); }
  p.kill(); await ended;
  fs.rmSync(tmp, { recursive: true, force: true });
  const m = out.match(/First upgrade to v?(\d+\.\d+\.\d+)/i);
  return m ? m[1] : null;
}

// Jev reads the notes of every release on the way and says which saved requests each one breaks.
async function risks(releases) {
  const jev = await connector("typesafe");
  const found = [];
  for (const r of releases) {
    const questions = Object.fromEntries(SAVED.map((s, i) => [`q${i}`,
      { type: "noul", instructions: `After this update, would a client that calls ${s.call} stop working?` }]));
    const res = await net(`${jev}/v1/systemone`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "jev-latest", state: `Release notes for Memos ${r.version}:\n\n${r.notes}`, questions }) });
    const out = await res.json();
    SAVED.forEach((s, i) => found.push({ release: r.version, request: s.name, p: out.answers[`q${i}`].noul }));
  }
  return found;
}

function report(run) {
  const n = run.before?.notes;
  if (run.state === "current") return `Memos is up to date (${run.from}).`;
  if (run.state === "failed") return `Nothing changed. ${run.error || ""}`.trim();
  if (run.kind === "undo") return `I put Memos back to ${run.restored.version}, as it was before the update of ${run.undid.slice(0, 16).replace("T", " ")} UTC. ${run.restored.notes} notes are there${run.restored.notes < n ? `, ${n - run.restored.notes} written since then are gone` : ""}.`;
  const kept = run.steps.filter((s) => s.result === "kept").map((s) => s.to);
  if (run.state === "kept") return `Memos is on ${run.to}. I updated it in ${kept.length} step${kept.length > 1 ? "s" : ""} (${kept.join(", ")}), checked each one, and all ${run.after.notes} notes are there.`;
  const bad = run.steps.find((s) => s.result !== "kept");
  const broke = bad.checks ? `broke your ${bad.checks.filter((c) => !c.ok).map((c) => `${c.name.replace(/ works$/, "")} (${c.detail})`).join(", ")}` : "was interrupted";
  const warned = (run.risks || []).filter((r) => r.p >= 0.5).map((r) => r.release);
  return [`Memos ${bad.to} ${broke}.`,
    warned.length ? `The ${warned.join(", ")} release notes warned about it, so I tried it under a checkpoint first.` : "",
    `I undid it, so Memos runs ${run.restored.version}${kept.length ? `, which passed every check` : ""}, and all ${run.restored.notes} notes are there.`,
    bad.checks ? `Fix your ${bad.checks.filter((c) => !c.ok).map((c) => c.name.replace(/ works$/, "")).join(" and ")} for Memos ${bad.to}, then press Update again.` : ""].filter(Boolean).join(" ");
}

// A copy of the notes and the report leave the machine: checkpoints disappear with the Sprite.
async function toBox(run) {
  const box = await connector("box");
  let r = await net(`${box}/2.0/folders`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Steward", parent: { id: "0" } }) });
  let j = await r.json();
  const folder = r.status === 201 ? j.id : [].concat(j.context_info.conflicts)[0].id;
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", "");
  const snap = `${DIR}/snapshot.db`;
  fs.rmSync(snap, { force: true });
  const db = new DatabaseSync(`${APP}/data/memos_prod.db`);
  db.exec(`VACUUM INTO '${snap}'`); db.close();
  const files = [[`${stamp} report.txt`, Buffer.from(`${run.report}\n\n${run.log.join("\n")}\n`)], [`${stamp} memos.db`, fs.readFileSync(snap)]];
  for (const [name, buf] of files) {
    const fd = new FormData();
    fd.append("attributes", JSON.stringify({ name, parent: { id: folder } }));
    fd.append("file", new Blob([buf]), name);
    r = await net(`${box}/upload/files/content`, { method: "POST", body: fd });
    if (r.status !== 201) throw new Error(`Box upload ${r.status}`);
  }
  return files.map(([name]) => `Steward/${name}`);
}

async function finish(run) {
  run.report = report(run);
  note(run, run.report);
  if (!["failed", "current"].includes(run.state)) {
    try { run.box = await toBox(run); note(run, `Copied the notes and this report to Box: ${run.box.join(", ")}`); }
    catch (e) { note(run, `Box copy failed: ${e.message}`); }
  }
  run.finished = new Date().toISOString();
  save(run);
  fs.appendFileSync(HISTORY, JSON.stringify(run) + "\n");
  fs.rmSync(UPDATING, { force: true });
  await hold("DELETE");
  process.exit(0);
}

// The restore kills this process, so the journal must already say what to do next.
function restore(run, checkpoint) {
  run.state = "restoring";
  run.checkpoint = checkpoint;
  note(run, `Restoring checkpoint ${checkpoint}`);
  sh("sprite-env", ["checkpoints", "restore", checkpoint]);
  return sleep(60000); // the platform restarts the Sprite; resume takes over
}

function begin(kind) {
  fs.mkdirSync(DIR, { recursive: true });
  const run = { kind, started: new Date().toISOString(), state: "running", log: [] };
  save(run);
  setInterval(() => hold("PUT"), 60000);
  return run;
}

async function update(target) {
  const run = begin("update");
  try {
    const now = await facts();
    run.from = now.version;
    const list = await (await net("https://api.github.com/repos/usememos/memos/releases?per_page=30")).json();
    const releases = list.filter((r) => !r.prerelease && !r.draft)
      .map((r) => ({ version: r.tag_name.replace(/^v/, ""), notes: r.body || "" }))
      .filter((r) => /^\d+\.\d+\.\d+$/.test(r.version)).sort((a, b) => newer(a.version, b.version));
    run.to = target || releases[releases.length - 1].version;
    if (!/^\d+\.\d+\.\d+$/.test(run.to)) throw new Error(`not a version: ${run.to}`);
    if (newer(run.to, run.from) <= 0) { run.state = "current"; return finish(run); }
    note(run, `Memos ${run.to} is out; this Sprite runs ${run.from}`);

    run.path = [run.to];
    for (let need; (need = await refusal(run.path[0])) && run.path.length < 5;) {
      note(run, `Memos ${run.path[0]} says to install ${need} first`);
      run.path.unshift(need);
    }
    note(run, `Path: ${run.from} → ${run.path.join(" → ")}`);
    try {
      run.risks = await risks(releases.filter((r) => newer(r.version, run.from) > 0 && newer(r.version, run.to) <= 0));
      const flagged = run.risks.filter((r) => r.p >= 0.5);
      note(run, flagged.length ? `Jev: ${flagged.map((r) => `${r.release} may break ${r.request} (${r.p.toFixed(2)})`).join("; ")}`
        : `Jev read ${run.risks.length / SAVED.length} release notes: no saved request at risk`);
    } catch (e) { note(run, `Jev did not answer: ${e.message}`); }

    fs.writeFileSync(UPDATING, run.to);
    run.steps = [];
    for (const to of run.path) {
      const dir = fetchBuild(to);
      const step = { to, before: await facts() };
      run.before ||= step.before;
      const out = sh("sprite-env", ["checkpoints", "create", "--comment", `Before Memos ${to}`]);
      step.checkpoint = out.match(/Checkpoint (v\d+) created/)[1];
      run.steps.push(step);
      run.state = "installing";
      run.checkpoint = step.checkpoint;
      note(run, `Checkpoint ${step.checkpoint}, then install ${to}`);
      sh("sprite-env", ["services", "stop", "memos"]);
      sh("ln", ["-sfn", dir, `${APP}/current`]);
      sh("sprite-env", ["services", "start", "memos"]);
      await healthy(30);
      run.after = step.after = await facts();
      step.checks = checks(step.before, step.after, to);
      const failed = step.checks.filter((c) => !c.ok);
      if (failed.length) {
        step.result = "undone";
        note(run, `${to} failed: ${failed.map((c) => `${c.name} (${c.detail})`).join("; ")}`);
        return restore(run, step.checkpoint);
      }
      step.result = "kept";
      note(run, `Kept ${to}`);
    }
    run.state = "kept";
    return finish(run);
  } catch (e) {
    run.error = e.message.split("\n")[0];
    note(run, `Error: ${run.error}`);
    if (run.state === "installing") return restore(run, run.checkpoint);
    run.state = "failed"; // nothing was changed yet, or the restore itself would not start
    return finish(run);
  }
}

async function undo() {
  const last = history().reverse().find((r) => r.kind === "update" && r.steps?.some((s) => s.result === "kept"));
  const run = begin("undo");
  if (!last) { run.state = "failed"; run.error = "No kept update to undo."; return finish(run); }
  run.before = await facts();
  run.undid = last.started;
  fs.writeFileSync(UPDATING, "undo");
  return restore(run, last.steps[0].checkpoint);
}

async function resume() {
  const run = read();
  if (!run || DONE.includes(run.state)) return;
  await hold("PUT");
  setInterval(() => hold("PUT"), 60000);
  if (run.state === "installing") { note(run, "Interrupted mid-update"); return restore(run, run.checkpoint); }
  if (run.state === "running") { run.state = "failed"; run.error = "Interrupted before any change."; return finish(run); }
  await healthy(60); // state "restoring": the machine is back, check what came back
  run.restored = await facts();
  run.state = "undone";
  note(run, `Back on Memos ${run.restored.version}, ${run.restored.notes} notes`);
  return finish(run);
}

module.exports = { fetchBuild, healthy, read, history, facts, DONE, DIR };

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  const forget = async () => [RUN, HISTORY, UPDATING, `${DIR}/run.log`, `${DIR}/snapshot.db`].forEach((f) => fs.rmSync(f, { force: true }));
  const jobs = { update: () => update(arg), undo, resume, forget, fetch: async () => console.log(fetchBuild(arg)) };
  (jobs[cmd] || (() => Promise.reject(new Error(`unknown command ${cmd}`))))().catch((e) => { console.error(e); process.exit(1); });
}
