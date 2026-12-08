import { useEffect, useState, type ChangeEvent } from "react";
import {
  BarChart3,
  CheckCircle2,
  Database,
  FileSpreadsheet,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Upload,
} from "lucide-react";
import type {
  PolicyCategory,
  PolicyDocument,
  RagEvalReport,
  RetrievedPolicyHit,
  WorkbenchState,
} from "../types";

interface PolicyKnowledgeBaseProps {
  policies: PolicyDocument[];
  denseVectorCount: number;
  chunkedDocCount: number;
  qdrantConfigured: boolean;
  qdrantCollection: string | null;
  highlightPolicyId: string | null;
  onSavePolicy: (payload: {
    policy_id: string;
    category: PolicyCategory;
    title: string;
    vendor_scope: string | null;
    rule_text: string;
  }) => Promise<boolean>;
  onReindexVectors: () => Promise<void>;
  onStateUpdated: (next: WorkbenchState) => void;
}

const CATEGORY_LABELS: Record<PolicyCategory, string> = {
  tax_etims: "Tax & eTIMS",
  matching_tolerance: "Matching & Tolerance",
  controls_fraud: "Controls & Fraud",
  supplier_sop: "Supplier SOPs",
};

type SearchMode = "hybrid_rerank" | "hybrid_rrf" | "dense" | "bm25";

const SAMPLE_REGULATORY_DOC = `# Kenyan B2B Tax & Corporate Insurance Schedule 2026

## 1. Statutory Withholding Rate Schedule
| Supply / Service Category | Resident Rate | Non-Resident Rate | Minimum Monthly Threshold | KRA Return Form |
|---|---|---|---|---|
| Appointed Agent Withholding VAT (WHVAT) | 2% on net taxable value | N/A | All taxable supplies | iTax WHVAT-01 |
| Management, Legal & Professional Fees | 5% on gross fee excl. VAT | 20% on gross fee | KES 24,000 aggregate | iTax WHT-03 |
| Building, Civil & Engineering Contractors | 3% on contract value | 20% on contract value | KES 24,000 per contract | iTax WHT-03 |
| Imported Cloud & Digital Services | Reverse VAT 16% self-assess | 20% WHT if applicable | No minimum threshold | iTax VAT-03 |
| Commercial Fleet & Marine Transit Insurance | Exempt from 16% VAT | Exempt from 16% VAT | Per policy endorsement | IRA Schedule B |

## 2. Corporate Insurance & Transit Claims Settlement Rules
For marine cargo, goods-in-transit, and supplier indemnity policies under Kenyan Insurance Regulatory Authority (IRA) guidelines, AP invoices citing insured demurrage or transit loss must include the insurer claim reference, loss adjuster report, and policy excess schedule before release. Excess deductibles borne by the supplier cannot be re-billed to the buyer without an approved variation order.`;

