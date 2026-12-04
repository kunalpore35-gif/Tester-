// Deploy BLINK Notes Studio v1 (keyless test) to Cloudflare Pages (Direct Uploads).
// Free tier only. Run: node deploy.mjs
//
// Same flow as the anime-verse-ads / hentafox-ads deploys:
//   1. Stage the public files (note-studio.html -> index.html + note-studio.html,
//      sample.html, assets/) into /tmp/blink-notes-studio-test-public/
//      and hash them with wrangler's content hash:
//      blake3(base64(content) + extension).hex.slice(0, 32)
//   2. Via `cloudflare execute`: create the Pages project if missing, set the
//      compatibility date, fetch a short-lived upload JWT (saved to a file
//      with --json-output-file so it never prints).
//   3. Via curl + JWT: check-missing -> upload missing assets -> upsert-hashes.
//   4. Via `cloudflare execute`: create the deployment (manifest + _worker.js),
//      then poll until it succeeds.
//   5. Print the live URL.
//
// The upload JWT is read from its file, passed to curl through an environment
// variable, and the file is deleted right after use. It is never printed.
// No KV, no env vars, no secrets — the backend is fully keyless.

import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { blake3 } from "@noble/hashes/blake3.js";

const PROJECT = "blink-notes-studio-test";
const ROOT = path.dirname(new URL(import.meta.url).pathname);
const PUBLIC_DIR = "/tmp/blink-notes-studio-test-public";
const CF = "/opt/hatch/bin/cloudflare";
const API = "https://api.cloudflare.com/client/v4";

const CONTENT_TYPES = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
};

function listFiles(dir, base = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, rel));
    else if (entry.isFile()) out.push({ rel, full });
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

function pagesHash(buf, rel) {
  const ext = path.extname(rel).slice(1);
  const input = buf.toString("base64") + ext;
  return Buffer.from(blake3(Buffer.from(input, "utf8"))).toString("hex").slice(0, 32);
}

