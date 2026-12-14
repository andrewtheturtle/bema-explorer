"use strict";
// BEMA Explorer front end. All text goes into the DOM via textContent (never innerHTML): data comes from an LLM and transcripts.

const $ = (s, r = document) => r.querySelector(s);
const api = BEMA.api;                // data layer (api.js): the local server or the static build
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "href") {
      if (/^https?:\/\//i.test(v)) { e.href = v; e.target = "_blank"; e.rel = "noopener noreferrer"; }
      else if (/^#[\w%\-\/]*$/.test(v)) e.setAttribute("href", v);          // in-app route, e.g. #reader/2/3
    }
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}
const clear = (e) => { e.replaceChildren(); return e; };
const epLabel = (ep) => {
  const n = ep.number != null ? ep.number : ep.slug, t = String(ep.title).replace(new RegExp("^" + String(n).replace(/[^\w]/g, "\\$&") + "\\s*[:.-]\\s*"), "");
  return `Ep ${n}: ${t}`;
};
// Link system. INTERNAL (navigates inside the app) = outlined pill: .ilink, with .ilink-sm for dense lists and .ilink-primary for the
// one strong action. EXTERNAL (opens another site) = text link + small icon (.xlink), always target=_blank rel=noopener.
const ibtn = (text, onclick, cls = "ilink-sm") => h("button", { type: "button", class: ("ilink " + cls).trim(), onclick }, text);
const SVGNS = "http://www.w3.org/2000/svg";
function extIcon() {
  const svg = document.createElementNS(SVGNS, "svg"), path = document.createElementNS(SVGNS, "path");
  svg.setAttribute("viewBox", "0 0 12 12"); svg.setAttribute("class", "xicon"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("focusable", "false");
  path.setAttribute("d", "M5 2H2.5A1.5 1.5 0 0 0 1 3.5v6A1.5 1.5 0 0 0 2.5 11h6A1.5 1.5 0 0 0 10 9.5V7M7 1h4v4M11 1 5.5 6.5");
  path.setAttribute("fill", "none"); path.setAttribute("stroke", "currentColor"); path.setAttribute("stroke-width", "1.3");
  path.setAttribute("stroke-linecap", "round"); path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}
const xlink = (text, url, cls = "") => url ? h("a", { class: ("xlink " + cls).trim(), href: url }, text, extIcon(), h("span", { class: "sr-only" }, " (opens in new tab)")) : null;
const epLink = (ep, cls = "ilink-sm") => ibtn(epLabel(ep), () => openEpisode(ep.slug), cls);
let META = null;
const STATIC = BEMA.static;       // the shareable build: no transcript text, search runs in the browser
// In-app link into the Reader: whole episode, or one section.
const readHref = (slug, ord) => "#reader/" + encodeURIComponent(slug) + (ord != null ? "/" + ord : "");
const readLink = (slug, ord, text = "Read", cls = "ilink-sm") => h("a", { class: ("ilink readlink " + cls).trim(), href: readHref(slug, ord), onclick: () => { $("#panel").hidden = true; } }, text);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* private mode etc. */ } },
};

// ------------------------------------------------------------------ tabs
function showTab(name, fromRoute) {
  if (name === "reader" && !fromRoute) { navigate("reader/" + encodeURIComponent(READER.slug || store.get("bema.reader.last", "1"))); return; }
  for (const b of document.querySelectorAll("#tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === name));
  for (const t of document.querySelectorAll(".tab")) t.hidden = t.id !== "tab-" + name;
  if (name === "resources") loadResources();
  if (name === "glossary" && !fromRoute) renderGlossary();
  if (name === "graph") { if (GRAPH) { renderGraph(); syncSim(); } else loadGraph(); } else if (typeof syncSim === "function") syncSim();
  if (!fromRoute && name !== "reader" && location.hash.slice(1).split("/")[0] !== name) history.pushState(null, "", "#" + name);
  if (name !== "reader") document.title = "BEMA Explorer";
}
function navigate(hash) { if (location.hash !== "#" + hash) location.hash = hash; else route(); }
$("#tabs").addEventListener("click", (e) => { const t = e.target.closest("button[data-tab]"); if (t) navigate(t.dataset.tab); });

// ------------------------------------------------------------------ shared renderers
function scriptureChips(refs) {
  return h("div", { class: "chips" }, refs.map((r) =>
    h("span", { class: "chip" + (r.explicit ? "" : " implicit"), title: r.explicit ? "book named in the transcript" : "book implied by context" }, r.label)));
}
function ideaList(ideas, details) {
  const out = [];
  if (ideas.length) out.push(h("ul", { class: "ideas" }, ideas.map((t) => h("li", null, t))));
  if (details.length) {
    out.push(h("details", { class: "more" }, h("summary", null, `${details.length} detail${details.length > 1 ? "s" : ""} and anecdote${details.length > 1 ? "s" : ""}`),
      h("ul", null, details.map((d) => h("li", null, h("span", { class: "chip imp" }, d.kind), " ", d.text)))));
  }
  return out;
}

// ------------------------------------------------------------------ search
// Concept search is the default; "Exact match" switches to mention mode (exact words, names, phrases). Not remembered: every visit starts on concept.
const searchMode = () => ($("#exact").checked ? "mention" : "concept");
$("#exact").addEventListener("change", () => { if ($("#q").value.trim()) runSearch(); });
async function runSearch(ev) {
  if (ev) ev.preventDefault();
  const q = $("#q").value.trim();
  const box = clear($("#results")), st = $("#search-status");
  if (!q) { st.textContent = ""; return; }
  st.textContent = "Searching… (the first search loads the embedding model)";
  try {
    const d = await api("/api/search", { q, limit: 20, season: $("#f-season").value, book: $("#f-book").value, mode: searchMode() },
      { onStatus: (t) => { st.textContent = t; } });   // the static backend reports model loading progress
    st.textContent = d.results.length ? `${d.results.length} places to read or listen to` : "No results.";
    for (const r of d.results) box.append(resultCard(r));
  } catch (e) { st.textContent = "Search failed: " + e.message; }
}
function resultCard(r) {
  const why = r.reasons.slice(0, 3).join("; ");
  return h("article", { class: "card" },
    h("div", { class: "ep" }, epLink(r.episode, ""), r.episode.season != null ? h("span", { class: "muted" }, `  · season ${r.episode.season}`) : null),
    h("h3", null, `${r.ordinal}. ${r.section_title}`,
      r.kind === "recap" ? h("span", { class: "badge" }, "recap") : null,
      r.passage_match ? h("span", { class: "badge hit" }, "passage match") : null),
    h("p", { class: "distill" }, r.distillation),
    r.scripture.length ? scriptureChips(r.scripture) : null,
    ideaList(r.ideas, r.details),
    why ? h("div", { class: "why-line" }, "why: " + why) : null,
    h("div", { class: "links" }, readLink(r.episode.slug, r.ordinal, "Read in context"),
      xlink("Episode page", r.page_url), xlink("Full transcript", r.transcript_url)));
}
$("#search-form").addEventListener("submit", runSearch);

// ------------------------------------------------------------------ episode panel
// Title and one meta line, then links (Open in Reader first), blurb, and collapsible sections (only the first is open).
const STUDY_LABEL = { discussion_video: "Discussion video", notes_pdf: "Notes PDF", companion: "Companion" };
const uniqBy = (arr, key) => { const seen = new Set(); return arr.filter((x) => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; }); };
function moreLinks(e) {
  const out = [];
  for (const l of e.study_links || []) {
    if (l.kind === "legacy" && l.subtype !== "transcript") continue;               // original audio / notes of the old site: noise
    if (l.kind === "study_tool" && l.subtype === "transcript") continue;           // same doc as the Transcript link
    out.push({ text: l.kind === "legacy" ? "Legacy transcript" : STUDY_LABEL[l.subtype] || l.label || l.url, url: l.url });
  }
  return uniqBy(out, (l) => l.text);
}
function disclosure(title, count, open, ...kids) {
  return h("details", { class: "dsec", open }, h("summary", null, h("span", { class: "dname" }, title), count != null ? h("span", { class: "gcount" }, String(count)) : null), h("div", { class: "dbody" }, kids));
}
function clampedBlurb(text) {
  const p = h("p", { class: "blurb clamp" }, text), btn = h("button", { type: "button", class: "linklike more-btn", hidden: true }, "more");
  btn.addEventListener("click", () => { const c = p.classList.toggle("clamp"); btn.textContent = c ? "more" : "less"; });
  requestAnimationFrame(() => { if (p.scrollHeight > p.clientHeight + 2) btn.hidden = false; });
  return h("div", null, p, btn);
}
function focusClusterInGraph(id) {
  const radio = document.querySelector("input[name=layer][value=thematic]");
  if (layer() !== "thematic") { radio.checked = true; onLayerChange(); }
  focusCluster = id; selected = null; userMoved = false;
  $("#panel").hidden = true;
  navigate("graph");
  if (GRAPH) renderGraph();
}
// Guide block shared by the Reader (secLink jumps inside the page) and the episode panel (secLink opens the Reader at the section).
function guideBlock(g, secLink) {
  if (!g) return h("p", { class: "muted" }, "No discussion guide for this episode yet.");
  return h("div", { class: "guide" },
    g.takeaways.length ? [h("h4", { class: "gd-h" }, "Takeaways"), h("ul", { class: "gd-list" }, g.takeaways.map((t) => h("li", null, t)))] : null,
    g.questions.length ? [h("h4", { class: "gd-h" }, "Discussion questions"),
      h("ol", { class: "gd-list gd-q" }, g.questions.map((q) => h("li", null, q.text, q.section_ordinal != null ? [" ", secLink(q.section_ordinal)] : null)))] : null);
}
let panelSeq = 0;
async function openEpisode(slug) {
  const my = ++panelSeq, spot = spotSeq, p = $("#panel"), body = clear($("#panel-body"));
  p.hidden = false; p.scrollTop = 0; p.setAttribute("aria-label", "Episode detail");
  body.append(h("p", { class: "muted" }, "Loading…"));
  try {
    const [d] = await Promise.all([api("/api/episodes/" + encodeURIComponent(slug)), loadPaths()]);
    if (my !== panelSeq) return;                       // another panel was opened meanwhile
    clear(body);
    const e = d.episode, more = moreLinks(e);
    body.append(h("h2", null, epLabel(e)),
      h("div", { class: "muted" }, [e.pub_date ? e.pub_date.slice(0, 10) : null, e.season != null ? `season ${e.season}` : null,
        e.hosts.length ? e.hosts.join(", ") : null].filter(Boolean).join(" · ")),
      h("div", { class: "plinks" }, readLink(e.slug, null, "Open in Reader", "ilink-primary"),
        xlink("Episode page", e.page_url), xlink("Transcript", e.transcript_url),
        more.length ? h("details", { class: "morelinks" }, h("summary", null, "More"),
          h("div", null, more.map((l) => xlink(l.text, l.url)))) : null),
      e.blurb ? clampedBlurb(e.blurb) : null);
    const content = d.sections.filter((s) => s.kind === "content");          // recap / banter / ad / housekeeping stay out of this list
    if (content.length) body.append(disclosure("Sections", content.length, true,
      content.map((s) => h("div", { class: "srow" }, readLink(e.slug, s.ordinal, `${s.ordinal}. ${s.title}`, "ilink-sm srow-link")))));
    if (d.guide) body.append(disclosure("Discussion guide", d.guide.questions.length, false,
      guideBlock(d.guide, (ord) => readLink(e.slug, ord, "§" + ord)), h("div", { class: "gd-open" }, readLink(e.slug, null, "Open in Reader"))));
    if (d.cluster && PATHS && PATHS[d.cluster.id]) body.append(pathBlock(d.cluster.id, d.cluster.name || `Group ${d.cluster.id}`, e.slug));
    if (d.scripture.length) body.append(disclosure("Scripture", d.scripture.length, false, scriptureChips(d.scripture)));
    if (d.cluster || d.thematic_neighbors.length || d.scripture_neighbors.length) {
      const kids = [];
      if (d.cluster) kids.push(h("div", { class: "cl-line" }, h("strong", null, d.cluster.name || `Group ${d.cluster.id}`),
        h("span", { class: "muted" }, `  ${d.cluster.size} episodes `),
        ibtn("focus in graph", () => focusClusterInGraph(d.cluster.id))));
      if (d.thematic_neighbors.length) kids.push(h("div", { class: "sublabel" }, "Related by ideas"),
        d.thematic_neighbors.map((n) => h("div", { class: "nb-item" }, epLink(n), " ", readLink(n.slug, null, "Read"), " ",
          ibtn("why?", () => { showTab("graph"); showEdgeFor("thematic", slug, n.slug); }, "ilink-sm why-btn"))));
      if (d.scripture_neighbors.length) kids.push(h("div", { class: "sublabel" }, "Share scripture"),
        d.scripture_neighbors.map((n) => h("div", { class: "nb-item" }, epLink(n.episode),
          h("span", { class: "muted", title: n.shared.map((c) => c.label).join(", ") }, `  ${n.shared.slice(0, 3).map((c) => c.label).join(", ")}${n.shared.length > 3 ? ` +${n.shared.length - 3}` : ""}`))));
      body.append(disclosure("Theme and related episodes", d.thematic_neighbors.length + d.scripture_neighbors.length, false, kids));
    }
    if (d.resources.length) {
      const by = new Map();
      for (const r of d.resources) { if (!by.has(r.id)) by.set(r.id, { ...r, ords: [] }); by.get(r.id).ords.push(r.section_ordinal); }
      body.append(disclosure("Resources", by.size, false, [...by.values()].map((r) => h("div", { class: "mention tight" },
        ibtn(r.name, () => { $("#panel").hidden = true; showTab("resources"); expandResource(r.id); }),
        h("span", { class: "muted" }, ` ${r.kind} · `), [...new Set(r.ords)].map((o) => [readLink(e.slug, o, "§" + o), " "])))));
    }
    if (cy && spot === spotSeq) highlightNode(slug);   // unless the user clicked something else while this loaded
  } catch (err) { if (my === panelSeq) clear(body).append(h("p", null, "Could not load episode: " + err.message)); }
}
$("#panel-close").addEventListener("click", () => { $("#panel").hidden = true; });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("#panel").hidden = true; });