export function PolicyKnowledgeBase({
  policies,
  denseVectorCount,
  chunkedDocCount,
  qdrantConfigured,
  qdrantCollection,
  highlightPolicyId,
  onSavePolicy,
  onReindexVectors,
  onStateUpdated,
}: PolicyKnowledgeBaseProps) {
  const [categoryFilter, setCategoryFilter] = useState<PolicyCategory | "all">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMode, setSearchMode] = useState<SearchMode>("hybrid_rerank");
  const [searchResults, setSearchResults] = useState<RetrievedPolicyHit[] | null>(null);
  const [searchMeta, setSearchMeta] = useState<{
    embedding_engine: string;
    retrieval_backend: string;
    reranker_engine: string;
    candidate_pool_size: number;
  } | null>(null);
  const [searching, setSearching] = useState(false);
  const [reindexing, setReindexing] = useState(false);

  // Table-Aware Document / PDF Chunker state
  const [showIngest, setShowIngest] = useState(false);
  const [ingestDocName, setIngestDocName] = useState("KE_Tax_Insurance_Schedule_2026.md");
  const [ingestCategory, setIngestCategory] = useState<PolicyCategory>("tax_etims");
  const [ingestVendorScope, setIngestVendorScope] = useState("");
  const [ingestText, setIngestText] = useState(SAMPLE_REGULATORY_DOC);
  const [ingestPdfBase64, setIngestPdfBase64] = useState<string | null>(null);
  const [ingestPreview, setIngestPreview] = useState<{
    extracted_via: string;
    chunk_count: number;
    table_chunks: number;
    chunks: Array<{
      policy_id: string;
      title: string;
      chunk_type: string;
      parent_section: string;
      rule_text: string;
    }>;
  } | null>(null);
  const [ingesting, setIngesting] = useState(false);
  const [ingestNotice, setIngestNotice] = useState<string | null>(null);

  // RAG Ablation Evaluation state
  const [evalReport, setEvalReport] = useState<RagEvalReport | null>(null);
  const [evaluating, setEvaluating] = useState(false);
  const [showEvalCases, setShowEvalCases] = useState(false);

  const [editing, setEditing] = useState<{
    policy_id: string;
    category: PolicyCategory;
    title: string;
    vendor_scope: string;
    rule_text: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (highlightPolicyId) {
      setCategoryFilter("all");
      setSearchResults(null);
    }
  }, [highlightPolicyId]);

  async function handleVectorSearch() {
    if (!searchQuery.trim()) {
      setSearchResults(null);
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const res = await fetch("/api/policies/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: searchQuery,
          topK: 8,
          mode: searchMode,
          useLlmReranker: false,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Vector search failed.");
      setSearchResults(data.hits);
      setSearchMeta({
        embedding_engine: data.embedding_engine,
        retrieval_backend: data.retrieval_backend,
        reranker_engine: data.reranker_engine,
        candidate_pool_size: data.candidate_pool_size,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Vector search failed.");
    } finally {
      setSearching(false);
    }
  }

  function handleDocFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setIngestDocName(file.name);
    setIngestPreview(null);
    setIngestNotice(null);

    const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      if (isPdf) {
        const b64 = res.includes(",") ? res.split(",")[1] : res;
        setIngestPdfBase64(b64);
        setIngestText("");
      } else {
        setIngestPdfBase64(null);
        setIngestText(res);
      }
    };
    if (isPdf) {
      reader.readAsDataURL(file);
    } else {
      reader.readAsText(file);
    }
  }

  async function handleChunkDoc(commit: boolean) {
    setIngesting(true);
    setError(null);
    setIngestNotice(null);
    try {
      const res = await fetch("/api/policies/ingest-doc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          docName: ingestDocName,
          rawText: ingestPdfBase64 ? undefined : ingestText,
          base64Pdf: ingestPdfBase64 || undefined,
          category: ingestCategory,
          vendorScope: ingestVendorScope.trim() || null,
          commit,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Document chunking failed.");

      if (!commit) {
        setIngestPreview(data);
        if (data.extracted_markdown) {
          setIngestText(data.extracted_markdown);
          setIngestPdfBase64(null);
        }
      } else {
        setIngestPreview(null);
        onStateUpdated(data.state);
        setIngestNotice(
          `Chunked & indexed ${data.saved_count} records (${data.table_chunks} table chunk(s)) from ${ingestDocName} via ${data.sync?.engine || "vector store"}.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to chunk document.");
    } finally {
      setIngesting(false);
    }
  }

  async function handleRunRagEval() {
    setEvaluating(true);
    setError(null);
    try {
      const res = await fetch("/api/policies/eval", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "RAG evaluation failed.");
      setEvalReport(data as RagEvalReport);
    } catch (err) {
      setError(err instanceof Error ? err.message : "RAG evaluation failed.");
    } finally {
      setEvaluating(false);
    }
  }

  async function handleSave() {
    if (!editing) return;
    setSaving(true);
    setError(null);
    const ok = await onSavePolicy({
      policy_id: editing.policy_id,
      category: editing.category,
      title: editing.title,
      vendor_scope: editing.vendor_scope.trim() || null,
      rule_text: editing.rule_text,
    });
    setSaving(false);
    if (ok) {
      setEditing(null);
    }
  }

  async function handleReindex() {
    setReindexing(true);
    await onReindexVectors();
    setReindexing(false);
  }

  const visiblePolicies = policies.filter(
    (p) => categoryFilter === "all" || p.category === categoryFilter
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="max-w-2xl space-y-1">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-100">
            Firm AP Policies &amp; Production Hybrid RAG Store
          </h1>
          <p className="text-sm text-slate-400">
            {policies.length} records ({chunkedDocCount} table/document chunks) indexed with{" "}
            <code className="text-slate-300">gemini-embedding-2</code> + Okapi BM25 sparse fusion (RRF) and 2-stage re-ranking.
            {" "}Backend:{" "}
            <span className="font-mono text-slate-200">
              {qdrantConfigured ? `Qdrant (${qdrantCollection})` : "SQLite Vector + BM25 RRF"}
            </span>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start">
          <button
            type="button"
            disabled={evaluating}
            onClick={handleRunRagEval}
            className="inline-flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-3 py-2 text-xs font-medium text-emerald-200 hover:bg-emerald-950/60 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
          >
            {evaluating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <BarChart3 className="h-3.5 w-3.5" />}
            Run RAG Benchmark
          </button>
          <button
            type="button"
            onClick={() => setShowIngest((v) => !v)}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-[#111A2E] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            Chunk PDF / Table
          </button>
          <button
            type="button"
            disabled={reindexing}
            onClick={handleReindex}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-[#111A2E] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
          >
            {reindexing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Sync ({denseVectorCount}/{policies.length})
          </button>
          <button
            type="button"
            onClick={() =>
              setEditing({
                policy_id: `POL-CUSTOM-${policies.length + 1}`,
                category: "supplier_sop",
                title: "",
                vendor_scope: "",
                rule_text: "",
              })
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-xs font-medium text-white hover:bg-blue-500 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Policy
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-4 py-3 text-sm text-rose-200">
          {error}
        </div>
      )}

      {ingestNotice && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-950/40 px-4 py-2.5 text-xs text-emerald-200">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{ingestNotice}</span>
        </div>
      )}

      {/* RAG Ablation Benchmark Panel */}
      {evalReport && (
        <div className="rounded-xl border border-emerald-500/30 bg-[#111A2E] p-5 space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between border-b border-slate-800 pb-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-100">
                Retrieval Ablation &amp; Citation Grounding Evaluation ({evalReport.total_queries} Queries × {evalReport.corpus_size} Docs)
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Backend: <span className="font-mono text-slate-200">{evalReport.retrieval_backend}</span> · Embeddings:{" "}
                <span className="font-mono text-slate-200">{evalReport.embedding_engine}</span> · Reranker:{" "}
                <span className="font-mono text-slate-200">{evalReport.reranker_engine}</span>
              </p>
            </div>
            <div className="flex items-center gap-3">
              <div className="rounded-lg border border-emerald-500/30 bg-[#0B1120] px-3 py-1.5 text-xs">
                <span className="text-slate-400">Citation Faithfulness: </span>
                <span className="font-mono font-semibold text-emerald-400 tabular-nums">
                  {evalReport.citation_faithfulness}%
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowEvalCases((v) => !v)}
                className="text-xs text-blue-400 hover:text-blue-300 underline cursor-pointer"
              >
                {showEvalCases ? "Hide Query Log" : "Inspect Query Results"}
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs tabular-nums">
              <thead className="border-b border-slate-800 bg-[#0B1120] text-slate-400">
                <tr>
                  <th className="py-2.5 px-4">Retrieval Pipeline</th>
                  <th className="py-2.5 px-4 text-right">Recall@5</th>
                  <th className="py-2.5 px-4 text-right">MRR@5</th>
                  <th className="py-2.5 px-4 text-right">nDCG@5</th>
                  <th className="py-2.5 px-4 text-right">Context Precision@5</th>
                  <th className="py-2.5 px-4 text-right">Avg Search ms</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80 text-slate-200">
                {evalReport.ablation.map((row, idx) => {
                  const isBest = idx === evalReport.ablation.length - 1;
                  return (
                    <tr key={row.pipeline} className={isBest ? "bg-emerald-950/20 font-medium" : ""}>
                      <td className="py-2.5 px-4 font-medium text-slate-100">{row.pipeline}</td>
                      <td className={`py-2.5 px-4 text-right font-mono ${isBest ? "text-emerald-400 font-semibold" : ""}`}>
                        {row.recall_at_5.toFixed(1)}%
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono">{row.mrr_at_5.toFixed(3)}</td>
                      <td className="py-2.5 px-4 text-right font-mono">{row.ndcg_at_5.toFixed(3)}</td>
                      <td className="py-2.5 px-4 text-right font-mono">{row.context_precision_at_5.toFixed(1)}%</td>
                      <td className="py-2.5 px-4 text-right font-mono text-slate-400">{row.avg_latency_ms.toFixed(2)} ms</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {showEvalCases && (
            <div className="max-h-72 overflow-y-auto rounded-lg border border-slate-800 bg-[#0B1120] divide-y divide-slate-800/70">
              {evalReport.sample_cases.map((c) => (
                <div key={c.id} className="px-4 py-2.5 text-xs flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-semibold text-blue-400">{c.id}</span>
                      <span className="text-slate-300">{c.query}</span>
                    </div>
                    <div className="font-mono text-[11px] text-slate-500">
                      Expected: {c.expected_ids.join(", ")} · Top-5: {c.top5_ids.join(", ")}
                    </div>
                  </div>
                  <div className="font-mono text-[11px] shrink-0 tabular-nums">
                    <span className={c.recall_at_5 >= 100 ? "text-emerald-400" : "text-amber-300"}>
                      R@5={c.recall_at_5}%
                    </span>
                    <span className="text-slate-500"> · </span>
                    <span className="text-slate-300">MRR={c.mrr_at_5.toFixed(2)}</span>
                    {c.rerank_helped && (
                      <span className="ml-2 text-blue-300">(rerank boosted)</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Table-Aware PDF / Markdown Chunker Panel */}
      {showIngest && (
        <div className="rounded-xl border border-blue-500/35 bg-[#111A2E] p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-100">
                Table-Aware PDF &amp; Policy Document Chunker
              </h2>
              <p className="text-xs text-slate-400">
                Upload a multi-page regulatory/insurance PDF or paste Markdown tables. Table headers are automatically preserved across every split chunk and tracked by parent section.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowIngest(false)}
              className="text-xs text-slate-400 hover:text-white cursor-pointer"
            >
              Close
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Source Document Name</label>
              <input
                type="text"
                value={ingestDocName}
                onChange={(e) => setIngestDocName(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 font-mono text-xs text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Category</label>
              <select
                value={ingestCategory}
                onChange={(e) => setIngestCategory(e.target.value as PolicyCategory)}
                className="w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-xs text-slate-100"
              >
                {Object.entries(CATEGORY_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Upload PDF / Markdown / TXT</label>
              <label className="flex items-center justify-center gap-2 rounded-lg border border-dashed border-slate-600 bg-[#0B1120] px-3 py-2 text-xs text-slate-200 hover:border-blue-500 cursor-pointer">
                <Upload className="h-3.5 w-3.5" />
                <span>{ingestPdfBase64 ? "PDF ready for Gemini parse" : "Choose PDF / MD / TXT"}</span>
                <input
                  type="file"
                  accept=".pdf,.md,.txt,.csv,application/pdf,text/plain,text/markdown"
                  onChange={handleDocFileSelect}
                  className="hidden"
                />
              </label>
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs text-slate-400">
                Policy / Regulatory Text &amp; Markdown Tables (or leave blank when uploading a PDF)
              </label>
              <input
                type="text"
                value={ingestVendorScope}
                onChange={(e) => setIngestVendorScope(e.target.value)}
                placeholder="Optional vendor scope..."
                className="rounded border border-slate-700 bg-[#0B1120] px-2 py-1 text-[11px] text-slate-200"
              />
            </div>
            <textarea
              rows={6}
              value={ingestText}
              onChange={(e) => {
                setIngestPdfBase64(null);
                setIngestText(e.target.value);
              }}
              placeholder="Paste multi-section policy text or GitHub-flavored Markdown tables..."
              className="w-full rounded-lg border border-slate-700 bg-[#0B1120] p-3 font-mono text-xs text-slate-200"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              disabled={ingesting}
              onClick={() => handleChunkDoc(false)}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-[#0B1120] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
            >
              {ingesting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Preview Table-Aware Chunks
            </button>
            <button
              type="button"
              disabled={ingesting}
              onClick={() => handleChunkDoc(true)}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
            >
              {ingesting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Chunk, Embed &amp; Commit to Vector Store
            </button>
          </div>

          {ingestPreview && (
            <div className="border-t border-slate-800 pt-3 space-y-2">
              <div className="text-xs text-slate-400">
                Preview: <strong className="text-slate-200">{ingestPreview.chunk_count}</strong> chunk(s) (
                <strong className="text-blue-300">{ingestPreview.table_chunks} table chunk(s)</strong>) via{" "}
                <span className="font-mono text-slate-300">{ingestPreview.extracted_via}</span>
              </div>
              <div className="grid grid-cols-1 gap-2 md:grid-cols-2 max-h-60 overflow-y-auto">
                {ingestPreview.chunks.map((c) => (
                  <div key={c.policy_id} className="rounded-lg border border-slate-800 bg-[#0B1120] p-3 space-y-1 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-semibold text-blue-400">{c.policy_id}</span>
                      <span className="font-mono text-[11px] text-emerald-300">{c.chunk_type}</span>
                    </div>
                    <div className="font-medium text-slate-100">{c.title}</div>
                    <pre className="whitespace-pre-wrap font-mono text-[11px] text-slate-400">{c.rule_text}</pre>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Semantic Hybrid RRF + Reranker Search Tester */}
      <div className="rounded-xl border border-slate-800 bg-[#111A2E] p-5 space-y-4">
        <div className="flex flex-col gap-3 lg:flex-row">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3.5 top-3 h-4 w-4 text-slate-500" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleVectorSearch();
              }}
              placeholder="Test hybrid RAG + re-ranking (e.g. 'hardware vendor paid short by 2% VAT' or 'demurrage credit note')..."
              className="w-full rounded-lg border border-slate-700/80 bg-[#0B1120] pl-10 pr-4 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
          </div>
          <select
            aria-label="Retrieval mode"
            value={searchMode}
            onChange={(e) => setSearchMode(e.target.value as SearchMode)}
            className="rounded-lg border border-slate-700/80 bg-[#0B1120] px-3 py-2.5 text-xs font-medium text-slate-200 focus:border-blue-500 focus:outline-none"
          >
            <option value="hybrid_rerank">Hybrid RRF + 2-Stage Rerank</option>
            <option value="hybrid_rrf">Hybrid (Dense + BM25 RRF)</option>
            <option value="dense">Dense Vector Only</option>
            <option value="bm25">BM25 Sparse Only</option>
          </select>
          <button
            type="button"
            disabled={searching}
            onClick={handleVectorSearch}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
          >
            {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Database className="h-4 w-4" />}
            Search Vector DB
          </button>
          {searchResults && (
            <button
              type="button"
              onClick={() => {
                setSearchResults(null);
                setSearchQuery("");
              }}
              className="rounded-lg border border-slate-700 px-3.5 py-2.5 text-xs font-medium text-slate-300 hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
            >
              Clear
            </button>
          )}
        </div>

        {searchResults && searchMeta && (
          <div className="space-y-3 border-t border-slate-800 pt-4">
            <div className="text-xs text-slate-400">
              Top {searchResults.length} matches from Top-{searchMeta.candidate_pool_size} candidate pool · Backend:{" "}
              <span className="font-mono text-slate-200">{searchMeta.retrieval_backend}</span> · Embedding:{" "}
              <span className="font-mono text-slate-200">{searchMeta.embedding_engine}</span> · Reranker:{" "}
              <span className="font-mono text-slate-200">{searchMeta.reranker_engine}</span>
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {searchResults.map((hit, idx) => (
                <div
                  key={hit.policy_id}
                  className="rounded-lg border border-blue-500/30 bg-[#0B1120] p-4 space-y-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-slate-400">#{idx + 1}</span>
                      <span className="font-mono font-semibold text-blue-400">{hit.policy_id}</span>
                      {hit.chunk_type === "table" && (
                        <span className="font-mono text-[10px] text-amber-300">[table]</span>
                      )}
                    </div>
                    <span className="font-mono tabular-nums text-[11px] text-emerald-400">
                      score {hit.similarity_score.toFixed(3)}
                      {hit.pre_rerank_rank ? ` (RRF #${hit.pre_rerank_rank})` : ""}
                    </span>
                  </div>
                  <div className="text-sm font-semibold text-slate-100">{hit.title}</div>
                  <p className="text-xs leading-relaxed text-slate-300">{hit.rule_text}</p>
                  <div className="font-mono text-[10px] text-slate-500 tabular-nums pt-1">
                    dense={hit.dense_score?.toFixed(3) ?? "0.000"} · bm25={hit.bm25_score?.toFixed(3) ?? "0.000"} · rrf=
                    {hit.rrf_score?.toFixed(3) ?? "0.000"}
                    {typeof hit.rerank_score === "number" ? ` · rerank=${hit.rerank_score.toFixed(3)}` : ""}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Add / Edit Policy Form */}
      {editing && (
        <div className="rounded-xl border border-blue-500/40 bg-[#111A2E] p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-base font-semibold text-slate-100">
              Save Policy Clause &amp; Re-Embed Vector
            </h2>
            <button
              type="button"
              onClick={() => setEditing(null)}
              className="text-xs text-slate-400 hover:text-white cursor-pointer"
            >
              Cancel
            </button>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Policy ID</label>
              <input
                type="text"
                value={editing.policy_id}
                onChange={(e) => setEditing({ ...editing, policy_id: e.target.value })}
                className="w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 font-mono text-xs text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Category</label>
              <select
                value={editing.category}
                onChange={(e) => setEditing({ ...editing, category: e.target.value as PolicyCategory })}
                className="w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-xs text-slate-100"
              >
                {Object.entries(CATEGORY_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Vendor Scope (optional)</label>
              <input
                type="text"
                value={editing.vendor_scope}
                onChange={(e) => setEditing({ ...editing, vendor_scope: e.target.value })}
                placeholder="e.g. Acacia Hardware Ltd"
                className="w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-xs text-slate-100"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">Title</label>
            <input
              type="text"
              value={editing.title}
              onChange={(e) => setEditing({ ...editing, title: e.target.value })}
              className="w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-sm text-slate-100"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">Policy / SOP Rule Text</label>
            <textarea
              rows={3}
              value={editing.rule_text}
              onChange={(e) => setEditing({ ...editing, rule_text: e.target.value })}
              className="w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-sm text-slate-100"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              disabled={saving || !editing.policy_id.trim() || !editing.title.trim() || !editing.rule_text.trim()}
              onClick={handleSave}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Save to SQLite &amp; Embed Vector
            </button>
          </div>
        </div>
      )}

      {/* Category Tabs */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setCategoryFilter("all")}
          className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
            categoryFilter === "all"
              ? "bg-blue-600 text-white"
              : "bg-[#111A2E] text-slate-300 border border-slate-800 hover:text-white"
          }`}
        >
          All ({policies.length})
        </button>
        {(Object.keys(CATEGORY_LABELS) as PolicyCategory[]).map((cat) => (
          <button
            key={cat}
            type="button"
            onClick={() => setCategoryFilter(cat)}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
              categoryFilter === cat
                ? "bg-blue-600 text-white"
                : "bg-[#111A2E] text-slate-300 border border-slate-800 hover:text-white"
            }`}
          >
            {CATEGORY_LABELS[cat]} ({policies.filter((p) => p.category === cat).length})
          </button>
        ))}
      </div>

      {/* Policy Grid */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {visiblePolicies.map((p) => {
          const isHighlighted = highlightPolicyId === p.policy_id;
          return (
            <div
              key={p.policy_id}
              className={`rounded-xl border p-5 space-y-2.5 transition-colors ${
                isHighlighted
                  ? "border-blue-500 bg-[#15213A]"
                  : "border-slate-800 bg-[#111A2E]"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-mono font-semibold text-blue-400">{p.policy_id}</span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span className="text-slate-400">{CATEGORY_LABELS[p.category]}</span>
                  {p.chunk_type && p.chunk_type !== "clause" && (
                    <>
                      <span aria-hidden="true" className="text-slate-600">·</span>
                      <span className="font-mono text-amber-300">{p.chunk_type}</span>
                    </>
                  )}
                  {p.vendor_scope && (
                    <>
                      <span aria-hidden="true" className="text-slate-600">·</span>
                      <span className="text-slate-300">{p.vendor_scope}</span>
                    </>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setEditing({
                      policy_id: p.policy_id,
                      category: p.category,
                      title: p.title,
                      vendor_scope: p.vendor_scope || "",
                      rule_text: p.rule_text,
                    })
                  }
                  className="text-xs text-slate-400 hover:text-white underline shrink-0 cursor-pointer"
                >
                  Edit
                </button>
              </div>
              <h3 className="font-display text-sm font-semibold text-slate-100">{p.title}</h3>
              <p className="text-xs leading-relaxed text-slate-300 whitespace-pre-line">{p.rule_text}</p>
              <div className="flex items-center justify-between pt-1 text-xs text-slate-500">
                <span>
                  Effective {p.effective_date}
                  {p.source_doc ? ` · ${p.source_doc}` : ""}
                </span>
                <span className="font-mono">
                  {p.has_dense_vector ? "Dense + BM25 indexed" : "BM25 ready"}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
