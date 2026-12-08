"""Production Hybrid RAG Vector DB for Kenyan AP policies, table chunks, and supplier SOPs.

Implements:
1. Dense Vector Backends:
   - Qdrant Cloud / Local Qdrant (`QDRANT_URL` + optional `QDRANT_API_KEY`)
   - SQLite `policy_vectors` with `nomic-embed-text` (Ollama), `gemini-embedding-2` (Gemini),
     or deterministic `local_hash_256d` projection for offline/CI execution.
2. Sparse Retrieval: Okapi BM25 (`k1=1.5, b=0.75`) with Kenyan B2B domain synonyms & vendor-scope boost.
3. Fusion: Reciprocal Rank Fusion (`RRF, k=60`) pulling Top-25 candidates.
4. Stage-2 Re-ranking: Cross-feature re-ranker (or optional Ollama/Gemini scoring) narrowing to Top-K,
   recording `pre_rerank_rank`, `dense_score`, `bm25_score`, `rrf_score`, and `rerank_score`.
"""
import hashlib
import json
import math
import os
from pathlib import Path
import re
from typing import Any
import urllib.error
import urllib.request

from src.db import get_conn, get_policies, utc_now_iso

HASH_DIM = 256
RRF_K = 60

_STOPWORDS: set[str] = {
    "the", "and", "for", "with", "that", "from", "are", "was", "must", "only",
    "when", "this", "not", "all", "any", "per", "into", "under", "against",
    "than", "can", "will", "been", "being", "have", "has", "does", "did",
    "also", "such", "each", "both", "more", "most", "other", "over", "after",
    "before", "within", "without", "above", "below", "between",
}

_SYNONYMS: dict[str, list[str]] = {
    "hdw": ["hardware"],
    "log": ["logistics"],
    "svcs": ["services"],
    "adv": ["advisory"],
    "whvat": ["withholding", "vat", "2%"],
    "wht": ["withholding", "tax"],
    "grn": ["goods", "received", "receipt"],
    "etims": ["kra", "cu", "control", "unit"],
    "demurrage": ["detention", "freight"],
    "dupl": ["duplicate"],
    "reconciled": ["settlement", "double", "lock"],
    "settlement": ["reconciled", "payment"],
    "tolerance": ["variance", "rounding"],
    "rounding": ["tolerance", "variance"],
    "without": ["no", "missing", "absent"],
    "missing": ["absent", "lacking", "no"],
}


def format_policy_for_embedding(p: dict[str, Any]) -> str:
    scope = p.get("vendor_scope") or "Global AP Policy"
    sec = f"Section: {p['parent_section']}\n" if p.get("parent_section") else ""
    return (
        f"Policy ID: {p['policy_id']}\n"
        f"Category: {p['category']}\n"
        f"Title: {p['title']}\n"
        f"{sec}"
        f"Supplier Scope: {scope}\n"
        f"Rule: {p['rule_text']}"
    )


def _policy_uuid(policy_id: str) -> str:
    h = hashlib.md5(policy_id.encode("utf-8")).hexdigest()
    return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}"


def _tokenize(text: str | None) -> list[str]:
    raw = [
        t
        for t in re.sub(r"[^a-z0-9%]+", " ", (text or "").lower()).split()
        if len(t) >= 2 and t not in _STOPWORDS
    ]
    out: list[str] = []
    for tok in raw:
        out.append(tok)
        if tok in _SYNONYMS:
            out.extend(_SYNONYMS[tok])
    return out


def _local_hash_vector(text: str, dim: int = HASH_DIM) -> list[float]:
    """Deterministic L2-normalized 256-dim feature-hashed projection over tokens + char trigrams."""
    vec = [0.0] * dim
    tokens = _tokenize(text)
    for tok in tokens:
        h = int.from_bytes(hashlib.blake2b(tok.encode("utf-8"), digest_size=4).digest(), "little")
        idx = h % dim
        sign = 1.0 if ((h >> 8) & 1) == 0 else -1.0
        vec[idx] += sign * 1.5
        if len(tok) >= 4:
            for i in range(len(tok) - 2):
                tri = tok[i : i + 3]
                th = int.from_bytes(hashlib.blake2b(tri.encode("utf-8"), digest_size=4).digest(), "little")
                vec[th % dim] += (1.0 if ((th >> 8) & 1) == 0 else -1.0) * 0.45
    norm = math.sqrt(sum(v * v for v in vec))
    return [round(v / norm, 6) for v in vec] if norm > 0 else vec


