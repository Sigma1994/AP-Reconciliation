import crypto from "node:crypto";
import { Type, type GoogleGenAI } from "@google/genai";
import type { WorkbenchDB } from "./db.ts";
import type { PolicyDocument, RetrievedPolicyHit } from "./types.ts";

const EMBEDDING_MODEL = "gemini-embedding-2";
const RERANK_MODEL = "gemini-4-hydrogen";
const RRF_K = 60;

export type RetrievalPipelineMode = "bm25" | "dense" | "hybrid_rrf" | "hybrid_rerank";

export interface SearchOptions {
  mode?: RetrievalPipelineMode;
  useLlmReranker?: boolean;
  precomputedQueryVector?: number[] | null;
  skipSync?: boolean;
}

function formatPolicyForEmbedding(p: PolicyDocument): string {
  return [
    `Policy ID: ${p.policy_id}`,
    `Category: ${p.category}`,
    `Title: ${p.title}`,
    p.parent_section ? `Section: ${p.parent_section}` : "",
    p.vendor_scope ? `Supplier Scope: ${p.vendor_scope}` : "Supplier Scope: Global AP Policy",
    `Rule: ${p.rule_text}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function policyIdToUuid(policyId: string): string {
  const hex = crypto.createHash("md5").update(policyId).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "from", "are", "was", "must", "only",
  "when", "this", "not", "all", "any", "per", "into", "under", "against",
  "than", "can", "will", "been", "being", "have", "has", "does", "did",
  "also", "such", "each", "both", "more", "most", "other", "over", "after",
  "before", "within", "without", "above", "below", "between",
]);

const TOKEN_SYNONYMS: Record<string, string[]> = {
  hdw: ["hardware"],
  log: ["logistics"],
  svcs: ["services"],
  adv: ["advisory"],
  whvat: ["withholding", "vat", "2%"],
  wht: ["withholding", "tax"],
  grn: ["goods", "received", "receipt"],
  etims: ["kra", "cu", "control", "unit"],
  demurrage: ["detention", "freight"],
  dupl: ["duplicate"],
  reconciled: ["settlement", "double", "lock"],
  settlement: ["reconciled", "payment"],
  tolerance: ["variance", "rounding"],
  rounding: ["tolerance", "variance"],
  without: ["no", "missing", "absent"],
  missing: ["absent", "lacking", "no"],
};

export function tokenize(text: string): string[] {
  const raw = text
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  const out: string[] = [];
  for (const tok of raw) {
    out.push(tok);
    const syns = TOKEN_SYNONYMS[tok];
    if (syns) {
      for (const s of syns) out.push(s);
    }
  }
  return out;
}

/** Field-Weighted Okapi BM25F sparse scorer (Title 3x, Vendor Scope 3x, Section 2x, Rule 1x). */
export function computeBm25Scores(
  query: string,
  policies: PolicyDocument[]
): Map<string, number> {
  const result = new Map<string, number>();
  if (policies.length === 0) return result;

  const qTokens = tokenize(query);
  if (qTokens.length === 0) {
    for (const p of policies) result.set(p.policy_id, 0);
    return result;
  }

  const docs = policies.map((p) => {
    const titleToks = tokenize(`${p.policy_id} ${p.title}`);
    const scopeToks = tokenize(p.vendor_scope ?? "");
    const secToks = tokenize(p.parent_section ?? "");
    const bodyToks = tokenize(p.rule_text);
    const tf = new Map<string, number>();
    const addWeighted = (arr: string[], weight: number) => {
      for (const t of arr) tf.set(t, (tf.get(t) ?? 0) + weight);
    };
    addWeighted(titleToks, 3);
    addWeighted(scopeToks, 3);
    addWeighted(secToks, 2);
    addWeighted(bodyToks, 1);

    const len = titleToks.length * 3 + scopeToks.length * 3 + secToks.length * 2 + bodyToks.length;
    return { policy: p, len, tf };
  });

  const N = docs.length;
  const avgdl = docs.reduce((acc, d) => acc + d.len, 0) / Math.max(1, N);
  const df = new Map<string, number>();
  const uniqueQueryTerms = Array.from(new Set(qTokens));

  for (const term of uniqueQueryTerms) {
    let count = 0;
    for (const d of docs) {
      if ((d.tf.get(term) ?? 0) > 0) count++;
    }
    df.set(term, count);
  }

  const k1 = 1.5;
  const b = 0.75;
  const qLower = query.toLowerCase();
  const rawScores: Array<{ id: string; raw: number }> = [];
  let maxRaw = 0;

  for (const d of docs) {
    let s = 0;
    for (const term of uniqueQueryTerms) {
      const f = d.tf.get(term) ?? 0;
      if (f === 0) continue;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log((N - docFreq + 0.5) / (docFreq + 0.5) + 1);
      const num = f * (k1 + 1);
      const den = f + k1 * (1 - b + b * (d.len / Math.max(1, avgdl)));
      s += idf * (num / den);
    }

    if (d.policy.vendor_scope) {
      const firstWord = d.policy.vendor_scope.toLowerCase().split(/\s+/)[0];
      if (firstWord && firstWord.length >= 3 && qLower.includes(firstWord)) {
        s += 4.0;
      }
    }
    if (s > maxRaw) maxRaw = s;
    rawScores.push({ id: d.policy.policy_id, raw: s });
  }

  for (const r of rawScores) {
    result.set(r.id, maxRaw > 0 ? Number((r.raw / maxRaw).toFixed(4)) : 0);
  }
  return result;
}

/** Deterministic Stage-2 cross-feature score over title alignment, phrases, entity scope, and RRF rank. */
function computeCrossFeatureScore(
  query: string,
  p: PolicyDocument,
  dense: number,
  bm25: number,
  rrfNorm: number
): number {
  const qLower = query.toLowerCase();
  const titleLower = `${p.policy_id} ${p.title} ${p.parent_section ?? ""}`.toLowerCase();
  const docLower = `${titleLower} ${p.vendor_scope ?? ""} ${p.rule_text}`.toLowerCase();
  const qToks = Array.from(new Set(tokenize(query)));
  const titleToks = new Set(tokenize(titleLower));

  let exactIdBoost = 0;
  if (qLower.includes(p.policy_id.toLowerCase())) exactIdBoost += 0.25;

  let titleHitCount = 0;
  for (const qt of qToks) {
    if (titleToks.has(qt)) titleHitCount++;
  }
  const titleCoverage = qToks.length > 0 ? titleHitCount / Math.min(4, qToks.length) : 0;
  const titleBoost = Math.min(0.24, titleCoverage * 0.22);

  let vendorBoost = 0;
  if (p.vendor_scope) {
    const scopeWords = p.vendor_scope
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !["ltd", "llp", "inc", "limited"].includes(w));
    const hits = scopeWords.filter((w) => qLower.includes(w)).length;
    if (hits > 0) vendorBoost = Math.min(0.24, hits * 0.14);
  }

  let bigramHits = 0;
  for (let i = 0; i < qToks.length - 1; i++) {
    const phrase = `${qToks[i]} ${qToks[i + 1]}`;
    if (docLower.includes(phrase)) bigramHits++;
  }
  const phraseBoost = Math.min(0.18, bigramHits * 0.06);

  const tableBoost = p.chunk_type === "table" && /(rate|tax|tier|bracket|band|threshold|schedule|vat|wht|%|kes|usd)/i.test(query)
    ? 0.06
    : 0;

  const base = dense * 0.35 + bm25 * 0.4 + rrfNorm * 0.25;
  return Number(
    Math.min(0.995, Math.max(0, base + exactIdBoost + titleBoost + vendorBoost + phraseBoost + tableBoost)).toFixed(4)
  );
}

export class PolicyVectorStore {
  private db: WorkbenchDB;
  private getClient: () => GoogleGenAI | null;

  constructor(db: WorkbenchDB, getClient: () => GoogleGenAI | null) {
    this.db = db;
    this.getClient = getClient;
  }

  private get qdrantUrl(): string | null {
    const u = process.env.QDRANT_URL?.trim();
    return u ? u.replace(/\/$/, "") : null;
  }

  private get qdrantCollection(): string {
    return process.env.QDRANT_COLLECTION?.trim() || "kenya_ap_policies";
  }

  private qdrantHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (process.env.QDRANT_API_KEY?.trim()) {
      headers["api-key"] = process.env.QDRANT_API_KEY.trim();
    }
    return headers;
  }

  private async ensureQdrantCollection(dimension: number): Promise<boolean> {
    const base = this.qdrantUrl;
    if (!base) return false;
    try {
      const check = await fetch(`${base}/collections/${encodeURIComponent(this.qdrantCollection)}`, {
        headers: this.qdrantHeaders(),
      });
      if (check.ok) return true;
      const create = await fetch(`${base}/collections/${encodeURIComponent(this.qdrantCollection)}`, {
        method: "PUT",
        headers: this.qdrantHeaders(),
        body: JSON.stringify({
          vectors: { size: dimension, distance: "Cosine" },
        }),
      });
      return create.ok;
    } catch {
      return false;
    }
  }

  private async upsertToQdrant(
    policies: PolicyDocument[],
    vectors: Map<string, number[]>
  ): Promise<number> {
    const base = this.qdrantUrl;
    if (!base || policies.length === 0) return 0;

    const sampleVec = vectors.values().next().value as number[] | undefined;
    if (!sampleVec || sampleVec.length === 0) return 0;
    const ready = await this.ensureQdrantCollection(sampleVec.length);
    if (!ready) return 0;

    const points = policies
      .map((p) => {
        const vec = vectors.get(p.policy_id);
        if (!vec || vec.length === 0) return null;
        return {
          id: policyIdToUuid(p.policy_id),
          vector: vec,
          payload: {
            policy_id: p.policy_id,
            category: p.category,
            title: p.title,
            vendor_scope: p.vendor_scope,
            chunk_type: p.chunk_type || "clause",
            source_doc: p.source_doc || null,
            parent_section: p.parent_section || null,
            effective_date: p.effective_date,
          },
        };
      })
      .filter(Boolean);

    if (points.length === 0) return 0;
    try {
      const res = await fetch(
        `${base}/collections/${encodeURIComponent(this.qdrantCollection)}/points?wait=true`,
        {
          method: "PUT",
          headers: this.qdrantHeaders(),
          body: JSON.stringify({ points }),
        }
      );
      return res.ok ? points.length : 0;
    } catch {
      return 0;
    }
  }

  private async searchQdrant(queryVector: number[], limit: number): Promise<Map<string, number> | null> {
    const base = this.qdrantUrl;
    if (!base) return null;
    try {
      const res = await fetch(
        `${base}/collections/${encodeURIComponent(this.qdrantCollection)}/points/search`,
        {
          method: "POST",
          headers: this.qdrantHeaders(),
          body: JSON.stringify({
            vector: queryVector,
            limit,
            with_payload: ["policy_id"],
          }),
        }
      );
      if (!res.ok) return null;
      const data = (await res.json()) as {
        result?: Array<{ score?: number; payload?: { policy_id?: string } }>;
      };
      const out = new Map<string, number>();
      for (const pt of data.result ?? []) {
        const pid = pt.payload?.policy_id;
        if (pid && typeof pt.score === "number") {
          out.set(pid, pt.score);
        }
      }
      return out.size > 0 ? out : null;
    } catch {
      return null;
    }
  }

  /** Embed any new or modified policies using Gemini gemini-embedding-2 and persist vectors in SQLite (+ Qdrant if configured). */
  async syncEmbeddings(): Promise<{
    indexed: number;
    total_dense: number;
    qdrant_synced: number;
    engine: string;
  }> {
    const unindexed = this.db.getUnindexedPolicies();
    const ai = this.getClient();

    if (unindexed.length === 0) {
      let qSynced = 0;
      if (this.qdrantUrl) {
        qSynced = await this.upsertToQdrant(this.db.getPolicies(), this.db.getAllPolicyVectors());
      }
      return {
        indexed: 0,
        total_dense: this.db.getDenseVectorCount(),
        qdrant_synced: qSynced,
        engine: EMBEDDING_MODEL,
      };
    }

    if (!ai) {
      return {
        indexed: 0,
        total_dense: this.db.getDenseVectorCount(),
        qdrant_synced: 0,
        engine: "bm25_sparse (no API key)",
      };
    }

    let indexed = 0;
    const concurrency = 8;
    for (let i = 0; i < unindexed.length; i += concurrency) {
      const chunk = unindexed.slice(i, i + concurrency);
      const results = await Promise.all(
        chunk.map((p) =>
          ai.models.embedContent({
            model: EMBEDDING_MODEL,
            contents: formatPolicyForEmbedding(p),
          })
        )
      );
      for (let j = 0; j < chunk.length; j++) {
        const values = results[j]?.embeddings?.[0]?.values;
        if (values && values.length > 0) {
          this.db.savePolicyVector({
            policy_id: chunk[j].policy_id,
            content_hash: chunk[j].content_hash,
            embedding_model: EMBEDDING_MODEL,
            dimension: values.length,
            embedding: values,
          });
          indexed++;
        }
      }
    }

    let qSynced = 0;
    if (this.qdrantUrl) {
      qSynced = await this.upsertToQdrant(this.db.getPolicies(), this.db.getAllPolicyVectors());
    }

    return {
      indexed,
      total_dense: this.db.getDenseVectorCount(),
      qdrant_synced: qSynced,
      engine: EMBEDDING_MODEL,
    };
  }

  /** Embed a single text using Gemini gemini-embedding-2. */
  async embedQuery(text: string): Promise<number[] | null> {
    const ai = this.getClient();
    if (!ai) return null;
    try {
      const res = await ai.models.embedContent({
        model: EMBEDDING_MODEL,
        contents: text,
      });
      const values = res.embeddings?.[0]?.values;
      return values && values.length > 0 ? values : null;
    } catch {
      return null;
    }
  }

  /** Optional Gemini Listwise Re-ranker over the top-12 RRF candidates. */
  private async llmRerankScores(
    query: string,
    candidates: PolicyDocument[]
  ): Promise<Map<string, number> | null> {
    const ai = this.getClient();
    if (!ai || candidates.length === 0) return null;

    try {
      const payload = candidates.slice(0, 12).map((c) => ({
        policy_id: c.policy_id,
        category: c.category,
        vendor_scope: c.vendor_scope,
        title: c.title,
        excerpt: c.rule_text.slice(0, 420),
      }));

      const response = await ai.models.generateContent({
        model: RERANK_MODEL,
        contents: JSON.stringify({ query, candidates: payload }),
        config: {
          systemInstruction:
            "You are a precision RAG cross-encoder re-ranker for Kenyan Accounts Payable and regulatory compliance. " +
            "Score every candidate policy_id from 0.00 to 1.00 based on direct relevance to resolving the query's tax rule, vendor SOP, matching variance, or compliance question.",
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              scores: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    policy_id: { type: Type.STRING },
                    relevance_score: { type: Type.NUMBER },
                  },
                  required: ["policy_id", "relevance_score"],
                },
              },
            },
            required: ["scores"],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? "{}").trim()) as {
        scores?: Array<{ policy_id: string; relevance_score: number }>;
      };
      const map = new Map<string, number>();
      for (const item of parsed.scores ?? []) {
        if (item.policy_id && typeof item.relevance_score === "number") {
          map.set(item.policy_id, Math.max(0, Math.min(1, item.relevance_score)));
        }
      }
      return map.size > 0 ? map : null;
    } catch {
      return null;
    }
  }

  /**
   * 2-Stage Production Hybrid RAG Search:
   * - Stage 1: Dense Vector Cosine (Qdrant or SQLite) + Okapi BM25 Sparse -> Reciprocal Rank Fusion (Top-25)
   * - Stage 2: Cross-Feature / Gemini Listwise Re-ranker -> Final Top-K
   */
  async search(
    query: string,
    topK = 6,
    options: SearchOptions = {}
  ): Promise<{
    hits: RetrievedPolicyHit[];
    embedding_engine: string;
    retrieval_backend: string;
    reranker_engine: string;
    candidate_pool_size: number;
    total_searched: number;
    vector_dimension: number | null;
    dense_hits_count: number;
  }> {
    const mode: RetrievalPipelineMode = options.mode ?? "hybrid_rerank";
    const policies = this.db.getPolicies();
    const bm25Scores = computeBm25Scores(query, policies);

    let embeddingEngine = "bm25_sparse";
    let queryVector: number[] | null = options.precomputedQueryVector ?? null;

    if (mode !== "bm25" && queryVector === null) {
      try {
        if (!options.skipSync) {
          await this.syncEmbeddings();
        }
        queryVector = await this.embedQuery(query);
        if (queryVector) {
          embeddingEngine = EMBEDDING_MODEL;
        }
      } catch {
        embeddingEngine = "bm25_sparse_fallback";
      }
    } else if (queryVector) {
      embeddingEngine = EMBEDDING_MODEL;
    }

    const storedVectors = this.db.getAllPolicyVectors();
    const candidatePoolSize = Math.min(policies.length, Math.max(25, topK));
    let qdrantScores: Map<string, number> | null = null;
    let retrievalBackend = this.qdrantUrl ? "qdrant_cloud_hybrid" : "sqlite_dense_bm25_rrf";

    if (queryVector && this.qdrantUrl && mode !== "bm25") {
      qdrantScores = await this.searchQdrant(queryVector, candidatePoolSize);
      if (!qdrantScores) {
        retrievalBackend = "sqlite_dense_bm25_rrf";
      }
    } else if (!queryVector || mode === "bm25") {
      retrievalBackend = "sqlite_bm25_sparse";
    }

    // Stage 1A: Compute dense + bm25 scores for every document
    const rawEntries = policies.map((p) => {
      const bm25 = bm25Scores.get(p.policy_id) ?? 0;
      let dense = 0;
      let hasDense = false;

      if (queryVector && mode !== "bm25") {
        if (qdrantScores && qdrantScores.has(p.policy_id)) {
          dense = Math.max(0, qdrantScores.get(p.policy_id)!);
          hasDense = true;
        } else {
          const vec = storedVectors.get(p.policy_id);
          if (vec && vec.length === queryVector.length) {
            dense = Math.max(0, cosineSimilarity(queryVector, vec));
            hasDense = true;
          }
        }
      }

      return { policy: p, dense, bm25, hasDense };
    });

    // Build dense and BM25 rank maps for Reciprocal Rank Fusion
    const byDense = [...rawEntries].sort((a, b) => b.dense - a.dense);
    const byBm25 = [...rawEntries].sort((a, b) => b.bm25 - a.bm25);
    const denseRank = new Map<string, number>();
    const bm25Rank = new Map<string, number>();
    byDense.forEach((e, idx) => denseRank.set(e.policy.policy_id, idx + 1));
    byBm25.forEach((e, idx) => bm25Rank.set(e.policy.policy_id, idx + 1));

    const maxRrfTheoretical = 2 / (RRF_K + 1);

    // Stage 1B: Score according to mode & extract Top-25 candidate pool
    const stage1 = rawEntries.map((e) => {
      const rDense = denseRank.get(e.policy.policy_id) ?? policies.length;
      const rBm25 = bm25Rank.get(e.policy.policy_id) ?? policies.length;
      const rrfRaw =
        e.hasDense && mode !== "bm25"
          ? 1 / (RRF_K + rDense) + 1 / (RRF_K + rBm25)
          : 1 / (RRF_K + rBm25);
      const rrfNorm = Math.min(1, rrfRaw / (e.hasDense && mode !== "bm25" ? maxRrfTheoretical : 1 / (RRF_K + 1)));

      const primaryScore =
        mode === "bm25"
          ? e.bm25
          : mode === "dense"
          ? e.hasDense
            ? e.dense
            : e.bm25 * 0.5
          : rrfNorm;

      return {
        ...e,
        rrfRaw,
        rrfNorm,
        primaryScore,
      };
    });

    stage1.sort((a, b) => b.primaryScore - a.primaryScore);
    const candidatePool = stage1.slice(0, candidatePoolSize);

    // Stage 2: Optional Cross-Encoder / Listwise Re-ranker over Top-25 pool
    let rerankerEngine = "none (single-stage)";
    let llmScores: Map<string, number> | null = null;

    if (mode === "hybrid_rerank") {
      rerankerEngine = "cross_feature_reranker";
      if (options.useLlmReranker) {
        llmScores = await this.llmRerankScores(
          query,
          candidatePool.map((c) => c.policy)
        );
        if (llmScores) {
          rerankerEngine = `${RERANK_MODEL}_listwise + cross_feature`;
        }
      }
    }

    const reranked: RetrievedPolicyHit[] = candidatePool.map((c, idx) => {
      const preRank = idx + 1;
      const crossScore = computeCrossFeatureScore(query, c.policy, c.dense, c.bm25, c.rrfNorm);
      const llmScore = llmScores?.get(c.policy.policy_id);
      const finalRerankScore =
        mode === "hybrid_rerank"
          ? llmScore !== undefined
            ? Number(Math.min(0.999, llmScore * 0.6 + crossScore * 0.4).toFixed(3))
            : Number(crossScore.toFixed(3))
          : Number(c.primaryScore.toFixed(3));

      const retrievalMode: RetrievedPolicyHit["retrieval_mode"] =
        mode === "hybrid_rerank"
          ? qdrantScores
            ? "qdrant_hybrid_reranked"
            : c.hasDense
            ? "hybrid_rrf_reranked"
            : "lexical_hybrid"
          : c.hasDense
          ? "dense_vector"
          : "lexical_hybrid";

      return {
        policy_id: c.policy.policy_id,
        category: c.policy.category,
        title: c.policy.title,
        vendor_scope: c.policy.vendor_scope,
        rule_text: c.policy.rule_text,
        similarity_score: finalRerankScore,
        dense_score: Number(c.dense.toFixed(3)),
        bm25_score: Number(c.bm25.toFixed(3)),
        rrf_score: Number(c.rrfNorm.toFixed(3)),
        rerank_score: mode === "hybrid_rerank" ? finalRerankScore : undefined,
        pre_rerank_rank: preRank,
        chunk_type: c.policy.chunk_type ?? "clause",
        source_doc: c.policy.source_doc ?? null,
        retrieval_mode: retrievalMode,
      };
    });

    if (mode === "hybrid_rerank") {
      reranked.sort((a, b) => b.similarity_score - a.similarity_score);
    }

    const topHits = reranked.slice(0, topK);
    return {
      hits: topHits,
      embedding_engine: embeddingEngine,
      retrieval_backend: retrievalBackend,
      reranker_engine: rerankerEngine,
      candidate_pool_size: candidatePool.length,
      total_searched: policies.length,
      vector_dimension: queryVector ? queryVector.length : null,
      dense_hits_count: topHits.filter((h) => (h.dense_score ?? 0) > 0).length,
    };
  }
}
