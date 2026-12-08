"""Table-aware policy, regulatory, and insurance PDF/Markdown chunker.

Preserves Markdown/PDF table headers across split chunks so numeric tax bands,
withholding rates, and insurance deductible schedules never lose column context.
"""
from datetime import datetime, timezone
import re
from typing import Any


def _slug_prefix(doc_name: str) -> str:
    stem = re.sub(r"\.[^.]+$", "", doc_name).upper()
    slug = re.sub(r"[^A-Z0-9]+", "-", stem).strip("-")[:12]
    return slug or "DOC"


def _is_table_line(line: str) -> bool:
    s = line.strip()
    if not s:
        return False
    if "|" in s and len(s.split("|")) >= 3:
        return True
    if "\t" in s and len(re.split(r"\t+", s)) >= 3:
        return True
    return False


def _is_separator_row(line: str) -> bool:
    return bool(re.match(r"^\|?(\s*:?-{2,}:?\s*\|)+\s*$", line.strip()))


def _normalize_table_row(line: str) -> str:
    if "|" in line:
        return line.strip()
    cells = [c.strip() for c in re.split(r"\t+", line.strip())]
    return "| " + " | ".join(cells) + " |"


def _split_table_block(lines: list[str], max_chunk_chars: int) -> list[str]:
    norm = [_normalize_table_row(l) for l in lines]
    headers: list[str] = []
    body_start = 0
    if len(norm) >= 2 and _is_separator_row(norm[1]):
        headers = [norm[0], norm[1]]
        body_start = 2
    elif norm:
        headers = [norm[0]]
        body_start = 1

    header_block = "\n".join(headers)
    body = norm[body_start:]
    if not body:
        return [header_block]

    chunks: list[str] = []
    cur: list[str] = []
    cur_len = len(header_block)
    for row in body:
        next_len = cur_len + 1 + len(row)
        if cur and next_len > max_chunk_chars:
            chunks.append("\n".join([header_block, *cur]))
            cur = [row]
            cur_len = len(header_block) + 1 + len(row)
        else:
            cur.append(row)
            cur_len = next_len
    if cur:
        chunks.append("\n".join([header_block, *cur]))
    return chunks


def _split_narrative_block(text: str, max_chunk_chars: int, overlap_chars: int) -> list[str]:
    clean = text.strip()
    if not clean:
        return []
    if len(clean) <= max_chunk_chars:
        return [clean]

    sentences = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9])", clean)
    chunks: list[str] = []
    buf = ""
    for sent in sentences:
        if not buf:
            buf = sent
        elif len(buf) + 1 + len(sent) <= max_chunk_chars:
            buf = f"{buf} {sent}"
        else:
            chunks.append(buf.strip())
            tail = buf[max(0, len(buf) - overlap_chars) :].strip() if overlap_chars > 0 else ""
            safe_tail = tail[tail.find(" ") + 1 :] if " " in tail else ""
            buf = f"{safe_tail} {sent}".strip()[:max_chunk_chars] if safe_tail else sent
    if buf.strip():
        chunks.append(buf.strip())
    return chunks


def _detect_heading(line: str) -> str | None:
    s = line.strip()
    m = re.match(r"^#{1,4}\s+(.+)$", s)
    if m:
        return m.group(1).strip()
    if re.match(r"^(?:SECTION|CLAUSE|PART|ARTICLE)\s+[A-Z0-9.]+\s*[:\-–]\s*(.+)$", s, re.I):
        return s
    if re.match(r"^\d+(?:\.\d+)*\s+[A-Z][A-Za-z0-9\s,&/%()-]{4,70}$", s):
        return s
    return None