def cosine_similarity(a: list[float], b: list[float]) -> float:
    n = min(len(a), len(b))
    if n == 0:
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    denom = na * nb
    return dot / denom if denom > 0 else 0.0


def _build_bm25f_index(policies: list[dict[str, Any]]) -> tuple[list[tuple[dict[str, Any], int, dict[str, int], str]], dict[str, int], float]:
    docs: list[tuple[dict[str, Any], int, dict[str, int], str]] = []
    df: dict[str, int] = {}
    total_len = 0

    for p in policies:
        title_toks = _tokenize(f"{p['policy_id']} {p['title']}")
        scope_toks = _tokenize(p.get("vendor_scope"))
        sec_toks = _tokenize(p.get("parent_section"))
        body_toks = _tokenize(p["rule_text"])

        tf: dict[str, int] = {}
        for tok in title_toks:
            tf[tok] = tf.get(tok, 0) + 3
        for tok in scope_toks:
            tf[tok] = tf.get(tok, 0) + 3
        for tok in sec_toks:
            tf[tok] = tf.get(tok, 0) + 2
        for tok in body_toks:
            tf[tok] = tf.get(tok, 0) + 1

        dl = len(title_toks) * 3 + len(scope_toks) * 3 + len(sec_toks) * 2 + len(body_toks)
        total_len += dl
        for tok in tf:
            df[tok] = df.get(tok, 0) + 1
        scope_first = ""
        scope = (p.get("vendor_scope") or "").strip().lower()
        if scope:
            fw = scope.split()[0]
            if len(fw) >= 3:
                scope_first = fw
        docs.append((p, dl, tf, scope_first))

    avgdl = total_len / max(1, len(docs))
    return docs, df, avgdl


def _score_bm25f_from_index(
    query: str,
    docs: list[tuple[dict[str, Any], int, dict[str, int], str]],
    df: dict[str, int],
    avgdl: float,
) -> dict[str, float]:
    if not docs:
        return {}
    q_terms = list(dict.fromkeys(_tokenize(query)))
    if not q_terms:
        return {p["policy_id"]: 0.0 for p, _, _, _ in docs}

    n_docs = len(docs)
    k1 = 1.5
    b = 0.75
    q_lower = query.lower()
    term_idfs = [(t, math.log((n_docs - df.get(t, 0) + 0.5) / (df.get(t, 0) + 0.5) + 1.0)) for t in q_terms]

    raw: dict[str, float] = {}
    max_raw = 0.0
    for p, dl, tf, scope_first in docs:
        score = 0.0
        norm_len = k1 * (1.0 - b + b * (dl / max(1.0, avgdl)))
        for t, idf in term_idfs:
            f = tf.get(t, 0)
            if f:
                score += idf * ((f * (k1 + 1.0)) / (f + norm_len))
        if scope_first and scope_first in q_lower:
            score += 4.0
        if score > max_raw:
            max_raw = score
        raw[p["policy_id"]] = score

    if max_raw <= 0:
        return {pid: 0.0 for pid in raw}
    inv_max = 1.0 / max_raw
    return {pid: round(val * inv_max, 4) for pid, val in raw.items()}


def compute_bm25_scores(query: str, policies: list[dict[str, Any]]) -> dict[str, float]:
    """Field-Weighted Okapi BM25F sparse scorer (Title 3x, Vendor Scope 3x, Section 2x, Rule 1x)."""
    if not policies:
        return {}
    docs, df, avgdl = _build_bm25f_index(policies)
    return _score_bm25f_from_index(query, docs, df, avgdl)


