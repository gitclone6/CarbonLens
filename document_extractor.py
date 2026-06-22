"""Extract important information from uploaded Firebase PDF documents.

Usage examples:
    py -3 document_extractor.py --once --account-id USER_UID
    py -3 document_extractor.py --watch --interval 30
    py -3 document_extractor.py --local-pdf "63electbill (1).pdf" --print-json

Firebase setup (no service account needed - uses REST API):
    set FIREBASE_DATABASE_URL=https://carbonlens-40d54-default-rtdb.firebaseio.com

Optional Gemini extraction:
    set GEMINI_API_KEY=your_server_side_key

The worker reads accounts/{uid}/uploadedDocuments/{docId}/base64Data and writes
the result to accounts/{uid}/uploadedDocuments/{docId}/extraction.
"""

from __future__ import annotations

import argparse
import base64
import json
import logging
import os
import re
import sys
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

import requests

# REST-based Firebase client (no service account or firebase-admin needed)
DEFAULT_DATABASE_URL = "https://carbonlens-40d54-default-rtdb.firebaseio.com"

class _FirebaseREST:
    """Minimal Firebase Realtime Database client using plain REST calls."""

    def __init__(self, database_url: str) -> None:
        self.base_url = database_url.rstrip("/")

    def get(self, path: str) -> Any:
        url = f"{self.base_url}/{path}.json"
        resp = requests.get(url, timeout=30)
        resp.raise_for_status()
        return resp.json()

    def set(self, path: str, data: Any) -> None:
        url = f"{self.base_url}/{path}.json"
        resp = requests.put(url, json=data, timeout=30)
        resp.raise_for_status()

    def update(self, path: str, data: dict) -> None:
        url = f"{self.base_url}/{path}.json"
        resp = requests.patch(url, json=data, timeout=30)
        resp.raise_for_status()

_firebase_client: "_FirebaseREST | None" = None

def _get_firebase() -> "_FirebaseREST":
    global _firebase_client
    if _firebase_client is None:
        db_url = os.environ.get("FIREBASE_DATABASE_URL", DEFAULT_DATABASE_URL)
        _firebase_client = _FirebaseREST(db_url)
    return _firebase_client

try:
    from pypdf import PdfReader
except ImportError:  # pragma: no cover - dependency message is runtime help
    PdfReader = None

try:
    from pdfminer.high_level import extract_text as pdfminer_extract_text
except ImportError:  # pragma: no cover - dependency message is runtime help
    pdfminer_extract_text = None


DEFAULT_GEMINI_MODEL = "gemini-3-flash-preview"
MAX_GEMINI_TEXT_CHARS = 30000

logging.getLogger("pypdf").setLevel(logging.ERROR)


@dataclass(frozen=True)
class UploadedDocument:
    account_id: str
    document_id: str
    payload: dict[str, Any]


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def compact_whitespace(value: str) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def decode_base64_document(base64_data: str) -> bytes:
    if not base64_data:
        raise ValueError("Document does not contain base64Data.")

    _, separator, encoded = base64_data.partition(",")
    raw = encoded if separator else base64_data
    return base64.b64decode(raw, validate=False)


def read_pdf_text(pdf_bytes: bytes) -> tuple[str, int]:
    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as temp_file:
        temp_file.write(pdf_bytes)
        temp_path = Path(temp_file.name)

    try:
        errors: list[str] = []

        if PdfReader is not None:
            try:
                reader = PdfReader(str(temp_path), strict=False)
                pages = []
                for page in reader.pages:
                    pages.append(page.extract_text() or "")
                text = "\n".join(pages).strip()
                if text:
                    return text, len(reader.pages)
                errors.append("pypdf returned no selectable text")
            except Exception as exc:
                errors.append(f"pypdf failed: {exc}")

        if pdfminer_extract_text is not None:
            try:
                text = (pdfminer_extract_text(str(temp_path)) or "").strip()
                if text:
                    page_count = max(1, text.count("\f"))
                    return text, page_count
                errors.append("pdfminer.six returned no selectable text")
            except Exception as exc:
                errors.append(f"pdfminer.six failed: {exc}")

        if PdfReader is None and pdfminer_extract_text is None:
            raise RuntimeError(
                "Missing PDF text dependencies. Install with: py -3 -m pip install -r requirements.txt"
            )

        raise RuntimeError("PDF text extraction failed. " + " | ".join(errors))
    finally:
        try:
            temp_path.unlink()
        except OSError:
            pass