def extract_markdown_from_pdf_bytes(raw_pdf: bytes) -> str:
    """Use pymupdf (+ find_tables when available) to convert multi-page PDFs into table-preserving Markdown."""
    import fitz  # pymupdf

    doc = fitz.open(stream=raw_pdf, filetype="pdf")
    parts: list[str] = []
    try:
        for page_idx, page in enumerate(doc, start=1):
            parts.append(f"## Page {page_idx}")
            text = (page.get_text("text") or "").strip()
            if text:
                parts.append(text)
            if hasattr(page, "find_tables"):
                try:
                    tabs = page.find_tables()
                    for tab in getattr(tabs, "tables", []):
                        rows = tab.extract()
                        if rows and len(rows) >= 2:
                            hdr = "| " + " | ".join(str(c or "").replace("\n", " ").strip() for c in rows[0]) + " |"
                            sep = "| " + " | ".join("---" for _ in rows[0]) + " |"
                            body = [
                                "| " + " | ".join(str(c or "").replace("\n", " ").strip() for c in r) + " |"
                                for r in rows[1:]
                            ]
                            parts.append("\n".join([hdr, sep, *body]))
                except Exception:
                    pass
    finally:
        doc.close()
    return "\n\n".join(parts)


def chunk_policy_document(
    doc_name: str,
    raw_text: str,
    *,
    category: str = "tax_etims",
    vendor_scope: str | None = None,
    effective_date: str | None = None,
    max_chunk_chars: int = 900,
    overlap_chars: int = 120,
) -> list[dict[str, Any]]:
    max_chars = max(250, min(2000, int(max_chunk_chars)))
    overlap = max(0, min(250, int(overlap_chars)))
    eff = effective_date or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    prefix = _slug_prefix(doc_name)

    lines = raw_text.replace("\r\n", "\n").split("\n")
    blocks: list[tuple[str, str, list[str]]] = []
    current_section = re.sub(r"\.[^.]+$", "", doc_name)
    cur_kind: str | None = None
    buf: list[str] = []

    def flush() -> None:
        nonlocal cur_kind, buf
        if cur_kind and any(l.strip() for l in buf):
            blocks.append((cur_kind, current_section, list(buf)))
        cur_kind = None
        buf = []

    for line in lines:
        heading = _detect_heading(line) if not _is_table_line(line) else None
        if heading:
            flush()
            current_section = heading
            continue

        if _is_table_line(line):
            if cur_kind == "narrative":
                flush()
            cur_kind = "table"
            buf.append(line)
        elif not line.strip():
            if cur_kind == "table":
                flush()
            elif cur_kind == "narrative" and len("\n".join(buf)) > max_chars * 0.65:
                flush()
            elif cur_kind == "narrative":
                buf.append("")
        else:
            if cur_kind == "table":
                flush()
            cur_kind = "narrative"
            buf.append(line.strip())
    flush()

    chunks: list[dict[str, Any]] = []
    seq = 1
    for kind, section, blines in blocks:
        if kind == "table":
            tchunks = _split_table_block(blines, max_chars)
            for idx, tc in enumerate(tchunks):
                suffix = f" (Table Part {idx + 1}/{len(tchunks)})" if len(tchunks) > 1 else " (Table Schedule)"
                chunks.append(
                    {
                        "policy_id": f"DOC-{prefix}-{seq:03d}",
                        "category": category,
                        "title": f"{section}{suffix}",
                        "vendor_scope": vendor_scope,
                        "rule_text": f"[Section: {section} | Format: Tabular Schedule]\n{tc}",
                        "effective_date": eff,
                        "source_doc": doc_name,
                        "chunk_type": "table",
                        "parent_section": section,
                    }
                )
                seq += 1
        else:
            paragraph = re.sub(r"\n{2,}", " ", "\n".join(blines)).strip()
            nchunks = _split_narrative_block(paragraph, max_chars, overlap)
            for idx, nc in enumerate(nchunks):
                suffix = f" ({idx + 1}/{len(nchunks)})" if len(nchunks) > 1 else ""
                chunks.append(
                    {
                        "policy_id": f"DOC-{prefix}-{seq:03d}",
                        "category": category,
                        "title": f"{section}{suffix}",
                        "vendor_scope": vendor_scope,
                        "rule_text": f"[Section: {section}]\n{nc}",
                        "effective_date": eff,
                        "source_doc": doc_name,
                        "chunk_type": "narrative",
                        "parent_section": section,
                    }
                )
                seq += 1
    return chunks
