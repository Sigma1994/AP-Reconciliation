import type { PolicyCategory } from "./types.ts";

export interface DocumentChunkInput {
  docName: string;
  rawText: string;
  category: PolicyCategory;
  vendorScope?: string | null;
  effectiveDate?: string;
  maxChunkChars?: number;
  overlapChars?: number;
}

export interface GeneratedPolicyChunk {
  policy_id: string;
  category: PolicyCategory;
  title: string;
  vendor_scope: string | null;
  rule_text: string;
  effective_date: string;
  source_doc: string;
  chunk_type: "clause" | "table" | "narrative";
  parent_section: string;
}

interface RawBlock {
  kind: "table" | "narrative";
  section: string;
  lines: string[];
}

function slugPrefix(docName: string): string {
  const base = docName
    .replace(/\.[^.]+$/, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 12);
  return base || "DOC";
}

function isTableLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed.includes("|") && trimmed.split("|").length >= 3) return true;
  if (/\t/.test(trimmed) && trimmed.split(/\t+/).length >= 3) return true;
  return false;
}

function isSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  return /^\|?(\s*:?-{2,}:?\s*\|)+\s*$/.test(trimmed);
}

function normalizeTableRow(line: string): string {
  if (line.includes("|")) return line.trim();
  return "| " + line.trim().split(/\t+/).map((c) => c.trim()).join(" | ") + " |";
}

function splitMarkdownTableBlock(
  lines: string[],
  maxChunkChars: number
): string[] {
  const normalized = lines.map(normalizeTableRow);
  const headerRows: string[] = [];
  let bodyStart = 0;

  if (normalized.length >= 2 && isSeparatorRow(normalized[1])) {
    headerRows.push(normalized[0], normalized[1]);
    bodyStart = 2;
  } else if (normalized.length >= 1) {
    headerRows.push(normalized[0]);
    bodyStart = 1;
  }

  const headerBlock = headerRows.join("\n");
  const bodyRows = normalized.slice(bodyStart);
  if (bodyRows.length === 0) {
    return [headerBlock];
  }

  const chunks: string[] = [];
  let currentRows: string[] = [];
  let currentLen = headerBlock.length;

  for (const row of bodyRows) {
    const nextLen = currentLen + 1 + row.length;
    if (currentRows.length > 0 && nextLen > maxChunkChars) {
      chunks.push([headerBlock, ...currentRows].join("\n"));
      currentRows = [row];
      currentLen = headerBlock.length + 1 + row.length;
    } else {
      currentRows.push(row);
      currentLen = nextLen;
    }
  }
  if (currentRows.length > 0) {
    chunks.push([headerBlock, ...currentRows].join("\n"));
  }
  return chunks;
}

function splitNarrativeBlock(
  text: string,
  maxChunkChars: number,
  overlapChars: number
): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChunkChars) return [clean];

  const sentences = clean.split(/(?<=[.!?])\s+(?=[A-Z0-9])/);
  const chunks: string[] = [];
  let buffer = "";

  for (const sentence of sentences) {
    if (!buffer) {
      buffer = sentence;
    } else if (buffer.length + 1 + sentence.length <= maxChunkChars) {
      buffer += " " + sentence;
    } else {
      chunks.push(buffer.trim());
      const tail = overlapChars > 0 ? buffer.slice(Math.max(0, buffer.length - overlapChars)).trim() : "";
      const safeTail = tail.includes(" ") ? tail.slice(tail.indexOf(" ") + 1) : "";
      buffer = safeTail ? `${safeTail} ${sentence}`.slice(0, maxChunkChars) : sentence;
    }
  }
  if (buffer.trim()) {
    chunks.push(buffer.trim());
  }
  return chunks;
}

