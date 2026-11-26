// One Steward run on the Sprite.
//   node run.js <version>   update Memos to <version> under a checkpoint; keep it or restore the checkpoint
//   node run.js resume      finish a run that a restore (or a crash) interrupted
//   node run.js fetch <v>   download a Memos build
const fs = require("fs"), http = require("http");
const { execFileSync } = require("child_process");
const { DatabaseSync } = require("node:sqlite");

const APP = "/home/sprite/apps/memos";
const DIR = "/tmp/steward"; // /tmp is outside the checkpoint, so the run's journal survives a restore
const RUN = `${DIR}/run.json`, UPDATING = `${DIR}/updating`, HISTORY = `${DIR}/history.jsonl`;
const DONE = ["kept", "undone", "failed"];
// The person's saved requests, replayed read-only after an update.
const SAVED = [{ name: "Save to Memos page", path: "/api/v1/memos?pageSize=1" }];

const sh = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = () => { try { return JSON.parse(fs.readFileSync(RUN, "utf8")); } catch { return null; } };
const save = (run) => { fs.writeFileSync(RUN + ".tmp", JSON.stringify(run, null, 2)); fs.renameSync(RUN + ".tmp", RUN); };
const note = (run, text) => { run.log.push(`${new Date().toISOString().slice(11, 19)} ${text}`); save(run); };

const get = (path) => new Promise((res) => {
  const r = http.get({ host: "127.0.0.1", port: 5230, path, timeout: 5000 }, (x) => {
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

async function healthy(seconds) {
  for (let i = 0; i < seconds; i++) { if ((await get("/healthz")).status === 200) return true; await sleep(1000); }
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
  for (const s of SAVED) saved.push({ name: s.name, path: s.path, status: (await get(s.path)).status });
  return { health: (await get("/healthz")).status, version, notes, saved };
}

const checks = (b, a, to) => [
  { name: "Memos answers", ok: a.health === 200, detail: `healthz ${a.health}` },
  { name: `Runs ${to}`, ok: a.version === to, detail: `version ${a.version}` },
  { name: "All notes there", ok: a.notes === b.notes, detail: `${a.notes} of ${b.notes}` },
  ...a.saved.map((s) => ({ name: `${s.name} still works`, ok: s.status === 200, detail: `GET ${s.path} → ${s.status}` })),
];

async function finish(run) {
  run.finished = new Date().toISOString();
  save(run);
  fs.appendFileSync(HISTORY, JSON.stringify(run) + "\n");
  fs.rmSync(UPDATING, { force: true });
  await hold("DELETE");
  process.exit(0);
}

// The restore kills this process, so the journal must already say what to do next.
function restore(run) {
  run.state = "restoring";
  note(run, `Restoring checkpoint ${run.checkpoint}`);
  sh("sprite-env", ["checkpoints", "restore", run.checkpoint]);
  return sleep(60000); // the platform restarts the Sprite; resume takes over
}

async function update(to) {
  if (!/^\d+\.\d+\.\d+$/.test(to || "")) throw new Error(`not a version: ${to}`);
  fs.mkdirSync(DIR, { recursive: true });
  const run = { to, started: new Date().toISOString(), state: "running", log: [] };
  save(run);
  setInterval(() => hold("PUT"), 60000);
  try {
    note(run, `Downloading Memos ${to}`);
    const dir = fetchBuild(to);
    fs.writeFileSync(UPDATING, to);
    run.before = await facts();
    const out = sh("sprite-env", ["checkpoints", "create", "--comment", `Before Memos ${to}`]);
    run.checkpoint = out.match(/Checkpoint (v\d+) created/)[1];
    run.state = "installing";
    note(run, `Checkpoint ${run.checkpoint}: Memos ${run.before.version}, ${run.before.notes} notes`);
    sh("sprite-env", ["services", "stop", "memos"]);
    sh("ln", ["-sfn", dir, `${APP}/current`]);
    sh("sprite-env", ["services", "start", "memos"]);
    await healthy(30);
    run.after = await facts();
    run.checks = checks(run.before, run.after, to);
    const failed = run.checks.filter((c) => !c.ok);
    if (!failed.length) { run.state = "kept"; note(run, `Kept Memos ${to}`); return finish(run); }
    note(run, `Failed: ${failed.map((c) => `${c.name} (${c.detail})`).join("; ")}`);
    return restore(run);
  } catch (e) {
    note(run, `Error: ${e.message.split("\n")[0]}`);
    if (run.checkpoint && run.state !== "restoring") return restore(run);
    run.state = "failed"; // nothing was changed yet, or the restore itself would not start
    return finish(run);
  }
}

async function resume() {
  const run = read();
  if (!run || DONE.includes(run.state)) return;
  await hold("PUT");
  setInterval(() => hold("PUT"), 60000);
  if (run.state === "installing") { note(run, "Interrupted mid-update"); return restore(run); }
  if (run.state === "running") { run.state = "failed"; note(run, "Interrupted before any change"); return finish(run); }
  await healthy(60); // state "restoring": the machine is back, check what came back
  run.restored = await facts();
  run.state = "undone";
  note(run, `Back on Memos ${run.restored.version}, ${run.restored.notes} of ${run.before.notes} notes`);
  return finish(run);
}

module.exports = { fetchBuild, healthy, read, DONE, DIR };

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  const job = cmd === "resume" ? resume() : cmd === "fetch" ? Promise.resolve(console.log(fetchBuild(arg))) : update(cmd);
  job.catch((e) => { console.error(e); process.exit(1); });
}