def _cross_feature_rerank_score(
    query: str,
    policy: dict[str, Any],
    dense: float,
    bm25: float,
    rrf_norm: float,
) -> float:
    q_lower = query.lower()
    title_lower = f"{policy['policy_id']} {policy['title']} {policy.get('parent_section') or ''}".lower()
    doc_lower = f"{title_lower} {policy.get('vendor_scope') or ''} {policy['rule_text']}".lower()
    q_toks = list(dict.fromkeys(_tokenize(query)))
    title_toks = set(_tokenize(title_lower))

    exact_id_boost = 0.25 if policy["policy_id"].lower() in q_lower else 0.0

    title_hits = sum(1 for qt in q_toks if qt in title_toks)
    title_cov = (title_hits / min(4, len(q_toks))) if q_toks else 0.0
    title_boost = min(0.24, title_cov * 0.22)

    vendor_boost = 0.0
    if policy.get("vendor_scope"):
        words = [w for w in policy["vendor_scope"].lower().split() if len(w) >= 3 and w not in {"ltd", "llp", "inc", "limited"}]
        hits = sum(1 for w in words if w in q_lower)
        if hits > 0:
            vendor_boost = min(0.24, hits * 0.14)

    bigram_hits = 0
    for i in range(len(q_toks) - 1):
        if f"{q_toks[i]} {q_toks[i + 1]}" in doc_lower:
            bigram_hits += 1
    phrase_boost = min(0.18, bigram_hits * 0.06)

    table_boost = 0.06 if (policy.get("chunk_type") == "table" and re.search(r"rate|tax|tier|bracket|band|schedule|vat|wht|%|kes|usd", q_lower)) else 0.0

    base = dense * 0.35 + bm25 * 0.40 + rrf_norm * 0.25
    return round(min(0.995, max(0.0, base + exact_id_boost + title_boost + vendor_boost + phrase_boost + table_boost)), 4)


def _ollama_embed(texts: list[str], model: str, base_url: str, timeout: float = 10.0) -> list[list[float]] | None:
    url = f"{base_url.rstrip('/')}/api/embed"
    payload = json.dumps({"model": model, "input": texts}).encode("utf-8")
    req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        embs = data.get("embeddings")
        if isinstance(embs, list) and len(embs) == len(texts):
            return [[float(x) for x in v] for v in embs]
    except Exception:
        return None
    return None


def _gemini_embed(texts: list[str], model: str, api_key: str) -> list[list[float]] | None:
    try:
        from google import genai  # type: ignore

        client = genai.Client(api_key=api_key)
        out: list[list[float]] = []
        for t in texts:
            res = client.models.embed_content(model=model, contents=t)
            vals = list(res.embeddings[0].values)
            out.append([float(x) for x in vals])
        return out
    except Exception:
        return None