function detectHeading(line: string): string | null {
  const trimmed = line.trim();
  const mdMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
  if (mdMatch) return mdMatch[1].trim();
  const secMatch = /^(?:SECTION|CLAUSE|PART|ARTICLE)\s+[A-Z0-9.]+\s*[:\-–]\s*(.+)$/i.exec(trimmed);
  if (secMatch) return trimmed;
  if (/^\d+(?:\.\d+)*\s+[A-Z][A-Za-z0-9\s,&/%()-]{4,70}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Table-Aware Policy / Regulatory / Insurance PDF & Markdown Chunker.
 * - Preserves table headers when large schedules split across chunks.
 * - Tracks parent section headings and source document provenance.
 */
export function chunkPolicyDocument(input: DocumentChunkInput): GeneratedPolicyChunk[] {
  const maxChunkChars = Math.max(250, Math.min(2000, input.maxChunkChars ?? 900));
  const overlapChars = Math.max(0, Math.min(250, input.overlapChars ?? 120));
  const effectiveDate = input.effectiveDate || new Date().toISOString().slice(0, 10);
  const vendorScope = input.vendorScope?.trim() || null;
  const prefix = slugPrefix(input.docName);

  const lines = input.rawText.replace(/\r\n/g, "\n").split("\n");
  const blocks: RawBlock[] = [];

  let currentSection = input.docName.replace(/\.[^.]+$/, "");
  let currentKind: "table" | "narrative" | null = null;
  let buffer: string[] = [];

  const flush = () => {
    const nonEmpty = buffer.some((l) => l.trim().length > 0);
    if (currentKind && nonEmpty) {
      blocks.push({ kind: currentKind, section: currentSection, lines: [...buffer] });
    }
    buffer = [];
    currentKind = null;
  };

  for (const line of lines) {
    const heading = !isTableLine(line) ? detectHeading(line) : null;
    if (heading) {
      flush();
      currentSection = heading;
      continue;
    }

    const lineIsTable = isTableLine(line);
    if (lineIsTable) {
      if (currentKind === "narrative") flush();
      currentKind = "table";
      buffer.push(line);
    } else if (!line.trim()) {
      if (currentKind === "table") {
        flush();
      } else if (currentKind === "narrative" && buffer.join("\n").length > maxChunkChars * 0.65) {
        flush();
      } else if (currentKind === "narrative") {
        buffer.push("");
      }
    } else {
      if (currentKind === "table") flush();
      currentKind = "narrative";
      buffer.push(line.trim());
    }
  }
  flush();

  const out: GeneratedPolicyChunk[] = [];
  let seq = 1;

  for (const block of blocks) {
    if (block.kind === "table") {
      const tableChunks = splitMarkdownTableBlock(block.lines, maxChunkChars);
      tableChunks.forEach((tc, idx) => {
        const partLabel = tableChunks.length > 1 ? ` (Table Part ${idx + 1}/${tableChunks.length})` : " (Table Schedule)";
        out.push({
          policy_id: `DOC-${prefix}-${String(seq++).padStart(3, "0")}`,
          category: input.category,
          title: `${block.section}${partLabel}`,
          vendor_scope: vendorScope,
          rule_text: `[Section: ${block.section} | Format: Tabular Schedule]\n${tc}`,
          effective_date: effectiveDate,
          source_doc: input.docName,
          chunk_type: "table",
          parent_section: block.section,
        });
      });
    } else {
      const rawParagraph = block.lines.join("\n").replace(/\n{2,}/g, " ").trim();
      const textChunks = splitNarrativeBlock(rawParagraph, maxChunkChars, overlapChars);
      textChunks.forEach((nc, idx) => {
        const partLabel = textChunks.length > 1 ? ` (${idx + 1}/${textChunks.length})` : "";
        out.push({
          policy_id: `DOC-${prefix}-${String(seq++).padStart(3, "0")}`,
          category: input.category,
          title: `${block.section}${partLabel}`,
          vendor_scope: vendorScope,
          rule_text: `[Section: ${block.section}]\n${nc}`,
          effective_date: effectiveDate,
          source_doc: input.docName,
          chunk_type: "narrative",
          parent_section: block.section,
        });
      });
    }
  }

  return out;
}
