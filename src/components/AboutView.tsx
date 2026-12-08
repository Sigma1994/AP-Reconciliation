import {
  ArrowRight,
  BookOpenCheck,
  Calculator,
  CheckCircle2,
  Cpu,
  Database,
  FileSearch,
  Info,
  ShieldCheck,
  Sparkles,
  UserCheck,
} from "lucide-react";
import type { WorkbenchState } from "../types";

interface AboutViewProps {
  state: WorkbenchState;
  onNavigate: (view: "investigate" | "policies" | "ledger" | "process") => void;
}

interface PipelineStepItem {
  number: string;
  title: string;
  actorType: "ai" | "rule" | "human";
  actorLabel: string;
  summary: string;
  tasks: string[];
  example: string;
  icon: typeof FileSearch;
}

const PIPELINE_STEPS: PipelineStepItem[] = [
  {
    number: "01",
    title: "Document Intake & Reading",
    actorType: "ai",
    actorLabel: "AI Task · Vision & Extraction",
    summary:
      "Reads uploaded invoice photos, PDFs, or supplier text and turns messy layouts into clean, structured fields.",
    tasks: [
      "Extracts vendor name, invoice/PO numbers, KRA eTIMS CU code, currency, line items, VAT, and total.",
      "Converts Kenyan day-first dates (14/11/2026) into standard ISO dates (2026-11-14).",
      "Copies printed numbers verbatim without changing errors, so tampering or bad math is caught next.",
    ],
    example: "Reads \"ACACIA HDW\" thermal receipt -> vendor: ACACIA HDW, Total: KES 116,000, Date: 2026-11-14.",
    icon: FileSearch,
  },
  {
    number: "02",
    title: "Math, Tax & 3-Way Match Checks",
    actorType: "rule",
    actorLabel: "No AI · Deterministic Rules",
    summary:
      "Plain code verifies every shilling before any AI explanation is allowed—AI never guesses or calculates ledger balances.",
    tasks: [
      "Checks Subtotal + VAT = Total and blocks duplicate file uploads using SHA-256 fingerprints.",
      "Matches the invoice against SQLite Purchase Orders, warehouse Goods Received status, and Bank/M-Pesa payments.",
      "Checks whether any payment shortfall matches Kenyan Withholding Tax rules (2% WHVAT, 3% Contractual WHT, or 5% WHT).",
    ],
    example: "Finds PO-4410 (Acacia Hardware Ltd, GRN confirmed) + M-Pesa KES 114,000 -> KES 2,000 shortfall matches 2% WHVAT.",
    icon: Calculator,
  },
  {
    number: "03",
    title: "Company Policy Search (RAG)",
    actorType: "ai",
    actorLabel: "AI Task · Vector Embeddings",
    summary:
      "Converts the invoice situation into a semantic search query and retrieves the exact firm rules that govern it.",
    tasks: [
      "Embeds the case summary (vendor, variance, tax rule, eTIMS status) into a dense meaning vector.",
      "Searches the SQLite Policy Vector Database to rank the Top-6 most relevant AP policies and supplier SOPs.",
      "Surfaces matching clauses even when invoices use shortened supplier names or different phrasing.",
    ],
    example: "Retrieves SOP-VEND-001 (Acacia alias & WHVAT rule), POL-TAX-003 (2% WHVAT check), and POL-MATCH-008.",
    icon: Database,
  },
  {
    number: "04",
    title: "AI Investigation & Brief",
    actorType: "ai",
    actorLabel: "AI Task · Reasoning & Drafting",
    summary:
      "Explains why a discrepancy happened in plain language, cites the retrieved Policy IDs, and prepares an audit note.",
    tasks: [
      "Synthesizes extracted invoice details, SQLite PO/payment evidence, rule checks, and Top-6 policies.",
      "Recommends Approve, Hold, or Reject (blocked invoices are strictly clamped to Reject).",
      "Drafts a ready-to-save audit note and records live model proof (engine name, response ID, and token counts).",
    ],
    example: "Explains the KES 2,000 shortfall as valid 2% WHVAT for Acacia Hardware and cites SOP-VEND-001 & POL-TAX-003.",
    icon: Sparkles,
  },
  {
    number: "05",
    title: "Human Sign-Off & Audit Lock",
    actorType: "human",
    actorLabel: "Human Control · Immutable Ledger",
    summary:
      "An accountant reviews exceptions in one click, and approved settlements lock into an append-only audit trail.",
    tasks: [
      "Clean low-risk invoices clear automatically; tax, freight, missing eTIMS, or high-value cases wait for a human reviewer.",
      "Reviewer can edit the drafted audit note and choose Approve, Hold, or Reject.",
      "SQLite triggers prevent editing or deleting audit history, and auditors can export SHA-256 sealed CSV or PDF reports.",
    ],
    example: "Reviewer approves INV-9001 -> invoice & payment lock as Reconciled; audit_log records the permanent entry.",
    icon: UserCheck,
  },
];

