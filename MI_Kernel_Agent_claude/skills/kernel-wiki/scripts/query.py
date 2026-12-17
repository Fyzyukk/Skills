#!/usr/bin/env python3
"""kernel-wiki query (stdlib only, no GPU, no network).

The single-loop ledger calls this as
    python3 scripts/query.py "<query>" --arch <arch> --json        (cwd = skills/kernel-wiki)
and stores the sha256 of stdout as the caller's wiki receipt. A failed or empty
answer must exit non-zero: the ledger then refuses the receipt.

Pages are SECTIONS of the markdown files listed in wiki/sources.json. Nothing is
copied into the wiki: the source skill stays the single place a fact is written.

Three ways to ask (all work through the ledger, which only passes the query text):
    "<free text>"                  search (BM25 over sections; zh + en; glossary expansion)
    "page:<id>"                    get a page: gemm:04-pipeline-scheduling#3.3, 04#3.3, "04 §3.3", 04
    "symptom:<what you observed>"  bottleneck lookup: symptom-table rows + the pages they point at
Flags --page / --symptom do the same from a shell. --list prints the catalog,
--validate checks ids and cross references.

Exit: 0 answer, 1 nothing found, 2 bad arch / bad config / bad usage.
"""
import argparse, glob, json, math, os, re, sys

WIKI_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOURCES = os.path.join(WIKI_ROOT, "wiki", "sources.json")
GLOSSARY = os.path.join(WIKI_ROOT, "wiki", "glossary.json")
CJK = "一-鿿"
TOKEN_RE = re.compile(rf"[a-z0-9_]+|#\d+|[{CJK}]+")
HEADING_RE = re.compile(r"^(#{1,3})\s+(.*\S)\s*$")
REF_RE = re.compile(r"`(\d\d)`(?:\s*§\s*(\d+(?:\.\d+)*|[A-Z]\d?))?")
PR_RE = re.compile(r"#(\d{4,5})\b")


class WikiError(Exception):
    def __init__(self, msg, code=2):
        super().__init__(msg); self.code = code


