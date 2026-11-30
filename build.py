#!/usr/bin/env python3
"""Tree News builder.

Reads sources.json, fetches every RSS feed, downloads and cleans each article,
translates foreign titles/summaries/articles to Vietnamese (Google Translate
free endpoint), and writes a static site into ./out:

  out/index.html, out/data.json, out/a/<id>.json

./cache keeps downloaded articles and translations between runs
(restored by actions/cache in the GitHub workflow).
"""
import hashlib, json, os, re, shutil, sys, threading, time, urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor
from calendar import timegm

import feedparser
from bs4 import BeautifulSoup

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, "out")
CACHE = os.path.join(ROOT, "cache")
ART_CACHE = os.path.join(CACHE, "a")
TR_FILE = os.path.join(CACHE, "tr.json")
ITEMS_FILE = os.path.join(CACHE, "items.json")
SITE_URL = os.environ.get("SITE_URL", "").rstrip("/")   # published site, used if the cache was lost
KEEP_DAYS = 5
MAX_PER_SOURCE = 200

MAX_ITEMS_VI = 30
MAX_ITEMS_FOREIGN = 20
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/130.0 Safari/537.36")
AD_RE = re.compile(r"^(quảng cáo|advertisement|ad|sponsored)$", re.I)


def log(*a):
    print(*a, flush=True)


_host_locks = {}
_logged_hosts = set()
_host_lock_guard = threading.Lock()


def _host_sem(url):
    host = urllib.parse.urlsplit(url).hostname or ""
    with _host_lock_guard:
        if host not in _host_locks:
            _host_locks[host] = threading.Semaphore(2)   # at most 2 requests per site at once
        return _host_locks[host]


def http_get(url, timeout=20):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA, "Accept": "*/*", "Accept-Language": "vi,en;q=0.8"})
    for attempt in range(3):
        with _host_sem(url):
            try:
                with urllib.request.urlopen(req, timeout=timeout) as r:
                    data = r.read(8 * 1024 * 1024)
                time.sleep(0.4)
                return data
            except urllib.error.HTTPError as e:
                if e.code not in (429, 503) or attempt == 2:
                    raise
        time.sleep(5 * (attempt + 1))


def aid(link):
    return hashlib.sha1(link.encode()).hexdigest()[:16]


# ---------------------------------------------------------------- translation
tr_cache = {}
tr_used = set()
tr_failures = 0
tr_requests = 0
MAX_TR_REQUESTS = 250


def gtx(text):
    data = urllib.parse.urlencode({"q": text}).encode()
    req = urllib.request.Request(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=vi&dt=t",
        data=data, headers={"User-Agent": UA,
                            "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8"})
    with urllib.request.urlopen(req, timeout=20) as r:
        j = json.loads(r.read().decode("utf-8"))
    return "".join(x[0] for x in (j[0] or []) if x and x[0])


def translate_all(texts):
    """Translate a list of strings. Returns list (None where translation failed)."""
    global tr_failures
    out = [None] * len(texts)
    todo = []
    for i, t in enumerate(texts):
        t = (t or "").strip()
        if not t:
            out[i] = ""
        elif t in tr_cache:
            out[i] = tr_cache[t]; tr_used.add(t)
        else:
            todo.append(i)
    chunks, cur, ln = [], [], 0
    for i in todo:
        t = re.sub(r"\s*\n\s*", " ", texts[i].strip())
        if ln + len(t) > 1800 and cur:
            chunks.append(cur); cur, ln = [], 0
        cur.append(i); ln += len(t) + 1
    if cur:
        chunks.append(cur)

    global tr_requests
    for ch in chunks:
        if tr_failures >= 3 or tr_requests >= MAX_TR_REQUESTS:
            break                     # Google is refusing us: the page translates the rest
        src = [re.sub(r"\s*\n\s*", " ", texts[i].strip()) for i in ch]
        for attempt in range(2):
            try:
                tr_requests += 1
                res = gtx("\n".join(src)).split("\n")
                if len(res) != len(ch):
                    res = []
                    for s_ in src:
                        tr_requests += 1; res.append(gtx(s_)); time.sleep(1)
                for i, v in zip(ch, res):
                    out[i] = v.strip()
                    tr_cache[texts[i].strip()] = out[i]; tr_used.add(texts[i].strip())
                break
            except Exception as e:
                log("  translate failed:", str(e)[:80])
                if attempt == 0 and "429" in str(e):
                    time.sleep(30); continue
                tr_failures += 1
                break
        time.sleep(1.5)
    return out


