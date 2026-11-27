"use strict";
// In-browser search for the static build: a one-to-one port of the scoring in src/bema/search.py.
//   concept  query embedded in the browser (transformers.js, Xenova/bge-base-en-v1.5, same instruction prefix) and scored
//            against int8 vectors: section / idea / key signals, weighted max, passage-first, per-episode cap.
//   mention  keyword search (FTS5 bm25 + exact-phrase boost, fused with RRF) over a prebuilt token index. NO model needed.
// Python-side names are kept (similarities, groupMax, weightedMax, rrf, parsePassages, passage tiers) so the two stay easy to compare.
// Knobs (weights, caps, prefix) are not defined here: they come from data/search/config.json, which `bema export-static`
// writes from src/bema/config.py, so the defaults cannot drift from Python.
(function () {
  const NEG = -1e9;
  const base = new URL(".", document.currentScript ? document.currentScript.src : location.href);   // .../static/
  const siteRoot = new URL("../", base);
  const rel = (p) => new URL(p, siteRoot).href;

  // ---------------------------------------------------------------- Porter stemmer (matches SQLite FTS5's `porter` tokenizer)
  const STEP2 = { ational: "ate", tional: "tion", enci: "ence", anci: "ance", izer: "ize", bli: "ble", alli: "al", entli: "ent", eli: "e", ousli: "ous",
    ization: "ize", ation: "ate", ator: "ate", alism: "al", iveness: "ive", fulness: "ful", ousness: "ous", aliti: "al", iviti: "ive", biliti: "ble", logi: "log" };
  const STEP3 = { icate: "ic", ative: "", alize: "al", iciti: "ic", ical: "ic", ful: "", ness: "" };
  const _c = "[^aeiou]", _v = "[aeiouy]", C = _c + "[^aeiouy]*", V = _v + "[aeiou]*";
  const MGR0 = new RegExp("^(" + C + ")?" + V + C), MEQ1 = new RegExp("^(" + C + ")?" + V + C + "(" + V + ")?$");
  const MGR1 = new RegExp("^(" + C + ")?" + V + C + V + C), SV = new RegExp("^(" + C + ")?" + _v), CVC = new RegExp("^" + C + _v + "[^aeiouwxy]$");
  function stem(w) {
    if (w.length < 3 || !/^[a-z]+$/.test(w)) return w;                      // FTS5 passes short / non-alphabetic tokens through
    const first = w[0];
    if (first === "y") w = "Y" + w.slice(1);
    let m;
    if (/^(.+?)(ss|i)es$/.test(w)) w = w.replace(/^(.+?)(ss|i)es$/, "$1$2");
    else if (/^(.+?)([^s])s$/.test(w)) w = w.replace(/^(.+?)([^s])s$/, "$1$2");
    if ((m = /^(.+?)eed$/.exec(w))) { if (MGR0.test(m[1])) w = w.slice(0, -1); }
    else if ((m = /^(.+?)(ed|ing)$/.exec(w)) && SV.test(m[1])) {
      w = m[1];
      if (/(at|bl|iz)$/.test(w)) w += "e";
      else if (/([^aeiouylsz])\1$/.test(w)) w = w.slice(0, -1);
      else if (CVC.test(w)) w += "e";
    }
    if ((m = /^(.+?)y$/.exec(w)) && SV.test(m[1])) w = m[1] + "i";
    if ((m = /^(.+?)(ational|tional|enci|anci|izer|bli|alli|entli|eli|ousli|ization|ation|ator|alism|iveness|fulness|ousness|aliti|iviti|biliti|logi)$/.exec(w)) && MGR0.test(m[1])) w = m[1] + STEP2[m[2]];
    if ((m = /^(.+?)(icate|ative|alize|iciti|ical|ful|ness)$/.exec(w)) && MGR0.test(m[1])) w = m[1] + STEP3[m[2]];
    if ((m = /^(.+?)(al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize)$/.exec(w))) { if (MGR1.test(m[1])) w = m[1]; }
    else if ((m = /^(.+?)(s|t)(ion)$/.exec(w)) && MGR1.test(m[1] + m[2])) w = m[1] + m[2];
    if ((m = /^(.+?)e$/.exec(w)) && (MGR1.test(m[1]) || (MEQ1.test(m[1]) && !CVC.test(m[1])))) w = m[1];
    if (/ll$/.test(w) && MGR1.test(w)) w = w.slice(0, -1);
    if (first === "y") w = "y" + w.slice(1);
    return w;
  }

  // ---------------------------------------------------------------- data
  let CFG = null, SEC = null, EPS = null, VEC = null, FTS = null, loading = null, loadingFts = null, loadingVec = null;
  const getJSON = (p) => BEMA.getJSON(p);
  async function getBin(p) {
    const r = await fetch(p);
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    return r.arrayBuffer();
  }
  async function loadCore() {                       // config + section cards + passage refs: needed by both modes
    if (!loading) loading = (async () => {
      const [cfg, s] = await Promise.all([getJSON("data/search/config.json"), getJSON("data/search/sections.json")]);
      CFG = cfg; SEC = s.sections; EPS = s.episodes;
      buildPassageRegex(); buildRefIndex();
    })();
    return loading;
  }
  async function loadFts() {
    if (!loadingFts) loadingFts = (async () => {
      const [idx, buf] = await Promise.all([getJSON("data/search/fts.json"), getBin("data/search/fts.bin")]);
      const tokens = new Uint32Array(buf), tid = new Map(idx.terms.map((t, i) => [t, i]));
      const off = new Uint32Array(idx.docs.length + 1), total = new Uint32Array(idx.docs.length);
      idx.docs.forEach((d, i) => { const n = d[1] + d[2] + d[3] + d[4]; total[i] = n; off[i + 1] = off[i] + n; });
      FTS = { tokens, tid, docs: idx.docs, off, total, N: idx.docs.length, avgdl: idx.n_tokens / Math.max(1, idx.docs.length) };
    })();
    return loadingFts;
  }
  async function loadVectors() {
    if (!loadingVec) loadingVec = (async () => {
      const out = {};
      await Promise.all(["section", "idea", "key"].map(async (k) => {
        const m = CFG.vec[k], buf = await getBin(`data/search/vec_${k}.bin`);
        out[k] = { n: m.n, dim: m.dim, owner: m.owner, text: m.text || null, scale: new Float32Array(buf, 0, m.n), q: new Int8Array(buf, m.n * 4, m.n * m.dim) };
      }));
      VEC = out;
    })();
    return loadingVec;
  }

  // ---------------------------------------------------------------- query embedding (transformers.js, lazy)
  let extractor = null, extractorLoading = null;
  function modelProgress(onStatus) {
    const files = new Map();
    return (ev) => {
      if (ev.status !== "progress" || !ev.file) return;
      files.set(ev.file, { loaded: ev.loaded || 0, total: ev.total || 0 });
      let l = 0, t = 0;
      for (const f of files.values()) { l += f.loaded; t += f.total; }
      const mb = (x) => Math.round(x / 1e6);
      if (onStatus) onStatus(`Loading search model, ${mb(l)} of ~${mb(t) || CFG.model.approx_mb} MB (first search only, then cached in your browser)\u2026`);
    };
  }
  async function loadExtractor(onStatus) {
    if (extractor) return extractor;
    if (!extractorLoading) extractorLoading = (async () => {
      const vend = new URL("vendor/transformers/", base);
      const T = await import(new URL("transformers.min.js", vend).href);
      const env = T.env;
      env.backends.onnx.wasm.wasmPaths = vend.href;                 // vendored ONNX runtime (no CDN)
      env.backends.onnx.wasm.numThreads = 1;                        // static hosts cannot send COOP/COEP, so no threads
      if (CFG.model.bundled) { env.allowLocalModels = true; env.allowRemoteModels = false; env.localModelPath = rel("models/"); }
      else { env.allowLocalModels = false; env.allowRemoteModels = true; }
      extractor = await T.pipeline("feature-extraction", CFG.model.id, { quantized: true, progress_callback: modelProgress(onStatus) });
      return extractor;
    })().catch((e) => { extractorLoading = null; throw e; });
    return extractorLoading;
  }
  async function embedQuery(q, onStatus) {
    if (onStatus) onStatus(`Loading search model, ~${CFG.model.approx_mb} MB, once\u2026`);
    const ex = await loadExtractor(onStatus);
    if (onStatus) onStatus("Searching\u2026");
    const out = await ex(CFG.query_prefix + q, { pooling: "cls", normalize: true });
    return Float32Array.from(out.data);
  }

  // ---------------------------------------------------------------- pure scoring (mirrors search.py)
  function similarities(qv, m) {                    // cosine of one unit query against int8 rows: scale[row] * (q . row)
    const out = new Float64Array(m.n), d = m.dim;
    for (let r = 0, o = 0; r < m.n; r++, o += d) {
      let s = 0;
      for (let j = 0; j < d; j++) s += qv[j] * m.q[o + j];
      out[r] = s * m.scale[r];
    }
    return out;
  }
  function groupMax(owner, scores, n) {             // per-section max over rows; ties keep the first row
    const best = new Float64Array(n).fill(NEG), arg = new Int32Array(n).fill(-1);
    for (let i = 0; i < owner.length; i++) if (scores[i] > best[owner[i]]) { best[owner[i]] = scores[i]; arg[owner[i]] = i; }
    return [best, arg];
  }
  function weightedMax(parts, n) {                  // parts = [[weight, per-section scores with NEG for missing]]
    const score = new Float64Array(n).fill(NEG), src = new Int32Array(n);
    parts.forEach(([w, p], k) => {
      for (let i = 0; i < n; i++) {
        const v = p[i] > NEG / 2 ? w * p[i] : NEG;
        if (v > score[i]) { score[i] = v; src[i] = k; }          // strict > keeps the first part on ties (numpy argmax)
      }
    });
    return [score, src];
  }
  function rrf(rankLists, k) {                      // Map(id -> score), rank starting at 1
    const sc = new Map();
    for (const lst of rankLists) lst.forEach((item, r) => sc.set(item, (sc.get(item) || 0) + 1 / (k + r + 1)));
    return sc;
  }

  // ---------------------------------------------------------------- passage parsing ("Genesis 22", "Ephesians 4-6")
  let PASSAGE_RE = null, ALIAS = null;
  function buildPassageRegex() {
    ALIAS = CFG.books.aliases;
    const alts = Object.keys(ALIAS).sort((a, b) => b.length - a.length)
      .map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+")).join("|");
    const NUM = "\\d{1,3}|[a-z]+(?:[- ][a-z]+)?";
    PASSAGE_RE = new RegExp(`(?<![a-z0-9])(?<book>${alts})\\.?\\s*(?:chapters?\\s+|ch\\.?\\s*)?(?<ch>${NUM})` +
      `(?::\\d+(?:\\s*[-\u2013]\\s*\\d+)?|\\s*(?:[-\u2013]|to|through)\\s*(?<ch2>${NUM}))?(?![a-z0-9])`, "gi");
  }
  function spokenNumbers(text) {                    // numbers.py spoken_numbers
    const WV = CFG.number_words.word_value, runs = []; let cur = [];
    for (const tok of text.toLowerCase().match(/\d+|[a-z]+/g) || []) {
      if (/^\d+$/.test(tok) || tok in WV || tok === "hundred" || tok === "hundredth") cur.push(tok);
      else if (tok === "and" && cur.length) continue;
      else { if (cur.length) runs.push(cur); cur = []; }
    }
    if (cur.length) runs.push(cur);
    const out = new Set();
    for (const run of runs) {
      const g = []; let c = null;
      for (const tok of run) {
        if (/^\d+$/.test(tok)) { if (c !== null) g.push(c); g.push(parseInt(tok, 10)); c = null; }
        else if (tok === "hundred" || tok === "hundredth") c = (c || 1) * 100;
        else {
          const v = WV[tok];
          if (c === null) c = v;
          else if (v < 10 && c % 10 === 0 && c >= 20) c += v;
          else if (c >= 100 && c % 100 === 0 && v < 100) c += v;
          else { g.push(c); c = v; }
        }
      }
      if (c !== null) g.push(c);
      g.forEach((x) => out.add(x));
      for (let i = 0; i + 1 < g.length; i++) out.add(parseInt(`${g[i]}${g[i + 1]}`, 10));
    }
    return out;
  }
  function toInt(tok) {
    tok = tok.trim().toLowerCase();
    if (/^\d+$/.test(tok)) return parseInt(tok, 10);
    const n = spokenNumbers(tok);
    return n.size === 1 ? [...n][0] : null;
  }
  function parsePassages(query) {
    const out = [], names = CFG.books.names, chap = CFG.books.chapters;
    for (const m of query.matchAll(PASSAGE_RE)) {
      const book = ALIAS[m.groups.book.toLowerCase().replace(/\s+/g, " ")];
      if (!book) continue;
      const max = chap[names.indexOf(book)], ch = toInt(m.groups.ch);
      if (ch === null || !(ch >= 1 && ch <= max)) continue;
      let ch2 = m.groups.ch2 ? toInt(m.groups.ch2) : null;
      if (ch2 === null || ch2 < ch) ch2 = ch;
      ch2 = Math.min(ch2, max);
      out.push({ book, chapter: ch, chapterEnd: ch2, label: `${book} ${ch}` + (ch2 !== ch ? `-${ch2}` : "") });
    }
    return out;
  }
  let REFS_BY_BOOK = null;
  function buildRefIndex() {
    REFS_BY_BOOK = new Map();
    for (const [sidx, b, ch, che, expl] of CFG.passage_refs) {
      const name = CFG.books.names[b];
      if (!REFS_BY_BOOK.has(name)) REFS_BY_BOOK.set(name, []);
      REFS_BY_BOOK.get(name).push({ sidx, ch, che, expl });
    }
  }
  function passageTiers(query, reasons) {           // sidx -> 0 explicit book | 1 implicit book
    const tier = new Map();
    for (const p of parsePassages(query)) {
      for (const r of REFS_BY_BOOK.get(p.book) || []) {
        if (!(r.ch <= p.chapterEnd && r.che >= p.chapter)) continue;
        const t = r.expl ? 0 : 1;
        if (!tier.has(r.sidx) || t < tier.get(r.sidx)) tier.set(r.sidx, t);
        const why = `passage ${p.label} (${t === 0 ? "explicit" : "implicit book"})`;
        const lst = reasons.get(r.sidx) || (reasons.set(r.sidx, []), reasons.get(r.sidx));
        if (!lst.includes(why)) lst.unshift(why);
      }
    }
    return tier;
  }

  // ---------------------------------------------------------------- concept mode
  function conceptScores(qv, score, reasons) {
    const n = SEC.length, w = CFG.weights;
    const own = new Float64Array(n).fill(NEG);
    const ss = similarities(qv, VEC.section);
    VEC.section.owner.forEach((o, i) => { own[o] = ss[i]; });
    const [idea, ideaArg] = groupMax(VEC.idea.owner, similarities(qv, VEC.idea), n);
    const [key, keyArg] = groupMax(VEC.key.owner, similarities(qv, VEC.key), n);
    const [best, src] = weightedMax([[w.section, own], [w.idea, idea], [w.key, key]], n);
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => best[b] - best[a]).slice(0, 100);   // stable
    for (const i of order) {
      if (best[i] <= NEG / 2) break;
      score.set(i, best[i]);
      reasons.set(i, [src[i] === 0 ? "semantic match to section" : src[i] === 1 ? `semantic match to idea: ${VEC.idea.text[ideaArg[i]]}` : `concept match: ${VEC.key.text[keyArg[i]]}`]);
    }
  }

  // ---------------------------------------------------------------- mention mode (FTS5 bm25 + phrase, over the exported token stream)
  const STOP = () => new Set(CFG.stop);
  const words = (q) => q.toLowerCase().match(/[a-z0-9]+/g) || [];
  function bm25Rank(counts, nHits, mult) {          // counts: Map doc -> tf (per phrase), as FTS5 bm25() with default k1=1.2, b=0.75
    // counts: array of {tf: Map(doc->tf), mult}; ranks docs by descending score, ties by doc (rowid) order, top 100
    const k1 = 1.2, b = 0.75, score = new Map();
    for (const { tf, mult: m } of counts) {
      const n = tf.size;
      let idf = Math.log((FTS.N - n + 0.5) / (n + 0.5));
      if (idf <= 0) idf = 1e-6;
      for (const [d, f] of tf) score.set(d, (score.get(d) || 0) + m * idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * FTS.total[d] / FTS.avgdl)));
    }
    return [...score.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]).slice(0, 100).map((e) => FTS.docs[e[0]][0]);
  }
  function termCounts(ids) {                        // Map term id -> Map(doc -> tf) for the wanted ids, one pass over the stream
    const want = new Map(ids.map((i) => [i, new Map()]));
    for (let d = 0; d < FTS.N; d++) {
      for (let p = FTS.off[d]; p < FTS.off[d + 1]; p++) {
        const m = want.get(FTS.tokens[p]);
        if (m) m.set(d, (m.get(d) || 0) + 1);
      }
    }
    return want;
  }
  function ftsRanked(query) {
    const stop = STOP(), toks = words(query).filter((t) => !stop.has(t)).map((t) => FTS.tid.get(stem(t)));
    const ids = [...new Set(toks.filter((t) => t !== undefined))];
    if (!ids.length) return [];
    const tc = termCounts(ids), mult = new Map();
    for (const t of toks) if (t !== undefined) mult.set(t, (mult.get(t) || 0) + 1);
    return bm25Rank(ids.map((i) => ({ tf: tc.get(i), mult: mult.get(i) })));
  }
  function phraseRanked(query) {
    const toks = words(query);
    if (!toks.length) return [];
    const ids = toks.map((t) => FTS.tid.get(stem(t)));
    if (ids.some((i) => i === undefined)) return [];
    const tf = new Map(), L = ids.length;
    for (let d = 0; d < FTS.N; d++) {
      let p = FTS.off[d], hits = 0;
      for (let c = 1; c <= 4; c++) {
        const end = p + FTS.docs[d][c];
        for (let i = p; i + L <= end; i++) {
          let ok = true;
          for (let j = 0; j < L; j++) if (FTS.tokens[i + j] !== ids[j]) { ok = false; break; }
          if (ok) hits++;
        }
        p = end;
      }
      if (hits) tf.set(d, hits);
    }
    return tf.size ? bm25Rank([{ tf, mult: 1 }]) : [];
  }
  function mentionScores(query, score, reasons) {
    const phrase = phraseRanked(query), kw = ftsRanked(query);
    for (const [k, v] of rrf([phrase, kw], CFG.rrf_k)) score.set(k, v);
    for (const s of phrase.slice(0, 30)) (reasons.get(s) || (reasons.set(s, []), reasons.get(s))).push(`exact phrase match (${query.trim()})`);
    const stop = STOP(), terms = words(query).filter((t) => !stop.has(t)), inPhrase = new Set(phrase.slice(0, 30));
    for (const s of kw.slice(0, 30)) if (!inPhrase.has(s)) (reasons.get(s) || (reasons.set(s, []), reasons.get(s))).push("keyword match" + (terms.length ? ` (${terms.slice(0, 5).join(", ")})` : ""));
  }

  // ---------------------------------------------------------------- ranking + response (api_search shape)
  function rank(query, mode, limit, qv) {
    const score = new Map(), reasons = new Map();
    if (mode === "concept") conceptScores(qv, score, reasons); else mentionScores(query, score, reasons);
    const tier = passageTiers(query, reasons);
    const key = (s) => [tier.has(s) ? tier.get(s) : 9, -(score.get(s) || 0), SEC[s].slug, SEC[s].ord];
    const cmp = (a, b) => { const x = key(a), y = key(b); return x[0] - y[0] || x[1] - y[1] || (x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0) || x[3] - y[3]; };
    const candidates = [...new Set([...tier.keys(), ...score.keys()])].sort(cmp);
    const per = new Map(), main = [], overflow = [];
    for (const s of candidates) {
      const n = (per.get(SEC[s].slug) || 0) + 1; per.set(SEC[s].slug, n);
      (n <= CFG.max_per_episode ? main : overflow).push(s);
    }
    return main.concat(overflow).slice(0, limit).map((s) => ({ sidx: s, score: score.get(s) || 0, reasons: reasons.get(s) || [] }));
  }
  function card(r) {
    const s = SEC[r.sidx], e = EPS[s.slug];
    return { episode: { slug: e.slug, number: e.number, title: e.title, season: e.season }, section_id: s.id, ordinal: s.ord, section_title: s.title,
      kind: s.kind, distillation: s.distillation, scripture: s.scripture, ideas: s.ideas, details: s.details,
      passage_match: r.reasons.some((x) => x.startsWith("passage ")), reasons: r.reasons, page_url: e.page_url, transcript_url: e.transcript_url };
  }
  function respond(q, mode, limit, season, book, ranked) {
    const out = [];
    for (const r of ranked) {
      const s = SEC[r.sidx], e = EPS[s.slug];
      if (!e) continue;
      if (season !== "" && season != null && e.season !== Number(season)) continue;
      if (book && !s.scripture.some((x) => x.book === book)) continue;
      out.push(card(r));
      if (out.length >= limit) break;
    }
    return { query: q, mode, results: out };
  }
  async function search(p, opts) {
    const q = (p.q || "").trim(), mode = p.mode || "concept", onStatus = (opts && opts.onStatus) || null;
    if (mode !== "concept" && mode !== "mention") throw new Error("400 mode must be concept or mention");
    if (!q) return { query: q, mode, results: [] };
    const limit = Math.min(Math.max(parseInt(p.limit || 20, 10), 1), 100), filtered = (p.season !== "" && p.season != null) || !!p.book;
    if (onStatus) onStatus("Searching\u2026");
    await loadCore();
    let ranked;
    if (mode === "mention") { await loadFts(); ranked = rank(q, mode, filtered ? Math.min(limit * 10, 400) : limit, null); }
    else {
      const [qv] = await Promise.all([embedQuery(q, onStatus), loadVectors()]);
      ranked = rank(q, mode, filtered ? Math.min(limit * 10, 400) : limit, qv);
    }
    return respond(q, mode, limit, p.season, p.book, ranked);
  }
  // Test hooks: score with a query vector computed elsewhere (Python), and the pieces under test.
  async function searchWithVector(q, qv, mode, limit) {
    await loadCore();
    if (mode === "mention") await loadFts(); else await loadVectors();
    return rank(q, mode, limit, Float32Array.from(qv)).map((r) => ({ id: SEC[r.sidx].id, slug: SEC[r.sidx].slug, ord: SEC[r.sidx].ord, score: r.score, reasons: r.reasons }));
  }
  async function _tools() { await loadCore(); return { stem, parsePassages }; }
  window.BEMA_SEARCH = { search, searchWithVector, stem, _tools, config: () => CFG, ready: loadCore };
})();
