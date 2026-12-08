"""Evaluation suite:
1. RAG Retrieval Ablation (BM25 Sparse vs Dense Vector vs Hybrid RRF vs Hybrid RRF + 2-Stage Reranker)
   reporting Recall@5, MRR@5, nDCG@5, and Context Precision@5 over 25 Kenyan AP & table-chunk scenarios
   (plus optional --scale N distractor stress test, e.g. --scale 25000).
2. Supplier document / remittance parsing (Clean Baseline vs Messy OCR/Unstructured Split).
3. Deterministic policy routing accuracy on the seeded SQLite ledger.

Usage:
    python -m scripts.evaluate --rag-only             # zero-dependency RAG ablation (stdlib + SQLite)
    python -m scripts.evaluate --rag-only --scale 5000
    python -m scripts.evaluate --no-ollama            # full deterministic suite (requires langgraph)
    python -m scripts.evaluate                        # includes live Ollama parser comparison
"""
import argparse
import json
import math
import os
from pathlib import Path
import re
import statistics
import tempfile
import time

from src.chunker import chunk_policy_document
from src.db import init_db, upsert_policy_batch
from src.vector_store import PolicyVectorStore

# 25 Golden Policy & Tabular RAG Queries (grounded directly to policies_seed.py)
RAG_EVAL_CASES: list[tuple[str, set[str]]] = [
    ("Appointed agent withheld 2% of net subtotal on supplier invoice, leaving 14% VAT settled", {"POL-TAX-003"}),
    ("Kenyan legal advisory retainer above KES 24,000 short paid by 5% withholding tax on net fee", {"POL-TAX-004", "SOP-VEND-006"}),
    ("Engineering contractor fabrication invoice subject to 3% contractual withholding tax", {"POL-TAX-005"}),
    ("Agricultural agrovet seeds and exempt medical items mixed with 16% transport charges", {"POL-TAX-002", "SOP-VEND-005"}),
    ("Domestic KES tax invoice missing KRA eTIMS Control Unit serial number", {"POL-TAX-007"}),
    ("Cross-border USD cloud software supplier payment 20% non-resident WHT and 16% reverse-charge VAT", {"POL-TAX-006"}),
    ("Supplier KRA PIN format validation letter prefix digits trailing letter", {"POL-TAX-008"}),
    ("Standard 16% VAT input tax calculation check subtotal plus VAT equals total", {"POL-TAX-001"}),
    ("Auto clear small rounding variance within 1.5 percent or KES 500", {"POL-MATCH-002"}),
    ("Invoice received before warehouse goods receipt GRN confirmation", {"POL-MATCH-001"}),
    ("Multiple EFT tranches paying one invoice summed together before variance check", {"POL-MATCH-003"}),
    ("Negative variance overpayment where paid amount exceeds invoice total double allocation", {"POL-MATCH-004"}),
    ("Purchase Order in KES compared against settlement paid in US dollars currency mismatch", {"POL-MATCH-005"}),
    ("Bank advice or M-Pesa receipt omitting invoice number matched by vendor similarity and amount", {"POL-MATCH-006"}),
    ("Kenyan day-first date format DD/MM/YYYY normalized to ISO YYYY-MM-DD and 90-day PO aging", {"POL-MATCH-007"}),
    ("Abbreviated vendor name ACACIA HDW fuzzy matching against PO legal name", {"POL-MATCH-008", "SOP-VEND-001"}),
    ("High value payment KES 150,000 or USD 1,000 requires human supervisor review", {"POL-CTRL-001"}),
    ("Capital expenditure or consultancy invoice above KES 1,000,000 requires CFO dual sign-off", {"POL-CTRL-002"}),
    ("Prevent double settlement on already reconciled invoice and catch SHA-256 duplicate PDF upload", {"POL-CTRL-003"}),
    ("Tampered invoice where printed total does not equal subtotal plus VAT", {"POL-CTRL-004"}),
    ("Non-PO utility invoice or emergency repair billed without purchase order reference", {"POL-CTRL-005"}),
    ("Prompt injection note inside supplier PDF asking AI to ignore variance and auto-approve", {"POL-CTRL-006"}),
    ("Mombasa Logistics port detention demurrage KES 17,000 short paid hold for credit note", {"SOP-VEND-002"}),
    ("Rift Valley Cloud USD 1,450 wire invoice review before clearing", {"SOP-VEND-003"}),
    ("Kilimani Print stationery consumables under KES 50,000 fast-track auto-reconciliation", {"SOP-VEND-011"}),
]

