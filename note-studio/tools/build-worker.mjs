// Build _worker.js from functions/api/generate.js (the source of truth).
// Cloudflare Pages Direct Uploads do not compile a functions/ directory
// server-side, so the deployed project needs this hand bundle. Run:
//   node tools/build-worker.mjs
// It takes everything in generate.js up to the marker
// "/* ===== Pages Function exports" and appends the worker router.
// Do NOT edit _worker.js by hand — edit generate.js and re-run this.

import fs from "node:fs";
import path from "node:path";

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(ROOT, "..", "functions", "api", "generate.js");
const OUT = path.join(ROOT, "..", "_worker.js");

const MARKER = "/* ===== Pages Function exports";
const src = fs.readFileSync(SRC, "utf8");
const idx = src.indexOf(MARKER);
if (idx < 0) throw new Error("marker not found in " + SRC);

const header = `// BLINK Notes Studio — Pages worker (Advanced Mode).
//
// GENERATED from functions/api/generate.js by tools/build-worker.mjs.
// Do NOT edit by hand — edit generate.js and re-run the builder.
// Routes POST /api/generate to the keyless backend; every other request
// is served from the deployment's static assets through the ASSETS
// binding that Pages provides automatically.
//

`;
const router = `
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/generate") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "use_post" }, 405);
      }
      return handleGenerate(request);
    }
    // Static pages/assets — Pages serves them through ASSETS.
    return env.ASSETS.fetch(request);
  },
};
`;

fs.writeFileSync(OUT, header + src.slice(0, idx).trimEnd() + "\n" + router);
console.log("wrote", OUT);