// ------------------------------------------------------------------ resources
// Flat table or grouped (category / author / episode / season / first letter). Groups are <details>, collapsed by default, body built on first open.
let RES = [], EPS = null, AUTH = null, resSort = { key: "n_episodes", dir: -1 };
const openGroups = new Set();              // "<groupBy>:<key>" of groups the user opened
const CATS = [["book", "Books"], ["teacher_writer", "Teachers & writers"], ["podcast", "Podcasts"], ["article", "Articles"],
  ["organization_site", "Organizations & sites"], ["bible_translation_tool", "Bible translations & tools"], ["course_curriculum", "Courses"],
  ["other", "Other"]];           // category bema_episode ("BEMA episodes") is deliberately not listed: see HIDDEN_CATS
const CAT_LABEL = Object.fromEntries(CATS), CAT_ORDER = CATS.map((c) => c[0]);
const HIDDEN_CATS = new Set(["bema_episode"]);       // never shown in the Resources tab (the data stays in the DB and the curation file)
const GROUP_LIMIT = 300;
const WORK_TAG = { book: "book", article: "article", podcast: "podcast" };

let resLoading = null;
async function loadResources() {
  if (RES.length) return;
  if (!resLoading) resLoading = (async () => {
    [RES, EPS] = await Promise.all([api("/api/resources"), EPS ? EPS : api("/api/episodes")]);
    RES = RES.filter((r) => !HIDDEN_CATS.has(catOf(r)));
    EPS = new Map(EPS.map ? EPS.map((e) => [e.slug, e]) : EPS);
    renderResources();
  })();
  await resLoading;
}
const epSortKey = (e) => (e.number == null ? 1e9 : e.number);
const catOf = (r) => r.category || "other";
function groupKeys(r, by) {
  // A resource can sit in several groups (several episodes or seasons); that is intended.
  if (by === "category") { const c = catOf(r); return [{ key: c, label: CAT_LABEL[c] || c, order: (CAT_ORDER.indexOf(c) + 1 || 99) }]; }
  if (by === "letter") { const c = (r.name.trim()[0] || "#").toUpperCase(); const k = /[A-Z]/.test(c) ? c : "#";
    return [{ key: k, label: k, order: k === "#" ? "~" : k }]; }
  if (by === "episode") return (r.episodes || []).map((s) => EPS.get(s)).filter(Boolean)
    .map((e) => ({ key: e.slug, label: epLabel(e), order: epSortKey(e) }));
  if (by === "season") return [...new Set((r.episodes || []).map((s) => (EPS.get(s) || {}).season))].filter((x) => x != null)
    .map((s) => ({ key: String(s), label: "Season " + s, order: s }));
  return [];
}
function compareRes(a, b) {
  const x = a[resSort.key], y = b[resSort.key];
  return (typeof x === "string" ? x.localeCompare(y) : x - y) * resSort.dir || a.name.localeCompare(b.name);
}
// Text filter also matches the author's name and the titles of a person's works.
const resMatches = (r, q) => !q || r.name.toLowerCase().includes(q) || (r.author && (r.author.name || "").toLowerCase().includes(q))
  || (r.works || []).some((w) => w.name.toLowerCase().includes(q));
function resRowOf(w) { return RES.find((x) => x.id === w.id) || { ...w, author: null, works: [], episodes: [] }; }
async function renderResources() {
  const by = $("#r-group").value;
  if (by === "author" && !AUTH) {
    $("#r-status").textContent = "Loading authors…";
    try { AUTH = await api("/api/resources?group=author"); for (const a of AUTH) a.works = a.works.filter((w) => !HIDDEN_CATS.has(catOf(w))); } catch (e) { $("#r-status").textContent = "Failed: " + e.message; return; }
  }
  const q = $("#r-q").value.trim().toLowerCase(), cat = $("#r-cat").value;
  const host = clear($("#r-list"));
  $("#r-expand").hidden = by === "none";
  if (by === "author") return renderAuthors(host, q, cat);
  const rows = RES.filter((r) => (!cat || catOf(r) === cat) && resMatches(r, q)).sort(compareRes);
  if (by === "none") {
    $("#r-status").textContent = `${rows.length} of ${RES.length} resources`;
    host.append(resTable(rows.slice(0, 500), by));
    if (rows.length > 500) host.append(h("p", { class: "muted" }, "Showing the first 500; refine the filter."));
    return;
  }
  const groups = new Map();
  for (const r of rows) for (const g of groupKeys(r, by)) {
    if (!groups.has(g.key)) groups.set(g.key, { ...g, rows: [] });
    groups.get(g.key).rows.push(r);
  }
  const list = [...groups.values()].sort((a, b) => (typeof a.order === "number" && typeof b.order === "number" ? a.order - b.order
    : String(a.order).localeCompare(String(b.order))) || a.label.localeCompare(b.label));
  $("#r-status").textContent = `${rows.length} of ${RES.length} resources in ${list.length} group${list.length === 1 ? "" : "s"}` +
    (by === "episode" || by === "season" ? " (a resource appears under each episode or season that mentions it)" : "");
  for (const g of list) host.append(groupEl(by + ":" + g.key, g.label, g.rows.length, q, () => [resTable(g.rows.slice(0, GROUP_LIMIT), by),
    ...(g.rows.length > GROUP_LIMIT ? [h("p", { class: "muted" }, `Showing ${GROUP_LIMIT} of ${g.rows.length}; use the filter.`)] : [])]));
  syncExpandLabel();
}
function groupEl(id, label, count, q, build) {
  const d = h("details", { class: "group", "data-gkey": id });
  d.append(h("summary", null, h("span", { class: "gname" }, label), h("span", { class: "gcount" }, String(count))));
  const fill = () => { if (!d.dataset.filled) { d.dataset.filled = "1"; d.append(...build()); } };
  d.addEventListener("toggle", () => { if (d.open) { openGroups.add(id); fill(); } else openGroups.delete(id); });
  if (q || openGroups.has(id)) { d.open = true; fill(); }       // typing a filter opens the matching groups
  return d;
}
function renderAuthors(host, q, cat) {
  const out = [];
  for (const a of AUTH) {
    const nameHit = !q || a.name.toLowerCase().includes(q);
    let works = a.works.map(resRowOf);
    if (cat && cat !== "teacher_writer") works = works.filter((w) => catOf(w) === cat);
    if (q && !nameHit) works = works.filter((w) => w.name.toLowerCase().includes(q));
    if (!works.length) continue;
    out.push({ a, works: works.sort(compareRes) });
  }
  $("#r-status").textContent = `${out.length} teachers & writers with works`;
  for (const { a, works } of out) {
    const me = RES.find((x) => x.id === a.id), eps = ((me && me.episodes) || []).map((s) => EPS.get(s)).filter(Boolean).sort((x, y) => epSortKey(x) - epSortKey(y));
    host.append(groupEl("author:" + a.id, a.name, works.length, q, () => {
      const body = [resTable(works, "author")];
      if (eps.length) body.push(h("div", { class: "rmention-eps" }, h("span", { class: "muted" }, `${a.name} is mentioned in: `),
        ...eps.slice(0, 12).map((e) => epLink(e)), eps.length > 12 ? h("span", { class: "muted" }, ` and ${eps.length - 12} more`) : null));
      return body;
    }));
  }
  syncExpandLabel();
}
function gotoAuthor(id) {
  $("#r-q").value = ""; $("#r-cat").value = ""; $("#r-group").value = "author";
  openGroups.add("author:" + id);
  renderResources().then(() => { const d = document.querySelector(`#r-list details.group[data-gkey="author:${id}"]`); if (d) d.scrollIntoView({ block: "start" }); });
}
function resTable(rows, by) {
  const t = h("table", { class: "rtable" }, h("tbody"));
  for (const r of rows) {
    const c = catOf(r);
    const byline = r.author && r.author.name && by !== "author"
      ? h("span", { class: "rby" }, "by ", ibtn(r.author.name, (ev) => { ev.stopPropagation(); gotoAuthor(r.author.id); }),
          r.author.inferred ? h("span", { class: "rinf" }, " (inferred)") : null) : null;
    const tag = by === "category" ? null : by === "author" ? (WORK_TAG[c] || null) : (CAT_LABEL[c] || null);
    const find = r.search_url ? h("span", { class: "rfind" }, xlink("find this book", r.search_url, "xlink-quiet")) : null;
    const nm = h("td", { class: "rname" }, h("span", { class: "rtitle" }, r.name), tag ? h("span", { class: "rkind" }, tag) : null);
    if (byline || find) nm.append(h("div", { class: "rsub" }, byline, find));
    t.tBodies[0].append(h("tr", { class: "res-row", "data-rid": r.id, tabindex: "0",
      onclick: (ev) => { if (!ev.target.closest("a, button")) toggleResource(ev.currentTarget, r.id); },
      onkeydown: (ev) => { if (ev.target === ev.currentTarget && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); toggleResource(ev.currentTarget, r.id); } } },
      nm, h("td", { class: "num" }, `${r.n_episodes} ep${r.n_episodes === 1 ? "" : "s"}`)));
  }
  return t;
}
function syncExpandLabel() {
  const ds = document.querySelectorAll("#r-list details.group");
  const allOpen = ds.length && [...ds].every((d) => d.open);
  $("#r-expand").textContent = allOpen ? "Collapse all" : "Expand all";
}
$("#r-expand").addEventListener("click", () => {
  const ds = [...document.querySelectorAll("#r-list details.group")];
  const open = !(ds.length && ds.every((d) => d.open));
  for (const d of ds) d.open = open;
  syncExpandLabel();
});
$("#r-list").addEventListener("toggle", syncExpandLabel, true);
async function toggleResource(row, id) {
  const nxt = row.nextElementSibling;
  if (nxt && nxt.classList.contains("detail")) { nxt.remove(); return; }
  const td = h("td", { colspan: 2 }, h("span", { class: "muted" }, "Loading…"));
  row.after(h("tr", { class: "detail" }, td));
  try {
    const d = await api("/api/resources/" + id);
    clear(td);
    td.append(h("div", { class: "muted" }, `${d.n_mentions} mention${d.n_mentions === 1 ? "" : "s"} across ${d.n_episodes} episode${d.n_episodes === 1 ? "" : "s"}`));
    for (const m of d.mentions) td.append(h("div", { class: "mention" }, epLink(m.episode),
      h("span", { class: "muted" }, ` · section ${m.section_ordinal}: ${m.section_title} `), readLink(m.episode.slug, m.section_ordinal),
      h("div", null, m.context)));
    if (d.links.length) {
      td.append(h("div", { class: "muted" }, "Show-note links"));
      td.append(h("ul", null, d.links.map((l) => h("li", null, xlink(l.label || l.url, l.url),
        h("span", { class: "muted" }, ` (ep ${l.episode.number ?? l.episode.slug})`)))));
    }
  } catch (e) { clear(td).append("Failed: " + e.message); }
}
async function expandResource(id) {
  await loadResources();
  $("#r-q").value = ""; $("#r-cat").value = "";
  if ($("#r-group").value === "author") $("#r-group").value = "category";
  const r = RES.find((x) => x.id === id);
  if (r) for (const g of groupKeys(r, $("#r-group").value)) openGroups.add($("#r-group").value + ":" + g.key);
  await renderResources();
  const row = document.querySelector(`#r-list tr.res-row[data-rid="${id}"]`);
  if (row) { row.scrollIntoView({ block: "center" }); toggleResource(row, id); }
}
$("#r-q").addEventListener("input", renderResources);
$("#r-cat").addEventListener("change", renderResources);
$("#r-group").addEventListener("change", renderResources);
$("#r-sort").addEventListener("change", () => {
  const [key, dir] = $("#r-sort").value.split(":");
  resSort = { key, dir: Number(dir) };
  renderResources();
});