export function AboutView({ state, onNavigate }: AboutViewProps) {
  return (
    <div className="space-y-8">
      {/* Header & Plain-Language Overview */}
      <section className="rounded-xl border border-slate-800 bg-[#111A2E] p-6 lg:p-8 space-y-5">
        <div className="flex items-center gap-2 text-xs font-medium text-blue-300">
          <Info className="h-4 w-4" />
          About AP Reconciliation AI
        </div>

        <div className="max-w-3xl space-y-3">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-100">
            Automated Accounts Payable Investigation, Grounded in Firm Policy
          </h1>
          <p className="text-sm leading-relaxed text-slate-300">
            AP Reconciliation AI is a finance operations workbench built to help accounting teams verify supplier invoices and payment receipts quickly and safely. Instead of manually comparing PDFs, M-Pesa/bank statements, Purchase Orders, and tax policy binders line by line, the app combines{" "}
            <strong className="text-slate-100">AI document understanding</strong> with{" "}
            <strong className="text-slate-100">strict accounting guardrails</strong> and a{" "}
            <strong className="text-slate-100">tamper-evident SQLite ledger</strong>.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 pt-2 md:grid-cols-3">
          <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-1.5">
            <div className="text-xs font-semibold text-slate-100">1. Reads Messy Supplier Files</div>
            <p className="text-xs leading-relaxed text-slate-400">
              Suppliers send invoice photos or PDFs with abbreviated names (&ldquo;ACACIA HDW&rdquo;), day-first dates, or KRA eTIMS codes. AI extracts them into structured records in seconds.
            </p>
          </div>
          <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-1.5">
            <div className="text-xs font-semibold text-slate-100">2. Explains Payment Variances</div>
            <p className="text-xs leading-relaxed text-slate-400">
              When a paid amount is lower than the invoice total, the system checks whether it is legal Kenyan withholding tax (2% WHVAT / 5% WHT), a freight split, or a billing error.
            </p>
          </div>
          <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-1.5">
            <div className="text-xs font-semibold text-slate-100">3. Keeps Humans in Charge</div>
            <p className="text-xs leading-relaxed text-slate-400">
              AI never approves exceptions or edits ledger balances on its own. Accountants review every flagged case with cited Policy IDs before locking the immutable audit log.
            </p>
          </div>
        </div>

        {/* Live System Snapshot */}
        <div className="grid grid-cols-2 gap-3 pt-1 sm:grid-cols-4">
          <div className="rounded-lg border border-slate-800/80 bg-[#0F172A] px-3.5 py-2.5">
            <div className="text-[11px] text-slate-400">Firm AP Policies</div>
            <div className="font-mono text-base font-semibold text-slate-100 tabular-nums">
              {state.policies.length} Clauses
            </div>
          </div>
          <div className="rounded-lg border border-slate-800/80 bg-[#0F172A] px-3.5 py-2.5">
            <div className="text-[11px] text-slate-400">Indexed Policy Vectors</div>
            <div className="font-mono text-base font-semibold text-blue-300 tabular-nums">
              {state.telemetry.dense_vector_count} / {state.telemetry.policy_count}
            </div>
          </div>
          <div className="rounded-lg border border-slate-800/80 bg-[#0F172A] px-3.5 py-2.5">
            <div className="text-[11px] text-slate-400">Tracked Invoices</div>
            <div className="font-mono text-base font-semibold text-slate-100 tabular-nums">
              {state.invoices.length} Records
            </div>
          </div>
          <div className="rounded-lg border border-slate-800/80 bg-[#0F172A] px-3.5 py-2.5">
            <div className="text-[11px] text-slate-400">Supported AI Engines</div>
            <div className="font-mono text-xs font-semibold text-emerald-300 mt-1">
              Gemini Cloud &amp; Ollama
            </div>
          </div>
        </div>
      </section>

      {/* Clear 5-Step Pipeline Including AI Tasks */}
      <section className="space-y-4">
        <div className="space-y-1">
          <h2 className="font-display text-xl font-semibold text-slate-100">
            End-to-End Reconciliation Pipeline (Including AI Tasks)
          </h2>
          <p className="text-sm text-slate-400">
            Every uploaded invoice or payment receipt flows through five clear stages—separating{" "}
            <span className="text-blue-300 font-medium">AI tasks</span> from{" "}
            <span className="text-emerald-300 font-medium">deterministic rule checks</span> and{" "}
            <span className="text-amber-300 font-medium">human approval</span>.
          </p>
        </div>

        {/* Compact Flow Strip */}
        <div className="rounded-xl border border-slate-800 bg-[#111A2E] p-4">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {PIPELINE_STEPS.map((step, idx) => {
              const colorClass =
                step.actorType === "ai"
                  ? "border-blue-500/40 bg-blue-950/30 text-blue-200"
                  : step.actorType === "rule"
                  ? "border-emerald-500/40 bg-emerald-950/30 text-emerald-200"
                  : "border-amber-500/40 bg-amber-950/30 text-amber-200";
              return (
                <div key={step.number} className="flex items-center gap-2">
                  <div className={`rounded-lg border px-3 py-1.5 font-medium ${colorClass}`}>
                    <span className="font-mono text-[11px] opacity-80">{step.number}.</span> {step.title}
                  </div>
                  {idx < PIPELINE_STEPS.length - 1 && (
                    <ArrowRight className="h-3.5 w-3.5 text-slate-600 shrink-0" />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Detailed Step Cards */}
        <div className="space-y-4">
          {PIPELINE_STEPS.map((step) => {
            const Icon = step.icon;
            const labelClass =
              step.actorType === "ai"
                ? "text-blue-300"
                : step.actorType === "rule"
                ? "text-emerald-300"
                : "text-amber-300";
            const iconBoxClass =
              step.actorType === "ai"
                ? "border-blue-500/30 text-blue-400"
                : step.actorType === "rule"
                ? "border-emerald-500/30 text-emerald-400"
                : "border-amber-500/30 text-amber-400";

            return (
              <div
                key={step.number}
                className="rounded-xl border border-slate-800 bg-[#111A2E] p-5 space-y-4"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-center gap-3">
                    <div
                      className={`flex h-9 w-9 items-center justify-center rounded-lg border bg-[#0B1120] shrink-0 ${iconBoxClass}`}
                    >
                      <Icon className="h-4 w-4" />
                    </div>
                    <div>
                      <div className="text-xs font-mono text-slate-400">Step {step.number}</div>
                      <h3 className="font-display text-base font-semibold text-slate-100">
                        {step.title}
                      </h3>
                    </div>
                  </div>
                  <span className={`font-mono text-xs font-medium ${labelClass}`}>
                    {step.actorLabel}
                  </span>
                </div>

                <p className="text-sm leading-relaxed text-slate-300">{step.summary}</p>

                <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
                  <div className="lg:col-span-2 rounded-lg border border-slate-800 bg-[#0B1120] p-3.5 space-y-1.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                      {step.actorType === "ai" ? "What the AI Does Here" : "What Happens Here"}
                    </div>
                    <ul className="space-y-1.5 text-xs leading-relaxed text-slate-300">
                      {step.tasks.map((task, i) => (
                        <li key={i} className="flex items-start gap-2">
                          <CheckCircle2 className="h-3.5 w-3.5 text-slate-500 shrink-0 mt-0.5" />
                          <span>{task}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-3.5 space-y-1.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                      Concrete Example
                    </div>
                    <p className="text-xs leading-relaxed text-slate-300">{step.example}</p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Boundary Summary: AI vs Rules */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-blue-500/25 bg-[#111A2E] p-5 space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-blue-300">
            <Sparkles className="h-4 w-4" />
            AI Tasks (Language, Vision &amp; Meaning)
          </div>
          <ul className="space-y-2 text-xs leading-relaxed text-slate-300">
            <li>• Reading supplier invoice photos, scanned receipts, and PDF line items into JSON.</li>
            <li>• Turning discrepancy summaries into search vectors to find the right company policies.</li>
            <li>• Explaining why an invoice failed 3-way matching in clear plain English for accountants.</li>
            <li>• Drafting concise audit notes backed strictly by retrieved Policy IDs.</li>
          </ul>
        </div>

        <div className="rounded-xl border border-emerald-500/25 bg-[#111A2E] p-5 space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-emerald-300">
            <ShieldCheck className="h-4 w-4" />
            Non-AI Guardrails (Math, Policy Locks &amp; Audit)
          </div>
          <ul className="space-y-2 text-xs leading-relaxed text-slate-300">
            <li>• Verifying Subtotal + VAT = Total, KRA eTIMS codes, and SHA-256 duplicate hashes.</li>
            <li>• Calculating exact Kenyan tax withholdings (2% WHVAT, 3% / 5% WHT) and payment totals.</li>
            <li>• Enforcing human approval before any exception or high-value invoice clears.</li>
            <li>• Locking reconciled records in SQLite and sealing CSV/PDF exports with SHA-256 digests.</li>
          </ul>
        </div>
      </section>

      {/* Quick Navigation Shortcuts */}
      <section className="rounded-xl border border-slate-800 bg-[#111A2E] p-5 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-display text-sm font-semibold text-slate-100">
            Explore the Workbench
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Run a live document check, inspect the 33 vectorized company policies, export the audit ledger, or dive into the technical AI specs.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onNavigate("investigate")}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-xs font-medium text-white hover:bg-blue-500 transition-colors cursor-pointer"
          >
            <Sparkles className="h-3.5 w-3.5" />
            AI Investigation
          </button>
          <button
            type="button"
            onClick={() => onNavigate("policies")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <Database className="h-3.5 w-3.5" />
            Policy Vector DB
          </button>
          <button
            type="button"
            onClick={() => onNavigate("ledger")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <BookOpenCheck className="h-3.5 w-3.5" />
            Ledger &amp; Audit
          </button>
          <button
            type="button"
            onClick={() => onNavigate("process")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <Cpu className="h-3.5 w-3.5" />
            AI &amp; ML Process
          </button>
        </div>
      </section>
    </div>
  );
}
