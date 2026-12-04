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
     2. AI: Pollinations keyless text API (GET text.pollinations.ai/<prompt>,
        no key). Prompted to return ONLY the note JSON.
     3. DIAGRAMS: the live BLINK diagram API
        (blink-diagram-api.blink-diagram.workers.dev) — real labelled
        Wikimedia diagrams. If none is found, a Pollinations image is
        used instead, clearly labelled AI-generated.
     4. FALLBACK: if the AI is busy / rate-limited, the note is built
        directly from the Wikipedia research (labelled as such) — the
        visitor still gets a real, accurate note.

   It receives JSON:
     { class, subject, prompt, format, previousNote, editInstruction }
   and returns:
     { note: { title, classLabel, subject, kind, sections: [...] } }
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
const POLLINATIONS_TEXT = "https://text.pollinations.ai/";
const DIAGRAM_API = "https://blink-diagram-api.blink-diagram.workers.dev/api/diagrams/best";
const PYQ_BASE = "https://blink-studynotes.pages.dev/data/pyq";
const SITE_ORIGIN = "https://blink-studynotes.pages.dev";

const WIKI_UA = { "User-Agent": "BLINK-Notes-Studio/1.0 (blink-studynotes.pages.dev)" };

/* ---------- Abuse guards / limits ---------- */
const MAX_PROMPT_CHARS = 500;
const MAX_EDIT_CHARS = 300;
const MAX_PREV_NOTE_CHARS = 60000;
const MAX_OUTPUT_SECTIONS = { detailed: 12, short: 6, formula: 8, mindmap: 8 };
const MAX_BLOCKS_PER_SECTION = 12;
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
  try {
    const q = encodeURIComponent(topic + " " + subject);
    const sRes = await fetchWithTimeout(
      `${WIKI_API}?action=query&list=search&srsearch=${q}&srlimit=3&format=json`,
      8000,
      { headers: WIKI_UA }
    );
    if (!sRes.ok) return null;
    const sData = await sRes.json();
    const hits = (sData.query && sData.query.search) || [];
    if (!hits.length) return null;
    const title = hits[0].title;

    const eRes = await fetchWithTimeout(
      `${WIKI_API}?action=query&prop=extracts&explaintext=1&exsectionformat=plain&titles=${encodeURIComponent(title)}&format=json`,
      8000,
      { headers: WIKI_UA }
    );
    if (!eRes.ok) return null;
    const eData = await eRes.json();
    const pages = (eData.query && eData.query.pages) || {};
    const page = Object.values(pages)[0];
    const extract = (page && page.extract) || "";
    if (!extract.trim()) return null;
    return { title, extract: extract.slice(0, 9000) };
  } catch {
    return null;
  }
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
3. Facts must be correct for NCERT/WBCHSE at JEE/NEET level. VERIFIED facts only — if unsure of a value/fact, leave it out; never invent data, constants or exam questions. Use the RESEARCH FACTS given below as your ground truth.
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

const MAX_TOKENS_BY_FORMAT = { detailed: 6000, short: 2500, formula: 3000, mindmap: 2500 };

async function callPollinations(systemText, userText, format) {
  const body = JSON.stringify({
    model: "openai",
    temperature: 0.4,
    max_tokens: MAX_TOKENS_BY_FORMAT[format] || 6000,
    messages: [
      { role: "system", content: systemText },
      { role: "user", content: userText },
    ],
  });
  let lastErr = "pollinations_failed";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetchWithTimeout(POLLINATIONS_TEXT, 60000, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body,
      });
      const t = await r.text();
      if (/free limit reached|rate limit/i.test(t)) {
        return { ok: false, error: "ai_rate_limited" };
      }
      if (!r.ok) {
        lastErr = "pollinations_" + r.status;
        continue;
      }
      // OpenAI-compatible JSON: { choices: [{ message: { content } }] }.
      // If the reply is plain text instead, use it as-is.
      let content = t;
      try {
        const j = JSON.parse(t);
        const c = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
        if (typeof c === "string" && c.trim()) content = c;
      } catch {
        /* plain-text reply — use as-is */
      }
      return { ok: true, text: content };
    } catch (e) {
      lastErr = String((e && e.message) || e);
    }
  }
  return { ok: false, error: lastErr };
}