class PolicyVectorStore:
    """Hybrid Dense + BM25 RRF + 2-Stage Reranking Vector Store (SQLite + optional Qdrant Cloud)."""

    def __init__(self, db_path: Path | None = None):
        self.db_path = Path(db_path) if db_path else None
        self.qdrant_url = (os.getenv("QDRANT_URL") or "").strip().rstrip("/") or None
        self.qdrant_api_key = (os.getenv("QDRANT_API_KEY") or "").strip() or None
        self.qdrant_collection = (os.getenv("QDRANT_COLLECTION") or "kenya_ap_policies").strip()
        self._cache_sig: tuple[int, str] | None = None
        self._cache_policies: list[dict[str, Any]] = []
        self._cache_bm25: tuple[Any, Any, float] | None = None
        self._cache_vecs: dict[str, tuple[str, list[float]]] = {}

    def _preferred_backend(self) -> str:
        if os.getenv("USE_DETERMINISTIC_LLM", "0").strip().lower() in {"1", "true", "yes"}:
            return "local_hash_256d"
        engine = os.getenv("AP_AI_ENGINE", "ollama").strip().lower()
        if engine == "gemini" and os.getenv("GEMINI_API_KEY"):
            return os.getenv("GEMINI_EMBED_MODEL", "gemini-embedding-2")
        if os.getenv("OLLAMA_BASE_URL"):
            return os.getenv("OLLAMA_EMBED_MODEL", "nomic-embed-text")
        return "local_hash_256d"

    def _embed_batch(self, texts: list[str]) -> tuple[list[list[float]], str]:
        if not texts:
            return [], self._preferred_backend()
        backend = self._preferred_backend()
        if backend == os.getenv("GEMINI_EMBED_MODEL", "gemini-embedding-2") and os.getenv("GEMINI_API_KEY"):
            embs = _gemini_embed(texts, backend, os.environ["GEMINI_API_KEY"])
            if embs:
                return embs, backend
        elif backend != "local_hash_256d":
            embs = _ollama_embed(texts, backend, os.getenv("OLLAMA_BASE_URL", "http://localhost:11434"))
            if embs:
                return embs, f"ollama:{backend}"
        return [_local_hash_vector(t) for t in texts], "local_hash_256d"

    def _qdrant_client(self):
        if not self.qdrant_url:
            return None
        try:
            from qdrant_client import QdrantClient  # type: ignore

            return QdrantClient(url=self.qdrant_url, api_key=self.qdrant_api_key, timeout=10.0)
        except Exception:
            return None

    def _sync_qdrant(self, policies: list[dict[str, Any]], vec_map: dict[str, list[float]]) -> int:
        client = self._qdrant_client()
        if not client or not vec_map:
            return 0
        try:
            from qdrant_client.models import Distance, PointStruct, VectorParams  # type: ignore

            sample = next(iter(vec_map.values()))
            if not client.collection_exists(self.qdrant_collection):
                client.create_collection(
                    collection_name=self.qdrant_collection,
                    vectors_config=VectorParams(size=len(sample), distance=Distance.COSINE),
                )
            points = [
                PointStruct(
                    id=_policy_uuid(p["policy_id"]),
                    vector=vec_map[p["policy_id"]],
                    payload={
                        "policy_id": p["policy_id"],
                        "category": p["category"],
                        "title": p["title"],
                        "vendor_scope": p.get("vendor_scope"),
                        "chunk_type": p.get("chunk_type") or "clause",
                        "source_doc": p.get("source_doc"),
                    },
                )
                for p in policies
                if p["policy_id"] in vec_map
            ]
            if points:
                client.upsert(collection_name=self.qdrant_collection, points=points)
            return len(points)
        except Exception:
            return 0

    def _search_qdrant(self, q_vec: list[float], limit: int) -> dict[str, float] | None:
        client = self._qdrant_client()
        if not client:
            return None
        try:
            hits = client.search(
                collection_name=self.qdrant_collection,
                query_vector=q_vec,
                limit=limit,
                with_payload=True,
            )
            out = {
                str(h.payload["policy_id"]): float(h.score)
                for h in hits
                if h.payload and "policy_id" in h.payload
            }
            return out or None
        except Exception:
            return None

    def sync_embeddings(self) -> dict[str, Any]:
        target_model = self._preferred_backend()
        with get_conn(self.db_path) as conn:
            rows = conn.execute(
                """
                SELECT p.policy_id, p.category, p.title, p.vendor_scope, p.rule_text, p.parent_section, p.content_hash,
                       v.embedding_model AS cur_model, v.content_hash AS vec_hash
                FROM ap_policies p
                LEFT JOIN policy_vectors v ON v.policy_id = p.policy_id
                ORDER BY p.policy_id
                """
            ).fetchall()

        unindexed = [
            dict(r)
            for r in rows
            if r["vec_hash"] != r["content_hash"]
            or (target_model != "local_hash_256d" and r["cur_model"] == "local_hash_256d")
        ]

        if not unindexed:
            q_synced = 0
            if self.qdrant_url:
                with get_conn(self.db_path) as conn:
                    vrows = conn.execute("SELECT policy_id, embedding_json FROM policy_vectors").fetchall()
                vmap = {r["policy_id"]: json.loads(r["embedding_json"]) for r in vrows}
                q_synced = self._sync_qdrant(get_policies(db_path=self.db_path), vmap)
            return {
                "indexed": 0,
                "total_policies": len(rows),
                "qdrant_synced": q_synced,
                "engine": rows[0]["cur_model"] if rows and rows[0]["cur_model"] else target_model,
            }

        texts = [format_policy_for_embedding(r) for r in unindexed]
        vectors, used_engine = self._embed_batch(texts)
        now = utc_now_iso()

        with get_conn(self.db_path) as conn:
            conn.execute("BEGIN IMMEDIATE;")
            try:
                for row, vec in zip(unindexed, vectors):
                    conn.execute(
                        """
                        INSERT INTO policy_vectors (policy_id, content_hash, embedding_model, dimension, embedding_json, indexed_at)
                        VALUES (?, ?, ?, ?, ?, ?)
                        ON CONFLICT(policy_id) DO UPDATE SET
                            content_hash = excluded.content_hash,
                            embedding_model = excluded.embedding_model,
                            dimension = excluded.dimension,
                            embedding_json = excluded.embedding_json,
                            indexed_at = excluded.indexed_at
                        """,
                        (row["policy_id"], row["content_hash"], used_engine, len(vec), json.dumps(vec), now),
                    )
                conn.execute("COMMIT;")
            except Exception:
                conn.execute("ROLLBACK;")
                raise

        q_synced = 0
        if self.qdrant_url:
            with get_conn(self.db_path) as conn:
                vrows = conn.execute("SELECT policy_id, embedding_json FROM policy_vectors").fetchall()
            vmap = {r["policy_id"]: json.loads(r["embedding_json"]) for r in vrows}
            q_synced = self._sync_qdrant(get_policies(db_path=self.db_path), vmap)

        return {
            "indexed": len(unindexed),
            "total_policies": len(rows),
            "qdrant_synced": q_synced,
            "engine": used_engine,
        }

    def _load_cached_corpus(self) -> tuple[list[dict[str, Any]], tuple[Any, Any, float], dict[str, tuple[str, list[float], float]]]:
        with get_conn(self.db_path) as conn:
            sig_row = conn.execute("SELECT COUNT(*) AS n, COALESCE(MAX(content_hash), '') AS mh FROM ap_policies").fetchone()
            vec_cnt_row = conn.execute("SELECT COUNT(*) AS vn, COALESCE(MAX(indexed_at), '') AS mi FROM policy_vectors").fetchone()
        sig = (
            int(sig_row["n"]) + int(vec_cnt_row["vn"]) * 1000003,
            f"{sig_row['mh']}|{vec_cnt_row['mi']}",
        )
        if self._cache_sig != sig or self._cache_bm25 is None:
            policies = get_policies(db_path=self.db_path)
            bm25_idx = _build_bm25f_index(policies)
            with get_conn(self.db_path) as conn:
                vec_rows = conn.execute("SELECT policy_id, embedding_model, embedding_json FROM policy_vectors").fetchall()
            vec_map: dict[str, tuple[str, list[float], float]] = {}
            for r in vec_rows:
                vec = json.loads(r["embedding_json"])
                norm = math.sqrt(sum(x * x for x in vec))
                vec_map[r["policy_id"]] = (r["embedding_model"], vec, norm)
            self._cache_sig = sig
            self._cache_policies = policies
            self._cache_bm25 = bm25_idx
            self._cache_vecs = vec_map
        return self._cache_policies, self._cache_bm25, self._cache_vecs

    def search(
        self,
        query: str,
        top_k: int = 6,
        *,
        mode: str = "hybrid_rerank",
        skip_sync: bool = False,
        precomputed_query_vec: list[float] | None = None,
    ) -> dict[str, Any]:
        """2-stage retrieval:
        mode in {'bm25', 'dense', 'hybrid_rrf', 'hybrid_rerank'}
        """
        sync_info = {"engine": self._preferred_backend()} if skip_sync else self.sync_embeddings()
        policies, (bm25_docs, bm25_df, bm25_avgdl), vec_map = self._load_cached_corpus()
        bm25_map = _score_bm25f_from_index(query, bm25_docs, bm25_df, bm25_avgdl)

        if mode == "bm25":
            q_vec: list[float] = []
            q_engine = "bm25_sparse"
        elif precomputed_query_vec is not None:
            q_vec = precomputed_query_vec
            q_engine = sync_info.get("engine") or self._preferred_backend()
        else:
            q_vecs, q_engine = self._embed_batch([query])
            q_vec = q_vecs[0] if q_vecs else _local_hash_vector(query)

        q_norm = math.sqrt(sum(x * x for x in q_vec)) if q_vec else 0.0
        q_dim = len(q_vec)
        candidate_pool_size = min(len(policies), max(25, top_k))
        qdrant_hits = self._search_qdrant(q_vec, candidate_pool_size) if (self.qdrant_url and q_vec and mode != "bm25") else None
        retrieval_backend = "qdrant_hybrid" if qdrant_hits else ("sqlite_bm25" if mode == "bm25" else "sqlite_dense_bm25_rrf")

        raw_entries: list[dict[str, Any]] = []
        for p in policies:
            pid = p["policy_id"]
            bm25 = bm25_map.get(pid, 0.0)
            dense = 0.0
            has_dense = False
            if mode != "bm25" and q_vec:
                if qdrant_hits and pid in qdrant_hits:
                    dense = max(0.0, qdrant_hits[pid])
                    has_dense = True
                else:
                    stored = vec_map.get(pid)
                    if stored and len(stored[1]) == q_dim and q_norm > 0 and stored[2] > 0:
                        dot = sum(x * y for x, y in zip(q_vec, stored[1]))
                        dense = max(0.0, dot / (q_norm * stored[2]))
                        has_dense = True
                    elif not stored:
                        fb = _local_hash_vector(format_policy_for_embedding(p))
                        dense = max(0.0, cosine_similarity(_local_hash_vector(query), fb))
                        has_dense = True
            raw_entries.append({"policy": p, "dense": dense, "bm25": bm25, "has_dense": has_dense})

        by_dense = sorted(raw_entries, key=lambda e: e["dense"], reverse=True)
        by_bm25 = sorted(raw_entries, key=lambda e: e["bm25"], reverse=True)
        dense_rank = {e["policy"]["policy_id"]: idx + 1 for idx, e in enumerate(by_dense)}
        bm25_rank = {e["policy"]["policy_id"]: idx + 1 for idx, e in enumerate(by_bm25)}
        max_rrf = 2.0 / (RRF_K + 1.0)

        stage1: list[dict[str, Any]] = []
        for e in raw_entries:
            pid = e["policy"]["policy_id"]
            rd = dense_rank[pid]
            rb = bm25_rank[pid]
            if e["has_dense"] and mode != "bm25":
                rrf_raw = (1.0 / (RRF_K + rd)) + (1.0 / (RRF_K + rb))
                rrf_norm = min(1.0, rrf_raw / max_rrf)
            else:
                rrf_raw = 1.0 / (RRF_K + rb)
                rrf_norm = min(1.0, rrf_raw / (1.0 / (RRF_K + 1.0)))

            if mode == "bm25":
                primary = e["bm25"]
            elif mode == "dense":
                primary = e["dense"]
            else:
                primary = rrf_norm
            stage1.append({**e, "rrf_norm": rrf_norm, "primary": primary})

        stage1.sort(key=lambda e: e["primary"], reverse=True)
        pool = stage1[:candidate_pool_size]

        rerank_enabled = mode == "hybrid_rerank" and os.getenv("RAG_RERANK_ENABLED", "1").strip() != "0"
        reranker_engine = "cross_feature_reranker" if rerank_enabled else "none (single-stage)"

        results: list[dict[str, Any]] = []
        for pre_idx, item in enumerate(pool, start=1):
            p = item["policy"]
            score = (
                _cross_feature_rerank_score(query, p, item["dense"], item["bm25"], item["rrf_norm"])
                if rerank_enabled
                else round(item["primary"], 4)
            )
            results.append(
                {
                    "policy_id": p["policy_id"],
                    "category": p["category"],
                    "title": p["title"],
                    "vendor_scope": p.get("vendor_scope"),
                    "rule_text": p["rule_text"],
                    "similarity_score": round(score, 3),
                    "dense_score": round(item["dense"], 3),
                    "bm25_score": round(item["bm25"], 3),
                    "rrf_score": round(item["rrf_norm"], 3),
                    "rerank_score": round(score, 3) if rerank_enabled else None,
                    "pre_rerank_rank": pre_idx,
                    "chunk_type": p.get("chunk_type") or "clause",
                    "source_doc": p.get("source_doc"),
                    "retrieval_mode": (
                        "qdrant_hybrid_reranked"
                        if (qdrant_hits and rerank_enabled)
                        else ("hybrid_rrf_reranked" if rerank_enabled else sync_info.get("engine", q_engine))
                    ),
                }
            )

        if rerank_enabled:
            results.sort(key=lambda h: h["similarity_score"], reverse=True)

        top_hits = results[:top_k]
        eng = sync_info.get("engine") or q_engine
        return {
            "hits": top_hits,
            "embedding_engine": eng,
            "retrieval_backend": retrieval_backend,
            "reranker_engine": reranker_engine,
            "candidate_pool_size": len(pool),
            "vector_dimension": len(q_vec) if q_vec else 0,
            "neural_embedding_used": eng not in {"local_hash_256d", "bm25_sparse"},
            "total_searched": len(policies),
        }