# ---------------------------------------------------------------- articles
REMOVE = ("script,style,noscript,iframe,nav,header,footer,aside,form,button,.box-comment,"
          ".related,.relate,.social,.share,.ads,.banner,[class*=newsletter],[class*=Newsletter]")
SELECTORS = ["[itemprop=articleBody]", ".fck_detail", ".detail-content", ".singular-content",
             ".dt-news__content", ".knc-content", ".cate-24h-foot-arti-deta-info", "#article-body",
             ".article-body", ".xfBody", ".post-content", ".duet--article--article-body-component",
             "article", "main", ".content", "#content"]


def extract(html, base):
    soup = BeautifulSoup(html, "html.parser")
    for el in soup.select(REMOVE):
        el.decompose()
    root = None
    for s in SELECTORS:
        try:
            cands = soup.select(s)
        except Exception:
            continue
        if not cands:
            continue
        best = max(cands, key=lambda c: len(c.find_all("p")))
        if len(best.find_all("p")) >= 3:
            root = best; break
    if root is None:
        best_n = 0
        for d in soup.find_all(["div", "section"]):
            n = len(d.find_all("p", recursive=False))
            if n > best_n:
                best_n, root = n, d
    parts = []
    if root is None:
        return parts
    seen = set()
    for el in root.find_all(["p", "h2", "h3", "img", "figcaption"]):
        if el.name == "img":
            src = el.get("data-src") or el.get("data-original") or el.get("src") or ""
            if not src and el.get("srcset"):
                src = el["srcset"].split(",")[-1].strip().split(" ")[0]
            if not src or src.startswith("data:") or src in seen:
                continue
            try:
                if int(el.get("width") or 999) < 80:
                    continue
            except ValueError:
                pass
            seen.add(src)
            parts.append({"t": "img", "v": urllib.parse.urljoin(base, src)})
        else:
            if el.name != "figcaption" and el.find_parent("figcaption"):
                continue
            txt = re.sub(r"\s+", " ", el.get_text(" ")).strip()
            if len(txt) < 2 or AD_RE.match(txt):
                continue
            parts.append({"t": "cap" if el.name == "figcaption" else el.name, "v": txt})
    return parts


def load_article(item):
    """Return cached article dict for item, fetching it if needed."""
    path = os.path.join(ART_CACHE, item["a"] + ".json")
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as f:
                art = json.load(f)
            if art.get("parts") or art.get("tries", 0) >= 3:
                return art
            tries = art.get("tries", 0)
        except Exception:
            tries = 0
    else:
        tries = 0
    art = {"at": time.time(), "parts": [], "tries": tries + 1}
    try:
        html = http_get(item["l"]).decode("utf-8", "replace")
        art["parts"] = extract(html, item["l"])
    except Exception as e:
        art["err"] = str(e)[:100]
    if not art["parts"]:
        host = urllib.parse.urlsplit(item["l"]).hostname
        if host not in _logged_hosts:
            _logged_hosts.add(host)
            log(f"  article failed ({host}): {art.get('err', 'no text found')}")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(art, f, ensure_ascii=False)
    return art


# ---------------------------------------------------------------- feeds
def first_img(html):
    m = re.search(r"<img[^>]+(?:data-src|src)=[\"']([^\"']+)[\"']", html or "", re.I)
    return m.group(1) if m else ""


def strip_html(html):
    return re.sub(r"\s+", " ", BeautifulSoup(html or "", "html.parser").get_text(" ")).strip()


