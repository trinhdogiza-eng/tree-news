(() => {
const $ = id => document.getElementById(id);
const store = {
  get(k, d){ try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v){ try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};

let data = null;
let readSet = new Set(store.get("tn_read", []));
let activeCat = store.get("tn_tab", 0);
let activeSrc = "";
let shown = 30;
const PAGE = 30;

// ---------- theme ----------
function applyTheme(t){ if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; }
applyTheme(store.get("tn_theme", null));
$("btnTheme").onclick = () => {
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  const cur = document.documentElement.dataset.theme || (dark ? "dark" : "light");
  const next = cur === "dark" ? "light" : "dark";
  applyTheme(next); store.set("tn_theme", next);
};

// ---------- translation in the browser (only for articles the server could not translate) ----------
const trCache = new Map(Object.entries(store.get("tn_tr", {})));
async function gtx(text){
  const r = await fetch("https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=vi&dt=t", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: new URLSearchParams({ q: text })
  });
  if (!r.ok) throw new Error("tr " + r.status);
  const j = await r.json();
  return (j[0] || []).map(x => x[0]).join("");
}
async function translateAll(texts){
  const out = texts.map(t => trCache.get(t) || null);
  const todo = [];
  texts.forEach((t, i) => { if (!out[i] && t && t.trim()) todo.push(i); else if (!out[i]) out[i] = t; });
  const chunks = []; let cur = [], len = 0;
  for (const i of todo){
    const t = texts[i].replace(/\s*\n\s*/g, " ");
    if (len + t.length > 1800 && cur.length){ chunks.push(cur); cur = []; len = 0; }
    cur.push(i); len += t.length + 1;
  }
  if (cur.length) chunks.push(cur);
  let idx = 0;
  async function worker(){
    while (idx < chunks.length){
      const ch = chunks[idx++];
      try {
        const res = (await gtx(ch.map(i => texts[i].replace(/\s*\n\s*/g, " ")).join("\n"))).split("\n");
        if (res.length === ch.length) ch.forEach((i, k) => { out[i] = res[k].trim(); trCache.set(texts[i], out[i]); });
        else for (const i of ch){ try { out[i] = (await gtx(texts[i])).trim(); trCache.set(texts[i], out[i]); } catch { out[i] = texts[i]; } }
      } catch { ch.forEach(i => out[i] = out[i] || texts[i]); }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  store.set("tn_tr", Object.fromEntries([...trCache.entries()].slice(-600)));
  return out;
}

// ---------- data ----------
const catItems = {};      // category index -> items
let onlyUnread = store.get("tn_unread", false);
try { localStorage.removeItem("tn_data"); } catch {}

async function fetchJSON(url){
  const r = await fetch(url + "?t=" + Date.now(), { cache: "no-store" });
  if (!r.ok) throw new Error(r.status);
  return r.json();
}
async function loadData(manual){
  const st = $("status");
  if (!data){
    const cached = store.get("tn_index", null);
    if (cached){ data = cached; if (activeCat >= data.cats.length) activeCat = 0; catItems[activeCat] = store.get("tn_c" + activeCat, null); renderTabs(); render(); }
  }
  st.innerHTML = '<span class="spin"></span> Đang tải tin...';
  try {
    const fresh = await fetchJSON("data.json");
    if (!data || fresh.generated !== data.generated) for (const k in catItems) delete catItems[k];
    data = fresh;
    store.set("tn_index", data);
  } catch {
    if (!data){ st.textContent = "Không tải được tin. Hãy kiểm tra mạng rồi bấm Tải lại."; return; }
  }
  if (activeCat >= data.cats.length) activeCat = 0;
  renderTabs();
  await loadCat(activeCat);
}
async function loadCat(i){
  if (!catItems[i]){
    const cached = store.get("tn_c" + i, null);
    if (cached){ catItems[i] = cached; if (i === activeCat) render(); }
    if (i === activeCat) $("status").innerHTML = '<span class="spin"></span> Đang tải tin...';
    try {
      const j = await fetchJSON(data.cats[i].file);
      catItems[i] = j.items;
      store.set("tn_c" + i, j.items);
    } catch {
      if (!catItems[i]) catItems[i] = [];
    }
  }
  if (i === activeCat){ render(); setStatus(); }
  else if (activeCat === 0) render();
  if (i === 0 && activeCat === 0) homeSections().forEach(ci => { if (!catItems[ci]) loadCat(ci); });
}
function setStatus(){
  if (!data) return;
  const g = new Date(data.generated);
  const mins = Math.round((Date.now() - data.generated) / 60000);
  let s = `Cập nhật lúc ${g.toLocaleTimeString("vi-VN", {hour:"2-digit", minute:"2-digit"})}`;
  if (mins > 90) s += ` (${ago(data.generated)})`;
  const all = catItems[activeCat] || [];
  const unread = all.filter(x => !readSet.has(x.l)).length;
  s += ` · ${filtered().length} tin · ${unread} tin chưa đọc · lưu tin ${data.keepDays || 5} ngày`;
  $("status").textContent = s;
}

// ---------- render ----------
function ago(t){
  if (!t) return "";
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "vừa xong";
  if (m < 60) return m + " phút trước";
  const h = Math.round(m / 60);
  if (h < 24) return h + " giờ trước";
  return new Date(t).toLocaleTimeString("vi-VN", {hour:"2-digit", minute:"2-digit"});
}
function dayLabel(t){
  const d = new Date(t); d.setHours(0, 0, 0, 0);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - d) / 86400000);
  if (diff <= 0) return "Hôm nay";
  if (diff === 1) return "Hôm qua";
  const wd = ["Chủ nhật", "Thứ hai", "Thứ ba", "Thứ tư", "Thứ năm", "Thứ sáu", "Thứ bảy"][d.getDay()];
  return `${wd}, ${d.getDate()}/${d.getMonth() + 1}`;
}

function renderTabs(){
  const tabs = $("tabs"); tabs.innerHTML = "";
  data.cats.forEach((c, i) => {
    const b = document.createElement("button");
    b.className = "tab" + (i === activeCat ? " on" : "");
    b.textContent = c.name;
    b.onclick = () => { activeCat = i; activeSrc = ""; shown = PAGE; store.set("tn_tab", i); renderTabs(); render(); window.scrollTo({ top: 0 }); loadCat(i); };
    tabs.appendChild(b);
    if (i === activeCat) setTimeout(() => b.scrollIntoView({ block: "nearest", inline: "nearest" }), 0);
  });
  const sub = $("subtabs"); sub.innerHTML = "";
  const ur = document.createElement("button");
  ur.className = "sub" + (onlyUnread ? " on" : "");
  ur.textContent = onlyUnread ? "✓ Chưa đọc" : "Chưa đọc";
  ur.title = "Chỉ hiện tin chưa đọc";
  ur.onclick = () => { onlyUnread = !onlyUnread; store.set("tn_unread", onlyUnread); shown = PAGE; renderTabs(); render(); setStatus(); };
  sub.appendChild(ur);
  const srcs = data.cats[activeCat].sources;
  if (srcs.length > 1){
    const sep = document.createElement("span"); sep.className = "sub-sep"; sub.appendChild(sep);
    ["", ...srcs].forEach(k => {
      const b = document.createElement("button");
      b.className = "sub" + (activeSrc === k ? " on" : "");
      b.textContent = k || "Tất cả báo";
      b.onclick = () => { activeSrc = k; shown = PAGE; renderTabs(); render(); setStatus(); };
      sub.appendChild(b);
    });
  }
}

function filtered(){
  const q = $("q").value.trim().toLowerCase();
  return (catItems[activeCat] || [])
    .filter(x => !activeSrc || x.s === activeSrc)
    .filter(x => !onlyUnread || !readSet.has(x.l))
    .filter(x => !q || (x.t + " " + x.d + " " + (x.ot || "")).toLowerCase().includes(q));
}

// Trang nhất: newest news of these categories first, in this order, then the hot news
const HOME_SECTIONS = ["Công nghệ", "Bóng đá", "Xe", "Sức khoẻ"];
const HOME_PER_SECTION = 4;
function catIndexByLabel(label){
  return data ? data.cats.findIndex(c => c.name.replace(/^\S+\s+/, "") === label) : -1;
}
function homeSections(){
  return HOME_SECTIONS.map(catIndexByLabel).filter(i => i > 0);
}

function makeCard(x){
  const c = document.createElement("article");
  c.className = "card" + (readSet.has(x.l) ? " read" : "");
  if (x.i){
    const im = document.createElement("img");
    im.loading = "lazy"; im.alt = ""; im.referrerPolicy = "no-referrer"; im.src = x.i;
    im.onerror = () => im.remove();
    c.appendChild(im);
  }
  const b = document.createElement("div"); b.className = "body";
  const meta = document.createElement("div"); meta.className = "meta";
  const s = document.createElement("span"); s.className = "src"; s.textContent = x.s;
  meta.appendChild(s);
  if (x.f){ const bd = document.createElement("span"); bd.className = "badge"; bd.textContent = x.tr ? "Đã dịch" : "Tiếng Anh"; meta.appendChild(bd); }
  const tm = document.createElement("span"); tm.textContent = ago(x.tm); meta.appendChild(tm);
  const h = document.createElement("h3"); h.textContent = x.t;
  const p = document.createElement("p"); p.textContent = x.d;
  b.append(meta, h, p);
  c.appendChild(b);
  c.onclick = () => openReader(x, c);
  return c;
}
function sectionHead(text, onMore){
  const h = document.createElement("div"); h.className = "sec";
  const t = document.createElement("span"); t.textContent = text;
  h.appendChild(t);
  if (onMore){ const m = document.createElement("button"); m.textContent = "Xem tất cả ›"; m.onclick = onMore; h.appendChild(m); }
  return h;
}

function render(){
  const grid = $("grid"); grid.innerHTML = "";
  if (!catItems[activeCat]){ $("btnMore").hidden = true; return; }
  const list = filtered();
  const home = activeCat === 0 && !activeSrc && !$("q").value.trim();
  const shownCards = [];
  if (home){
    homeSections().forEach(ci => {
      const items = (catItems[ci] || []).filter(x => !onlyUnread || !readSet.has(x.l)).slice(0, HOME_PER_SECTION);
      if (!items.length) return;
      grid.appendChild(sectionHead(data.cats[ci].name, () => {
        activeCat = ci; activeSrc = ""; shown = PAGE; store.set("tn_tab", ci); renderTabs(); render(); window.scrollTo({ top: 0 }); loadCat(ci);
      }));
      items.forEach(x => { grid.appendChild(makeCard(x)); shownCards.push(x); });
    });
    if (list.length) grid.appendChild(sectionHead("🔥 Tin nóng"));
  }
  if (!list.length && !home){
    grid.innerHTML = '<div class="empty" style="grid-column:1/-1">' + ($("q").value.trim() ? "Không có tin nào khớp trong mục này." : onlyUnread ? "Bạn đã đọc hết tin trong mục này 🎉" : "Chưa có tin nào.") + '</div>';
    $("btnMore").hidden = true; return;
  }
  let lastDay = "";
  list.slice(0, shown).forEach(x => {
    const dl = dayLabel(x.tm);
    if (dl !== lastDay){
      lastDay = dl;
      const h2 = document.createElement("div"); h2.className = "day"; h2.textContent = dl;
      grid.appendChild(h2);
    }
    grid.appendChild(makeCard(x));
    shownCards.push(x);
  });
  $("btnMore").hidden = list.length <= shown;
  translateMissing(shownCards);
}

// titles the server could not translate: translate them here, then redraw
let trBusy = false;
const trTried = new Set();
async function translateMissing(list){
  if (trBusy) return;
  const need = list.filter(x => x.f && !x.tr && !trTried.has(x.l));
  if (!need.length) return;
  trBusy = true;
  need.forEach(x => trTried.add(x.l));
  let changed = false;
  try {
    const res = await translateAll(need.flatMap(x => [x.t, x.d]));
    need.forEach((x, k) => {
      if (res[2*k] && res[2*k] !== x.t){ x.ot = x.t; x.t = res[2*k]; x.d = res[2*k+1] || x.d; x.tr = 1; changed = true; }
    });
  } finally { trBusy = false; }
  if (changed) render();
}
$("btnMore").onclick = () => { shown += PAGE; render(); };
// ---------- search box: filter news, or open a web address like a browser ----------
function asUrl(v){
  v = v.trim();
  if (!v || /\s/.test(v)) return null;
  if (/^https?:\/\//i.test(v)) return v;
  if (/^([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?(\/\S*)?$/i.test(v)) return "https://" + v;
  return null;
}
function updateHint(){
  const v = $("q").value.trim(), hint = $("qHint");
  if (!v){ hint.hidden = true; return; }
  const url = asUrl(v);
  if (url){
    hint.href = url;
    hint.textContent = "🌐 Mở trang " + url.replace(/^https?:\/\//i, "").replace(/\/$/, "") + "  ↗";
  } else {
    hint.href = "https://www.google.com/search?q=" + encodeURIComponent(v);
    hint.textContent = "🔎 Tìm “" + v + "” trên Google  ↗";
  }
  hint.hidden = false;
}
$("q").addEventListener("input", () => { shown = PAGE; render(); setStatus(); updateHint(); });
$("q").addEventListener("keydown", e => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const v = $("q").value.trim();
  const url = asUrl(v);
  if (url || (v && !filtered().length)) window.open($("qHint").href, "_blank", "noopener");
  else $("q").blur();     // just close the phone keyboard and show the matching news
});
$("btnRefresh").onclick = () => loadData(true);

// ---------- reader ----------
function showPanel(on){
  $("reader").classList.toggle("show", on);
  $("overlay").classList.toggle("show", on);
  document.body.style.overflow = on ? "hidden" : "";
}
function closeReader(){ if ($("reader").classList.contains("show")){ showPanel(false); if (location.hash === "#doc") history.back(); } }
$("overlay").onclick = closeReader;
$("rClose").onclick = closeReader;
window.addEventListener("popstate", () => { if ($("reader").classList.contains("show")) showPanel(false); });
document.addEventListener("keydown", e => { if (e.key === "Escape") closeReader(); });

function renderParts(container, parts){
  parts.forEach(p => {
    if (p.t === "img"){
      const im = document.createElement("img"); im.src = p.v; im.loading = "lazy"; im.referrerPolicy = "no-referrer";
      im.onerror = () => im.remove(); container.appendChild(im);
    } else {
      const el = document.createElement(p.t === "cap" ? "p" : p.t);
      if (p.t === "cap") el.className = "cap";
      el.textContent = p.v; container.appendChild(el);
    }
  });
}

let readerToken = 0;
async function openReader(x, card){
  const token = ++readerToken;
  readSet.add(x.l); store.set("tn_read", [...readSet].slice(-800));
  if (card) card.classList.add("read");
  setStatus();
  $("rSrc").textContent = x.s;
  $("rOrig").href = x.l;
  const body = $("rBody"); body.innerHTML = "";
  const h = document.createElement("h1"); h.textContent = x.t;
  const m = document.createElement("div"); m.className = "meta"; m.style.marginBottom = "16px";
  m.textContent = x.tm ? new Date(x.tm).toLocaleString("vi-VN") : "";
  const lead = document.createElement("p"); lead.className = "lead"; lead.textContent = x.d;
  const load = document.createElement("p"); load.className = "hint"; load.innerHTML = '<span class="spin"></span> Đang tải bài viết...';
  body.append(h, m, lead, load);
  showPanel(true);
  if (location.hash !== "#doc") history.pushState(null, "", "#doc");
  $("rScroll").scrollTop = 0;
  try {
    if (!x.c) throw new Error("no content");
    const r = await fetch("a/" + x.a + ".json");
    if (!r.ok) throw new Error(r.status);
    const art = await r.json();
    if (token !== readerToken) return;
    const parts = art.parts;
    const content = document.createElement("div");
    if (x.f){
      let vi = art.vi, failed = false;
      if (!vi){
        load.innerHTML = '<span class="spin"></span> Đang dịch bài sang tiếng Việt...';
        const idx = parts.map((p, i) => p.t !== "img" ? i : -1).filter(i => i >= 0);
        const res = await translateAll(idx.map(i => parts[i].v));
        if (token !== readerToken) return;
        vi = {}; idx.forEach((i, k) => vi[i] = res[k]);
        failed = idx.filter(i => vi[i] === parts[i].v).length > idx.length / 2;
      }
      if (failed){
        const bar = document.createElement("div"); bar.className = "trbar";
        const lbl = document.createElement("span"); lbl.textContent = "Chưa dịch được (Google Dịch đang bận). Đang hiện bản tiếng Anh.";
        const again = document.createElement("button"); again.textContent = "Thử dịch lại";
        again.onclick = () => openReader(x, null);
        bar.append(lbl, again);
        renderParts(content, parts);
        load.replaceWith(bar); body.appendChild(content);
        return;
      }
      const viParts = parts.map((p, i) => vi[i] != null ? { ...p, v: vi[i] } : p);
      const orig = document.createElement("div"); orig.hidden = true;
      renderParts(content, viParts); renderParts(orig, parts);
      const bar = document.createElement("div"); bar.className = "trbar";
      const lbl = document.createElement("span"); lbl.textContent = "Bản dịch tự động từ tiếng Anh";
      const tg = document.createElement("button"); tg.textContent = "Xem bản gốc";
      tg.onclick = () => {
        const showOrig = orig.hidden;
        orig.hidden = !showOrig; content.hidden = showOrig;
        h.textContent = showOrig ? (x.ot || x.t) : x.t;
        lead.hidden = showOrig;
        tg.textContent = showOrig ? "Xem bản dịch" : "Xem bản gốc";
      };
      bar.append(lbl, tg);
      load.replaceWith(bar);
      body.append(content, orig);
    } else {
      renderParts(content, parts);
      load.replaceWith(content);
    }
    const firstP = content.querySelector("p");
    const norm = t => (t || "").replace(/\s+/g, " ").replace(/\.{3}|…/g, "").trim().slice(0, 40).toLowerCase();
    if (firstP && norm(x.d) && norm(firstP.textContent).startsWith(norm(x.d).slice(0, 30))) lead.remove();
  } catch {
    if (token !== readerToken) return;
    load.textContent = "Bài này chưa có nội dung đầy đủ trong app. Bấm “Trang gốc ↗” để đọc trên trang báo.";
  }
}

// refresh when coming back to the tab after a while
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && data && Date.now() - data.generated > 30 * 60000) loadData(false);
  else if (!document.hidden && onlyUnread && data) render();
});

// ---------- shortcuts to favourite websites (saved on this device) ----------
const DEFAULT_LINKS = [
  { n: "Google", u: "https://www.google.com" },
  { n: "YouTube", u: "https://www.youtube.com" },
  { n: "Facebook", u: "https://www.facebook.com" },
  { n: "Zalo", u: "https://chat.zalo.me" },
  { n: "Gmail", u: "https://mail.google.com" },
  { n: "VnExpress", u: "https://vnexpress.net" },
  { n: "Dân Trí", u: "https://dantri.com.vn" },
  { n: "24h", u: "https://www.24h.com.vn" },
  { n: "CafeF", u: "https://cafef.vn" },
  { n: "Tinh tế", u: "https://tinhte.vn" },
];
let links = store.get("tn_links", null) || DEFAULT_LINKS.slice();
let editing = false;
function hostOf(u){ try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } }
function renderLinks(){
  const box = $("links"); box.innerHTML = "";
  box.classList.toggle("editing", editing);
  links.forEach((l, i) => {
    const a = document.createElement("a");
    a.className = "lk"; a.href = l.u; a.target = "_blank"; a.rel = "noopener"; a.title = l.u;
    const ic = document.createElement("span"); ic.className = "ic";
    const im = document.createElement("img"); im.alt = ""; im.loading = "lazy";
    im.src = "https://www.google.com/s2/favicons?sz=64&domain=" + encodeURIComponent(hostOf(l.u));
    im.onerror = () => { im.remove(); ic.textContent = (l.n || "?")[0].toUpperCase(); };
    ic.appendChild(im);
    const nm = document.createElement("span"); nm.textContent = l.n;
    const x = document.createElement("b"); x.className = "x"; x.textContent = "✕";
    a.append(ic, x, nm);
    a.onclick = e => {
      if (!editing) return;
      e.preventDefault();
      if (confirm("Xoá lối tắt " + l.n + "?")){ links.splice(i, 1); store.set("tn_links", links); renderLinks(); }
    };
    box.appendChild(a);
  });
  const add = document.createElement("button");
  add.className = "lk"; add.type = "button";
  add.innerHTML = '<span class="ic">＋</span><span>Thêm</span>';
  add.onclick = () => { $("linkForm").hidden = false; $("lfName").focus(); };
  const ed = document.createElement("button");
  ed.className = "lk"; ed.type = "button";
  ed.innerHTML = editing ? '<span class="ic">✓</span><span>Xong</span>' : '<span class="ic">✎</span><span>Sửa</span>';
  ed.onclick = () => { editing = !editing; renderLinks(); };
  box.append(add, ed);
}
$("linkForm").onsubmit = e => {
  e.preventDefault();
  let u = $("lfUrl").value.trim(); if (!u) return;
  if (!/^https?:\/\//i.test(u)) u = "https://" + u;
  const n = $("lfName").value.trim() || hostOf(u);
  links.push({ n, u }); store.set("tn_links", links);
  $("lfName").value = ""; $("lfUrl").value = ""; $("linkForm").hidden = true;
  renderLinks();
};
$("lfCancel").onclick = () => { $("linkForm").hidden = true; };
renderLinks();

loadData(false);
})();