def local_pdf_text(path: Path) -> tuple[str, int]:
    return read_pdf_text(path.read_bytes())


def first_match(patterns: Iterable[str], text: str, flags: int = re.IGNORECASE) -> str | None:
    for pattern in patterns:
        match = re.search(pattern, text, flags)
        if match:
            for group in match.groups():
                value = compact_whitespace(str(group))
                if value:
                    return value
    return None


def all_unique_matches(pattern: str, text: str, flags: int = re.IGNORECASE) -> list[str]:
    seen: set[str] = set()
    matches: list[str] = []
    for match in re.finditer(pattern, text, flags):
        value = compact_whitespace(match.group(0))
        lowered = value.lower()
        if value and lowered not in seen:
            seen.add(lowered)
            matches.append(value)
    return matches


def parse_money(value: str | None) -> float | None:
    if not value:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    negative = str(value).strip().startswith("-")
    cleaned = re.sub(r"[^\d.]", "", value)
    if not cleaned:
        return None
    try:
        parsed = float(cleaned)
        return -parsed if negative else parsed
    except ValueError:
        return None


def parse_number(value: str | None) -> float | None:
    if not value:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    cleaned = re.sub(r"[^\d.]", "", value)
    if not cleaned:
        return None
    try:
        return float(cleaned)
    except ValueError:
        return None


def classify_document(text: str, file_name: str = "") -> dict[str, Any]:
    combined = f"{file_name}\n{text}".lower()
    signals = {
        "electricity_bill": [
            "electricity", "electric bill", "kwh", "units consumed", "meter no", "meter number",
            "energy charge", "sanctioned load", "consumer number", "bill amount",
        ],
        "gas_or_fuel_bill": ["diesel", "petrol", "gas bill", "fuel", "litre", "liter", "cng", "png"],
        "water_bill": ["water bill", "water usage", "gallons", "kilolitre", "kiloliter"],
        "invoice": ["invoice", "tax invoice", "amount due", "subtotal", "gst", "vat"],
        "bank_statement": ["statement period", "opening balance", "closing balance", "transaction"],
        "lease_document": ["lease", "lessor", "lessee", "rent", "premises"],
    }

    scores = {
        doc_type: sum(1 for signal in doc_signals if signal in combined)
        for doc_type, doc_signals in signals.items()
    }
    document_type, score = max(scores.items(), key=lambda item: item[1])
    if score == 0:
        return {"document_type": "general_document", "confidence": 0.35, "signals": []}

    matched = [signal for signal in signals[document_type] if signal in combined]
    confidence = min(0.95, 0.45 + score * 0.09)
    return {"document_type": document_type, "confidence": round(confidence, 2), "signals": matched}


