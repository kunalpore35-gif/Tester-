// BLINK Notes Studio — Pages worker (Advanced Mode).
//
// GENERATED from functions/api/generate.js by tools/build-worker.mjs.
// Do NOT edit by hand — edit generate.js and re-run the builder.
// Routes POST /api/generate to the keyless backend; every other request
// is served from the deployment's static assets through the ASSETS
// binding that Pages provides automatically.
//

/* =====================================================================
   BLINK Notes Studio — backend (Cloudflare Pages Function)
   ---------------------------------------------------------------------
   File location in the Tester repo:  note-studio/functions/api/generate.js
   Live at (test project):            POST /api/generate

   KEYLESS BY DESIGN — no API keys anywhere. The old app died because it
   depended on Gemini keys (quota 429s). This backend uses only free,
   keyless services:

     1. RESEARCH-FIRST: Wikipedia (search + extracts, no key) — real
        facts are fetched for the topic and put into the AI prompt, so
        the note is grounded in a real source instead of pure recall.
        The topic is CLEANED first (exam words like JEE/NEET, "class
        11/12", chapter numbers stripped) and the returned article title
        is VALIDATED against the cleaned topic — a mismatch means
        "topic not found", never a note from an unrelated article.
     2. AI (BROWSER-SIDE): the Worker NEVER calls an AI itself. It
        builds the exact system/user prompts (SYSTEM_PROMPT +
        buildPrompt, research facts included) and returns them as
        `aiPrompt` together with the research note. The VISITOR'S
        BROWSER then POSTs those prompts to the Pollinations keyless
        text API from the student's own IP —
        each student gets their own 100/day quota, so the Worker's
        shared Cloudflare egress IP can never cap the whole site.
        The browser validates the returned JSON and merges it with
        the research + diagrams. If the browser AI call fails, the
        research note is shown instead — never a hard error.
     3. DIAGRAMS: the live BLINK diagram API
        (blink-diagram-api.blink-diagram.workers.dev) — real labelled
        Wikimedia diagrams, but ONLY if the diagram actually matches the
        cleaned topic (title check, no poster/photo). If none matches, a
        diagram is GENERATED with the Pollinations image API (keyless,
        verified live with a HEAD request first) and labelled AI-generated.
        If that fails too, the section gets NO diagram — never a wrong one.
        Diagram images use mix-blend-mode: multiply in the CSS so their
        white background blends into the lined-paper page.
     4. FALLBACK: the note is always built from the Wikipedia research
        first, so the visitor gets a real, accurate note even if the
        browser AI is busy / rate-limited. The research source is
        carried in the JSON only (researchSource) — it is NEVER shown
        on the note itself; the note must look clean, just content.
     5. CONTENT CHECK: after assembling a note, its text must contain
        at least 2 meaningful keywords from the cleaned topic (the
        browser checks AI-enriched notes the same way). If it does
        not, the API answers topic_not_found instead of showing a
        wrong note.

   It receives JSON:
     { class, subject, prompt, format, previousNote, editInstruction }
   and returns:
     { note: <research note with diagrams>, aiPrompt: { system, user } }
   (PYQ sheets return { note: <sheet> } with no aiPrompt; edits return
   { aiPrompt } only — the browser enriches and renders.)
   Section blocks: para | bullets | formula | note | trick | table |
   example | mistakes | diagram { url, caption, credit, ai }.

   Formats: "detailed" (default, ultra-detailed JEE+NEET) | "short" |
   "formula" | "mindmap" | "pyq" (PYQ sheet — REAL data only, see below).

   PYQ SHEETS: questions come ONLY from the live site's real PYQ data
   files (blink-studynotes.pages.dev/data/pyq/...). If no data exists
   for the chapter, the sheet says so and NEVER invents questions.

   Abuse guards: prompt <= 500 chars, edit <= 300 chars, previous note
   <= 60000 chars, section/block caps per format.

   functions/api/generate.js is the source of truth. The deployed
   Pages project uses _worker.js, generated from this file by
   tools/build-worker.mjs — do not edit _worker.js by hand.
   ===================================================================== */

/* ---------- External services (all keyless) ---------- */
const WIKI_API = "https://en.wikipedia.org/w/api.php";
const DIAGRAM_API = "https://blink-diagram-api.blink-diagram.workers.dev/api/diagrams/best";
const DIAGRAM_API_LIST = "https://blink-diagram-api.blink-diagram.workers.dev/api/diagrams";
const PYQ_BASE = "https://blink-studynotes.pages.dev/data/pyq";
const SITE_ORIGIN = "https://blink-studynotes.pages.dev";