// ------------------------------------------------------------------ graph (Cytoscape + cola force simulation)
// Two layers. Thematic: episodes inside labeled cluster groups. Books: Bible books inside canon-division groups.
let cy = null, GRAPH = null, selected = null, simLayout = null, gseq = 0, refitTimer = null, userMoved = false, focusCluster = null;
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const isDark = () => matchMedia("(prefers-color-scheme: dark)").matches;
const layer = () => document.querySelector("input[name=layer]:checked").value;
const onGraphTab = () => !$("#tab-graph").hidden;
const seasonColor = (s) => `hsl(${((s || 0) * 37) % 360}, 38%, ${isDark() ? 58 : 62}%)`;
// Cluster hues walk the golden angle so neighbouring ids differ a lot; "Other" is grey.
const clusterHue = (id) => (id * 137.508 + 20) % 360;
const DIV_HUE = { "Torah": 28, "History": 48, "Wisdom": 330, "Major Prophets": 6, "Minor Prophets": 278, "Gospels & Acts": 208,
  "Paul": 168, "General Letters": 122, "Revelation": 244, "Extra-biblical": null };
const hsl = (h, s, l, a) => h == null ? `hsla(0, 0%, ${l}%, ${a ?? 1})` : `hsla(${h}, ${s}%, ${l}%, ${a ?? 1})`;
const nodeFill = (h, season) => h === undefined ? seasonColor(season) : hsl(h, 48, isDark() ? 60 : 64);
function hueOf(d) {                          // hue for a node's colour group, or undefined when colouring by season
  if (GRAPH && GRAPH.layer === "books") return DIV_HUE[d.division] ?? null;
  if ($("#g-color").value === "season") return undefined;
  return d.cluster == null ? null : clusterHue(d.cluster);
}
function recolor() {
  if (!cy) return;
  cy.batch(() => {
    cy.nodes().forEach((n) => {
      const d = n.data();
      if (d.group) { n.data({ fill: hsl(d.hue, 55, isDark() ? 58 : 52), border: hsl(d.hue, 45, isDark() ? 66 : 46) }); return; }
      n.data("color", nodeFill(hueOf(d), d.season));
    });
  });
}

function cyStyle() {
  return [
    { selector: "node[!group]", style: { "background-color": "data(color)", label: "data(label)", color: css("--fg"), "font-size": 10,
        "text-valign": "center", "text-halign": "center", width: "data(w)", height: "data(h)", shape: "data(shape)", "text-outline-width": 0 } },
    { selector: "node[?group]", style: { "background-color": "data(fill)", "border-width": 1.2, "border-color": "data(border)", "border-style": "solid",
        shape: "round-rectangle", "background-opacity": isDark() ? 0.13 : 0.10, label: "data(label)", "text-valign": "top", "text-halign": "center", "text-margin-y": -3, "font-size": 13,
        "font-weight": 600, color: css("--fg"), padding: 14, "compound-sizing-wrt-labels": "include" } },
    { selector: "edge", style: { width: 1.2, "line-color": css("--edge"), opacity: 0.6, "curve-style": "straight", "overlay-padding": 4 } },
    { selector: "edge.nearest", style: { "line-style": "dashed", "line-dash-pattern": [4, 4], opacity: 0.4, width: 1 } },
    { selector: "edge.inter", style: { width: 0.8, opacity: 0.2 } },
    { selector: ".faded", style: { opacity: 0.12 } },
    { selector: "node.hl", style: { "border-width": 3, "border-color": css("--focus") } },
    { selector: "node[?group].hl", style: { "border-width": 2.5 } },
    { selector: "edge.lit", style: { "line-color": css("--accent"), opacity: 1, width: 2.4, "line-style": "solid", "overlay-padding": 8, "z-index": 8 } },
    { selector: "edge.sel", style: { "line-color": css("--focus"), opacity: 1, width: 3.6, "overlay-padding": 8, "z-index": 10 } },
  ];
}
// Live layout: cola with infinite:true keeps a force simulation running, so nodes settle gently and a dragged node pulls its neighbours.
// Edges inside a group are short, edges between groups are long (and drawn faint), so each group condenses into its own region.
function colaOptions(randomize) {
  const books = GRAPH && GRAPH.layer === "books";
  // Only edges inside a group pull on the layout; edges between groups are drawn faint but do not stretch the groups.
  return { name: "cola", eles: cy.elements().not("edge.inter"), animate: true, infinite: true, randomize, fit: false, padding: 24, refresh: 1,
    maxSimulationTime: 4000, avoidOverlap: true, handleDisconnected: false, convergenceThreshold: 0.001, nodeSpacing: () => (books ? 6 : 6),
    edgeLength: (e) => (books ? 74 : e.hasClass("nearest") ? 70 : 60), ungrabifyWhileSimulating: false, centerGraph: false };
}
// An infinite cola simulation ticks every animation frame and keeps one CPU core ~busy, so it runs while the graph is being
// looked at or changed and rests after IDLE_MS without interaction; grabbing a node (or any press on the canvas) wakes it again.
const IDLE_MS = 12000;
let idleTimer = null;
function touchSim() {
  clearTimeout(idleTimer);
  if (!wantSim()) return;
  if (!simLayout) startSim(false);
  idleTimer = setTimeout(stopSim, IDLE_MS);
}
function stopSim() { clearTimeout(idleTimer); if (simLayout) { try { simLayout.stop(); } catch (_) { /* already stopped */ } simLayout = null; } }
function wantSim() { return !!cy && onGraphTab() && !document.hidden && $("#g-live").checked && graphVisible; }
function startSim(randomize) {
  stopSim();
  if (!cy || cy.nodes().empty()) return;
  if (!wantSim()) { pendingLayout = true; return; }
  pendingLayout = false;
  simLayout = cy.layout(colaOptions(randomize));
  simLayout.run();
  clearTimeout(idleTimer); idleTimer = setTimeout(stopSim, IDLE_MS);
}
let pendingLayout = false, graphVisible = true;
function syncSim() {                       // call whenever tab / visibility / live toggle changes
  if (!cy) return;
  if (wantSim()) touchSim(); else stopSim();
}
function refitSoon() {
  clearTimeout(refitTimer);
  const fit = (again) => { if (cy && !userMoved) cy.fit(undefined, 24); if (again) refitTimer = setTimeout(() => fit(false), again); };
  refitTimer = setTimeout(() => fit(2500), 1500);   // the simulation is still spreading out at first, so fit twice
}
document.addEventListener("visibilitychange", syncSim);

