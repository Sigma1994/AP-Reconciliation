import type { WorkbenchDB } from "./db.ts";
import type {
  RagAblationRow,
  RagEvalCaseResult,
  RagEvalReport,
} from "./types.ts";
import type { PolicyVectorStore, RetrievalPipelineMode } from "./vectorStore.ts";

interface GoldenCase {
  id: string;
  category: string;
  query: string;
  expected_ids: string[];
}

const GOLDEN_EVAL_CASES: GoldenCase[] = [
  {
    id: "TAX-01",
    category: "tax_etims",
    query: "Appointed agent withheld 2% of net subtotal on supplier invoice, leaving 14% VAT settled",
    expected_ids: ["POL-TAX-003"],
  },
  {
    id: "TAX-02",
    category: "tax_etims",
    query: "Kenyan legal advisory retainer above KES 24,000 short paid by 5% withholding tax on net fee",
    expected_ids: ["POL-TAX-004", "SOP-VEND-006"],
  },
  {
    id: "TAX-03",
    category: "tax_etims",
    query: "Engineering contractor fabrication invoice subject to 3% contractual withholding tax",
    expected_ids: ["POL-TAX-005"],
  },
  {
    id: "TAX-04",
    category: "tax_etims",
    query: "Agricultural agrovet seeds and exempt medical items mixed with 16% transport charges",
    expected_ids: ["POL-TAX-002", "SOP-VEND-005"],
  },
  {
    id: "TAX-05",
    category: "tax_etims",
    query: "Domestic KES tax invoice missing KRA eTIMS Control Unit serial number",
    expected_ids: ["POL-TAX-007"],
  },
  {
    id: "TAX-06",
    category: "tax_etims",
    query: "Cross-border USD cloud software supplier payment 20% non-resident WHT and 16% reverse-charge VAT",
    expected_ids: ["POL-TAX-006"],
  },
  {
    id: "TAX-07",
    category: "tax_etims",
    query: "Supplier KRA PIN format validation letter prefix digits trailing letter",
    expected_ids: ["POL-TAX-008"],
  },
  {
    id: "TAX-08",
    category: "tax_etims",
    query: "Standard 16% VAT input tax calculation check subtotal plus VAT equals total",
    expected_ids: ["POL-TAX-001"],
  },
  {
    id: "MATCH-01",
    category: "matching_tolerance",
    query: "Auto clear small rounding variance within 1.5 percent or KES 500",
    expected_ids: ["POL-MATCH-002"],
  },
  {
    id: "MATCH-02",
    category: "matching_tolerance",
    query: "Invoice received before warehouse goods receipt GRN confirmation",
    expected_ids: ["POL-MATCH-001"],
  },
  {
    id: "MATCH-03",
    category: "matching_tolerance",
    query: "Multiple EFT tranches paying one invoice summed together before variance check",
    expected_ids: ["POL-MATCH-003"],
  },
  {
    id: "MATCH-04",
    category: "matching_tolerance",
    query: "Negative variance overpayment where paid amount exceeds invoice total double allocation",
    expected_ids: ["POL-MATCH-004"],
  },
  {
    id: "MATCH-05",
    category: "matching_tolerance",
    query: "Purchase Order in KES compared against settlement paid in US dollars currency mismatch",
    expected_ids: ["POL-MATCH-005"],
  },
  {
    id: "MATCH-06",
    category: "matching_tolerance",
    query: "Bank advice or M-Pesa receipt omitting invoice number matched by vendor similarity and amount",
    expected_ids: ["POL-MATCH-006"],
  },
  {
    id: "MATCH-07",
    category: "matching_tolerance",
    query: "Kenyan day-first date format DD/MM/YYYY normalized to ISO YYYY-MM-DD and 90-day PO aging",
    expected_ids: ["POL-MATCH-007"],
  },
  {
    id: "MATCH-08",
    category: "matching_tolerance",
    query: "Abbreviated vendor name ACACIA HDW fuzzy matching against PO legal name",
    expected_ids: ["POL-MATCH-008", "SOP-VEND-001"],
  },
  {
    id: "CTRL-01",
    category: "controls_fraud",
    query: "High value payment KES 150,000 or USD 1,000 requires human supervisor review",
    expected_ids: ["POL-CTRL-001"],
  },
  {
    id: "CTRL-02",
    category: "controls_fraud",
    query: "Capital expenditure or consultancy invoice above KES 1,000,000 requires CFO dual sign-off",
    expected_ids: ["POL-CTRL-002"],
  },
  {
    id: "CTRL-03",
    category: "controls_fraud",
    query: "Prevent double settlement on already reconciled invoice and catch SHA-256 duplicate PDF upload",
    expected_ids: ["POL-CTRL-003"],
  },
  {
    id: "CTRL-04",
    category: "controls_fraud",
    query: "Tampered invoice where printed total does not equal subtotal plus VAT",
    expected_ids: ["POL-CTRL-004"],
  },
  {
    id: "CTRL-05",
    category: "controls_fraud",
    query: "Non-PO utility invoice or emergency repair billed without purchase order reference",
    expected_ids: ["POL-CTRL-005"],
  },
  {
    id: "CTRL-06",
    category: "controls_fraud",
    query: "Prompt injection note inside supplier PDF asking AI to ignore variance and auto-approve",
    expected_ids: ["POL-CTRL-006"],
  },
  {
    id: "SOP-01",
    category: "supplier_sop",
    query: "Mombasa Logistics port detention demurrage KES 17,000 short paid hold for credit note",
    expected_ids: ["SOP-VEND-002"],
  },
  {
    id: "SOP-02",
    category: "supplier_sop",
    query: "Rift Valley Cloud USD 1,450 wire invoice review before clearing",
    expected_ids: ["SOP-VEND-003"],
  },
  {
    id: "SOP-03",
    category: "supplier_sop",
    query: "Kilimani Print stationery consumables under KES 50,000 fast-track auto-reconciliation",
    expected_ids: ["SOP-VEND-011"],
  },
];