/* ---------- Clean + validate the model's JSON ---------- */
function parseNote(text, kind) {
  if (!text) return null;
  let t = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end < 0) return null;
  try {
    const note = JSON.parse(t.slice(start, end + 1));
    if (!note.title || !Array.isArray(note.sections)) return null;
    const cap = MAX_OUTPUT_SECTIONS[kind] || MAX_OUTPUT_SECTIONS.detailed;
    note.sections = note.sections.slice(0, cap).map((s) => ({
      heading: String(s.heading || "").slice(0, 120),
      diagram: String(s.diagram || "").slice(0, 80),
      blocks: Array.isArray(s.blocks)
        ? s.blocks.slice(0, MAX_BLOCKS_PER_SECTION).map((b) => {
            const base = { type: String(b.type || "para").slice(0, 20) };
            if (b.text != null) base.text = String(b.text).slice(0, 4000);
            if (b.items) base.items = b.items.slice(0, 12).map((x) => String(x).slice(0, 1000));
            if (b.latex != null) base.latex = String(b.latex).slice(0, 800);
            if (b.caption != null) base.caption = String(b.caption).slice(0, 200);
            if (b.title != null) base.title = String(b.title).slice(0, 120);
            if (b.solution != null) base.solution = String(b.solution).slice(0, 4000);
            if (b.head) base.head = b.head.slice(0, 6).map((x) => String(x).slice(0, 120));
            if (b.rows) base.rows = b.rows.slice(0, 20).map((row) => row.slice(0, 6).map((x) => String(x).slice(0, 300)));
            return base;
          })
        : [],
    }));
    note.title = String(note.title).slice(0, 120);
    note.kind = kind;
    return note;
  } catch {
    return null;
  }
}

/* =====================================================================
   DIAGRAMS — live BLINK diagram API (real labelled diagrams)
   ===================================================================== */
async function fetchDiagram(topic) {
  if (!topic) return null;
  try {
    const r = await fetchWithTimeout(
      DIAGRAM_API + "?topic=" + encodeURIComponent(topic),
      8000
    );
    if (!r.ok) return null;
    const d = await r.json();
    if (!d.found || !d.best) return null;
    const b = d.best;
    return {
      url: b.thumb_url || b.image_url,
      page: b.page_url || null,
      credit: (b.title ? b.title.replace(/^File:/, "") : "Wikimedia Commons") +
        (b.licence ? " (" + b.licence + ")" : ""),
      ai: false,
    };
  } catch {
    return null;
  }
}

function aiDiagram(topic) {
  return {
    url:
      "https://image.pollinations.ai/prompt/" +
      encodeURIComponent(
        "clear labelled educational diagram, " + topic + ", textbook style, white background, neat labels"
      ) +
      "?width=960&height=720&nologo=true",
    page: null,
    credit: "AI-generated diagram (Pollinations)",
    ai: true,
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

async function attachDiagrams(note, defaultTopic) {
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
    const key = topic.toLowerCase();
    if (seenTopics.has(key)) return;
    seenTopics.add(key);
    used++;
    jobs.push(
      (async () => {
        const real = await fetchDiagram(topic);
        const d = real || aiDiagram(topic);
        sec.blocks.push({
          type: "diagram",
          url: d.url,
          caption: topic,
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

/* Keep diagrams the visitor already has when editing: re-attach old
   diagram blocks to same-heading sections that lost them. */
function mergeOldDiagrams(oldNote, newNote) {
  if (!oldNote || !Array.isArray(oldNote.sections)) return newNote;
  const oldByHeading = {};
  oldNote.sections.forEach((s) => {
    (s.blocks || []).forEach((b) => {
      if (b.type === "diagram") oldByHeading[s.heading] = b;
    });
  });
  newNote.sections.forEach((s) => {
    const hasDiagram = (s.blocks || []).some((b) => b.type === "diagram");
    if (!hasDiagram && oldByHeading[s.heading]) s.blocks.push(oldByHeading[s.heading]);
  });
  return newNote;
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
      { type: "note", text: "AI busy chilo bole ei note-ta sorasori Wikipedia research theke banano — tothyo gulo verified source theke neoa." },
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

  /* --- Edit mode --- */
  if (editInstruction && previousNote) {
    const { system, user } = buildPrompt({
      cls, subject, prompt: "", format,
      research: null, previousNote, editInstruction,
    });
    const out = await callPollinations(system, user, format);
    if (out.ok) {
      const note = parseNote(out.text, format);
      if (note) {
        note.classLabel = note.classLabel || ("Class " + cls);
        note.subject = note.subject || subject;
        mergeOldDiagrams(previousNote, note);
        await attachDiagrams(note);
        return jsonResponse({ note });
      }
    }
    return jsonResponse({ error: out.error || "bad_model_output" }, 502);
  }

  /* --- Generate mode: research first, then AI --- */
  const research = await researchTopic(topic, subject);
  const { system, user } = buildPrompt({ cls, subject, prompt, format, research, previousNote: null, editInstruction: "" });
  const out = await callPollinations(system, user, format);

  if (out.ok) {
    const note = parseNote(out.text, format);
    if (note) {
      note.classLabel = note.classLabel || ("Class " + cls);
      note.subject = note.subject || subject;
      if (research) note.researchSource = "Wikipedia: " + research.title;
      await attachDiagrams(note);
      return jsonResponse({ note });
    }
  }

  /* --- Fallback: research-only note (AI busy / rate-limited) --- */
  if (research) {
    const note = researchFallbackNote({
      title,
      classLabel: "Class " + cls,
      subject,
      research,
      kind: format,
    });
    await attachDiagrams(note, research.title);
    return jsonResponse({ note, aiUnavailable: true });
  }

  return jsonResponse({ error: out.error || "generation_failed" }, 502);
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