def extract_generic_info(text: str) -> dict[str, Any]:
    dates = all_unique_matches(
        r"\b(?:\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})\b",
        text,
    )
    money_values = all_unique_matches(r"(?:Rs\.?|INR|\$|USD|₹)\s*[\d,]+(?:\.\d{1,2})?", text)
    emails = all_unique_matches(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", text, re.IGNORECASE)
    phones = all_unique_matches(r"(?:\+?\d[\d\s().-]{7,}\d)", text)

    key_values: dict[str, str] = {}
    for line in text.splitlines():
        clean_line = compact_whitespace(line)
        if len(clean_line) < 5 or len(clean_line) > 140:
            continue
        match = re.match(r"^([A-Za-z][A-Za-z0-9 /()._-]{2,45})\s*[:\-]\s*(.{2,90})$", clean_line)
        if not match:
            continue
        key = compact_whitespace(match.group(1)).strip(" .").lower().replace(" ", "_")
        key = re.sub(r"[.#$\[\]/]", "_", key)
        value = compact_whitespace(match.group(2)).strip()
        if key and value and key not in key_values:
            key_values[key] = value
        if len(key_values) >= 40:
            break

    return {
        "dates": dates[:25],
        "money_values": money_values[:25],
        "emails": emails[:10],
        "phones": phones[:10],
        "key_values": key_values,
    }


def english_section(text: str) -> str:
    marker_index = text.lower().find("english view")
    if marker_index == -1:
        return text
    return text[marker_index:]


def extract_upcl_bill_dates(text: str) -> dict[str, Any]:
    pattern = (
        r"Bill\s+Period\s+From\s+Bill\s+Period\s+To\s+Bill\s+Days\s+"
        r"Bill\s+Issue\s+Date\s+Bill\s+Due\s+Date\s+"
        r"(\d{1,2}-\d{1,2}-\d{4})\s+"
        r"(\d{1,2}-\d{1,2}-\d{4})\s+"
        r"(\d{1,3})\s+"
        r"(\d{1,2}-\d{1,2}-\d{4})\s+"
        r"(\d{1,2}-\d{1,2}-\d{4})"
    )
    match = re.search(pattern, text, re.IGNORECASE)
    if not match:
        return {}

    period_from, period_to, bill_days, issue_date, due_date = match.groups()
    return {
        "bill_period_from": period_from,
        "bill_period_to": period_to,
        "billing_period": f"{period_from} to {period_to}",
        "bill_days": int(bill_days),
        "bill_date": issue_date,
        "due_date": due_date,
    }


def split_kwh_kvah(value: str | None) -> tuple[float | None, float | None]:
    if not value:
        return None, None
    parts = value.split("/", 1)
    kwh = parse_number(parts[0])
    kvah = parse_number(parts[1]) if len(parts) > 1 else None
    return kwh, kvah


def extract_upcl_readings(text: str) -> dict[str, Any]:
    info: dict[str, Any] = {}

    reading_match = re.search(
        r"Previous\s+Reading\s+kWh/kVAh\s+([0-9.,]+/[0-9.,]+)\s+"
        r"Present\s+Reading\s+kWh/kVAh\s+([0-9.,]+/[0-9.,]+)\s+"
        r"Metered\s+Unit\s+kWh/kVAh\s+([0-9.,]+/[0-9.,]+)",
        text,
        re.IGNORECASE,
    )
    if reading_match:
        previous_kwh, previous_kvah = split_kwh_kvah(reading_match.group(1))
        present_kwh, present_kvah = split_kwh_kvah(reading_match.group(2))
        metered_kwh, metered_kvah = split_kwh_kvah(reading_match.group(3))
        info.update(
            {
                "previous_reading_kwh": previous_kwh,
                "previous_reading_kvah": previous_kvah,
                "present_reading_kwh": present_kwh,
                "present_reading_kvah": present_kvah,
                "metered_units_kwh": metered_kwh,
                "metered_units_kvah": metered_kvah,
            }
        )

    total_match = re.search(
        r"Total\s+Billable\s+Unit\s+Max\s+Demand\s+Bill\s+Basis\s+"
        r"[0-9.,]+\s+([0-9.,]+)\s+([0-9.,]+)\s+([A-Z]+)",
        text,
        re.IGNORECASE,
    )
    if total_match:
        info["total_billable_units_kwh"] = parse_number(total_match.group(1))
        info["max_demand"] = parse_number(total_match.group(2))
        info["bill_basis"] = total_match.group(3)

    return {key: value for key, value in info.items() if value is not None}


def extract_upcl_amounts(text: str) -> dict[str, Any]:
    label_index = text.lower().find("bill amount payable")
    if label_index == -1:
        return {}

    block = text[label_index:label_index + 700]
    values = []
    for raw_value in re.findall(r"-?\d[\d,]*(?:\.\d{1,2})?", block):
        value = parse_money(raw_value)
        if value is not None and value >= 100:
            values.append(value)

    if not values:
        return {}

    amount_due = min(values)
    amount_after_due = max(values)
    return {
        "amount_due": amount_due,
        "amount_after_due_date": amount_after_due if amount_after_due != amount_due else None,
    }


def extract_electricity_bill_info(text: str) -> dict[str, Any]:
    english = english_section(text)
    normalized = compact_whitespace(english)
    lower = normalized.lower()

    upcl_dates = extract_upcl_bill_dates(english)
    upcl_readings = extract_upcl_readings(english)
    upcl_amounts = extract_upcl_amounts(english)

    amount_due = upcl_amounts.get("amount_due") or first_match(
        [
            r"(?:amount\s+due|total\s+amount\s+due|net\s+amount|bill\s+amount|amount\s+payable|payable\s+amount)\D{0,30}((?:Rs\.?|INR|₹)?\s*[\d,]+(?:\.\d{1,2})?)",
            r"((?:Rs\.?|INR|₹)\s*[\d,]+(?:\.\d{1,2})?)\s*(?:amount\s+due|payable)",
        ],
        normalized,
    )
    units = upcl_readings.get("total_billable_units_kwh") or first_match(
        [
            r"(?:total\s+billable\s+unit)\D{0,40}([\d,]+(?:\.\d+)?)",
            r"(?:units\s+consumed|consumption|total\s+units|energy\s+consumed)\D{0,30}([\d,]+(?:\.\d+)?)\s*(?:kwh|units?)",
            r"([\d,]+(?:\.\d+)?)\s*(?:kwh|units?)\b",
        ],
        normalized,
    )
    bill_period = upcl_dates.get("billing_period") or first_match(
        [
            r"(?:bill(?:ing)?\s+period|period)\D{0,20}([A-Za-z0-9 ,./-]{8,45})",
            r"(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\s*(?:to|-)\s*\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})",
        ],
        normalized,
    )
    bill_date = upcl_dates.get("bill_date") or first_match(
        [
            r"(?:bill\s+date|billing\s+date|invoice\s+date)\D{0,20}(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})",
        ],
        normalized,
    )
    due_date = upcl_dates.get("due_date") or first_match(
        [
            r"(?:due\s+date|pay\s+by|last\s+date)\D{0,20}(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})",
        ],
        normalized,
    )

    provider = first_match(
        [
            r"^\s*([A-Z][A-Za-z& .-]{3,80}(?:Electricity|Power|Energy|Utilities|DISCOM|Distribution)[A-Za-z& .-]*)",
            r"([A-Z][A-Za-z& .-]{3,80}(?:Electricity|Power|Energy|Utilities|DISCOM|Distribution)[A-Za-z& .-]*)",
        ],
        text,
        flags=re.IGNORECASE | re.MULTILINE,
    )

    account_number = first_match(
        [
            r"(?:Account\s+No)\D{0,18}([A-Z0-9/-]{4,30})",
            r"(?:consumer\s*(?:no|number|id)|account\s*(?:no|number)|customer\s*(?:no|number|id)|service\s*(?:no|number))\D{0,18}([A-Z0-9/-]{4,30})",
        ],
        normalized,
    )
    meter_number = first_match(
        [
            r"(?:Meter\s+No)\D{0,18}([A-Z0-9/-]{3,30})",
            r"(?:meter\s*(?:no|number|id))\D{0,18}([A-Z0-9/-]{3,30})",
        ],
        normalized,
    )
    bill_number = first_match([r"(?:Bill\s+No)\D{0,18}([A-Z0-9/-]{4,40})"], normalized)
    scno = first_match([r"(?:SCNO)\D{0,18}([A-Z0-9/-]{4,40})"], normalized)
    tariff = first_match(
        [
            r"(?:tariff|rate\s+category|category)\D{0,18}([A-Z0-9 /.-]{2,30})",
        ],
        normalized,
    )
    sanctioned_load = first_match(
        [
            r"(?:sanctioned\s+load|connected\s+load|contract\s+demand)\D{0,20}([\d,]+(?:\.\d+)?\s*(?:kw|kva|hp)?)",
        ],
        normalized,
    )

    important_info = {
        "document_type": "electricity_bill",
        "utility_provider": provider,
        "account_or_consumer_number": account_number,
        "service_connection_number": scno,
        "bill_number": bill_number,
        "meter_number": meter_number,
        **upcl_dates,
        "billing_period": bill_period,
        "bill_date": bill_date,
        "due_date": due_date,
        "tariff_or_category": tariff,
        "sanctioned_or_connected_load": sanctioned_load,
        **upcl_readings,
        "electricity_consumption_kwh": parse_number(str(units)) if units is not None else None,
        "amount_due": parse_money(amount_due),
        "amount_after_due_date": upcl_amounts.get("amount_after_due_date"),
        "currency": "INR" if any(token in lower for token in ["rs", "inr", "₹"]) else None,
    }

    return {key: value for key, value in important_info.items() if value not in (None, "", [])}


def build_local_extraction(text: str, file_name: str, page_count: int) -> dict[str, Any]:
    classification = classify_document(text, file_name)
    generic_info = extract_generic_info(text)
    important_info: dict[str, Any] = {}

    if classification["document_type"] == "electricity_bill":
        important_info.update(extract_electricity_bill_info(text))

    if not important_info:
        important_info = {
            "document_type": classification["document_type"],
            "dates": generic_info["dates"][:8],
            "money_values": generic_info["money_values"][:8],
            "key_values": dict(list(generic_info["key_values"].items())[:12]),
        }

    return {
        "status": "completed",
        "source": "local-parser",
        "fileName": file_name,
        "documentType": classification["document_type"],
        "classification": classification,
        "importantInfo": important_info,
        "genericInfo": generic_info,
        "textStats": {
            "pageCount": page_count,
            "characterCount": len(text),
            "hasExtractedText": bool(text.strip()),
        },
        "extractedAtClient": utc_now_iso(),
    }


def run_local_ocr(pdf_bytes: bytes) -> str:
    try:
        import fitz
        import easyocr
        import numpy as np
    except ImportError:
        raise RuntimeError("Missing PyMuPDF or easyocr. Install with: py -3 -m pip install PyMuPDF easyocr")
    
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    reader = easyocr.Reader(['en'])
    text = ""
    for page in doc:
        pix = page.get_pixmap()
        img = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.h, pix.w, pix.n)
        if pix.n == 4:
            import cv2
            img = cv2.cvtColor(img, cv2.COLOR_RGBA2BGR)
            
        results = reader.readtext(img, detail=0)
        text += " ".join(results) + "\n\n"
        
    return text.strip()