async function loadGraph() {
  const my = ++gseq;
  $("#g-status").textContent = "Loading…";
  try {
    const g = await api("/api/graph", { layer: layer() });
    if (my !== gseq) return;               // a newer request superseded this one
    GRAPH = g;
    renderGraph();
  } catch (e) { if (my === gseq) $("#g-status").textContent = "Could not load graph: " + e.message; }
}
function ensureCy() {
  if (cy) return;
  cy = cytoscape({ container: $("#cy"), elements: [], style: cyStyle(), minZoom: 0.15, maxZoom: 4 });
  window.__cy = cy;
  // Cytoscape caches the container's page offset; refresh it whenever the pointer enters or presses on the canvas so hit-tests stay exact.
  for (const ev of ["pointerenter", "pointerdown"]) $("#cy").addEventListener(ev, () => cy.resize(), true);
  $("#cy").addEventListener("pointerdown", touchSim, true);
  cy.on("drag free", touchSim);
  const tip = h("div", { class: "muted", style: "position:absolute;z-index:5;pointer-events:none;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:3px 8px;display:none;max-width:260px" });
  $("#cy").style.position = "relative"; $("#cy").append(tip);
  cy.on("mouseover", "node[!group]", (e) => { const n = e.target, p = n.renderedPosition();
    tip.textContent = n.data("division") ? `${n.data("title")} (${n.data("division")})` : `Ep ${n.data("label")}: ${n.data("title")}`;
    tip.style.left = p.x + 14 + "px"; tip.style.top = p.y + 10 + "px"; tip.style.display = "block"; });
  cy.on("mouseout", "node", () => { tip.style.display = "none"; });
  // A node removed from under the pointer (layer switch, filter) never fires mouseout, so hide the tooltip then too.
  cy.on("remove viewport", () => { tip.style.display = "none"; });
  // One spotlight at a time: node, group, edge and reading path each REPLACE the current one; a click on empty canvas clears it.
  cy.on("tap", "node[!group]", (e) => { highlightNode(e.target.id()); if (GRAPH.layer === "books") openBook(e.target.id()); else openEpisode(e.target.id()); });
  cy.on("tap", "node[?group]", (e) => {
    const near = nearestEdge(e.renderedPosition, 7);          // a line crossing a group frame still counts as a line click
    if (near) { showEdge(near.data("source"), near.data("target")); return; }
    const d = e.target.data(); if (d.clusterId != null) openCluster(d.clusterId); else highlightSet(new Set(e.target.children().map((c) => c.id()))); });
  cy.on("tap", "edge", (e) => showEdge(e.target.data("source"), e.target.data("target")));
  // Cytoscape's own edge hit-testing misses a few percent of clicks on thin lines in dense graphs, so a click on empty canvas
  // snaps to the nearest line within a few pixels instead of silently doing nothing.
  cy.on("tap", (e) => {
    if (e.target !== cy) return;
    const near = nearestEdge(e.renderedPosition, 7);
    if (near) showEdge(near.data("source"), near.data("target")); else clearSelection();
  });
  for (const ev of ["wheel", "pointerdown"]) $("#cy").addEventListener(ev, () => { userMoved = true; clearTimeout(refitTimer); }, { passive: true });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { cy.style(cyStyle()); recolor(); renderLegend(); });
  if ("IntersectionObserver" in window) new IntersectionObserver((es) => { graphVisible = es[0].isIntersecting; syncSim(); }).observe($("#cy"));
}
function nearestEdge(p, maxPx) {
  let best = null, bd = maxPx;
  cy.edges().forEach((e) => {
    const a = e.source().renderedPosition(), b = e.target().renderedPosition();
    const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
    const d = Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
    if (d < bd) { bd = d; best = e; }
  });
  return best;
}

// Which group (parent) a node belongs to: cluster id or "o" (Other) for episodes, division for books.
const groupKey = (n) => (GRAPH.layer === "books" ? n.division : n.cluster == null ? "o" : "c" + n.cluster);
const groupId = (k) => "g:" + k;
const NOGROUP = "-";
function groupInfo(k) {
  if (GRAPH.layer === "books") return { label: k, hue: DIV_HUE[k] ?? null, clusterId: null };
  if (k === "o") return { label: "Other", hue: null, clusterId: null };
  const id = Number(k.slice(1)), c = (GRAPH.clusters || []).find((x) => x.id === id);
  return { label: c && c.label ? c.label : `Group ${id}`, hue: clusterHue(id), clusterId: id };
}
const nodeSize = (n) => {
  if (GRAPH.layer !== "books") return { w: 25, h: 25, shape: "ellipse" };
  return { w: Math.max(34, 7.2 * n.label.length + 16), h: 22, shape: "round-rectangle" };
};
// First placement: seed each group around its own spot so the simulation starts from a roughly untangled layout.
function seedPositions(groups, w, hgt, sizes, links) {
  const keys = [...groups], pos = {}, cx = w / 2, cy0 = hgt / 2;
  if (GRAPH.layer === "books") {      // Old Testament divisions on the top rows, New Testament below, canon order left to right
    if (w < 600) {                    // phone: two columns in canon order so the whole graph fits a narrow canvas
      keys.forEach((k, i) => { pos[k] = { x: cx + (i % 2 ? 1 : -1) * 105, y: cy0 + (Math.floor(i / 2) - 2) * 150 }; });
      return pos;
    }
    const ot = keys.filter((k) => ["Torah", "History", "Wisdom", "Major Prophets", "Minor Prophets"].includes(k));
    const nt = keys.filter((k) => !ot.includes(k));
    const place = (arr, y) => arr.forEach((k, i) => { pos[k] = { x: cx + (i - (arr.length - 1) / 2) * (w / (arr.length + 0.5)), y }; });
    place(ot, cy0 - hgt * 0.26); place(nt, cy0 + hgt * 0.26);
    return pos;
  }
  // Thematic: a small spring layout of the groups themselves (related groups end up side by side, unrelated ones apart).
  const r = {}; keys.forEach((k) => { r[k] = 27 * Math.sqrt(sizes[k] || 1) + 34; });
  keys.forEach((k, i) => { const a = (2 * Math.PI * i) / keys.length; pos[k] = { x: cx + 260 * Math.cos(a), y: cy0 + 200 * Math.sin(a) }; });
  for (let it = 0; it < 400; it++) {
    const f = {}; keys.forEach((k) => { f[k] = { x: 0, y: 0 }; });
    for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) {
      const a = keys[i], b = keys[j], dx = pos[b].x - pos[a].x, dy = pos[b].y - pos[a].y, d = Math.hypot(dx, dy) || 0.01;
      const w8 = links[a + "|" + b] || links[b + "|" + a] || 0, rest = (r[a] + r[b]) * (w8 ? 1.05 : 1.3);
      let m = 0;
      if (d < rest) m = (d - rest) * 0.5;                          // overlap: push apart
      else if (w8) m = (d - rest) * 0.02 * Math.min(w8, 6);         // linked: pull together
      const ux = dx / d, uy = dy / d;
      f[a].x += ux * m; f[a].y += uy * m; f[b].x -= ux * m; f[b].y -= uy * m;
    }
    keys.forEach((k) => { pos[k].x += f[k].x * 0.5 + (cx - pos[k].x) * 0.002; pos[k].y += f[k].y * 0.5 + (cy0 - pos[k].y) * 0.002; });
  }
  return pos;
}
function visibleSet() {                       // nodes/edges after "hide isolated" and cluster focus
  const hide = $("#g-hide-iso").checked;
  let edges = GRAPH.edges, nodes = GRAPH.nodes;
  if (focusCluster != null) {
    const inC = new Set(nodes.filter((n) => n.cluster === focusCluster).map((n) => n.id));
    edges = edges.filter((e) => inC.has(e.source) || inC.has(e.target));
    const keep = new Set([...inC]); for (const e of edges) { keep.add(e.source); keep.add(e.target); }
    nodes = nodes.filter((n) => keep.has(n.id));
  } else {
    const deg = {};
    for (const e of edges) if (e.kind !== "nearest") { deg[e.source] = 1; deg[e.target] = 1; }
    if (hide) { nodes = nodes.filter((n) => deg[n.id]); edges = edges.filter((e) => e.kind !== "nearest"); }
  }
  const ids = new Set(nodes.map((n) => n.id));
  return { nodes, edges: edges.filter((e) => ids.has(e.source) && ids.has(e.target)) };
}
function renderLegend() {
  const box = $("#g-legend");
  if (!GRAPH || GRAPH.layer !== "books") { box.hidden = true; return; }
  box.hidden = false; clear(box);
  for (const d of GRAPH.divisions) box.append(h("span", null, h("span", { class: "sw", style: `background:${hsl(DIV_HUE[d] ?? null, 48, isDark() ? 60 : 64)}` }), d));
}
function renderGraph() {
  if (!GRAPH) return;
  ensureCy();
  const books = GRAPH.layer === "books";
  $("#color-opt").hidden = books;
  $("#g-unfocus").hidden = focusCluster == null;
  const { nodes, edges } = visibleSet();
  const groupOf = {};
  const linkedDeg = new Set();
  for (const e of edges) if (e.kind !== "nearest") { linkedDeg.add(e.source); linkedDeg.add(e.target); }
  const matchOf = {};                          // unlinked episode -> its closest match (a weaker, dashed link)
  for (const e of edges) if (e.kind === "nearest") { if (!linkedDeg.has(e.source)) matchOf[e.source] = e.target; if (!linkedDeg.has(e.target)) matchOf[e.target] = e.source; }
  // Unlinked episodes with a closest-match link live outside any group box so the link can pull them next to their match.
  for (const n of nodes) groupOf[n.id] = !books && !linkedDeg.has(n.id) && matchOf[n.id] ? NOGROUP : groupKey(n);
  const groups = new Set(Object.values(groupOf)); groups.delete(NOGROUP);
  $("#g-status").textContent = books
    ? `${nodes.length} books, ${edges.length} links. Two books are linked when the hosts cite both in the same section. Colour = part of the canon. Drag a book to pull its neighbours.`
    : `${nodes.length} episodes in ${[...groups].filter((g) => g !== "o").length} groups, ${edges.length} links` +
      (focusCluster != null ? " (focused group and its direct neighbours)" : "") + `. Faint lines connect different groups. Click a group name or an episode.`;
  renderLegend();
  const wantEdge = new Set(edges.map((e) => e.source + "||" + e.target));
  const wantNode = new Set(nodes.map((n) => n.id)), wantGroup = new Set([...groups].map(groupId));
  let changed = false;
  stopSim();
  cy.batch(() => {
    cy.edges().forEach((e) => { if (!wantEdge.has(e.id())) { e.remove(); changed = true; } });
    cy.nodes("[!group]").forEach((n) => { if (!wantNode.has(n.id())) { n.remove(); changed = true; } });
    cy.nodes("[?group]").forEach((n) => { if (!wantGroup.has(n.id())) { n.remove(); changed = true; } });
    const w = cy.width() || 600, hgt = cy.height() || 400;
    const first = cy.nodes().empty();
    const sizes = {}, links = {};
    for (const k of Object.values(groupOf)) sizes[k] = (sizes[k] || 0) + 1;
    for (const e of edges) { const a = groupOf[e.source], b = groupOf[e.target]; if (e.kind !== "nearest" && a !== b) links[a + "|" + b] = (links[a + "|" + b] || 0) + 1; }
    const seeds = seedPositions(groups, w, hgt, sizes, links);
    for (const k of groups) if (cy.getElementById(groupId(k)).empty()) {
      const gi = groupInfo(k);
      cy.add({ data: { id: groupId(k), group: true, label: gi.label, hue: gi.hue, clusterId: gi.clusterId } });
      changed = true;
    }
    const idx = {};                            // sunflower seeding inside each group: even spacing, no tall stacks
    const placed = [...nodes].sort((x, y) => (groupOf[x.id] === NOGROUP) - (groupOf[y.id] === NOGROUP));
    for (const n of placed) if (cy.getElementById(n.id).empty()) {
      const k = groupOf[n.id], sz = nodeSize(n);
      let s = seeds[k];
      if (k === NOGROUP) { const m = cy.getElementById(matchOf[n.id]); s = m.empty() ? { x: w / 2, y: hgt / 2 } : { x: m.position("x") + 40, y: m.position("y") + 40 }; }
      const i = (idx[k] = (idx[k] || 0) + 1), rad = (books ? 40 : 30) * Math.sqrt(i), ang = i * 2.39996;
      cy.add({ data: { id: n.id, parent: k === NOGROUP ? undefined : groupId(k), label: n.label, title: n.title, season: n.season, cluster: n.cluster, division: n.division,
                       w: sz.w, h: sz.h, shape: sz.shape },
        position: { x: s.x + rad * Math.cos(ang), y: s.y + rad * Math.sin(ang) } });
      changed = true;
    }
    for (const e of edges) { const id = e.source + "||" + e.target;
      if (cy.getElementById(id).empty()) { cy.add({ data: { id, source: e.source, target: e.target },
        classes: e.kind === "nearest" ? "nearest" : groupOf[e.source] === groupOf[e.target] ? "" : "inter" }); changed = true; } }
    recolor();
  });
  if (changed || !simLayout) { userMoved = false; startSim(false); refitSoon(); }
  if (selected) highlightNode(selected);
}
// ---- spotlight: exactly one at a time. Every spotlight function (node, group, edge, reading path) first drops the previous one;
// clearSelection drops everything. `spotSeq` lets a slow panel fetch notice that the user has clicked something else meanwhile.
let spotSeq = 0;
function clearSelection() {
  ++spotSeq; selected = null;
  if (cy) cy.elements().removeClass("faded hl sel lit");
}
function startSpot() {                             // common to every spotlight: forget the previous one
  ++spotSeq; selected = null;
}
function applySpot(nodes, edges, hl, lit) {      // `lit`: the edges inside the spotlight, drawn bold in the accent colour so they are easy to see and click
  cy.elements().removeClass("hl sel lit").addClass("faded");
  nodes.union(edges).removeClass("faded"); nodes.ancestors().removeClass("faded");
  hl.addClass("hl");
  if (lit) lit.removeClass("faded").addClass("lit");
}
function highlightNode(id) {
  if (!cy) { selected = id; return; }
  startSpot(); selected = id;
  const n = cy.getElementById(id);
  if (n.empty()) { cy.elements().removeClass("faded hl sel lit"); return; }
  const hood = n.closedNeighborhood();
  applySpot(hood.nodes(), hood.edges(), n, n.connectedEdges());
}
function highlightSet(ids) {
  startSpot();
  const nodes = cy.nodes().filter((n) => ids.has(n.id()));
  const inside = cy.edges().filter((e) => ids.has(e.data("source")) && ids.has(e.data("target")));   // every line between two members
  applySpot(nodes, inside, nodes, inside);
}
function highlightEdge(a, b) {                     // only that line and its two ends
  startSpot();
  const es = cy.edges().filter((e) => (e.data("source") === a && e.data("target") === b) || (e.data("source") === b && e.data("target") === a));
  applySpot(es.connectedNodes(), es, cy.collection());
  es.addClass("sel");
}
function showEdgeFor(lyr, a, b) {
  $("#panel").hidden = true;
  clear($("#why")).append(h("p", { class: "muted" }, "Loading…"));
  const radio = document.querySelector(`input[name=layer][value=${lyr}]`);
  if (radio.checked) { showEdge(a, b); return; }
  radio.checked = true;
  if (cy) cy.resize();
  clearSelection();
  loadGraph().then(() => showEdge(a, b));
}

