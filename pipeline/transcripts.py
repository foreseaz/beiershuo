"""Build the compact, lazy-loaded frontend transcript & insight bundle (public/data/v1/captions.bin).

Pulls all episodes of 《次要人生》 (slug: flip-your-mind) from Podnebu's transcript store,
merges raw ASR tokens into natural lyric-length sentences while preserving exact 0.1s timestamps,
computes minute-by-minute topic ribbons, in-body entity mentions, and cross-episode echoes,
and writes a gzip-compressed, lightly masked binary file so casual scrapers don't see plain JSON.
"""

from collections import Counter, defaultdict
import concurrent.futures
import gzip
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
from urllib.parse import quote
from urllib.request import Request, urlopen

from .editorial import _fold, load_entities, load_topics
from .store import read_json


ROOT = Path(__file__).resolve().parents[1]
SHOW_SLUG = "flip-your-mind"
MAGIC = b"BS01"
KEY_SUFFIX = b"beiershuo!v1"
DEFAULT_PODNEBU_ENV = Path.home() / "Documents/ChatGPT/podnebu/repo/var/transcripts.env"

SENTENCE_END = re.compile(r"[。！？!?]$")
DIALOGUE_TITLE = re.compile(r"对话|对谈|访谈|嘉宾|连麦")
MIN_TRANSCRIPT_ALIAS_LEN = 2
# Short/ambiguous aliases that could false-match everyday speech when scanning full transcripts.
SKIP_TRANSCRIPT_ALIASES = {
    "真实", "本能", "比较", "接受", "接纳", "防御", "孤独", "独处", "失去", "悲伤",
    "回应", "陪伴", "暂停", "放松", "暂停", "精力", "行动", "停滞", "着急", "迷茫",
    "选择", "金钱", "谈钱", "花钱", "赚钱", "讨好", "帮忙", "能干", "示弱", "盔甲",
    "面具", "人设", "内隐", "整合", "羞耻", "焦虑", "恐惧", "创伤", "上瘾", "成瘾",
    "依恋", "边界", "抽离", "兜底", "粘连", "丢下", "抛弃", "早熟", "匮乏", "缺爱",
    "无根", "漂泊", "有用", "我选择", "我必须", "我想要", "直觉", "在场", "臣服",
    "拖延", "反刍", "完美主义", "无意义", "没有意义", "常人", "此在", "降临", "超脱",
    "安静", "迂回", "玩游戏", "工具人", "工具化", "AI是", "AI时代", "面对AI",
}


def _read_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        values[k.strip()] = v.strip().strip('"').strip("'")
    return values


def _credentials():
    url = os.environ.get("TRANSCRIPTS_URL", "").strip()
    token = os.environ.get("TRANSCRIPTS_ADMIN_TOKEN", "").strip()
    if not (url and token):
        for candidate in (ROOT / ".env", ROOT / ".dev.vars", DEFAULT_PODNEBU_ENV):
            env = _read_env_file(candidate)
            url = url or env.get("TRANSCRIPTS_URL") or env.get("DEV_TRANSCRIPTS_URL") or ""
            token = token or env.get("TRANSCRIPTS_ADMIN_TOKEN") or env.get("DEV_TRANSCRIPTS_TOKEN") or ""
            if url and token:
                break
    return url.rstrip("/"), token


def _get_json(url: str, token: str):
    req = Request(url, headers={"Authorization": f"Bearer {token}", "User-Agent": "beiershuo-bundle/1.0"})
    with urlopen(req, timeout=30) as resp:
        return json.load(resp)


