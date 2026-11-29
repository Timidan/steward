// node setup.js <sprite-url>: on a fresh Sprite, install Memos 0.30.0 with an owner account, closed sign-up
// and sample notes, then Steward's front on the web port. Safe to run again.
const fs = require("fs"), crypto = require("crypto");
const { execFileSync } = require("child_process");
const { fetchBuild, healthy } = require("./run.js");

const URL_ = process.argv[2];
const APP = "/home/sprite/apps/memos", H = "http://127.0.0.1:5230";
const sh = (...a) => execFileSync(a[0], a.slice(1), { encoding: "utf8" });
const services = () => sh("sprite-env", "services", "list");
const api = async (method, path, body, token) => {
  const r = await fetch(H + path, { method, body: body && JSON.stringify(body),
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) } });
  return { status: r.status, json: await r.json().catch(() => null) };
};

const NOTES = [
  "Reading: Pride and Prejudice, ch. 1. The whole plot is in the first line. #reading",
  "Reading: Moby-Dick, ch. 1. Ishmael goes to sea whenever he feels low. #reading",
  "Reading: Frankenstein, letter 1. The story opens as letters home from St Petersburg. #reading",
  "To read next: The Count of Monte Cristo (Project Gutenberg 1184). #reading",
  "Saved link: https://www.gutenberg.org/ebooks/1342, Pride and Prejudice for free. Moved here from Pocket. #reading",
  "Recipe: jollof rice. Blend tomatoes, peppers and onion. Fry the paste until the oil rises, then rice, stock, low heat and a foil lid. #recipes",
  "Recipe: puff-puff. Flour, sugar, yeast, warm water and a pinch of nutmeg. Rest an hour, fry in spoonfuls. #recipes",
  "Recipe: pepper soup. Goat meat, pepper soup spice, scent leaf at the end. #recipes",
  "Garden: basil wants sun and hates cold nights. Bring the pot in after October. #home",
  "Idea: label the spice jars by the dish, not the spice. #home",
  "Moving off Google Keep: export, import here, check the tags came across. #home",
  "Memos updates itself now. Steward checks each update and undoes any that breaks something. #home",
];

(async () => {
  if (!/^https:\/\/[a-z0-9.-]+$/.test(URL_ || "")) throw new Error("usage: node setup.js https://<sprite-url>");
  const dir = fetchBuild("0.30.0");
  if (!fs.existsSync(`${APP}/current`)) sh("ln", "-sfn", dir, `${APP}/current`);
  fs.mkdirSync(`${APP}/data`, { recursive: true });
  if (!/\bmemos\b/.test(services())) {
    sh("sprite-env", "services", "create", "memos", "--cmd", `${APP}/current/memos`, "--args",
      ["--addr", "127.0.0.1", "--port", "5230", "--data", `${APP}/data`, "--instance-url", URL_].join(","), "--no-stream");
  }
  if (!(await healthy(30))) throw new Error("Memos did not start");

  // The first account becomes the owner. Its password stays on the Sprite.
  const pwFile = `${APP}/owner.txt`;
  if (!fs.existsSync(pwFile)) {
    fs.writeFileSync(pwFile, crypto.randomBytes(18).toString("base64url"), { mode: 0o600 });
    const r = await api("POST", "/api/v1/users", { username: "reader", password: fs.readFileSync(pwFile, "utf8"), role: "HOST" });
    console.log("owner account:", r.status);
  }
  const s = await api("POST", "/api/v1/auth/signin", { passwordCredentials: { username: "reader", password: fs.readFileSync(pwFile, "utf8") } });
  const token = s.json.accessToken;

  // 0.30.0 lets anyone sign up by default. Close it before the URL is ever public.
  const g = await api("PATCH", "/api/v1/instance/settings/GENERAL?updateMask=disallow_user_registration",
    { name: "instance/settings/GENERAL", generalSetting: { disallowUserRegistration: true } }, token);
  const stranger = await api("POST", "/api/v1/users", { username: "stranger", password: crypto.randomBytes(12).toString("hex") });
  console.log("sign-up closed:", g.status, "| stranger sign-up:", stranger.status);
  if (stranger.status === 200) throw new Error("sign-up is still open");

  const have = (await api("GET", "/api/v1/memos?pageSize=50")).json?.memos?.length || 0;
  if (!have) for (const content of NOTES) await api("POST", "/api/v1/memos", { content, visibility: "PUBLIC" }, token);
  console.log("public notes:", (await api("GET", "/api/v1/memos?pageSize=50")).json?.memos?.length);

  // The owner's key for Steward's buttons: open /steward?key=<owner-key>. Without it the page is read-only.
  const keyFile = `${__dirname}/owner-key`;
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(18).toString("base64url"), { mode: 0o600 });

  if (!/\bfront\b/.test(services())) {
    sh("sprite-env", "services", "create", "front", "--cmd", process.execPath, "--args", `${__dirname}/server.js`,
      "--http-port", "8080", "--no-stream");
  } else { // load the new code
    sh("sprite-env", "services", "stop", "front");
    sh("sprite-env", "services", "start", "front");
  }
  await new Promise((r) => setTimeout(r, 1500));
  console.log("front:", (await fetch("http://127.0.0.1:8080/steward").then((r) => r.status).catch(() => 0)));
})().catch((e) => { console.error(e.message); process.exit(1); });