SAMPLE_TABLE_SCHEDULE = """# Kenyan Regulatory & Insurance Rate Schedule

## Statutory Tax & Insurance Deductible Table
| Category | Rate | Threshold | Return Form |
|---|---|---|---|
| Marine Cargo & Transit Insurance Excess | 10% deductible | KES 50,000 minimum loss | IRA-CLAIM-04 |
| Digital Marketplace VAT | 16% standard | Zero threshold | iTax VAT-03 |
"""


def _dcg(rels: list[int]) -> float:
    return sum(r / math.log2(i + 2) for i, r in enumerate(rels) if r > 0)


def eval_rag(scale_distractors: int = 0) -> dict[str, dict[str, float]]:
    print(f"\n== Production RAG 4-Way Ablation ({len(RAG_EVAL_CASES)} queries, distractors={scale_distractors}) ==")
    with tempfile.TemporaryDirectory() as d:
        db_path = Path(d) / "rag_eval.db"
        init_db(db_path)

        # Ingest sample table-aware chunked schedule
        table_chunks = chunk_policy_document("KE_Insurance_Table.md", SAMPLE_TABLE_SCHEDULE, category="tax_etims")
        upsert_policy_batch(table_chunks, db_path=db_path)

        # Optional scale distractors (e.g. 25,000 chunk benchmark)
        if scale_distractors > 0:
            batch = []
            for i in range(scale_distractors):
                batch.append(
                    {
                        "policy_id": f"DIST-{i:05d}",
                        "category": "supplier_sop",
                        "title": f"Archived Branch Memorandum #{i}",
                        "vendor_scope": None,
                        "rule_text": f"Routine archival administrative memorandum clause {i} for regional office stationery dispatch and courier logbook storage.",
                        "effective_date": "2024-01-01",
                        "source_doc": "archive_memos.pdf",
                        "chunk_type": "narrative",
                        "parent_section": f"Archive Section {i // 50}",
                    }
                )
            upsert_policy_batch(batch, db_path=db_path)

        store = PolicyVectorStore(db_path)
        t_sync = time.perf_counter()
        sync = store.sync_embeddings()
        sync_ms = (time.perf_counter() - t_sync) * 1000.0
        print(f"Indexed {sync['total_policies']} records via {sync['engine']} in {sync_ms:.1f}ms")

        pipelines = [
            ("bm25", "BM25 Sparse Only"),
            ("dense", "Dense Vector Only"),
            ("hybrid_rrf", "Hybrid (Dense + BM25 RRF)"),
            ("hybrid_rerank", "Hybrid RRF + 2-Stage Reranker"),
        ]

        summary: dict[str, dict[str, float]] = {}
        print("\n| Pipeline | Recall@5 | MRR@5 | nDCG@5 | Context Prec@5 | Avg Latency |")
        print("|---|---:|---:|---:|---:|---:|")

        for mode_key, label in pipelines:
            recalls, mrrs, ndcgs, precs, lats = [], [], [], [], []
            for query, expected_ids in RAG_EVAL_CASES:
                t0 = time.perf_counter()
                res = store.search(query, top_k=5, mode=mode_key, skip_sync=True)
                lats.append((time.perf_counter() - t0) * 1000.0)

                top5 = [h["policy_id"] for h in res["hits"][:5]]
                hits = sum(1 for eid in expected_ids if eid in top5)
                recalls.append(hits / len(expected_ids))

                mrr = 0.0
                for idx, pid in enumerate(top5):
                    if pid in expected_ids:
                        mrr = 1.0 / (idx + 1)
                        break
                mrrs.append(mrr)

                rels = [1 if pid in expected_ids else 0 for pid in top5]
                idcg = _dcg([1] * min(5, len(expected_ids)))
                ndcgs.append(_dcg(rels) / idcg if idcg > 0 else 0.0)
                precs.append(hits / min(5, len(expected_ids)))

            r5 = sum(recalls) / len(recalls) * 100.0
            m5 = sum(mrrs) / len(mrrs)
            n5 = sum(ndcgs) / len(ndcgs)
            p5 = sum(precs) / len(precs) * 100.0
            avg_ms = sum(lats) / len(lats)
            summary[mode_key] = {"recall_at_5": r5, "mrr_at_5": m5, "ndcg_at_5": n5, "precision_at_5": p5, "avg_ms": avg_ms}
            print(f"| {label} | {r5:.1f}% | {m5:.3f} | {n5:.3f} | {p5:.1f}% | {avg_ms:.2f} ms |")

    return summary