// ---- reading paths: shown as an ordered list in the episode and cluster panels (not drawn on the graph)
let PATHS = null;
async function loadPaths() {                       // data access: cluster id -> {intro, items:[{episode, why}]}; absent or failed = no paths
  if (!PATHS) { try { PATHS = await api("/api/paths"); } catch (_) { PATHS = {}; } }
  return PATHS;
}
function pathBlock(cid, name, currentSlug) {
  const p = PATHS[cid];
  const steps = h("ol", { class: "path-list" }, p.items.map((it, i) => h("li", { class: it.episode.slug === currentSlug ? "cur" : null },
    h("span", { class: "step", "aria-hidden": "true" }, String(i + 1)),
    h("div", null, epLink(it.episode), h("div", { class: "path-why" }, it.why)))));
  return disclosure("Reading path: " + name, p.items.length, false, h("p", { class: "muted" }, p.intro), steps);
}

const bookLink = (b) => ibtn(b, () => { highlightNode(b); openBook(b); });
async function showEdge(a, b) {
  const lyr = layer(), box = clear($("#why"));
  $("#panel").hidden = true;               // the detail panel is fixed on top of the "why" box, so it must not stay open
  box.append(h("p", { class: "muted" }, "Loading…"));
  if (matchMedia("(max-width: 800px)").matches) box.scrollIntoView({ block: "nearest" });   // stacked layout: the box is below the graph
  if (cy) highlightEdge(a, b);
  try {
    const d = await api(`/api/edges/${lyr}/${encodeURIComponent(a)}/${encodeURIComponent(b)}`);
    if (lyr === "books") {
      clear(box).append(h("h3", null, "Why linked"), h("div", null, bookLink(d.a.book), " ↔ ", bookLink(d.b.book)),
        h("div", { class: "muted", style: "margin-top:8px" }, "Cited together in the same section"));
      for (const s of d.sections) box.append(h("div", { class: "pair" },
        h("p", { class: "xref" }, s.cross),
        h("p", null, epLink(s.episode), h("span", { class: "tag" }, ` · section ${s.section_ordinal}: ${s.section_title} `), readLink(s.episode.slug, s.section_ordinal)),
        h("p", { class: "distill", style: "font-size:.95rem" }, s.distillation)));
      return;
    }
    clear(box).append(h("h3", null, "Why linked"), h("div", null, epLink(d.a)), h("div", null, epLink(d.b)));
    if (d.nearest) box.append(h("p", { class: "nearest-note" }, "Closest match (weaker link \u2014 below the threshold for a thematic link)"));
    box.append(h("div", { class: "muted", style: "margin-top:8px" }, d.nearest ? "Closest pair of ideas" : "Matched ideas"));
    for (const p of d.pairs) box.append(h("div", { class: "pair" },
      h("p", null, h("span", { class: "tag" }, `Ep ${d.a.number ?? d.a.slug} · ${p.a.section_title}`), h("br"), p.a.concept),
      h("p", null, h("span", { class: "tag" }, `Ep ${d.b.number ?? d.b.slug} · ${p.b.section_title}`), h("br"), p.b.concept)));
    if (d.figures.length) box.append(h("div", { class: "muted", style: "margin-top:8px" }, "Shared figures and stories"),
      h("div", { class: "chips" }, d.figures.map((f) => h("span", { class: "chip" }, f))));
  } catch (e) { clear(box).append("Failed: " + e.message); }
}

// ---- side panels for graph nodes
async function openBook(book) {
  const my = ++panelSeq, p = $("#panel"), body = clear($("#panel-body"));
  p.hidden = false; p.scrollTop = 0; p.setAttribute("aria-label", "Book detail");
  body.append(h("p", { class: "muted" }, "Loading…"));
  try {
    const d = await api("/api/books/" + encodeURIComponent(book));
    if (my !== panelSeq) return;
    clear(body).append(h("h2", null, d.book), h("div", { class: "muted" }, d.division));
    if (!d.chapters.length) { body.append(h("p", { class: "muted" }, "No chapters cited.")); return; }
    body.append(h("h4", null, "Chapters discussed, with the episodes that discuss them"));
    for (const c of d.chapters) body.append(h("details", { class: "chapter-group" }, h("summary", null, c.label,
      h("span", { class: "gcount" }, `  ${c.episodes.length} episode${c.episodes.length === 1 ? "" : "s"}`)),
      c.episodes.map((x) => h("div", { class: "nb-item" }, epLink(x.episode), " ", readLink(x.episode.slug, null, "Read"), x.explicit ? null : h("span", { class: "chip implicit", style: "margin-left:6px" }, "implied")))));
  } catch (err) { clear(body).append(h("p", null, "Could not load book: " + err.message)); }
}
async function openCluster(id) {
  const my = ++panelSeq, p = $("#panel"), body = clear($("#panel-body"));
  p.hidden = false; p.scrollTop = 0; p.setAttribute("aria-label", "Group detail");
  body.append(h("p", { class: "muted" }, "Loading…"));
  if (cy) highlightSet(new Set(cy.nodes("[!group]").filter((n) => n.data("cluster") === id).map((n) => n.id())));   // at once, not after the fetch
  try {
    const [d] = await Promise.all([api("/api/clusters/" + id), loadPaths()]);
    if (my !== panelSeq) return;
    clear(body).append(h("h2", null, d.label || `Group ${d.id}`),
      h("div", { class: "muted" }, `${d.size} episodes whose ideas closely match one another`),
      h("div", { class: "bar", style: "margin-top:10px" },
        h("button", { id: "c-focus", type: "button", onclick: () => setFocus(d.id) }, "Focus: this group and its direct neighbours")));
    body.append(h("div", { class: "plinks" }, h("a", { class: "ilink ilink-primary", href: "#themes/" + d.id, onclick: () => { $("#panel").hidden = true; } }, "Browse this theme and its ideas")));
    if (PATHS && PATHS[d.id]) body.append(pathBlock(d.id, d.label || `Group ${d.id}`, null));
    body.append(h("h4", null, "Episodes"));
    for (const e of d.episodes) body.append(h("div", { class: "nb-item" }, epLink(e), " ", readLink(e.slug, null, "Read")));
    if (d.ideas.length) {
      body.append(h("h4", null, "Central ideas"));
      body.append(h("ul", { class: "ideas" }, d.ideas.map((i) => h("li", null, i.text, " ", h("span", { class: "muted" }, `(Ep ${i.episode.number ?? i.episode.slug})`)))));
    }
  } catch (err) { if (my === panelSeq) clear(body).append(h("p", null, "Could not load group: " + err.message)); }
}
function setFocus(id) {
  focusCluster = id; $("#panel").hidden = true;
  clearSelection();
  userMoved = false; renderGraph();
}
$("#g-unfocus").addEventListener("click", () => { focusCluster = null; userMoved = false; renderGraph(); });

function onLayerChange() {
  if (cy) cy.resize();
  focusCluster = null; selected = null;
  $("#g-hide-iso").checked = false;                       // both layers start with every node shown
  clear($("#why")).append(h("p", { class: "muted" }, "Click a line to see why two nodes are linked. Click a node to open it."));
  if (cy) cy.elements().remove();
  GRAPH = null;
  loadGraph();
}
for (const el of document.querySelectorAll("input[name=layer]")) el.addEventListener("change", onLayerChange);
$("#g-hide-iso").addEventListener("change", () => { userMoved = false; renderGraph(); });
$("#g-color").addEventListener("change", () => { recolor(); });
$("#g-live").addEventListener("change", syncSim);
$("#g-reset").addEventListener("click", () => { $("#panel").hidden = true; clearSelection(); });