function run(cmd, env = {}) {
  return execSync(cmd, { encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
}

// The execute tool's --json-output-file saves the tool wrapper:
// {"content":[{"text":"<the returned JSON as a string>"}]} — unwrap it.
function readExecuteResult(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === "string") {
    try { return JSON.parse(raw.content[0].text); } catch { return { _rawText: raw.content[0].text }; }
  }
  return raw;
}

// --- Phase 0: stage the public files ------------------------------------------
console.log("== Phase 0: staging public files ==");
fs.rmSync(PUBLIC_DIR, { recursive: true, force: true });
fs.mkdirSync(path.join(PUBLIC_DIR, "assets", "covers"), { recursive: true });
fs.copyFileSync(path.join(ROOT, "note-studio.html"), path.join(PUBLIC_DIR, "index.html"));
fs.copyFileSync(path.join(ROOT, "note-studio.html"), path.join(PUBLIC_DIR, "note-studio.html"));
fs.copyFileSync(path.join(ROOT, "sample.html"), path.join(PUBLIC_DIR, "sample.html"));
fs.copyFileSync(path.join(ROOT, "assets", "template.jpg"), path.join(PUBLIC_DIR, "assets", "template.jpg"));
for (const cover of ["cover-physics.jpg", "cover-chemistry.jpg", "cover-maths.jpg", "cover-biology.jpg"]) {
  fs.copyFileSync(path.join(ROOT, "assets", "covers", cover), path.join(PUBLIC_DIR, "assets", "covers", cover));
}
console.log("  staged:", listFiles(PUBLIC_DIR).map((f) => f.rel).join(", "));

// --- Phase 1: manifest -------------------------------------------------------
console.log("== Phase 1: hashing public files ==");
const files = listFiles(PUBLIC_DIR);
const manifest = {};
const fileInfo = [];
for (const f of files) {
  const buf = fs.readFileSync(f.full);
  const hash = pagesHash(buf, f.rel);
  manifest[`/${f.rel}`] = hash;
  fileInfo.push({ rel: f.rel, hash, contentType: CONTENT_TYPES[path.extname(f.rel)] || "application/octet-stream", base64: buf.toString("base64") });
  console.log(`  /${f.rel} -> ${hash}`);
}
fs.writeFileSync("/tmp/blink-notes-studio-test-manifest.json", JSON.stringify(manifest, null, 2));

// --- Phase 2: project setup + upload JWT (via execute) ------------------------
console.log("== Phase 2: project setup + upload token ==");
const setupCode = [
  "async () => {",
  `  const projectName = ${JSON.stringify(PROJECT)};`,
  "  let project;",
  "  try {",
  "    project = await cloudflare.request({ method: \"GET\", path: \"/accounts/\" + accountId + \"/pages/projects/\" + projectName });",
  "  } catch (e) {",
  "    if (String(e).includes(\"404\") || String(e).includes(\"8000007\")) {",
  "      project = await cloudflare.request({ method: \"POST\", path: \"/accounts/\" + accountId + \"/pages/projects\", body: { name: projectName, production_branch: \"main\" } });",
  "    } else { throw e; }",
  "  }",
  "  const patched = await cloudflare.request({ method: \"PATCH\", path: \"/accounts/\" + accountId + \"/pages/projects/\" + projectName, body: { deployment_configs: { production: { compatibility_date: \"2026-11-28\" }, preview: { compatibility_date: \"2026-11-28\" } } } });",
  "  const tok = await cloudflare.request({ method: \"GET\", path: \"/accounts/\" + accountId + \"/pages/projects/\" + projectName + \"/upload-token\" });",
  "  return { projectName, projectSubdomain: (project.result || project).subdomain, jwt: (tok.result || tok).jwt };",
  "}",
].join("\n");
fs.writeFileSync("/tmp/blink-notes-studio-test-setup-args.json", JSON.stringify({ code: setupCode }));
run(`${CF} execute --arguments-json "$(cat /tmp/blink-notes-studio-test-setup-args.json)" --json-output-file /tmp/blink-notes-studio-test-setup.json`);
const setup = readExecuteResult("/tmp/blink-notes-studio-test-setup.json");
const jwt = setup.jwt || setup.result?.jwt;
if (!jwt) {
  console.error("setup result:", JSON.stringify(setup).slice(0, 500));
  throw new Error("could not get upload JWT");
}
console.log("  project subdomain:", setup.projectSubdomain || setup.result?.projectSubdomain);

// --- Phase 3: asset upload (via curl + JWT) -----------------------------------
console.log("== Phase 3: uploading assets ==");
const hashes = fileInfo.map((f) => f.hash);
const missingRaw = JSON.parse(
  run(`curl -s -X POST "${API}/pages/assets/check-missing" -H "Authorization: Bearer $NS_JWT" -H "Content-Type: application/json" -d '${JSON.stringify({ hashes })}'`, { NS_JWT: jwt })
);
let missing = Array.isArray(missingRaw) ? missingRaw : missingRaw.result || [];
console.log("  missing:", missing.length, "of", hashes.length);
if (missing.length > 0) {
  const payload = fileInfo
    .filter((f) => missing.includes(f.hash))
    .map((f) => ({ key: f.hash, value: f.base64, metadata: { contentType: f.contentType }, base64: true }));
  const payloadFile = "/tmp/blink-notes-studio-test-upload-payload.json";
  fs.writeFileSync(payloadFile, JSON.stringify(payload));
  const up = run(`curl -s -X POST "${API}/pages/assets/upload" -H "Authorization: Bearer $NS_JWT" -H "Content-Type: application/json" -d @${payloadFile}`, { NS_JWT: jwt });
  console.log("  upload response:", String(up).slice(0, 300));
  const upsert = run(`curl -s -X POST "${API}/pages/assets/upsert-hashes" -H "Authorization: Bearer $NS_JWT" -H "Content-Type: application/json" -d '${JSON.stringify({ hashes })}'`, { NS_JWT: jwt });
  console.log("  upsert-hashes response:", String(upsert).slice(0, 300));
}
// JWT no longer needed — delete the file that held it.
fs.unlinkSync("/tmp/blink-notes-studio-test-setup.json");

// --- Phase 4: create deployment (via execute) ---------------------------------
console.log("== Phase 4: creating deployment ==");
const workerJs = fs.readFileSync(path.join(ROOT, "_worker.js"), "utf8");
const deployCode = [
  "async () => {",
  `  const manifest = ${JSON.stringify(manifest)};`,
  `  const workerJs = ${JSON.stringify(workerJs)};`,
  "  const form = new FormData();",
  "  form.append(\"manifest\", JSON.stringify(manifest));",
  "  form.append(\"_worker.js\", new Blob([workerJs], { type: \"application/javascript+module\" }), \"_worker.js\");",
  `  const res = await cloudflare.request({ method: \"POST\", path: \"/accounts/\" + accountId + \"/pages/projects/${PROJECT}/deployments\", body: form });`,
  "  const d = res.result || res;",
  "  return { id: d.id, url: d.url, stage: d.latest_stage && d.latest_stage.name, status: d.latest_stage && d.latest_stage.status };",
  "}",
].join("\n");
fs.writeFileSync("/tmp/blink-notes-studio-test-deploy-args.json", JSON.stringify({ code: deployCode }));
const deployOut = run(`${CF} execute --arguments-json "$(cat /tmp/blink-notes-studio-test-deploy-args.json)" --json-output-file /tmp/blink-notes-studio-test-deploy.json`);
console.log("  deploy call:", String(deployOut).slice(0, 200));
const deploy = readExecuteResult("/tmp/blink-notes-studio-test-deploy.json");
const deployment = deploy.result || deploy;
const deploymentId = deployment.id;
if (!deploymentId) {
  console.error("deploy result:", JSON.stringify(deploy).slice(0, 800));
  throw new Error("deployment create failed");
}
console.log("  deployment id:", deploymentId, "url:", deployment.url, "stage:", deployment.stage, deployment.status);

// --- Phase 5: poll until success ----------------------------------------------
console.log("== Phase 5: polling deployment status ==");
const pollCode = [
  "async () => {",
  `  const id = ${JSON.stringify(deploymentId)};`,
  "  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
  "  let last = null;",
  "  for (let i = 0; i < 18; i++) {",
  `    const d = await cloudflare.request({ method: \"GET\", path: \"/accounts/\" + accountId + \"/pages/projects/${PROJECT}/deployments/\" + id });`,
  "    last = d.result || d;",
  "    const st = last.latest_stage || {};",
  "    if (st.status === \"success\" || st.status === \"failure\") return { id: last.id, url: last.url, stage: st.name, status: st.status, aliases: last.aliases || [] };",
  "    await sleep(5000);",
  "  }",
  "  const st = (last && last.latest_stage) || {};",
  "  return { id: last && last.id, url: last && last.url, stage: st.name, status: st.status, timedOut: true };",
  "}",
].join("\n");
fs.writeFileSync("/tmp/blink-notes-studio-test-poll-args.json", JSON.stringify({ code: pollCode }));
run(`${CF} execute --arguments-json "$(cat /tmp/blink-notes-studio-test-poll-args.json)" --json-output-file /tmp/blink-notes-studio-test-poll.json`);
const poll = readExecuteResult("/tmp/blink-notes-studio-test-poll.json");
const final = poll.result || poll;
console.log("\nDEPLOY RESULT:", JSON.stringify(final, null, 2));
if (final.url) console.log("\nLive URL:", final.url);