# ----------------------------------------------------------------------------- loading
def load_sources():
    try:
        cfg = json.load(open(SOURCES, encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise WikiError(f"cannot read {SOURCES}: {e}")
    return cfg


def resolve_arch(cfg, arch):
    a = (arch or cfg.get("default_arch") or "").lower()
    for name, spec in cfg["archs"].items():
        if a == name or a in [x.lower() for x in spec.get("aliases", [])]:
            return name, spec
    have = ", ".join(f"{n} (aliases: {', '.join(s.get('aliases', []))})" for n, s in cfg["archs"].items())
    raise WikiError(f"arch {arch!r} has no pages in this wiki; available: {have}. "
                    "Cross-arch answers are refused: numbers from another architecture are not evidence.")


def anchor_of(title, used):
    """Stable short anchor from a heading: '3.3 xxx' -> 3.3, 'A. xxx' -> A, 'P0 xxx' -> P0,
    '第 3 步' -> step3, '#8283 — xxx' -> pr8283, otherwise a slug of the heading."""
    t = title.strip().strip("*").strip()
    m = (re.match(r"^(\d+(?:\.\d+)*)[.\s]", t) or re.match(r"^([A-Z])\.\s", t)
         or (re.match(r"^(P\d|[A-F])\s+\S", t) if re.search(rf"[{CJK}]", t) else None))
    if m: a = m.group(1)
    elif re.match(r"^第\s*(\d+)\s*步", t): a = "step" + re.match(r"^第\s*(\d+)\s*步", t).group(1)
    elif re.match(r"^#(\d+)", t): a = "pr" + re.match(r"^#(\d+)", t).group(1)
    else:
        a = re.sub(rf"[^0-9A-Za-z{CJK}]+", "-", t).strip("-")[:40] or "section"
    base, n = a, 2
    while a in used:
        a = f"{base}-{n}"; n += 1
    used.add(a)
    return a


def split_sections(text):
    """Yield (level, title, first_line, last_line, body) for the preamble and every #/##/### heading.
    Lines inside ``` fences are never headings; YAML frontmatter is dropped."""
    lines = text.split("\n")
    i = 0
    if lines and lines[0].strip() == "---":
        for j in range(1, len(lines)):
            if lines[j].strip() == "---":
                i = j + 1; break
    out, cur, fence = [], {"level": 0, "title": "", "start": i + 1, "body": []}, False
    for n in range(i, len(lines)):
        ln = lines[n]
        if ln.lstrip().startswith("```"): fence = not fence
        m = None if fence else HEADING_RE.match(ln)
        if m:
            cur["end"] = n; out.append(cur)
            cur = {"level": len(m.group(1)), "title": m.group(2), "start": n + 1, "body": []}
        else:
            cur["body"].append(ln)
    cur["end"] = len(lines); out.append(cur)
    return out


def load_pages(spec):
    """All sections of all sources of one arch, in file order."""
    pages = []
    for src in spec["sources"]:
        root = os.path.normpath(os.path.join(WIKI_ROOT, src["root"]))
        files = []
        for pat in src["files"]:
            hit = sorted(glob.glob(os.path.join(root, pat)))
            if not hit: raise WikiError(f"source {src['key']}: nothing matches {pat} under {root}")
            files += [f for f in hit if f not in files]
        markers = src.get("caveat_markers", [])
        for f in files:
            stem = os.path.splitext(os.path.basename(f))[0]
            rel = os.path.relpath(f, os.path.dirname(WIKI_ROOT))  # relative to skills/
            used, doc_title, parent = set(), stem, None
            for s in split_sections(open(f, encoding="utf-8").read()):
                body = "\n".join(s["body"]).strip()
                if s["level"] <= 1:
                    if s["level"] == 1: doc_title = s["title"]
                    if not body or (s["level"] == 0 and all(not l.strip() or l.lstrip().startswith(">") for l in s["body"])): continue
                    anchor = "0" if "0" not in used else anchor_of("overview", used)
                    used.add(anchor); title = doc_title
                else:
                    anchor = anchor_of(s["title"], used); title = s["title"]
                    if s["level"] == 2: parent = anchor
                if not body: continue
                pages.append({"id": f"{src['key']}:{stem}#{anchor}", "key": src["key"], "stem": stem, "anchor": anchor,
                              "title": title, "doc": doc_title, "level": s["level"], "path": rel,
                              "parent": parent if s["level"] == 3 else None,
                              "lines": [s["start"], s["end"]], "text": body,
                              "confidence": {"source": src.get("provenance", ""),
                                             "caveats": [m for m in markers if m in body or m in title]}})
    seen = {}
    for p in pages:
        if p["id"] in seen: raise WikiError(f"duplicate page id {p['id']}")
        seen[p["id"]] = p
    return pages


# ----------------------------------------------------------------------------- text
def tokens(s):
    out = []
    for w in TOKEN_RE.findall(s.lower()):
        if re.match(rf"[{CJK}]", w):
            out += [w] if len(w) == 1 else [w[i:i + 2] for i in range(len(w) - 1)]
        else:
            if len(w) >= 2 or w.isdigit(): out.append(w)
            if "_" in w: out += [x for x in w.split("_") if len(x) >= 2]
    return out


def expand(query, arch):
    """{token: weight}. Query tokens weigh 1; glossary synonyms of anything the query mentions weigh 0.5."""
    w = {t: 1.0 for t in tokens(query)}
    try:
        with open(GLOSSARY, encoding="utf-8") as f:
            glossary = json.load(f)
        # Do not turn an unsupported TDM query on gfx950 into a generic 'load' hit.
        groups = glossary["groups"] + glossary.get(arch, [])
    except (OSError, ValueError, KeyError): groups = []
    q = query.lower()
    for g in groups:
        if any(term.lower() in q for term in g):
            for term in g:
                for t in tokens(term): w.setdefault(t, 0.5)
    return w


def bm25(docs, qw, k1=1.2, b=0.75):
    """docs: list of token lists. Returns one score per doc."""
    n = len(docs)
    if not n: return []
    df = {}
    for d in docs:
        for t in set(d): df[t] = df.get(t, 0) + 1
    avg = sum(len(d) for d in docs) / n or 1.0
    scores = []
    for d in docs:
        tf = {}
        for t in d:
            if t in qw: tf[t] = tf.get(t, 0) + 1
        s = 0.0
        for t, f in tf.items():
            idf = math.log(1 + (n - df[t] + 0.5) / (df[t] + 0.5))
            s += qw[t] * idf * f * (k1 + 1) / (f + k1 * (1 - b + b * len(d) / avg))
        scores.append(s)
    return scores


def clip(text, n):
    return text if len(text) <= n else text[:n].rstrip() + f"\n… [truncated {len(text) - n} chars; ask page:<id> or --max-chars]"


def view(p, n, score=None):
    d = {"id": p["id"], "title": p["title"] if p["title"] == p["doc"] else f"{p['doc']} › {p['title']}",
         "path": p["path"], "lines": p["lines"], "confidence": p["confidence"]}
    if score is not None: d["score"] = round(score, 3)
    d["text"] = clip(p["text"], n)
    return d


# ----------------------------------------------------------------------------- lookups
def find_pages(pages, ref, key=None):
    """Resolve a page reference to its pages (a parent section brings its subsections)."""
    r = ref.strip().strip("`")
    m = re.match(r"^(?:([A-Za-z][\w-]*):)?([\w.-]+?)(?:\s*(?:#|§)\s*([\w.-]+))?$", r)
    if not m: return []
    k, stem, anchor = m.group(1) or key, m.group(2), m.group(3)
    def stem_ok(p):
        return p["stem"] == stem or (re.fullmatch(r"\d\d", stem) and p["stem"].startswith(stem + "-"))
    hit = [p for p in pages if stem_ok(p) and (not k or p["key"] == k)]
    if anchor is None: return hit
    return [p for p in hit if p["anchor"] == anchor or p["parent"] == anchor]


def refs_in(text, pages, key):
    """Page ids that a piece of skill text points at: `04` §3.4, `05`, #8283."""
    ids = []
    for m in REF_RE.finditer(text):
        got = find_pages(pages, m.group(1) + (f"#{m.group(2)}" if m.group(2) else ""), key)
        if got and got[0]["id"] not in ids: ids.append(got[0]["id"])
    for m in PR_RE.finditer(text):
        got = [p for p in pages if p["anchor"] == "pr" + m.group(1)]
        if got and got[0]["id"] not in ids: ids.append(got[0]["id"])
    return ids


def table_rows(text):
    rows = []
    for ln in text.split("\n"):
        if not ln.strip().startswith("|"): continue
        cells = [c.strip() for c in ln.strip().strip("|").split("|")]
        if all(re.fullmatch(r":?-{2,}:?", c) for c in cells): continue
        rows.append(cells)
    return rows[1:] if rows else []  # drop the header row


def q_search(pages, query, top, nchar, arch):
    qw = expand(query, arch)
    if not qw: raise WikiError("empty query", 1)
    docs = [tokens(p["text"]) + 3 * tokens(p["title"]) + tokens(p["doc"]) for p in pages]
    sc = bm25(docs, qw)
    order = sorted((i for i in range(len(pages)) if sc[i] > 0), key=lambda i: -sc[i])[:top]
    if not order: raise WikiError(f"no page matches {query!r}. Record it as a wiki gap (searched terms: {sorted(qw)[:12]}).", 1)
    return {"results": [view(pages[i], nchar, sc[i]) for i in order]}


def q_page(pages, ref, nchar):
    hit = find_pages(pages, ref)
    if not hit: raise WikiError(f"no page {ref!r} (see --list)", 1)
    if len({(p["key"], p["stem"]) for p in hit}) > 1: raise WikiError(f"{ref!r} is ambiguous: {sorted({p['key'] + ':' + p['stem'] for p in hit})}", 1)
    whole_file = not re.search(r"[#§]", ref)
    out = {"results": [view(p, nchar) for p in (hit[:1] if whole_file else hit)]}
    if whole_file: out["sections"] = [{"id": p["id"], "title": p["title"]} for p in hit]
    return out


def q_symptom(pages, spec, query, top, nchar, arch):
    qw = expand(query, arch)
    rows = []
    for t in spec.get("symptom_tables", []):
        page = next((p for p in pages if p["id"] == t["page"]), None)
        if not page: raise WikiError(f"symptom table page {t['page']} not found")
        for cells in table_rows(page["text"]):
            if len(cells) <= t["symptom"]: continue
            col = lambda k: cells[t[k]] if k in t and t[k] < len(cells) else None
            rows.append({"table": page["id"], "symptom": col("symptom"), "cause": col("cause"), "fix": col("fix"),
                         "see": refs_in(" ".join(cells), pages, page["key"]), "_tok": tokens(" ".join(cells)) + 2 * tokens(cells[t["symptom"]])})
    sc = bm25([r["_tok"] for r in rows], qw)
    order = sorted((i for i in range(len(rows)) if sc[i] > 0), key=lambda i: -sc[i])[:top]
    if not order: raise WikiError(f"no symptom row matches {query!r}; try a plain search, or record a wiki gap.", 1)
    res, see = [], []
    for i in order:
        r = {k: v for k, v in rows[i].items() if k != "_tok" and v}
        r["score"] = round(sc[i], 3); res.append(r)
        see += [x for x in rows[i]["see"] if x not in see]
    return {"results": res,
            "pages": [view(p, nchar) for x in see[:2] for p in pages if p["id"] == x],
            "note": "A symptom row is a hypothesis, not a diagnosis: confirm the trigger condition on your own trace/counters before acting."}


def validate(pages, spec):
    bad, warn = [], []
    for t in spec.get("symptom_tables", []):
        page = next((p for p in pages if p["id"] == t["page"]), None)
        if not page: bad.append(f"symptom table page {t['page']} missing"); continue
        if not table_rows(page["text"]): bad.append(f"{t['page']}: no table rows")
    for p in pages:  # every `NN` §x reference inside the sources must land on a page
        for m in REF_RE.finditer(p["text"]):
            ref = m.group(1) + (f"#{m.group(2)}" if m.group(2) else "")
            if any(q["key"] == p["key"] and q["stem"].startswith(m.group(1) + "-") for q in pages) and not find_pages(pages, ref, p["key"]):
                warn.append(f"{p['id']} (line {p['lines'][0]}+): reference {m.group(0)} does not resolve")
    return {"pages": len(pages), "files": len({p["path"] for p in pages}), "errors": bad, "unresolved_references": warn}


# ----------------------------------------------------------------------------- cli
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("query", nargs="?", default="")
    ap.add_argument("--arch", default=None, help="target architecture (default: wiki/sources.json default_arch)")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--page", help="get a page by id (same as query 'page:<id>')")
    ap.add_argument("--symptom", help="bottleneck lookup (same as query 'symptom:<text>')")
    ap.add_argument("--list", action="store_true", help="print the page catalog")
    ap.add_argument("--validate", action="store_true", help="check ids, symptom tables and cross references")
    ap.add_argument("--top", type=int, default=4)
    ap.add_argument("--max-chars", type=int, default=None, help="per-page text limit (default 1200 search, 6000 page)")
    a = ap.parse_args(argv)
    mode = "search"
    try:
        cfg = load_sources(); arch, spec = resolve_arch(cfg, a.arch); pages = load_pages(spec)
        q = a.query.strip()
        if a.validate:
            mode, res = "validate", validate(pages, spec)
        elif a.list:
            mode, res = "list", {"results": [{"id": p["id"], "title": p["title"], "path": p["path"], "lines": p["lines"]} for p in pages]}
        elif a.page or q.lower().startswith("page:"):
            mode = "page"; q = a.page or q[5:]; res = q_page(pages, q, a.max_chars or 6000)
        elif a.symptom or q.lower().startswith("symptom:"):
            mode = "symptom"; q = a.symptom or q[8:]; res = q_symptom(pages, spec, q, a.top, a.max_chars or 1500, arch)
        else:
            res = q_search(pages, q, a.top, a.max_chars or 1200, arch)
        out = {"wiki": "kernel-wiki", "arch": arch, "mode": mode, "query": q, **res}
        if mode in ("search", "page", "symptom"): out["pages_searched"] = len(pages)
    except WikiError as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False)); return e.code
    if a.json or mode == "validate":
        print(json.dumps(out, ensure_ascii=False, indent=1))
        return 1 if mode == "validate" and out["errors"] else 0
    if mode == "list":
        for r in out["results"]: print(f"{r['id']:<52} {r['title']}")
        return 0
    for r in out.get("results", []):
        if mode == "symptom":
            print(f"- 症状: {r.get('symptom')}\n  原因: {r.get('cause')}\n  修法: {r.get('fix', '-')}\n  见: {', '.join(r.get('see', [])) or '-'}\n")
        else:
            c = r["confidence"]
            print(f"## {r['id']}  {r['title']}\n   {r['path']}:{r['lines'][0]}  caveats={c['caveats'] or '-'}\n\n{r['text']}\n")
    for r in out.get("pages", []): print(f"## {r['id']}  {r['title']}\n\n{r['text']}\n")
    for s in out.get("sections", []): print(f"   {s['id']:<52} {s['title']}")
    if out.get("note"): print("note:", out["note"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