def analyze_pdf_bytes(pdf_bytes: bytes, file_name: str) -> dict[str, Any]:
    text, page_count = read_pdf_text(pdf_bytes)

    if not text.strip():
        try:
            print(f"Running OCR on {file_name}...")
            text = run_local_ocr(pdf_bytes)
        except Exception as exc:
            local_result = build_local_extraction("", file_name, page_count)
            local_result["status"] = "needs_ocr"
            local_result["errorMessage"] = f"OCR failed: {exc}"
            return local_result

    local_result = build_local_extraction(text, file_name, page_count)
    return local_result


def initialize_firebase() -> None:
    """No-op: REST client is initialized lazily on first use."""
    _get_firebase()


def iter_uploaded_documents(account_id: str | None = None, include_completed: bool = False) -> Iterable[UploadedDocument]:
    firebase = _get_firebase()
    accounts = firebase.get("accounts") or {}
    for current_account_id, account_payload in accounts.items():
        if account_id and current_account_id != account_id:
            continue
        uploaded = (account_payload or {}).get("uploadedDocuments") or {}
        for document_id, document_payload in uploaded.items():
            if not isinstance(document_payload, dict):
                continue
            extraction_status = (document_payload.get("extraction") or {}).get("status")
            processing_status = document_payload.get("processingStatus")
            if not include_completed and extraction_status == "completed":
                continue
            if not include_completed and processing_status == "extraction_completed":
                continue
            yield UploadedDocument(current_account_id, document_id, document_payload)