def load_feed(src):
    raw = http_get(src["url"])
    feed = feedparser.parse(raw)
    if not feed.entries:
        raise RuntimeError("no entries")
    limit = MAX_ITEMS_FOREIGN if src.get("tr") else MAX_ITEMS_VI
    items = []
    for e in feed.entries[:limit]:
        link = (e.get("link") or e.get("id") or "").strip()
        title = strip_html(e.get("title", ""))
        if not link or not title:
            continue
        desc_html = e.get("summary") or (e.get("content") or [{}])[0].get("value", "")
        img = ""
        for key in ("media_content", "media_thumbnail"):
            if e.get(key):
                img = e[key][0].get("url", ""); break
        if not img:
            for enc in e.get("enclosures", []):
                if "image" in (enc.get("type") or "image"):
                    img = enc.get("href") or enc.get("url") or ""; break
        if not img:
            img = first_img(desc_html) or first_img((e.get("content") or [{}])[0].get("value", ""))
        t = e.get("published_parsed") or e.get("updated_parsed")
        items.append({
            "t": title, "d": strip_html(desc_html)[:300], "l": link,
            "i": urllib.parse.urljoin(link, img) if img else "",
            "tm": timegm(t) * 1000 if t else 0, "s": src["name"], "a": aid(link),
        })
    return items