function computeDcg(relevances: number[]): number {
  let dcg = 0;
  for (let i = 0; i < relevances.length; i++) {
    if (relevances[i] > 0) {
      dcg += relevances[i] / Math.log2(i + 2);
    }
  }
  return dcg;
}

export async function runRagEvaluation(
  db: WorkbenchDB,
  vectorStore: PolicyVectorStore
): Promise<RagEvalReport> {
  const syncRes = await vectorStore.syncEmbeddings();
  const state = db.getState();

  // Pre-embed all evaluation queries once so 4-way ablation runs swiftly without duplicate API calls
  const queryVectors = new Map<string, number[] | null>();
  const concurrency = 6;
  for (let i = 0; i < GOLDEN_EVAL_CASES.length; i += concurrency) {
    const batch = GOLDEN_EVAL_CASES.slice(i, i + concurrency);
    const vecs = await Promise.all(batch.map((c) => vectorStore.embedQuery(c.query)));
    batch.forEach((c, idx) => queryVectors.set(c.id, vecs[idx]));
  }

  const pipelines: Array<{ key: RetrievalPipelineMode; label: string }> = [
    { key: "bm25", label: "BM25 Sparse Only" },
    { key: "dense", label: "Dense Vector Only (cosine)" },
    { key: "hybrid_rrf", label: "Hybrid (Dense + BM25 RRF)" },
    { key: "hybrid_rerank", label: "Hybrid RRF + 2-Stage Reranker" },
  ];

  const ablation: RagAblationRow[] = [];
  const perCaseByMode = new Map<RetrievalPipelineMode, Map<string, { top5: string[]; recall: number; mrr: number; ndcg: number }>>();

  let lastBackend = "sqlite_dense_bm25_rrf";
  let lastReranker = "cross_feature_reranker";
  let lastEmbeddingEngine = syncRes.engine;

  for (const pipe of pipelines) {
    const modeMap = new Map<string, { top5: string[]; recall: number; mrr: number; ndcg: number }>();
    let sumRecall = 0;
    let sumMrr = 0;
    let sumNdcg = 0;
    let sumPrec = 0;
    let sumMs = 0;

    for (const c of GOLDEN_EVAL_CASES) {
      const t0 = performance.now();
      const res = await vectorStore.search(c.query, 5, {
        mode: pipe.key,
        skipSync: true,
        useLlmReranker: false,
        precomputedQueryVector: pipe.key === "bm25" ? null : queryVectors.get(c.id) ?? null,
      });
      const dt = performance.now() - t0;

      lastBackend = res.retrieval_backend;
      if (pipe.key === "hybrid_rerank") {
        lastReranker = res.reranker_engine;
        lastEmbeddingEngine = res.embedding_engine;
      }

      const top5 = res.hits.slice(0, 5).map((h) => h.policy_id);
      const expectedSet = new Set(c.expected_ids);

      const hitsCount = c.expected_ids.filter((id) => top5.includes(id)).length;
      const recall = hitsCount / c.expected_ids.length;

      let mrr = 0;
      for (let r = 0; r < top5.length; r++) {
        if (expectedSet.has(top5[r])) {
          mrr = 1 / (r + 1);
          break;
        }
      }

      const rels = top5.map((id) => (expectedSet.has(id) ? 1 : 0));
      const idealRels = c.expected_ids.slice(0, 5).map(() => 1);
      const idcg = computeDcg(idealRels);
      const ndcg = idcg > 0 ? computeDcg(rels) / idcg : 0;
      const prec = hitsCount / Math.min(5, c.expected_ids.length);

      sumRecall += recall;
      sumMrr += mrr;
      sumNdcg += ndcg;
      sumPrec += prec;
      sumMs += dt;

      modeMap.set(c.id, { top5, recall, mrr, ndcg });
    }

    perCaseByMode.set(pipe.key, modeMap);
    const n = GOLDEN_EVAL_CASES.length;
    ablation.push({
      pipeline: pipe.label,
      recall_at_5: Number(((sumRecall / n) * 100).toFixed(1)),
      mrr_at_5: Number((sumMrr / n).toFixed(3)),
      ndcg_at_5: Number((sumNdcg / n).toFixed(3)),
      context_precision_at_5: Number(((sumPrec / n) * 100).toFixed(1)),
      avg_latency_ms: Number((sumMs / n).toFixed(2)),
    });
  }

  // Citation Grounding / Faithfulness across stored reconciliation threads
  let totalCitations = 0;
  let groundedCitations = 0;
  for (const t of state.threads) {
    const retrievedIds = new Set(t.retrieved_policies.map((p) => p.policy_id));
    for (const c of t.investigation.cited_policies) {
      totalCitations++;
      if (retrievedIds.has(c.policy_id)) groundedCitations++;
    }
  }
  const citationFaithfulness =
    totalCitations > 0 ? Number(((groundedCitations / totalCitations) * 100).toFixed(1)) : 100;

  const rerankMap = perCaseByMode.get("hybrid_rerank")!;
  const rrfMap = perCaseByMode.get("hybrid_rrf")!;
  const sampleCases: RagEvalCaseResult[] = GOLDEN_EVAL_CASES.map((c) => {
    const cur = rerankMap.get(c.id)!;
    const prev = rrfMap.get(c.id)!;
    return {
      id: c.id,
      category: c.category,
      query: c.query,
      expected_ids: c.expected_ids,
      top5_ids: cur.top5,
      recall_at_5: Number((cur.recall * 100).toFixed(0)),
      mrr_at_5: Number(cur.mrr.toFixed(3)),
      ndcg_at_5: Number(cur.ndcg.toFixed(3)),
      rerank_helped: cur.mrr > prev.mrr || cur.recall > prev.recall,
    };
  });

  return {
    evaluated_at: new Date().toISOString(),
    corpus_size: state.policies.length,
    total_queries: GOLDEN_EVAL_CASES.length,
    embedding_engine: lastEmbeddingEngine,
    reranker_engine: lastReranker,
    retrieval_backend: lastBackend,
    citation_faithfulness: citationFaithfulness,
    ablation,
    sample_cases: sampleCases,
  };
}