def merge_lyric_lines(segments, keep_speakers: bool):
    """Merge short raw ASR segments into crisp lyric-length lines (14–48 chars) with real 0.1s timestamps."""
    cleaned = []
    for seg in segments or []:
        if not isinstance(seg, list) or len(seg) < 3:
            continue
        start, end, raw = seg[0], seg[1], seg[2]
        spk = seg[3] if len(seg) > 3 and isinstance(seg[3], int) and seg[3] >= 0 else None
        if not isinstance(start, (int, float)) or not isinstance(end, (int, float)) or start < 0 or end < start:
            continue
        text = str(raw).strip()
        if not text:
            continue
        cleaned.append([float(start), float(end), text, spk])
    cleaned.sort(key=lambda item: item[0])

    merged = []
    for start, end, text, spk in cleaned:
        if merged:
            prev = merged[-1]
            prev_text = prev[2]
            same_spk = (not keep_speakers) or (prev[3] == spk)
            gap = start - prev[1]
            joiner = " " if (prev_text and text and prev_text[-1].isascii() and prev_text[-1].isalnum() and text[0].isascii() and text[0].isalnum()) else ""
            ends_sentence = len(prev_text) >= 16 and bool(SENTENCE_END.search(prev_text))
            if same_spk and gap <= 950 and not ends_sentence and len(prev_text) + len(joiner) + len(text) <= 46:
                prev[1] = max(prev[1], end)
                prev[2] = prev_text + joiner + text
                continue
        merged.append([start, end, text, spk])

    out = []
    for start, end, text, spk in merged:
        start_ds = round(start / 100)
        dur_ds = max(1, round((end - start) / 100))
        if keep_speakers and spk is not None:
            out.append([start_ds, dur_ds, text, spk])
        else:
            out.append([start_ds, dur_ds, text])
    return out


def build_topic_ribbon(lines, duration_sec: float, topic_lexicons: list[tuple[int, list[str]]]):
    """Compute a ~60s-per-bin topic index ribbon (-1 = neutral, 0..6 = dominant topic index)."""
    if not lines or duration_sec <= 0:
        return []
    bins = max(12, min(64, round(duration_sec / 60)))
    bin_sec = duration_sec / bins
    bucket_text = [""] * bins
    for row in lines:
        sec = row[0] / 10.0
        idx = min(bins - 1, max(0, int(sec / bin_sec)))
        bucket_text[idx] += row[2]

    ribbon = []
    for text in bucket_text:
        if len(text) < 20:
            ribbon.append(-1)
            continue
        folded = _fold(text)
        best_topic, best_score = -1, 0
        for t_idx, terms in topic_lexicons:
            score = 0
            for term in terms:
                if term in folded:
                    score += folded.count(term) * (2 if len(term) >= 3 else 1)
            if score > best_score:
                best_topic, best_score = t_idx, score
        ribbon.append(best_topic if best_score >= 2 else -1)

    # Smooth isolated single-bin gaps when both neighbors agree.
    smoothed = list(ribbon)
    for i in range(1, len(ribbon) - 1):
        if ribbon[i] == -1 and ribbon[i - 1] >= 0 and ribbon[i - 1] == ribbon[i + 1]:
            smoothed[i] = ribbon[i - 1]
    return smoothed