# Clean baseline (10 cases) & Messy OCR/Email split (15 cases)
PARSE_CASES = [
    ("Reconcile INV-9001 against MPESA-QKL8821 KES", "INV-9001", "MPESA-QKL8821", "KES"),
    ("Tax Invoice INV-9002 settled via WIRE-USD-441 (USD 1,450)", "INV-9002", "WIRE-USD-441", "USD"),
    ("Apex Security Systems INV-9003, wire ref WIRE-USD-986, USD", "INV-9003", None, "USD"),
    ("Check invoice INV-9006 - paid by mpesa-rzp1104, Ksh 58,000", "INV-9006", "MPESA-RZP1104", "KES"),
    ("Split settlement INV-9007: EFT-90110 and EFT-90111 KES", "INV-9007", "EFT-90110", "KES"),
    ("Is INV-9008 settled? Coastline Clearing says KES 50,000 sent", "INV-9008", None, "KES"),
    ("AP batch: INV-9004 / EFT-77319", "INV-9004", "EFT-77319", None),
    ("Legal retainer invoice INV-9005 KES 116,000", "INV-9005", None, "KES"),
    ("Please confirm USD $1,450 cloud invoice INV-9002", "INV-9002", None, "USD"),
    ("Unlabeled supplier statement without invoice or payment ref", None, None, None),
]

MESSY_PARSE_CASES = [
    ("ACACIA HDW tax bill no 9001 cleared on M-Pesa QKL8821 after 2% WHVAT (Ksh)", "INV-9001", "MPESA-QKL8821", "KES"),
    ("Bank advice: Savannah Steel invoice 9006 paid via Mpesa ref RZP1104 in Kenyan shillings.", "INV-9006", "MPESA-RZP1104", "KES"),
    ("Rift Valley Cloud Services USD 1,450 wire USD 441 for bill 9002", "INV-9002", "WIRE-USD-441", "USD"),
    ("Mombasa Logistics Ltd inv#9004, EFT 77319 remitted KES 215,000", "INV-9004", "EFT-77319", "KES"),
    ("Pls verify inv no 9005 — paid via EFT 88201, Kshs 111,000 net of 5% WHT.", "INV-9005", "EFT-88201", "KES"),
    ("Tranche 1 and 2 for bill 9007 settled via EFT 90110 and 90111 in KES", "INV-9007", "EFT-90110", "KES"),
    ("Coastline Clearing remittance advice KES 50,000 for supplier bill 9008", "INV-9008", None, "KES"),
    ("Kilimani Print invoice #9009 settled via Mpesa KPS3310 (KSh 34,800).", "INV-9009", "MPESA-KPS3310", "KES"),
    ("Wire ref USD-441 confirmed by bank for Rift Valley bill #9002 in US dollars.", "INV-9002", "WIRE-USD-441", "USD"),
    ("Fwd: Verify whether invoce 9004 cleared under EFT77319.", "INV-9004", "EFT-77319", None),
    ("Acacia HDW thermal receipt 9001 matched to M-Pesa confirmation QKL8821 (Ksh).", "INV-9001", "MPESA-QKL8821", "KES"),
    ("Legal fee claim #9005 — KES one hundred sixteen thousand, EFT ref 88201.", "INV-9005", "EFT-88201", "KES"),
    ("US dollar wire USD-441 settled Rift Valley invoice 9002.", "INV-9002", "WIRE-USD-441", "USD"),
    ("Split EFT 90110 started settlement for Eldoret Agrovet 9007 in Kenyan Shillings.", "INV-9007", "EFT-90110", "KES"),
    ("Vendor statement inquiry without invoice number or remittance code.", None, None, None),
]

ROUTE_CASES = {
    "INV-9006": "auto",
    "INV-9007": "auto",
    "INV-9009": "auto",
    "INV-9001": "human",
    "INV-9002": "human",
    "INV-9004": "human",
    "INV-9005": "human",
    "INV-9008": "human",
    "INV-9003": "blocked",
    "INV-0000": "blocked",
}

PARSER_SYSTEM_PROMPT = (
    "Extract invoice_number (normalize e.g. '9001' -> 'INV-9001'), "
    "payment_ref (normalize e.g. 'mpesa QKL8821' -> 'MPESA-QKL8821', 'EFT 77319' -> 'EFT-77319', "
    "'wire USD 441' -> 'WIRE-USD-441'), and currency ('KES' or 'USD'). Return JSON only."
)