// ------------------------------------------------------------------ reader
// One episode at a time: outline of sections on the left, the transcript banded by section on the right. Everything is built
// from DOM nodes and textContent (the scripture highlight spans are <mark> nodes created from offsets, never HTML strings).
const READER = { slug: null, data: null, seq: 0, list: null, bySlug: new Map() };
// nc = show non-content sections (off by default). The storage key carries a version: bump it to make new defaults apply once.
const ROPT_KEY = "bema.reader.opts.v2";
const ROPT_DEFAULT = { nc: false, ex: true, hl: true, outline: false, size: "M", gl: true, view: "transcript" };   // view: transcript | guide | both
const ROPTS = { ...ROPT_DEFAULT, ...(store.get(ROPT_KEY, {}) || {}) };
function applyROpts() {
  const t = $("#tab-reader");
  t.classList.toggle("no-nc", !ROPTS.nc); t.classList.toggle("no-ex", !ROPTS.ex); t.classList.toggle("no-hl", !ROPTS.hl);
  t.classList.toggle("outline-only", !!ROPTS.outline); t.classList.toggle("no-gl", !ROPTS.gl);
  for (const v of ["transcript", "guide", "both"]) t.classList.toggle("view-" + v, ROPTS.view === v);
  for (const b of document.querySelectorAll("#rd-view button")) b.setAttribute("aria-pressed", String(b.dataset.view === ROPTS.view));
  $("#o-gl").checked = ROPTS.gl; syncGuideBox();
  for (const sz of ["S", "M", "L"]) t.classList.toggle("size-" + sz, ROPTS.size === sz);
  $("#o-nc").checked = ROPTS.nc; $("#o-ex").checked = ROPTS.ex; $("#o-hl").checked = ROPTS.hl; $("#o-outline").checked = ROPTS.outline;
  $("#o-size").value = ROPTS.size;
}
function setROpt(k, v) { ROPTS[k] = v; store.set(ROPT_KEY, ROPTS); applyROpts(); }
$("#o-nc").addEventListener("change", (e) => setROpt("nc", e.target.checked));
$("#o-ex").addEventListener("change", (e) => setROpt("ex", e.target.checked));
$("#o-hl").addEventListener("change", (e) => setROpt("hl", e.target.checked));
$("#o-outline").addEventListener("change", (e) => setROpt("outline", e.target.checked));
$("#o-gl").addEventListener("change", (e) => setROpt("gl", e.target.checked));
// Reader view: transcript only, discussion guide only, or both (guide in a sticky right column; below 1000px the guide is a collapsible block on top).
const WIDE = matchMedia("(min-width: 1001px)");
function syncGuideBox() {
  const box = $("#rd-guidebox"), forced = ROPTS.view === "guide" || (ROPTS.view === "both" && WIDE.matches);
  box.classList.toggle("forced", forced);
  if (forced) box.open = true;
}
function setView(v) {
  if (v === "both" && !WIDE.matches) $("#rd-guidebox").open = false;          // narrow screens: collapsed block above the transcript
  setROpt("view", v);
}
$("#rd-guidebox").addEventListener("toggle", (e) => { if (e.target.classList.contains("forced") && !e.target.open) e.target.open = true; });
WIDE.addEventListener("change", syncGuideBox);
$("#rd-view").addEventListener("click", (e) => { const b = e.target.closest("button[data-view]"); if (b) setView(b.dataset.view); });
$("#o-size").addEventListener("change", (e) => setROpt("size", e.target.value));
document.addEventListener("click", (e) => { const o = $("#rd-opts"); if (o.open && !o.contains(e.target)) o.open = false; });
applyROpts();

const epPickLabel = (e) => `${e.number != null ? e.number : e.slug} · ${String(e.title).replace(/^\s*[-\d\w]+\s*[:.-]\s*/, "")}`;
async function ensureEpList() {
  if (READER.list) return;
  const list = await api("/api/episodes");
  READER.list = list;
  const dl = clear($("#rd-eps"));
  for (const e of list) { READER.bySlug.set(e.slug, e); dl.append(h("option", { value: epPickLabel(e) })); }
}
function resolvePick(txt) {
  const t = txt.trim().toLowerCase();
  if (!t || !READER.list) return null;
  return READER.list.find((e) => epPickLabel(e).toLowerCase() === t) || READER.list.find((e) => String(e.number ?? e.slug).toLowerCase() === t)
    || READER.list.find((e) => e.title.toLowerCase().includes(t)) || null;
}
$("#rd-pick").addEventListener("focus", (e) => e.target.select());
$("#rd-pick").addEventListener("change", (e) => {
  const ep = resolvePick(e.target.value);
  if (ep) { e.target.blur(); navigate("reader/" + encodeURIComponent(ep.slug)); }
  else if (READER.data) e.target.value = epPickLabel(READER.data.episode);
});
$("#rd-prev").addEventListener("click", () => { if (READER.data && READER.data.prev) navigate("reader/" + encodeURIComponent(READER.data.prev.slug)); });
$("#rd-next").addEventListener("click", () => { if (READER.data && READER.data.next) navigate("reader/" + encodeURIComponent(READER.data.next.slug)); });

async function loadReader(slug, ord) {
  const my = ++READER.seq;
  try { await ensureEpList(); } catch (e) { $("#rd-status").textContent = "Could not reach the server: " + e.message; return; }
  if (READER.slug === slug && READER.data) { if (ord != null) focusSection(ord, false); return; }
  $("#rd-status").textContent = "Loading…";
  let d;
  try { d = await api("/api/reader/" + encodeURIComponent(slug)); }
  catch (e) {
    if (my !== READER.seq) return;
    $("#rd-status").textContent = /^404/.test(e.message) ? `No processed episode "${slug}". Pick one above.` : "Could not load episode: " + e.message;
    clear($("#rd-head")); clear($("#rd-main")); clear($("#rd-outline-list"));
    return;
  }
  if (my !== READER.seq) return;
  READER.slug = slug; READER.data = d;
  store.set("bema.reader.last", slug);
  renderReader(d);
  if (ord != null) focusSection(ord, false); else window.scrollTo(0, 0);
}