def find_body_mentions(lines, entities, existing_ids: set[str]):
    """Find people, books, films and distinctive concepts spoken in the episode body but absent from show notes."""
    searchable = []
    for item in entities:
        if item["id"] in existing_ids:
            continue
        aliases = []
        for alias in item.get("aliases", []):
            if alias in SKIP_TRANSCRIPT_ALIASES:
                continue
            folded = _fold(alias)
            # Only scan distinctive names (>=2 chars for people/books/films, >=3 chars for concepts).
            min_len = 2 if item["kind"] in ("person", "book", "film") else 3
            if len(folded) < min_len:
                continue
            if folded.isascii() and len(folded) < 5:
                continue
            aliases.append(folded)
        if aliases:
            searchable.append((item["id"], item["kind"], aliases))

    hits: dict[str, list[int]] = defaultdict(list)
    for row in lines:
        sec = int(row[0] // 10)
        folded = _fold(row[2])
        for eid, _kind, aliases in searchable:
            if any(alias in folded for alias in aliases):
                hits[eid].append(sec)

    # Sort by people/books first, then mention frequency.
    kind_of = {item["id"]: item["kind"] for item in entities}
    priority = {"person": 0, "book": 1, "film": 2, "concept": 3}
    ranked = sorted(
        hits.items(),
        key=lambda pair: (priority.get(kind_of.get(pair[0], "concept"), 3), -len(pair[1]), pair[1][0]),
    )
    return [[eid, secs[0], len(secs)] for eid, secs in ranked[:12]]


def build_cross_episode_echoes(episode_lines: dict[str, list], episodes_meta: dict[str, dict], concept_terms: list[tuple[str, str, list[str]]]):
    """Find cross-episode echoes: 2.5-minute windows in different episodes that resonate on 3+ shared concepts."""
    WINDOW_SEC = 150
    windows: list[dict] = []
    doc_freq: Counter = Counter()

    for ep_id, lines in episode_lines.items():
        if not lines:
            continue
        buckets: dict[int, list] = defaultdict(list)
        for row in lines:
            buckets[int((row[0] / 10.0) // WINDOW_SEC)].append(row)
        for b_idx, rows in buckets.items():
            # Skip first 90s (intro music / greetings)
            start_sec = int(rows[0][0] // 10)
            if start_sec < 90:
                continue
            folded = _fold("".join(r[2] for r in rows))
            counts: Counter = Counter()
            for cid, _cname, aliases in concept_terms:
                c = sum(folded.count(a) for a in aliases)
                if c > 0:
                    counts[cid] = c
            if len(counts) < 3:
                continue
            for cid in counts:
                doc_freq[cid] += 1
            # Pick the most expressive representative line inside the window.
            best_row = max(rows, key=lambda r: (
                sum(1 for cid in counts for a in next(al for i, _, al in concept_terms if i == cid) if a in _fold(r[2])),
                1 if 18 <= len(r[2]) <= 46 else 0,
            ))
            windows.append({
                "epId": ep_id,
                "startSec": int(best_row[0] // 10),
                "snippet": best_row[2],
                "counts": counts,
                "publishedAt": episodes_meta.get(ep_id, {}).get("publishedAt", ""),
            })

    total_w = max(1, len(windows))
    idf = {cid: math.log(1 + total_w / (1 + df)) for cid, df in doc_freq.items()}
    cname_of = {cid: cname for cid, cname, _ in concept_terms}

    # Precompute TF-IDF vectors and norms.
    for w in windows:
        vec = {cid: (1 + math.log(cnt)) * idf.get(cid, 1.0) for cid, cnt in w["counts"].items()}
        norm = math.sqrt(sum(v * v for v in vec.values())) or 1.0
        w["vec"] = vec
        w["norm"] = norm

    by_ep: dict[str, list[dict]] = defaultdict(list)
    for w in windows:
        by_ep[w["epId"]].append(w)

    echoes: dict[str, list] = {}
    for ep_id, my_windows in by_ep.items():
        best_per_target: dict[str, tuple[float, dict, dict, list[str]]] = {}
        for mine in my_windows:
            for other in windows:
                if other["epId"] == ep_id:
                    continue
                shared = [cid for cid in mine["vec"] if cid in other["vec"]]
                if len(shared) < 3:
                    continue
                dot = sum(mine["vec"][cid] * other["vec"][cid] for cid in shared)
                sim = dot / (mine["norm"] * other["norm"])
                if sim < 0.42:
                    continue
                prev = best_per_target.get(other["epId"])
                if prev is None or sim > prev[0]:
                    shared_sorted = sorted(shared, key=lambda cid: -(mine["vec"][cid] + other["vec"][cid]))[:3]
                    best_per_target[other["epId"]] = (sim, mine, other, [cname_of[cid] for cid in shared_sorted])
        top = sorted(best_per_target.values(), key=lambda item: -item[0])[:3]
        if top:
            echoes[ep_id] = [
                {
                    "ep": other["epId"],
                    "fromSec": mine["startSec"],
                    "toSec": other["startSec"],
                    "terms": terms,
                    "quote": other["snippet"],
                }
                for _sim, mine, other, terms in top
            ]
    return echoes


def mask_bytes(gz_data: bytes) -> bytes:
    salt = hashlib.sha256(gz_data).digest()[:4]
    key = salt + KEY_SUFFIX  # 16 bytes
    klen = len(key)
    masked = bytes(b ^ key[i % klen] for i, b in enumerate(gz_data))
    return MAGIC + salt + masked


def run(store, content_dir: Path, output: Path, atlas_path: Path):
    url, token = _credentials()
    if not (url and token):
        print("Skipping transcript bundle: TRANSCRIPTS_URL / TRANSCRIPTS_ADMIN_TOKEN not set.", file=sys.stderr)
        return 0

    episodes = store.episodes()
    if not episodes:
        raise RuntimeError("No episodes in local store. Run `pipeline sync` first.")
    episodes_meta = {ep["id"]: ep for ep in episodes}

    atlas = read_json(atlas_path) if atlas_path.is_file() else {}
    existing_mentions: dict[str, set[str]] = defaultdict(set)
    for ent in atlas.get("entities", []):
        for m in ent.get("mentions", []):
            existing_mentions[m["episodeId"]].add(ent["id"])

    topics = load_topics(content_dir)
    entities = load_entities(content_dir)

    # Build per-topic keyword lexicons from topics.json + concepts under each topic.
    topic_idx = {t["id"]: i for i, t in enumerate(topics)}
    topic_terms: list[set[str]] = [set() for _ in topics]
    for i, t in enumerate(topics):
        for a in [t["title"], *t.get("aliases", [])]:
            f = _fold(a)
            if len(f) >= 2:
                topic_terms[i].add(f)
    concept_terms: list[tuple[str, str, list[str]]] = []
    for ent in entities:
        if ent["kind"] != "concept":
            continue
        aliases = []
        for a in [ent["name"], *ent.get("aliases", [])]:
            f = _fold(a)
            if len(f) >= 2 and not (f.isascii() and len(f) < 4):
                aliases.append(f)
                if ent.get("topic") in topic_idx:
                    topic_terms[topic_idx[ent["topic"]]].add(f)
        if aliases:
            concept_terms.append((ent["id"], ent["name"], list(dict.fromkeys(aliases))))
    topic_lexicons = [(i, sorted(terms, key=len, reverse=True)) for i, terms in enumerate(topic_terms)]

    show = _get_json(f"{url}/api/show?slug={SHOW_SLUG}", token)
    remote_eps = show.get("episodes", [])
    by_xyz = {}
    for row in remote_eps:
        key = row.get("storage_key") or f"{SHOW_SLUG}/{row.get('ep_id')}.json.gz"
        if row.get("xyz_id"):
            by_xyz[row["xyz_id"]] = key
        if row.get("ep_id"):
            by_xyz[row["ep_id"]] = key

    targets = [(ep["id"], by_xyz[ep["id"]], ep) for ep in episodes if ep["id"] in by_xyz]
    print(f"Fetching {len(targets)}/{len(episodes)} transcripts from Podnebu...", flush=True)

    episode_lines: dict[str, list] = {}
    speaker_names: dict[str, dict[str, str]] = {}
    ribbons: dict[str, list[int]] = {}
    body_mentions: dict[str, list] = {}

    def fetch_one(item):
        ep_id, key, ep = item
        doc = _get_json(f"{url}/api/episode?key={quote(key, safe='/')}", token)
        return ep_id, ep, doc

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        for ep_id, ep, doc in pool.map(fetch_one, targets):
            manual_names = {
                str(spk["spk_id"]): spk["display_name"]
                for spk in doc.get("speakers", [])
                if spk.get("match_source") == "manual" and spk.get("display_name")
            }
            keep_speakers = bool(manual_names) or bool(DIALOGUE_TITLE.search(ep.get("title", "")))
            lines = merge_lyric_lines(doc.get("segments", []), keep_speakers=keep_speakers)
            if not lines:
                continue
            episode_lines[ep_id] = lines
            if manual_names:
                speaker_names[ep_id] = manual_names
            ribbons[ep_id] = build_topic_ribbon(lines, float(ep.get("durationSec") or 0), topic_lexicons)
            extra = find_body_mentions(lines, entities, existing_mentions.get(ep_id, set()))
            if extra:
                body_mentions[ep_id] = extra

    echoes = build_cross_episode_echoes(episode_lines, episodes_meta, concept_terms)

    payload = {
        "v": 1,
        "t": [t["id"] for t in topics],
        "e": episode_lines,
        "s": speaker_names,
        "r": ribbons,
        "m": body_mentions,
        "x": echoes,
    }
    raw_json = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    gz_bytes = gzip.compress(raw_json, compresslevel=9, mtime=0)
    framed = mask_bytes(gz_bytes)

    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as tmp:
        tmp.write(framed)
        tmp.flush()
        os.replace(tmp.name, output)

    meta_path = output.with_name("captions-meta.json")
    meta_bytes = json.dumps({"episodes": sorted(episode_lines.keys())}, separators=(",", ":")).encode("utf-8")
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as tmp:
        tmp.write(meta_bytes)
        tmp.flush()
        os.replace(tmp.name, meta_path)

    total_lines = sum(len(v) for v in episode_lines.values())
    total_mentions = sum(len(v) for v in body_mentions.values())
    total_echoes = sum(len(v) for v in echoes.values())
    print(
        f"Wrote {output} · {len(episode_lines)} episodes · {total_lines:,} lyric lines · "
        f"{total_mentions} body mentions · {total_echoes} echoes · "
        f"{len(raw_json) / (1024 * 1024):.2f} MB raw -> {len(framed) / (1024 * 1024):.2f} MB packed"
    )
    return 0