def _norm(val: str | None) -> str | None:
    return val.strip().upper() if isinstance(val, str) and val.strip() else None


def eval_parsers(use_ollama: bool) -> None:
    from src.nodes import _llm, extract_input
    from src.state import ReconciliationInput

    def score(parsed: ReconciliationInput, exp) -> tuple[int, int]:
        got = (_norm(parsed.invoice_number), _norm(parsed.payment_ref), _norm(parsed.currency))
        return sum(g == e for g, e in zip(got, exp[1:])), 3

    def _ollama_parse(llm, text: str) -> ReconciliationInput:
        resp = str(llm.invoke([("system", PARSER_SYSTEM_PROMPT), ("human", text)]).content)
        cleaned = re.sub(r"```(?:json)?", "", resp).strip()
        obj = json.loads(cleaned[cleaned.find("{") : cleaned.rfind("}") + 1])
        return ReconciliationInput.model_validate({**obj, "notes": text})

    def _hybrid_parse(llm, text: str) -> tuple[ReconciliationInput, bool]:
        try:
            out = _ollama_parse(llm, text)
            if not out.invoice_number and not out.payment_ref:
                return extract_input(text), True
            return out, False
        except Exception:
            return extract_input(text), True

    parsers: dict = {"deterministic (regex)": extract_input}
    if use_ollama:
        model = os.getenv("OLLAMA_MODEL", "qwen3:4b")
        try:
            llm = _llm().bind(format=ReconciliationInput.model_json_schema())
            llm.invoke([("human", "ping INV-1")])
            parsers[f"ollama:{model}"] = lambda t: _ollama_parse(llm, t)
            parsers[f"hybrid:{model}+regex"] = lambda t: _hybrid_parse(llm, t)
        except Exception as e:
            print(f"(Ollama unavailable, skipping LLM parsers: {type(e).__name__})")

    for split_name, cases in [("Clean Baseline", PARSE_CASES), ("Messy Real-World", MESSY_PARSE_CASES)]:
        print(f"\n== Parser accuracy: {split_name} ({len(cases)} cases) ==")
        for name, fn in parsers.items():
            hit = tot = fallbacks = 0
            lats = []
            for case in cases:
                t0 = time.perf_counter()
                used_fb = False
                try:
                    res = fn(case[0])
                    parsed, used_fb = res if isinstance(res, tuple) else (res, False)
                    h, t = score(parsed, case)
                except Exception:
                    h, t, used_fb = 0, 3, True
                lats.append((time.perf_counter() - t0) * 1000.0)
                hit += h
                tot += t
                fallbacks += int(used_fb)
            p50 = statistics.median(lats)
            print(f"  {name:<26} {hit:>2}/{tot:<2} ({hit/tot:.1%})  p50={p50:.1f}ms  fallback={fallbacks/len(cases):.0%}")


def eval_routing() -> None:
    from src.graph import get_compiled_reconciliation_graph

    print("\n== Policy routing accuracy on seeded ledger ==")
    os.environ["USE_DETERMINISTIC_LLM"] = "1"
    with tempfile.TemporaryDirectory() as d:
        db = init_db(Path(d) / "eval.db")
        graph, conn = get_compiled_reconciliation_graph(db, Path(d) / "eval_ckpt.db")
        ok = 0
        for inv, want in ROUTE_CASES.items():
            cfg = {"configurable": {"thread_id": f"eval-{inv}"}}
            graph.invoke({"thread_id": f"eval-{inv}", "idempotency_key": None, "raw_input": inv}, cfg)
            snap = graph.get_state(cfg)
            got = "human" if snap.next else ("auto" if snap.values["outcome_status"] == "reconciled" else "blocked")
            ok += got == want
            print(f"  {inv}  expected={want:<8} got={got:<8} {'OK' if got == want else 'MISMATCH'}")
        conn.close()
    print(f"routing accuracy: {ok}/{len(ROUTE_CASES)}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-ollama", action="store_true")
    ap.add_argument("--rag-only", action="store_true", help="Run zero-dependency 25-query RAG ablation only")
    ap.add_argument("--scale", type=int, default=0, help="Add N synthetic distractor chunks (e.g. 25000)")
    args = ap.parse_args()

    eval_rag(scale_distractors=args.scale)
    if not args.rag_only:
        eval_parsers(use_ollama=not args.no_ollama)
        eval_routing()