const WIKI_UA = { "User-Agent": "BLINK-Notes-Studio/1.0 (blink-studynotes.pages.dev)" };

/* ---------- Abuse guards / limits ---------- */
const MAX_PROMPT_CHARS = 500;
const MAX_EDIT_CHARS = 300;
const MAX_PREV_NOTE_CHARS = 60000;
const MAX_DIAGRAMS_PER_NOTE = 3;
const MAX_PYQ_PER_EXAM = 10;

const FORMATS = ["detailed", "short", "formula", "mindmap", "pyq"];

const EXAMS = [
  { slug: "jee-main", label: "JEE Main", duration: "3 hours" },
  { slug: "jee-advanced", label: "JEE Advanced", duration: "3 hours (per paper)" },
  { slug: "neet", label: "NEET", duration: "3 hours 20 minutes" },
];

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function slugify(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function subjectSlug(name) {
  const s = String(name || "").toLowerCase();
  if (s.startsWith("math")) return "maths";
  if (s.startsWith("bio")) return "biology";
  if (s.startsWith("chem")) return "chemistry";
  return "physics";
}

/* =====================================================================
   TOPIC CLEANING + MATCHING — the wrong-note guard.
   A visitor's prompt is casual ("Jee atomic structure", "Class 11
   Physics ch 2 motion") — exam words and chapter numbers must not
   reach Wikipedia / the diagram API, or the exam dominates the search
   (the 2026-12-04 bug: "Jee atomic structure" returned a note about
   the JEE Advanced exam). The cleaned topic is what gets researched;
   the ORIGINAL prompt is still the note title.
   ===================================================================== */
const STOPWORDS = new Set([
  "the", "of", "and", "for", "with", "from", "into", "that", "this",
  "are", "was", "were", "is", "a", "an", "in", "on", "at", "to", "by",
  "or", "as", "it", "its", "be", "via", "per", "some", "such",
]);

/* Words that carry no meaning in a diagram/file title. */
const GENERIC_TITLE_WORDS = new Set([
  "diagram", "file", "svg", "png", "jpg", "jpeg", "image", "figure",
  "illustration", "labelled", "labeled", "en",
]);

/* Generic descriptors that may sit next to the real subject word in a
   diagram title ("Schematic-atom", "Atomic model"). */
const GENERIC_DESCRIPTORS = new Set([
  "schematic", "diagram", "illustration", "labelled", "labeled", "simple",
  "basic", "general", "overview", "figure", "image", "chart", "ideal",
  "model", "map", "drawing", "sketch", "en",
]);

/* A title containing one of these is a poster/photo, not a diagram. */
const POSTER_WORDS = new Set([
  "poster", "photograph", "photo", "portrait", "painting", "dpla",
]);

const EXAM_CONTEXT_PHRASES = [
  "jee advanced", "jee main", "jee-advanced", "jee-main",
  "jee", "neet", "aiims", "wbchse", "cbse", "icse", "isc",
  "board", "boards",
  "class 12", "class 11", "class-12", "class-11", "class xii", "class xi",
];

function cleanTopic(raw) {
  let s = " " + String(raw || "").toLowerCase() + " ";
  s = s.replace(/\b(ch|chapter|unit)\s*\.?\s*-?\s*\d+\b/g, " ");
  for (const w of EXAM_CONTEXT_PHRASES) s = s.split(w).join(" ");
  return s.replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

function normWord(w) {
  let s = String(w || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (s.length >= 5 && s.endsWith("s") && !s.endsWith("ss") && !s.endsWith("us") && !s.endsWith("is")) {
    s = s.slice(0, -1);
  }
  return s;
}

/* Meaningful words of a text: length >= 4, no stopwords, no generic
   file-title words. Used for both topic and title sides. */
function meaningfulWords(text) {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map(normWord)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w) && !GENERIC_TITLE_WORDS.has(w));
}

/* Two words match if identical, or one is a prefix of the other
   (stem-like: atom/atomic, structure/structural), min 4 chars. */
function wordsMatch(a, b) {
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  return false;
}

function normPhrase(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/* Loose check (Wikipedia): the title shares at least one meaningful
   word with the topic. */
function titleMatchesTopic(title, topicWords) {
  const tWords = meaningfulWords(title);
  return topicWords.some((tw) => tWords.some((xw) => wordsMatch(tw, xw)));
}

/* Strict check (diagrams): the candidate shares >= 2 meaningful words
   with the topic, or is a phrase-substring of the topic (or vice versa,
   e.g. "Atom" inside "atomic structure", "heart" inside "human heart"). */
function strictTopicMatch(candidate, topicWords, topicNorm) {
  const cWords = meaningfulWords(candidate);
  let shared = 0;
  for (const tw of topicWords) {
    if (cWords.some((cw) => wordsMatch(tw, cw))) shared++;
  }
  if (shared >= 2) return true;
  const cn = normPhrase(candidate);
  if (cn && topicNorm && (topicNorm.includes(cn) || cn.includes(topicNorm))) return true;
  return false;
}

/* Real-diagram check: strict match, OR a single shared word whose
   neighbours are all generic descriptors ("Schematic-atom" for atomic
   structure). A title that only shares a generic word (e.g. "motion"
   in a projectile-motion file for a straight-line-motion note) fails. */
function realDiagramMatches(title, topicWords, topicNorm) {
  const tWords = meaningfulWords(title);
  let shared = 0;
  for (const tw of topicWords) {
    if (tWords.some((xw) => wordsMatch(tw, xw))) shared++;
  }
  if (shared >= 2) return true;
  const cn = normPhrase(title);
  if (cn && topicNorm && (topicNorm.includes(cn) || cn.includes(topicNorm))) return true;
  if (
    shared === 1 &&
    tWords.every((w) => topicWords.some((tw) => wordsMatch(tw, w)) || GENERIC_DESCRIPTORS.has(w))
  ) return true;
  return false;
}

function looksLikePosterOrPhoto(title) {
  const t = " " + normPhrase(title) + " ";
  if (/\bpage\s*\d+\b/.test(t)) return true;
  return meaningfulWords(title).some((w) => POSTER_WORDS.has(w));
}

/* "File:Schematic-atom en.svg" -> "Schematic atom" (a caption that says
   what the diagram actually shows). */
function cleanFileTitle(title) {
  let t = String(title || "").replace(/^File:/i, "").replace(/\.(svg|png|jpg|jpeg)$/i, "");
  t = t.replace(/_/g, " ").replace(/\s+/g, " ").trim();
  t = t.replace(/\s+en$/i, "");
  return t.slice(0, 120);
}


async function fetchWithTimeout(url, ms, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

/* =====================================================================
   RESEARCH-FIRST — Wikipedia (no key)
   ===================================================================== */
async function researchTopic(topic, subject) {
  const cleaned = cleanTopic(topic);
  const topicWords = meaningfulWords(cleaned);
  if (!cleaned || !topicWords.length) return { notFound: true };
  /* Attempt 1: cleaned topic + subject. Attempt 2 (retry once): cleaned
     topic words only, no subject suffix. Only the TOP hit is validated —
     a mismatch means the search went to the wrong article, so retry
     simpler instead of taking a lower hit. */
  const queries = [cleaned + " " + subject, cleaned];
  let searchedOk = false;
  for (const q of queries) {
    try {
      const sRes = await fetchWithTimeout(
        `${WIKI_API}?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=3&format=json`,
        8000,
        { headers: WIKI_UA }
      );
      if (!sRes.ok) continue;
      searchedOk = true;
      const sData = await sRes.json();
      const hits = (sData.query && sData.query.search) || [];
      if (!hits.length) continue;
      const title = hits[0].title;
      if (!titleMatchesTopic(title, topicWords)) continue;
      const eRes = await fetchWithTimeout(
        `${WIKI_API}?action=query&prop=extracts&explaintext=1&exsectionformat=plain&titles=${encodeURIComponent(title)}&format=json`,
        8000,
        { headers: WIKI_UA }
      );
      if (!eRes.ok) continue;
      const eData = await eRes.json();
      const pages = (eData.query && eData.query.pages) || {};
      const page = Object.values(pages)[0];
      const extract = (page && page.extract) || "";
      if (!extract.trim()) continue;
      return { title, extract: extract.slice(0, 9000) };
    } catch {
      continue;
    }
  }
  /* Searched fine but nothing matched the topic: the topic was not found.
     If Wikipedia itself never answered, return null (network failure). */
  return searchedOk ? { notFound: true } : null;
}

/* =====================================================================
   AI — Pollinations keyless text API (no key)
   ===================================================================== */
const SYSTEM_PROMPT = `You are the note-writer for BLINK, a free study-notes site for WBCHSE Class 11 & 12 students preparing for JEE Main/Advanced and NEET. You write ULTRA-DETAILED, exam-focused study notes in a friendly Bengali-English mix (Roman Bengali + English technical terms), like a good tutor's handwritten class notes.

OUTPUT: Reply with ONLY a JSON object (no markdown, no extra text):
{
  "title": "Chapter / Topic name",
  "classLabel": "Class 11" or "Class 12",
  "subject": "Physics" | "Chemistry" | "Maths" | "Biology",
  "sections": [
    { "heading": "1. Section heading", "diagram": "topic for a labelled diagram, or empty",
      "blocks": [
        { "type": "para",    "text": "..." },
        { "type": "bullets", "items": ["...", "..."] },
        { "type": "formula", "latex": "LaTeX here", "caption": "what it is" },
        { "type": "note",    "text": "important point" },
        { "type": "trick",   "text": "a VERIFIED standard shortcut only" },
        { "type": "table",   "head": ["A","B"], "rows": [["..",".."]] },
        { "type": "example", "title": "Example: ", "text": "question", "solution": "worked solution" },
        { "type": "mistakes","items": ["common student mistake 1", "..."] },
        { "type": "para",    "text": "practice questions: 1) ... 2) ... 3) ..." }
      ] }
  ]
}

RULES:
1. Cover the FULL JEE + NEET syllabus for the topic in depth, not just boards. Short sentences. Warm tutor tone; Bengali explanations in Roman script welcome, technical terms in English.
2. Maths: ALWAYS LaTeX — $...$ inside text, "formula" blocks for key formulas. Use \\frac{a}{b} — NEVER a/b slash division.
3. Use ONLY the RESEARCH FACTS given below as your ground truth — do not contradict them and do not add facts the research does not support. If the research does not cover something, OMIT it rather than inventing it. Formulas, tricks, examples and practice questions must be standard NCERT / JEE / NEET-level material you are certain about — never invent a formula, constant, trick, exam question or numerical value. If unsure of a value or fact, leave it out.
4. Always include at least one worked "example" with full solution, one "mistakes" block (Common Mistakes), at least one verified "trick", and a few practice questions at the end.
5. Tricks: standard, correct, well-known shortcuts only. Never invent a trick.
6. "diagram": for sections where a labelled diagram would help a student, put a short diagram topic (e.g. "projectile motion", "human heart"). Leave it empty where no diagram is needed.
7. Mark advanced extras with "(JEE Advanced)" in the heading where relevant, and exam relevance (Boards / NEET / JEE Main) where it helps.

EDIT MODE: if a previous note + edit instruction are given, return the COMPLETE revised note in the same JSON shape, applying the casual instruction (e.g. "aro example dao" = add more examples, "short kore dao" = shorten it, "table add koro" = add a table) and keeping everything else as it was.`;

const FORMAT_INSTRUCTIONS = {
  detailed:
    "FORMAT: Detailed Notes — ultra-detailed. 10 to 12 sections. Go deep: derivations where they matter, every key formula with meaning, worked examples, common mistakes, verified tricks, practice questions.",
  short:
    "FORMAT: Short Notes — condensed revision note. 4 to 6 sections only. Only the key formulas, key points, one worked example and common mistakes. Short sentences, no long derivations.",
  formula:
    "FORMAT: Formula Sheet — formulas first. 6 to 8 sections, each a formula group: mostly formula blocks with a one-line meaning each, plus a constants table and the most useful tricks. Very little prose.",
  mindmap:
    "FORMAT: Mind Map — each section is one branch of the map. 6 to 8 sections with SHORT headings (2-4 words) and SHORT bullets (under 10 words each). No long paragraphs, no examples, no tables. Just the skeleton of the chapter.",
};

function buildPrompt({ cls, subject, prompt, format, research, previousNote, editInstruction }) {
  const fmt = FORMAT_INSTRUCTIONS[format] || FORMAT_INSTRUCTIONS.detailed;
  let user;
  if (editInstruction && previousNote) {
    user =
      `Here is an existing note (JSON):\n${JSON.stringify(previousNote)}\n\n` +
      `The student asks for this edit (casual language, may be Bengali/English mix): "${editInstruction}"\n` +
      `Return the COMPLETE revised note JSON in the same shape.`;
  } else {
    user =
      `${fmt}\nClass: ${cls}\nSubject: ${subject}\n` +
      `Student's request (casual language, may be Bengali/English mix): "${prompt}"\n` +
      (research
        ? `\nRESEARCH FACTS (from Wikipedia article "${research.title}") — use these as ground truth, do not contradict them:\n${research.extract.slice(0, 5000)}\n`
        : `\n(No Wikipedia research was found for this topic — rely only on well-established NCERT-level facts.)\n`) +
      `Return the note JSON.`;
  }
  return { system: SYSTEM_PROMPT, user };
}

/* =====================================================================
   DIAGRAMS — live BLINK diagram API (real labelled diagrams)
   ===================================================================== */
/* Non-English language suffixes in Wikimedia file names. A file
   carrying one of these is labelled in that language — never use it
   on an English note ("Schematic-atom_de.svg" = German labels).
   "_en" / no suffix = English or language-neutral, both fine. */
const NON_ENGLISH_LANG_SUFFIXES = new Set([
  "de", "fr", "es", "ru", "ja", "zh", "pt", "it", "nl", "pl", "sv",
  "da", "fi", "no", "ko", "ar", "hi", "bn", "uk", "cs", "hu", "tr",
  "el", "id", "vi", "th", "ms", "fa", "ro",
]);

function isEnglishDiagramTitle(title) {
  const t = String(title || "").replace(/^File:/i, "").replace(/\.(svg|png|jpg|jpeg)$/i, "");
  const m = t.match(/[_ \-\u2013]([a-z]{2})$/i);
  if (!m) return true;
  const code = m[1].toLowerCase();
  if (code === "en") return true;
  return !NON_ENGLISH_LANG_SUFFIXES.has(code);
}

async function fetchDiagram(topic, cleanedTopic) {
  if (!topic) return null;
  /* The list endpoint returns every candidate with its score, so an
     English-labelled file can be picked over a same-score German one
     (the /best endpoint returned "Schematic-atom_de.svg" for "atom"
     even though the _en file tied on score). */
  let candidates = null;
  try {
    const r = await fetchWithTimeout(
      DIAGRAM_API_LIST + "?topic=" + encodeURIComponent(topic),
      8000
    );
    if (r.ok) {
      const d = await r.json();
      if (Array.isArray(d.results)) candidates = d.results;
    }
  } catch {
    /* fall through to /best */
  }
  if (!candidates) {
    try {
      const r = await fetchWithTimeout(
        DIAGRAM_API + "?topic=" + encodeURIComponent(topic),
        8000
      );
      if (!r.ok) return null;
      const d = await r.json();
      if (!d.found || !d.best) return null;
      candidates = [d.best];
    } catch {
      return null;
    }
  }
  const topicWords = cleanedTopic ? meaningfulWords(cleanedTopic) : [];
  const topicNorm = cleanedTopic ? normPhrase(cleanedTopic) : "";
  const sorted = candidates.slice().sort((a, b) => (b.score || 0) - (a.score || 0));
  for (const b of sorted) {
    const title = b.title || "";
    if (!isEnglishDiagramTitle(title)) continue;
    if (cleanedTopic && !realDiagramMatches(title, topicWords, topicNorm)) continue;
    if (looksLikePosterOrPhoto(title)) continue;
    return {
      url: b.thumb_url || b.image_url,
      page: b.page_url || null,
      credit: cleanFileTitle(title) + (b.licence ? " (" + b.licence + ")" : ""),
      ai: false,
      title,
    };
  }
  return null;
}

/* Generated diagram (Pollinations image API, keyless). The generator
   cannot return a true transparent PNG — the image has a plain white
   background, which the CSS blends into the paper with
   mix-blend-mode: multiply. The URL is verified live (GET) before it
   is attached: if Pollinations is rate-limited, no diagram is attached.
   Model: "sana" — the live image catalogue lists only sana now
   (model=flux resolves to the same sana engine; z-image answers 402
   without a key). Prompt explicitly forbids photorealism — but the
   Worker can only check that the URL serves an image, NOT whether
   the picture is really a labelled diagram: the browser must confirm
   that, and a bad generated image is a known open issue. */
function generatedDiagramUrl(topic) {
  return (
    "https://image.pollinations.ai/prompt/" +
    encodeURIComponent(
      "flat vector line diagram of " + topic +
      ", simple black line drawing on plain white background, labelled parts with thin arrows, " +
      "clean school textbook illustration, no photograph, no photorealistic, no 3D render, " +
      "no shading, no landscape, no people, no watermark"
    ) +
    "?width=960&height=720&nologo=true&model=sana"
  );
}

async function verifyImageUrl(url) {
  /* GET (not HEAD): a HEAD can answer 200 from the edge while the real
     image GET fails, so verify the same path the visitor's browser will
     use. Read only the headers, then cancel the body — the image is
     cached by then, so the visitor's load is fast. */
  try {
    const r = await fetchWithTimeout(url, 20000, { method: "GET" });
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    const ok = r.ok && ct.startsWith("image/");
    try { if (r.body) await r.body.cancel(); } catch { /* ignore */ }
    return ok;
  } catch {
    return false;
  }
}

async function generatedDiagram(topic) {
  const url = generatedDiagramUrl(topic);
  let ok = await verifyImageUrl(url);
  if (!ok) {
    /* Transient 402/503s are common on the free tier — one retry after
       a short pause (the API itself asks for Retry-After: 10). */
    await new Promise((r) => setTimeout(r, 6000));
    ok = await verifyImageUrl(url);
  }
  if (!ok) return null;
  return {
    url,
    page: null,
    credit: "AI-generated diagram (Pollinations)",
    ai: true,
    title: "",
  };
}

/* Attach diagram blocks: use the section's own diagram topic; if the AI
   gave none, try the section heading — unless it is a generic heading
   ("Overview", "Key Points"), in which case use the note title for the
   first section only, and skip the rest. Max 3 diagrams per note, and
   never the same topic twice. */
const GENERIC_HEADINGS = new Set([
  "overview", "key points", "key point", "important details", "summary",
  "introduction", "conclusion", "important points", "key points to remember",
  "quick revision", "mone rakhar moto point",
]);

async function attachDiagrams(note, defaultTopic, cleanedTopic) {
  const topicWords = meaningfulWords(cleanedTopic || "");
  const topicNorm = normPhrase(cleanedTopic || "");
  let used = 0;
  const seenTopics = new Set();
  const jobs = [];
  note.sections.forEach((sec, i) => {
    if (used >= MAX_DIAGRAMS_PER_NOTE) return;
    let topic = (sec.diagram || "").trim();
    if (!topic) {
      const heading = sec.heading.replace(/^\d+\.\s*/, "").trim();
      if (GENERIC_HEADINGS.has(heading.toLowerCase())) {
        topic = i === 0 && defaultTopic ? defaultTopic : "";
      } else {
        topic = heading;
      }
    }
    if (!topic) return;
    /* Guard: the section's diagram topic must relate to the note's
       cleaned topic. "Projectile motion" for a straight-line-motion
       note does not — fall back to the note's own topic. */
    if (cleanedTopic && !strictTopicMatch(topic, topicWords, topicNorm)) {
      topic = cleanedTopic;
    }
    const key = topic.toLowerCase();
    if (seenTopics.has(key)) return;
    seenTopics.add(key);
    used++;
    jobs.push(
      (async () => {
        const real = await fetchDiagram(topic, cleanedTopic);
        let d = real;
        let caption;
        if (d) {
          caption = "Diagram: " + topic;
        } else {
          d = await generatedDiagram(topic);
          caption = d ? "AI-generated diagram: " + topic : null;
        }
        if (!d) return; /* never a wrong diagram — no diagram is better */
        sec.blocks.push({
          type: "diagram",
          url: d.url,
          caption,
          credit: d.credit,
          ai: d.ai,
          page: d.page,
        });
      })()
    );
  });
  await Promise.all(jobs);
  note.sections.forEach((s) => delete s.diagram);
  return note;
}

/* ---------- Fallback: build a real note from research only ---------- */
function researchFallbackNote({ title, classLabel, subject, research, kind }) {
  const paras = research.extract
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 40);
  const sections = [];
  const intro = paras.slice(0, 2).join(" ");
  sections.push({
    heading: "1. Overview",
    blocks: [
      { type: "para", text: intro },
    ],
  });
  const rest = paras.slice(2);
  for (let i = 0; i < rest.length && sections.length < 6; i += 2) {
    const chunk = rest.slice(i, i + 2).join(" ");
    const sentences = chunk.split(/(?<=[.!?])\s+/).filter((s) => s.length > 25);
    sections.push({
      heading: `${sections.length + 1}. Key Points`,
      blocks: [
        { type: "para", text: sentences.slice(0, 2).join(" ") },
        { type: "bullets", items: sentences.slice(2, 6) },
      ].filter((b) => (b.text && b.text.trim()) || (b.items && b.items.length)),
    });
  }
  return {
    title,
    classLabel,
    subject,
    kind: kind || "detailed",
    aiUnavailable: true,
    researchSource: "Wikipedia: " + research.title,
    sections: sections.filter((s) => s.blocks.length),
  };
}

/* ---------- Content check: the assembled note's own text must
   contain the topic (hard rule — a note that drifts off-topic is
   worse than no note). Keywords are the cleaned topic's meaningful
   words plus the (already title-validated) research article's title
   words, so "atom" counts for "atomic"; at least 2 must match, or
   all of them when the topic has fewer than 2 (single-word topics).
   The browser runs the same check on AI-enriched notes. ---------- */
function collectNoteText(note) {
  const parts = [];
  (note.sections || []).forEach((s) => {
    if (s.heading) parts.push(s.heading);
    (s.blocks || []).forEach((b) => {
      if (b.text) parts.push(b.text);
      if (b.caption) parts.push(b.caption);
      if (b.latex) parts.push(b.latex);
      if (b.title) parts.push(b.title);
      if (b.solution) parts.push(b.solution);
      if (Array.isArray(b.items)) parts.push(b.items.join(" "));
      if (Array.isArray(b.head)) parts.push(b.head.join(" "));
      if (Array.isArray(b.rows)) b.rows.forEach((r) => parts.push(r.join(" ")));
    });
  });
  return parts.join(" ");
}

function noteTextContainsTopic(note, cleanedTopic, researchTitle) {
  const keywords = new Set([
    ...meaningfulWords(cleanedTopic),
    ...meaningfulWords(researchTitle || ""),
  ]);
  if (!keywords.size) return false;
  const textWords = meaningfulWords(collectNoteText(note));
  let found = 0;
  for (const kw of keywords) {
    if (textWords.some((xw) => wordsMatch(kw, xw))) found++;
  }
  return found >= Math.min(2, keywords.size);
}

/* =====================================================================
   PYQ SHEETS — real official data only, never invented
   ===================================================================== */
async function fetchPyqChapter(cls, subject, examSlug, chapterSlug) {
  try {
    const url = `${PYQ_BASE}/${cls}/${subject}/${examSlug}/${chapterSlug}.json`;
    const r = await fetchWithTimeout(url, 10000);
    if (!r.ok) return null;
    const d = await r.json();
    return Array.isArray(d.questions) ? d.questions : null;
  } catch {
    return null;
  }
}

async function handlePyqSheet({ cls, subject, prompt }) {
  const classSlug = "class-" + String(cls).replace(/^class-/, "");
  const subSlug = subjectSlug(subject);
  const wantSlug = slugify(prompt);
  const wantName = String(prompt || "").trim().toLowerCase();

  const examsOut = [];
  for (const ex of EXAMS) {
    try {
      const cRes = await fetchWithTimeout(
        `${PYQ_BASE}/${classSlug}/${subSlug}/${ex.slug}/chapters.json`,
        10000
      );
      if (!cRes.ok) continue;
      const chapters = await cRes.json();
      if (!Array.isArray(chapters)) continue;
      const match = chapters.find(
        (c) => c.slug === wantSlug || String(c.name || "").trim().toLowerCase() === wantName
      );
      if (!match) continue;
      const questions = await fetchPyqChapter(classSlug, subSlug, ex.slug, match.slug);
      if (!questions || !questions.length) continue;
      examsOut.push({
        exam: ex.slug,
        label: ex.label,
        duration: ex.duration,
        chapter: match.name,
        questions: questions
          .slice()
          .sort((a, b) => (b.year || 0) - (a.year || 0))
          .slice(0, MAX_PYQ_PER_EXAM)
          .map((q) => ({
            id: q.id || "",
            topic: q.topic || "",
            year: q.year || "",
            date: q.date || "",
            section: q.section || "",
            question: q.question || "",
            figure: q.figure || "",
            options: q.options && typeof q.options === "object" ? q.options : null,
            answer: q.answer != null ? String(q.answer) : "",
            type: q.type || "mcq",
          })),
      });
    } catch {
      continue;
    }
  }

  if (!examsOut.length) {
    return jsonResponse({
      error: "pyq_not_uploaded",
      message: "PYQ data not uploaded yet for this chapter. The sheet will appear once real official PYQs are uploaded.",
    });
  }

  const sheet = {
    title: examsOut[0].chapter + " — PYQ Sheet",
    classLabel: "Class " + String(cls).replace(/^class-/, ""),
    subject,
    kind: "pyq",
    exams: examsOut,
  };
  return jsonResponse({ note: sheet });
}

/* =====================================================================
   MAIN HANDLER
   ===================================================================== */
async function handleGenerate(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "bad_json" }, 400);
  }

  const cls = String(body.class || "").slice(0, 8);
  const subject = String(body.subject || "").slice(0, 20);
  const prompt = String(body.prompt || "").trim();
  const format = FORMATS.includes(body.format) ? body.format : "detailed";
  const editInstruction = String(body.editInstruction || "").trim();
  const previousNote = body.previousNote || null;

  if (prompt.length > MAX_PROMPT_CHARS) return jsonResponse({ error: "prompt_too_long" }, 400);
  if (editInstruction.length > MAX_EDIT_CHARS) return jsonResponse({ error: "edit_too_long" }, 400);
  if (!editInstruction && !prompt) return jsonResponse({ error: "empty_prompt" }, 400);
  if (previousNote && JSON.stringify(previousNote).length > MAX_PREV_NOTE_CHARS) {
    return jsonResponse({ error: "note_too_long" }, 400);
  }

  /* --- PYQ sheets: real data only, no AI --- */
  if (format === "pyq") {
    return handlePyqSheet({ cls, subject, prompt });
  }

  const topic = prompt || (previousNote && previousNote.title) || "study notes";
  const title = topic.slice(0, 120);

  /* --- Edit mode: the Worker only builds the edit prompt. The
     visitor's browser calls the AI and applies the edit — the Worker
     never calls any text AI. --- */
  if (editInstruction && previousNote) {
    const { system, user } = buildPrompt({
      cls, subject, prompt: "", format,
      research: null, previousNote, editInstruction,
    });
    const researchTitle = String(previousNote.researchSource || "")
      .replace(/^Wikipedia:\s*/i, "").slice(0, 120);
    return jsonResponse({
      aiPrompt: { system, user },
      cleanedTopic: cleanTopic(previousNote.title || ""),
      researchTitle,
      format,
    });
  }

  /* --- Generate mode: research first, then hand the browser the
     research note + the AI prompt. The browser enriches the note
     with the AI (or shows the research note if the AI is busy). --- */
  const research = await researchTopic(topic, subject);
  if (research && research.notFound) {
    /* No Wikipedia article matches the topic — say so plainly instead
       of building a note from an unrelated article. HTTP 200 (not 404):
       the frontend throws on non-OK and would fall into demo mode. */
    return jsonResponse({
      error: "topic_not_found",
      message: "Ei topic-ta khuje pelam na — aro porishkar kore topic likho (jemon 'Atomic Structure' ba 'Motion in a Straight Line').",
    });
  }
  const cleanedTopic = cleanTopic(topic);
  const { system, user } = buildPrompt({ cls, subject, prompt, format, research, previousNote: null, editInstruction: "" });

  /* --- Research note (always built — the visitor gets a real note
     even if the browser AI is busy). Its text must contain the topic
     keywords, or the topic is treated as not found. --- */
  if (research) {
    const note = researchFallbackNote({
      title,
      classLabel: "Class " + cls,
      subject,
      research,
      kind: format,
    });
    await attachDiagrams(note, research.title, cleanedTopic);
    if (!noteTextContainsTopic(note, cleanedTopic, research.title)) {
      return jsonResponse({
        error: "topic_not_found",
        message: "Ei topic-ta khuje pelam na — aro porishkar kore topic likho (jemon 'Atomic Structure' ba 'Motion in a Straight Line').",
      });
    }
    return jsonResponse({ note, aiPrompt: { system, user }, cleanedTopic, researchTitle: research.title, aiUnavailable: true });
  }

  return jsonResponse({ error: "generation_failed" }, 502);
}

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