const KIND_TEXT = { content: "content", recap: "recap", banter: "banter", ad: "ad", housekeeping: "housekeeping" };
const TOOL_LABEL = { discussion_video: "Discussion video", companion: "Companion", notes_pdf: "Notes PDF" };
function readerHead(d) {
  const e = d.episode;
  const tools = uniqBy(e.links.filter((l) => l.kind === "study_tool" && TOOL_LABEL[l.subtype]).map((l) => ({ text: TOOL_LABEL[l.subtype], url: l.url })), (l) => l.text);
  const legacy = uniqBy(e.links.filter((l) => l.kind === "legacy" && l.subtype === "transcript").map((l) => ({ text: "Legacy transcript", url: l.url })), (l) => l.text);
  const notes = uniqBy(e.links.filter((l) => l.kind === "show_note"), (l) => l.url);
  return h("div", { class: "rd-headbox" },
    h("h2", null, epLabel(e)),
    h("div", { class: "muted" }, [e.pub_date ? e.pub_date.slice(0, 10) : null, e.season != null ? `season ${e.season}` : null,
      e.hosts.length ? e.hosts.join(", ") : null].filter(Boolean).join(" · ")),
    h("div", { class: "plinks" },
      xlink("Read on site", e.page_url), xlink("Transcript (Google Doc)", e.transcript_url),
      [...tools, ...legacy].map((l) => xlink(l.text, l.url)),
      notes.length ? h("details", { class: "morelinks" }, h("summary", null, `Show notes (${notes.length})`),
        h("div", null, notes.map((l) => xlink(l.label || l.url, l.url)))) : null),
    d.terms && d.terms.length ? h("div", { class: "rd-terms" }, h("span", { class: "sublabel inl" }, "Glossary terms"),
      d.terms.map((t) => [ibtn(t.term, () => openTerm(t.id), "ilink-sm term-pill"), " "])) : null);
}
function refPieces(sec) {                     // [{key, ref}] with absolute offsets
  return sec.scripture.map((r, i) => ({ ...r, key: sec.id + ":" + i }));
}
const SPEAKER = /^((?:[A-Z][\w.'’-]*)(?: [A-Z][\w.'’-]*){0,3}):(?=\s)/;
// Glossary boxes. One regex over the episode's terms and their spellings: whole word, case-insensitive. Boxes are DOM nodes made from offsets.
function termMatcher(terms) {
  const by = new Map();
  for (const t of terms || []) for (const f of [t.term, ...(t.variants || [])]) {
    const k = termKey(f);
    if (k.length >= 2 && !by.has(k)) by.set(k, t.id);
  }
  if (!by.size) return null;
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/'/g, "['\u2019]");
  const alts = [...by.keys()].sort((x, y) => y.length - x.length).map((k) => k.split(" ").map(esc).join("\\s+"));
  return { by, re: new RegExp("(?<![\\p{L}\\p{N}_])(?:" + alts.join("|") + ")(?![\\p{L}\\p{N}_])", "giu") };
}
const termKey = (x) => String(x).trim().toLowerCase().replace(/\u2019/g, "'").replace(/\s+/g, " ");
function termSpans(text, from, tm) {
  const out = [];
  if (!tm) return out;
  tm.re.lastIndex = from;
  for (let m; (m = tm.re.exec(text)); ) {
    if (!m[0].length) { tm.re.lastIndex++; continue; }
    const id = tm.by.get(termKey(m[0]));
    if (id != null) out.push({ a: m.index, b: m.index + m[0].length, id });
  }
  return out;
}
const termNode = (txt, id) => h("span", { class: "term", "data-term": id, role: "button", tabindex: "0", "aria-haspopup": "dialog", title: "Glossary term: click for its meaning" }, txt);
function paraNode(p, refs, reads, tm) {
  const el = h("p", { class: "rd-p", id: "rd-p-" + p.no, "data-no": p.no }), text = p.text, len = text.length;
  const m = SPEAKER.exec(text), spkEnd = m ? m[0].length : 0;
  const cuts = new Set([0, len]);
  if (spkEnd) cuts.add(spkEnd);
  const use = []; let last = 0;
  for (const r of refs.filter((x) => x.ce > p.cs && x.cs < p.cs + len).sort((x, y) => x.cs - y.cs)) {
    const a = Math.max(r.cs, p.cs) - p.cs, b = Math.min(r.ce, p.cs + len) - p.cs;
    if (a < last || b <= a) continue;               // overlapping or empty span: skip
    use.push({ a, b, key: r.key, imp: !r.explicit }); cuts.add(a); cuts.add(b); last = b;
  }
  const rd = [];
  for (const r of (reads || []).filter((x) => x.ce > p.cs && x.cs < p.cs + len).sort((x, y) => x.cs - y.cs)) {
    const a = Math.max(r.cs, p.cs) - p.cs, b = Math.min(r.ce, p.cs + len) - p.cs;
    if (b <= a) continue;
    rd.push({ a, b, label: r.label }); cuts.add(a); cuts.add(b);
  }
  const pts = [...cuts].sort((x, y) => x - y), seen = new Set();
  // A glossary box sits inside one piece (nested in a scripture or read-aloud mark); one that would straddle a mark edge is skipped.
  const tspans = termSpans(text, spkEnd, tm).filter((t) => pts.every((c) => c <= t.a || c >= t.b));
  const body = (a, b) => {
    const f = document.createDocumentFragment(); let at = a;
    for (const t of tspans) if (t.a >= a && t.b <= b) { if (t.a > at) f.append(text.slice(at, t.a)); f.append(termNode(text.slice(t.a, t.b), t.id)); at = t.b; }
    if (at < b) f.append(text.slice(at, b));
    return f;
  };
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1], piece = text.slice(a, b);
    let node = a < spkEnd ? h("strong", { class: "spk" }, piece) : body(a, b);
    const mk = use.find((x) => a >= x.a && b <= x.b);
    if (mk) { node = h("mark", { class: "ref" + (mk.imp ? " imp" : ""), "data-ref": mk.key, "data-first": seen.has(mk.key) ? null : "1" }, node); seen.add(mk.key); }
    else {                                       // passage read aloud or closely quoted (matched locally against the WEB): softer than a citation
      const rk = rd.find((x) => a >= x.a && b <= x.b);
      if (rk) node = h("mark", { class: "read", title: rk.label + " (read)" }, node);
    }
    el.append(node);
  }
  return el;
}
function sectionExtras(sec) {
  const ex = h("div", { class: "rd-ex" });
  if (sec.ideas.length) ex.append(h("ul", { class: "ideas" }, sec.ideas.map((t) => h("li", null, t))));
  if (sec.details.length) ex.append(h("ul", { class: "details-list" }, sec.details.map((c) => h("li", null, h("span", { class: "chip imp" }, c.kind), " ", c.text))));
  if (sec.figures.length) ex.append(h("div", { class: "chips" }, h("span", { class: "sublabel inl" }, "Figures"), sec.figures.map((f) => h("span", { class: "chip" }, f))));
  if (sec.resources.length) ex.append(h("div", { class: "rd-res" }, h("span", { class: "sublabel inl" }, "Resources"),
    sec.resources.map((r) => h("div", { class: "mention tight" },
      r.id != null ? ibtn(r.name, () => { showTab("resources"); expandResource(r.id); }) : r.name,
      h("span", { class: "muted" }, ` ${r.kind}`, r.context ? ` · ${r.context}` : "")))));
  return ex.childNodes.length ? ex : null;
}
function scriptureRow(sec) {
  if (!sec.scripture.length) return null;
  const groups = new Map();
  refPieces(sec).forEach((r) => { if (!groups.has(r.label)) groups.set(r.label, { ...r, keys: [] }); groups.get(r.label).keys.push(r.key); });
  return h("div", { class: "chips rd-scr" }, [...groups.values()].map((g) => {
    let n = 0;
    return h("button", { type: "button", class: "chip ref-chip" + (g.explicit ? "" : " implicit"), title: `Jump to “${g.matched}” in the text`,
      onclick: () => { const ms = g.keys.map((k) => document.querySelector(`#rd-main mark[data-ref="${k}"][data-first]`)).filter(Boolean);
        if (ms.length) jumpToMark(ms[n++ % ms.length]); } }, g.label, g.keys.length > 1 ? h("span", { class: "x" }, " ×" + g.keys.length) : null);
  }));
}
function goToSection(ord) {
  history.replaceState(null, "", readHref(READER.slug, ord));
  focusSection(ord, true);                                               // switches Guide view to Transcript first
}
$("#rd-main").addEventListener("click", (e) => { const t = e.target.closest(".term"); if (t) openTerm(Number(t.dataset.term)); });
$("#rd-main").addEventListener("keydown", (e) => {
  const t = e.target.closest && e.target.closest(".term");
  if (t && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openTerm(Number(t.dataset.term)); }
});
function jumpToMark(m) {
  const s = m.closest(".rd-sec"); if (s) s.classList.add("open-text");
  document.querySelectorAll("mark.cur").forEach((x) => x.classList.remove("cur"));
  document.querySelectorAll(`#rd-main mark[data-ref="${m.dataset.ref}"]`).forEach((x) => x.classList.add("cur"));
  m.scrollIntoView({ behavior: "smooth", block: "center" });
}
function renderReader(d) {
  const e = d.episode;
  document.title = `${epLabel(e)} · BEMA Reader`;
  if (!renderReader.done) { renderReader.done = true; if (matchMedia("(max-width: 800px)").matches) $("#rd-outline").open = false; }
  $("#rd-pick").value = epPickLabel(e);
  $("#rd-prev").disabled = !d.prev; $("#rd-next").disabled = !d.next;
  $("#rd-prev").title = d.prev ? "Previous: " + epLabel(d.prev) : "No previous episode";
  $("#rd-next").title = d.next ? "Next: " + epLabel(d.next) : "No next episode";
  $("#rd-status").textContent = d.has_text ? "" : "The transcript text is not available on this machine; showing sections only.";
  clear($("#rd-head")).append(readerHead(d));
  const ol = clear($("#rd-outline-list")), main = clear($("#rd-main")), tm = termMatcher(d.terms);
  clear($("#rd-guide-body")).append(guideBlock(d.guide, (ord) => ibtn("§" + ord, () => goToSection(ord), "ilink-sm gd-sec")));
  d.sections.forEach((s, i) => {
    const nc = s.kind !== "content";
    ol.append(h("a", { class: "ol-item k-" + s.kind + (nc ? " nc" : ""), href: readHref(e.slug, s.ordinal), "data-ord": s.ordinal,
      onclick: (ev) => { ev.preventDefault(); history.replaceState(null, "", readHref(e.slug, s.ordinal)); focusSection(s.ordinal, true);
        if (matchMedia("(max-width: 800px)").matches) $("#rd-outline").open = false; } },
      h("span", { class: "ord" }, s.ordinal), h("span", { class: "olt" }, s.title), nc ? h("span", { class: "kbadge" }, KIND_TEXT[s.kind] || s.kind) : null));
    const refs = refPieces(s);
    const sec = h("section", { class: `rd-sec band${i % 2} k-${s.kind}${nc ? " nc" : ""}`, id: "rd-s-" + s.ordinal, "data-ord": s.ordinal },
      h("header", { class: "rd-sec-head rd-sum" },
        h("span", { class: "rd-label", title: "Written by Claude from the transcript" }, "Summary"),
        h("div", { class: "rd-sec-title" }, h("span", { class: "ord" }, s.ordinal), h("h3", null, s.title),
          h("span", { class: "kbadge k-" + s.kind }, KIND_TEXT[s.kind] || s.kind),
          h("button", { type: "button", class: "linklike rd-toggle", onclick: (ev) => { const o = sec.classList.toggle("open-text");
            ev.currentTarget.textContent = o ? "hide text" : "show text"; } }, "show text"),
          h("a", { class: "rd-perma ilink ilink-sm", href: readHref(e.slug, s.ordinal), title: "Link to this section", "aria-label": "Link to this section" }, "#")),
        h("p", { class: "distill" }, s.distillation),
        scriptureRow(s), sectionExtras(s)),
      h("div", { class: "rd-paras" }, s.paragraphs.length ? h("span", { class: "rd-label rd-label-t", title: "The hosts' words" }, "Transcript") : null,
        s.paragraphs.map((p) => paraNode(p, refs, s.readings, tm))));
    main.append(sec);
  });
  if (!d.sections.length) main.append(h("p", { class: "muted" }, "No sections for this episode."));
  observeSections();
}
let rdObs = null;
function observeSections() {
  if (rdObs) rdObs.disconnect();
  if (!("IntersectionObserver" in window)) return;
  const vis = new Set();
  rdObs = new IntersectionObserver((es) => {
    for (const en of es) { const o = Number(en.target.dataset.ord); if (en.isIntersecting) vis.add(o); else vis.delete(o); }
    if (vis.size) setActiveOutline(Math.min(...vis));
  }, { rootMargin: "-70px 0px -55% 0px" });
  document.querySelectorAll("#rd-main .rd-sec").forEach((s) => rdObs.observe(s));
}
function setActiveOutline(ord) {
  const box = $("#rd-outline");
  let act = null;
  for (const a of document.querySelectorAll("#rd-outline-list .ol-item")) { const on = Number(a.dataset.ord) === ord; a.classList.toggle("active", on); if (on) act = a; }
  if (act && getComputedStyle(box).position === "sticky") {          // keep it in view inside the scrolling outline only
    const b = box.getBoundingClientRect(), r = act.getBoundingClientRect();
    if (r.top < b.top + 30) box.scrollTop -= b.top + 30 - r.top; else if (r.bottom > b.bottom - 10) box.scrollTop += r.bottom - b.bottom + 10;
  }
}
function focusSection(ord, smooth) {
  if (ROPTS.view === "guide") setView("transcript");                     // a section link from the guide (or a deep link) shows the transcript
  let el = document.getElementById("rd-s-" + ord);
  if (!el) return;
  if (el.classList.contains("nc") && !ROPTS.nc) { ROPTS.nc = true; applyROpts(); }          // a deep link wins over "hide non-content"
  el.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash");
  setActiveOutline(ord);
}

// ------------------------------------------------------------------ glossary
// Alphabetical list of the Hebrew/Greek (and other) terms the hosts explain, each with the episodes that explain it. The whole list is
// fetched once and filtered here (it is a few hundred short entries). Deep link: #glossary/<id or spelling> scrolls to and highlights one entry.
let GLOSS = null;
const GLOSS_BY_ID = new Map();
async function loadGlossary() {                    // data access: [{id, term, variants, language, meaning, episodes:[{...ep, sections}]}]
  if (!GLOSS) { GLOSS = await api("/api/glossary"); for (const t of GLOSS) GLOSS_BY_ID.set(t.id, t); }
  return GLOSS;
}
const fold = (x) => String(x).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const termSlug = (x) => fold(x).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const termLetter = (t) => { const c = fold(t.term).replace(/[^a-z]/g, "")[0]; return c ? c.toUpperCase() : "#"; };
function findTerm(key) {
  if (key == null || key === "") return null;
  if (/^\d+$/.test(key) && GLOSS_BY_ID.has(Number(key))) return GLOSS_BY_ID.get(Number(key));
  const k = termSlug(key);
  return GLOSS.find((t) => termSlug(t.term) === k) || GLOSS.find((t) => t.variants.some((v) => termSlug(v) === k)) || null;
}
const LANG_CODE = { Hebrew: "he", Aramaic: "arc", Yiddish: "yi", Greek: "grc" };
function termPron(t, cls = "", links = false) {                   // native script (own language + direction) and "say: ..." respelling; null when neither is known
  if (!t.native && !t.say) return null;
  const rtl = t.language !== "Greek";
  return h("div", { class: "pron " + cls },
    t.native ? h("bdi", { class: "native", lang: LANG_CODE[t.language] || undefined, dir: rtl ? "rtl" : "ltr" }, t.native) : null,
    t.say ? h("span", { class: "say muted" }, [h("span", { class: "say-label" }, "say: "), h("span", { class: "say-text" }, t.say)]) : null,
    t.note ? h("span", { class: "pron-note muted" }, t.note) : null,
    t.sources && t.sources.length ? (links
      ? h("span", { class: "pron-src muted" }, `checked against ${t.sources.length} source${t.sources.length === 1 ? "" : "s"}: `,
          t.sources.map((u, i) => [i ? " " : "", h("a", { class: "xlink", href: u, target: "_blank", rel: "noopener noreferrer" }, String(i + 1))]))
      : h("span", { class: "pron-src muted" }, `checked against ${t.sources.length} source${t.sources.length === 1 ? "" : "s"}`)) : null);
}
function termEpisodes(t) {                         // pills that open each episode in the Reader (at the linked section when there is one)
  return t.episodes.map((e) => readLink(e.slug, e.sections.length ? e.sections[0] : null, epLabel(e), "ilink-sm"));
}
function glossaryEntry(t) {
  return h("article", { class: "gl-entry", id: "gl-t-" + t.id, "data-id": t.id },
    h("div", { class: "gl-head" }, h("h3", { class: "gl-term" }, t.term), h("span", { class: "chip" }, t.language),
      t.variants.length ? h("span", { class: "muted" }, "also: " + t.variants.join(", ")) : null,
      h("a", { class: "rd-perma ilink ilink-sm", href: "#glossary/" + t.id, title: "Link to this term", "aria-label": "Link to " + t.term }, "#")),
    termPron(t),
    h("p", { class: "gl-meaning" }, t.meaning),
    h("div", { class: "gl-eps" }, h("span", { class: "sublabel inl" }, `Episode${t.episodes.length === 1 ? "" : "s"}`), termEpisodes(t)));
}
async function renderGlossary(target) {
  const host = clear($("#gl-list")), st = $("#gl-status"), letters = clear($("#gl-letters"));
  if (!GLOSS) st.textContent = "Loading…";
  try { await loadGlossary(); } catch (e) { st.textContent = "Could not load the glossary: " + e.message; return; }
  const langSel = $("#gl-lang");
  if (langSel.options.length <= 1) for (const l of [...new Set(GLOSS.map((t) => t.language))].sort()) langSel.append(h("option", { value: l }, l));
  const hit = findTerm(target);
  if (target != null && target !== "") { $("#gl-q").value = ""; langSel.value = ""; }           // a deep link shows the whole list
  const q = fold($("#gl-q").value.trim()), lang = langSel.value;
  const rows = GLOSS.filter((t) => (!lang || t.language === lang) && (!q || [t.term, ...t.variants, t.meaning].some((x) => fold(x).includes(q))));
  st.textContent = !rows.length ? "No terms match." : `${rows.length} of ${GLOSS.length} terms` +
    (target && !hit ? `. No glossary entry matches “${target}”.` : "");
  const groups = new Map();
  for (const t of rows) { const k = termLetter(t); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
  for (const [k, list] of [...groups.entries()].sort((x, y) => (x[0] === "#") - (y[0] === "#") || x[0].localeCompare(y[0]))) {
    host.append(h("section", { class: "gl-group", "aria-labelledby": "gl-l-" + k }, h("h2", { class: "gl-letter", id: "gl-l-" + k }, k), list.map(glossaryEntry)));
    letters.append(ibtn(k, () => document.getElementById("gl-l-" + k).scrollIntoView({ block: "start" }), "ilink-sm"), " ");
  }
  if (hit) {
    const el = document.getElementById("gl-t-" + hit.id);
    if (el) { el.scrollIntoView({ block: "center" }); el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); el.classList.add("target"); }
  }
}
$("#gl-q").addEventListener("input", () => renderGlossary());
$("#gl-lang").addEventListener("change", () => renderGlossary());