def save_extraction(document: UploadedDocument, extraction: dict[str, Any]) -> None:
    firebase = _get_firebase()
    doc_path = f"accounts/{document.account_id}/uploadedDocuments/{document.document_id}"
    firebase.update(doc_path, {
        "processingStatus": "extraction_completed" if extraction.get("status") == "completed" else extraction.get("status", "extraction_failed"),
        "extraction": extraction,
        "extractedAtClient": utc_now_iso(),
    })
    extraction_path = f"accounts/{document.account_id}/documentExtractions/{document.document_id}"
    firebase.set(extraction_path, {
        "fileName": document.payload.get("fileName", ""),
        "documentId": document.document_id,
        "uploadedDocumentPath": f"accounts/{document.account_id}/uploadedDocuments/{document.document_id}",
        "extraction": extraction,
        "updatedAtClient": utc_now_iso(),
    })


def mark_extraction_failed(document: UploadedDocument, error: Exception) -> None:
    firebase = _get_firebase()
    error_payload = {
        "status": "extraction_failed",
        "source": "document_extractor.py",
        "errorMessage": str(error),
        "extractedAtClient": utc_now_iso(),
    }
    firebase.update(
        f"accounts/{document.account_id}/uploadedDocuments/{document.document_id}",
        {
            "processingStatus": "extraction_failed",
            "extraction": error_payload,
            "extractedAtClient": utc_now_iso(),
        }
    )