def load_archive(cats):
    """Items kept from earlier runs: {source url: [items]}."""
    if os.path.exists(ITEMS_FILE):
        try:
            with open(ITEMS_FILE, encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    if not SITE_URL:
        return {}
    # cache lost: rebuild from the published site
    arch = {}
    try:
        data = json.loads(http_get(SITE_URL + "/data.json?x=" + str(int(time.time()))))
        for c in data.get("cats", []):
            if not c.get("file"):
                continue
            try:
                items = json.loads(http_get(SITE_URL + "/" + c["file"] + "?x=" + str(int(time.time()))))["items"]
            except Exception:
                continue
            for it in items:
                if it.get("su"):
                    arch.setdefault(it["su"], []).append(it)
        log(f"archive restored from site: {sum(len(v) for v in arch.values())} items")
    except Exception as e:
        log("no archive:", str(e)[:80])
    return arch


def main():
    os.makedirs(ART_CACHE, exist_ok=True)
    if os.path.exists(TR_FILE):
        with open(TR_FILE, encoding="utf-8") as f:
            tr_cache.update(json.load(f))
    with open(os.path.join(ROOT, "sources.json"), encoding="utf-8") as f:
        cats = json.load(f)

    srcs = {s["url"]: s for c in cats for s in c["sources"]}
    feeds, errors = {}, []

    def get(s):
        try:
            feeds[s["url"]] = load_feed(s)
            log(f"feed ok  {len(feeds[s['url']]):3d}  {s['name']}  {s['url']}")
        except Exception as e:
            errors.append(s["name"])
            log(f"feed ERR {s['name']}  {s['url']}  {str(e)[:80]}")

    with ThreadPoolExecutor(8) as ex:
        list(ex.map(get, srcs.values()))

    # ---- merge with the archive: keep news for KEEP_DAYS days
    archive = load_archive(cats)
    now_ms = int(time.time() * 1000)
    cutoff = now_ms - KEEP_DAYS * 86400 * 1000
    merged = {}
    for url in srcs:
        fresh = feeds.get(url, [])
        old = {it["l"]: it for it in archive.get(url, [])}
        lst, seen = [], set()
        for it in fresh:
            prev = old.get(it["l"])
            if prev:                      # keep translation / first-seen time from before
                for k in ("ot", "tr", "fs", "i"):
                    if prev.get(k) and not (k == "i" and it.get("i")):
                        it[k] = prev[k]
                if prev.get("tr"):
                    it["t"], it["d"] = prev["t"], prev["d"]
            it.setdefault("fs", now_ms)
            if not it["tm"]:
                it["tm"] = it["fs"]
            it["su"] = url
            lst.append(it); seen.add(it["l"])
        for it in archive.get(url, []):
            if it["l"] not in seen and (it.get("tm") or it.get("fs", 0)) >= cutoff:
                it["su"] = url
                lst.append(it); seen.add(it["l"])
        lst.sort(key=lambda x: -x["tm"])
        merged[url] = lst[:MAX_PER_SOURCE]

    all_items = {it["a"]: it for lst in merged.values() for it in lst}
    log(f"articles: {len(all_items)} (kept {KEEP_DAYS} days)")
    with ThreadPoolExecutor(12) as ex:
        arts = dict(zip(all_items.keys(), ex.map(load_article, all_items.values())))

    # translate foreign titles/summaries that are not translated yet (newest first)
    for url, lst in merged.items():
        if not srcs[url].get("tr"):
            continue
        need = [it for it in lst if not it.get("tr")]
        for it in lst:
            it["f"] = 1               # foreign: the page may translate the body
        if not need:
            continue
        res = translate_all([x for it in need for x in (it["t"], it["d"])])
        for k, it in enumerate(need):
            vt, vd = res[2 * k], res[2 * k + 1]
            if vt:
                it["ot"] = it["t"]; it["t"] = vt; it["tr"] = 1
                if vd:
                    it["d"] = vd

    # translate foreign article bodies (best effort; the page translates what is missing)
    for url, lst in merged.items():
        if not srcs[url].get("tr"):
            continue
        for it in lst:
            art = arts.get(it["a"])
            if not art or not art.get("parts") or art.get("vi"):
                continue
            idx = [i for i, p in enumerate(art["parts"]) if p["t"] != "img"]
            res = translate_all([art["parts"][i]["v"] for i in idx])
            if all(r is not None for r in res):
                art["vi"] = {str(i): r for i, r in zip(idx, res)}
                with open(os.path.join(ART_CACHE, it["a"] + ".json"), "w", encoding="utf-8") as f:
                    json.dump(art, f, ensure_ascii=False)

    # ---- write site
    if os.path.exists(OUT):
        shutil.rmtree(OUT)
    os.makedirs(os.path.join(OUT, "a"))
    os.makedirs(os.path.join(OUT, "c"))
    for name in os.listdir(os.path.join(ROOT, "site")):
        shutil.copy(os.path.join(ROOT, "site", name), OUT)
    for a, art in arts.items():
        if art.get("parts"):
            with open(os.path.join(OUT, "a", a + ".json"), "w", encoding="utf-8") as f:
                json.dump({"parts": art["parts"], "vi": art.get("vi")}, f, ensure_ascii=False)
    for lst in merged.values():          # the same article can sit in two sources
        for it in lst:
            art = arts.get(it["a"]) or {}
            if art.get("parts"):
                it["c"] = 1   # has content
                if not it["i"]:
                    it["i"] = next((pt["v"] for pt in art["parts"] if pt["t"] == "img"), "")
            else:
                it.pop("c", None)
    data = {"generated": now_ms, "errors": errors, "keepDays": KEEP_DAYS, "cats": []}
    for ci, c in enumerate(cats):
        seen, items = set(), []
        for s in c["sources"]:
            for it in merged.get(s["url"], []):
                if it["l"] not in seen:
                    seen.add(it["l"]); items.append(it)
        items.sort(key=lambda x: -x["tm"])
        with open(os.path.join(OUT, "c", f"{ci}.json"), "w", encoding="utf-8") as f:
            json.dump({"generated": now_ms, "items": items}, f, ensure_ascii=False, separators=(",", ":"))
        data["cats"].append({"name": c["name"], "sources": [s["name"] for s in c["sources"]],
                             "file": f"c/{ci}.json", "count": len(items)})
    with open(os.path.join(OUT, "data.json"), "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))

    # ---- save archive, prune cache to what is still kept
    with open(ITEMS_FILE, "w", encoding="utf-8") as f:
        json.dump(merged, f, ensure_ascii=False)
    for name in os.listdir(ART_CACHE):
        if name[:-5] not in all_items:
            os.remove(os.path.join(ART_CACHE, name))
    with open(TR_FILE, "w", encoding="utf-8") as f:
        json.dump({k: tr_cache[k] for k in tr_used}, f, ensure_ascii=False)

    n_ok = sum(1 for a in arts.values() if a.get("parts"))
    log(f"done: {len(all_items)} items, {n_ok} with content, feed errors: {errors or 'none'}, "
        f"translate failures: {tr_failures}")
    if len(errors) == len(srcs):
        sys.exit(1)


if __name__ == "__main__":
    main()