// Sidebar for one glossary term (reuses #panel): meaning, a link into the Glossary tab, and the episodes that explain it.
async function openTerm(id) {
  const my = ++panelSeq, p = $("#panel"), body = clear($("#panel-body"));
  p.hidden = false; p.scrollTop = 0; p.setAttribute("aria-label", "Glossary term");
  body.append(h("p", { class: "muted" }, "Loading…"));
  try {
    await loadGlossary();
    if (my !== panelSeq) return;
    const t = GLOSS_BY_ID.get(id) || ((READER.data && READER.data.terms) || []).map((x) => ({ ...x, episodes: [] })).find((x) => x.id === id);
    if (!t) { clear(body).append(h("p", null, "Unknown glossary term.")); return; }
    clear(body).append(h("h2", null, t.term),
      h("div", { class: "muted" }, [t.language, t.variants.length ? "also: " + t.variants.join(", ") : null].filter(Boolean).join(" · ")),
      termPron(t, "pron-lg", true),
      h("p", { class: "gl-meaning" }, t.meaning),
      h("div", { class: "plinks" }, h("a", { class: "ilink ilink-primary", href: "#glossary/" + t.id, onclick: () => { $("#panel").hidden = true; } }, "Open in Glossary")));
    if (t.episodes.length) {
      body.append(h("h4", null, `Explained in ${t.episodes.length} episode${t.episodes.length === 1 ? "" : "s"}`));
      for (const e of t.episodes) body.append(h("div", { class: "srow" }, readLink(e.slug, e.sections.length ? e.sections[0] : null, epLabel(e), "ilink-sm srow-link"),
        e.sections.length > 1 ? h("span", { class: "muted" }, " sections " + e.sections.join(", ")) : null));
    }
  } catch (err) { if (my === panelSeq) clear(body).append(h("p", null, "Could not load term: " + err.message)); }
}

// ------------------------------------------------------------------ themes
// A browsable view of the thematic clusters: an index of cards, and one page per theme (#themes/<cluster id>) with its reading path,
// episodes and an idea breakdown (ideas of the member episodes grouped by embedding similarity; see themes.py).
let THEMES = null;
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
async function renderThemes(target) {
  const host = clear($("#th-body")), st = $("#th-status");
  st.textContent = "Loading…";
  document.title = "BEMA Explorer";
  try {
    if (target != null && target !== "" && /^\d+$/.test(target)) {
      const d = await api("/api/themes/" + target);
      if (location.hash.slice(1).split("/")[1] !== target) return;       // the user moved on while this loaded
      st.textContent = "";
      host.append(themePage(d));
      document.title = d.name + " \u00b7 BEMA Explorer";
      window.scrollTo(0, 0);
      return;
    }
    if (!THEMES) THEMES = await api("/api/themes");
    st.textContent = THEMES.length ? `${THEMES.length} themes: groups of episodes whose ideas closely match one another` : "No themes yet (run `bema index`).";
    host.append(h("div", { class: "th-grid" }, THEMES.map(themeCard)));
  } catch (e) { st.textContent = "Could not load themes: " + e.message; }
}
function themeCard(t) {
  return h("article", { class: "card th-card" },
    h("h3", null, h("a", { class: "th-name", href: "#themes/" + t.id }, t.name)),
    h("div", { class: "muted" }, `${plural(t.size, "episode")} \u00b7 ${plural(t.n_ideas, "idea")} in ${plural(t.n_groups, "group")}`),
    t.description ? h("p", { class: "th-desc" }, t.description) : null,
    t.top_ideas.length ? h("ul", { class: "ideas th-top" }, t.top_ideas.map((x) => h("li", null, x))) : null,
    h("div", { class: "links" }, h("a", { class: "ilink ilink-sm", href: "#themes/" + t.id }, "Open theme")));
}
function themePage(d) {
  const page = h("div", { class: "th-page" },
    h("a", { class: "ilink ilink-sm th-back", href: "#themes" }, "\u2190 All themes"),
    h("h2", null, d.name),
    h("div", { class: "muted" }, `${plural(d.size, "episode")} \u00b7 ${plural(d.groups.reduce((n, g) => n + g.n_ideas, d.other.length), "idea")}`),
    d.description ? h("p", { class: "th-desc th-intro" }, d.description) : null);
  if (d.path) {
    page.append(h("h3", null, "Reading path"), h("details", { class: "group th-path", open: true },
      h("summary", null, h("span", { class: "gname" }, "Where to start"), h("span", { class: "gcount" }, plural(d.path.items.length, "episode"))),
      h("ol", { class: "path-list" }, d.path.items.map((it, i) => h("li", null, h("span", { class: "step", "aria-hidden": "true" }, String(i + 1)),
        h("div", null, epLink(it.episode), " ", readLink(it.episode.slug, null, "Read"), h("div", { class: "path-why" }, it.why)))))));
  }
  const ideas = themeSection("th-sec-ideas", "Ideas", plural(d.groups.length, "group") + (d.other.length ? ` \u00b7 ${d.other.length} other` : ""),
    h("p", { class: "muted" }, "Ideas from these episodes, grouped by how closely they match (computed on this computer, no AI at view time). " +
      "Each group is named by its most representative idea. Groups that run across several episodes are marked as recurring."));
  if (!d.groups.length && !d.other.length) ideas.append(h("p", { class: "muted" }, "No ideas recorded for these episodes."));
  const list = h("div", { class: "th-groups" });
  d.groups.forEach((g) => list.append(themeGroup(g, false)));          // all collapsed: some themes have 100+ groups
  ideas.append(list);
  if (d.other.length) ideas.append(h("details", { class: "group th-other" },
    h("summary", null, h("span", { class: "gname" }, "Other ideas"), h("span", { class: "gcount" }, String(d.other.length)),
      h("span", { class: "muted" }, "single ideas that do not group with another")),
    h("div", { class: "th-ideas" }, d.other.map(themeIdea))));
  page.append(ideas, themeSection("th-sec-eps", "Episodes", plural(d.episodes.length, "episode"),
    h("div", { class: "th-eps" }, d.episodes.map((e) => h("span", { class: "th-ep" }, epLink(e), " ", readLink(e.slug, null, "Read"))))));
  return page;
}
// A whole page section (heading included) that folds away; open by default.
function themeSection(cls, title, count, ...body) {
  return h("details", { class: "th-sec " + cls, open: true },
    h("summary", null, h("h3", null, title), count ? h("span", { class: "gcount" }, count) : null), ...body);
}
function themeGroup(g, open) {
  const det = h("details", { class: "group th-group" },
    h("summary", null, h("span", { class: "gname" }, g.label), h("span", { class: "gcount" }, plural(g.n_ideas, "idea")),
      h("span", { class: "muted" }, plural(g.n_episodes, "episode")), g.recurring ? h("span", { class: "badge hit", title: "These ideas come up in several episodes" }, "recurring") : null));
  const fill = () => { if (!det.dataset.filled) { det.dataset.filled = "1"; det.append(h("div", { class: "th-ideas" }, g.ideas.map(themeIdea))); } };
  det.addEventListener("toggle", () => { if (det.open) fill(); });
  if (open) { det.open = true; fill(); }
  return det;
}
function themeIdea(i) {
  return h("div", { class: "th-idea" }, h("div", null, i.text),
    h("div", { class: "th-src" }, epLink(i.episode), h("span", { class: "muted" }, ` \u00b7 section ${i.section_ordinal}: ${i.section_title} `),
      readLink(i.episode.slug, i.section_ordinal, "Read this section")));
}

// ------------------------------------------------------------------ init / routing
const TABS = ["search", "resources", "glossary", "themes", "graph", "reader"];
function route() {
  const parts = location.hash.slice(1).split("/").map((x) => { try { return decodeURIComponent(x); } catch (_) { return x; } });
  const t = TABS.includes(parts[0]) ? parts[0] : "search";
  if (t === "reader") {
    $("#panel").hidden = true;
    showTab("reader", true);
    const slug = parts[1] || store.get("bema.reader.last", "1");
    if (!parts[1]) history.replaceState(null, "", "#reader/" + encodeURIComponent(slug));
    loadReader(slug, parts[2] ? Number(parts[2]) : null);
  } else if (t === "glossary") {
    $("#panel").hidden = true;
    showTab("glossary", true);
    renderGlossary(parts[1]);
  } else if (t === "themes") {
    $("#panel").hidden = true;
    showTab("themes", true);
    renderThemes(parts[1]);
  } else showTab(t, true);
}
window.addEventListener("hashchange", route);
(async function init() {
  try {
    META = await api("/api/meta");
    for (const s of META.seasons) $("#f-season").append(h("option", { value: s }, "Season " + s));
    for (const b of META.books) for (const sel of ["#f-book"]) $(sel).append(h("option", { value: b.name }, b.name));
  } catch (e) { $("#search-status").textContent = (STATIC ? "Could not load the site data: " : "Could not reach the server: ") + e.message; }
  route();
})();