def process_uploaded_document(document: UploadedDocument) -> bool:
    file_name = document.payload.get("fileName", document.document_id)
    file_type = str(document.payload.get("fileType", "")).lower()
    if not file_name.lower().endswith(".pdf") and "pdf" not in file_type:
        return False

    pdf_bytes = decode_base64_document(document.payload.get("base64Data", ""))
    extraction = analyze_pdf_bytes(pdf_bytes, file_name)
    save_extraction(document, extraction)
    return True


def process_once(account_id: str | None = None, include_completed: bool = False) -> int:
    initialize_firebase()
    processed = 0
    for document in iter_uploaded_documents(account_id=account_id, include_completed=include_completed):
        try:
            if process_uploaded_document(document):
                processed += 1
                print(f"Extracted {document.account_id}/{document.document_id}: {document.payload.get('fileName', '')}")
        except Exception as exc:
            mark_extraction_failed(document, exc)
            print(f"Failed {document.account_id}/{document.document_id}: {exc}", file=sys.stderr)
    return processed


def process_local_pdf(path: Path, print_json: bool = False) -> int:
    extraction = analyze_pdf_bytes(path.read_bytes(), path.name)
    if print_json:
        print(json.dumps(extraction, indent=2, ensure_ascii=True))
    else:
        print(f"{path.name}: {extraction.get('documentType')} ({extraction.get('status')})")
        print(json.dumps(extraction.get("importantInfo", {}), indent=2, ensure_ascii=True))
    return 0


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Extract important fields from Firebase PDF uploads.")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--once", action="store_true", help="Process matching Firebase uploads once and exit.")
    mode.add_argument("--watch", action="store_true", help="Poll Firebase for pending PDF uploads.")
    mode.add_argument("--local-pdf", type=Path, help="Analyze a local PDF file without Firebase.")
    parser.add_argument("--account-id", help="Only process one Firebase account UID.")
    parser.add_argument("--include-completed", action="store_true", help="Reprocess documents already marked completed.")
    parser.add_argument("--interval", type=int, default=30, help="Polling interval in seconds for --watch.")
    parser.add_argument("--print-json", action="store_true", help="Print full JSON for --local-pdf.")
    return parser.parse_args()


def main() -> int:
    args = parse_args()

    if args.local_pdf:
        return process_local_pdf(args.local_pdf, print_json=args.print_json)

    if args.once:
        processed = process_once(account_id=args.account_id, include_completed=args.include_completed)
        print(f"Processed {processed} PDF document(s).")
        return 0

    while True:
        processed = process_once(account_id=args.account_id, include_completed=args.include_completed)
        if processed > 0:
            print(f"Processed {processed} PDF document(s). Exiting loop.")
            break
        print(f"Waiting for new document... Checking again in {args.interval}s.")
        time.sleep(max(5, args.interval))


if __name__ == "__main__":
    raise SystemExit(main())