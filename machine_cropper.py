"""Crop named machine drawings from plant or factory floor-map images.

Examples:
    py -3 machine_cropper.py "floor-map.png" --output cropped_machines --debug
    py -3 machine_cropper.py "floor-map.png" --machine-list machines.txt
    py -3 machine_cropper.py "floor-map.png" --only "Pelletizing Extruder"

For different floor maps, the auto/generic path uses OCR so it can read
machine labels, then searches near each label for the machine drawing. Install
the Python packages from requirements.txt and install the Tesseract OCR
application. If Tesseract is not on PATH, this script checks common Windows
install locations, or you can pass its exe path with --tesseract.
"""

from __future__ import annotations

import argparse
import base64
import csv
import json
import math
import os
import re
import shutil
import sys
import time
from collections import defaultdict
from dataclasses import dataclass
from difflib import SequenceMatcher
from pathlib import Path
from typing import Iterable

try:
    import requests
except ImportError:
    pass

try:
    import cv2
    import numpy as np
except ImportError as exc:  # pragma: no cover - depends on local environment
    missing = exc.name or "OpenCV/NumPy"
    raise SystemExit(
        f"Missing dependency: {missing}. Install dependencies with:\n"
        f"    py -3 -m pip install -r requirements.txt"
    ) from exc


BASE_IMAGE_SIZE = (1002, 701)
BASE_SAMPLE_FRAME = (0, 133, 1000, 568)
COMMON_TESSERACT_PATHS = (
    r"C:\Program Files\Tesseract-OCR\tesseract.exe",
    r"C:\Program Files (x86)\Tesseract-OCR\tesseract.exe",
)


@dataclass(frozen=True)
class CropTarget:
    name: str
    crop: tuple[int, int, int, int]
    source: str
    label_box: tuple[int, int, int, int] | None = None
    detected_text: str = ""


@dataclass(frozen=True)
class MachineInfo:
    name: str
    hint: str = "context"


@dataclass(frozen=True)
class OCRWord:
    text: str
    box: tuple[int, int, int, int]
    confidence: float
    line_key: tuple[int, int, int, int]
    orientation: int


@dataclass(frozen=True)
class OCRLabel:
    text: str
    box: tuple[int, int, int, int]
    confidence: float
    orientation: int


@dataclass(frozen=True)
class VisualCandidate:
    box: tuple[int, int, int, int]
    direction: str
    score: float


@dataclass(frozen=True)
class RoomCropTarget:
    name: str
    crop: tuple[int, int, int, int]
    label_box: tuple[int, int, int, int] | None = None
    detected_text: str = ""
    source: str = "room"


KNOWN_MACHINES = [
    MachineInfo("Pelletizing Extruder", "below"),
    MachineInfo("Die Facing Cutter", "below"),
    MachineInfo("Water Cooling Tunnel", "below"),
    MachineInfo("Storage Barrel", "below"),
    MachineInfo("Blow Film Extruder", "left"),
    MachineInfo("Heat Sealing & Heat Cutting Machine", "right"),
    MachineInfo("Flexographic Printing Machine", "above"),
    MachineInfo("Rollers", "above"),
    MachineInfo("Soft Loop & Handle Making Machine", "right"),
    MachineInfo("Liquid Blending Machine", "right"),
    MachineInfo("Centrifuge", "right"),
    MachineInfo("Blender", "right"),
]


# Calibrated machine-only crop boxes for the original sample image. This is now
# only a fallback when generic OCR is not available or when --method sample is
# requested.
SAMPLE_LAYOUT_TARGETS = [
    CropTarget("Pelletizing Extruder", (357, 176, 60, 56), "sample-layout"),
    CropTarget("Die Facing Cutter", (431, 176, 58, 55), "sample-layout"),
    CropTarget("Water Cooling Tunnel", (499, 183, 121, 49), "sample-layout"),
    CropTarget("Storage Barrel", (640, 185, 77, 79), "sample-layout"),
    CropTarget("Blow Film Extruder", (640, 256, 70, 48), "sample-layout"),
    CropTarget("Heat Sealing & Heat Cutting Machine", (451, 314, 54, 91), "sample-layout"),
    CropTarget("Flexographic Printing Machine", (533, 330, 85, 66), "sample-layout"),
    CropTarget("Rollers", (661, 321, 51, 66), "sample-layout"),
    CropTarget("Soft Loop & Handle Making Machine", (443, 420, 72, 70), "sample-layout"),
    CropTarget("Liquid Blending Machine", (284, 188, 55, 60), "sample-layout"),
    CropTarget("Centrifuge", (282, 275, 42, 95), "sample-layout"),
    CropTarget("Blender", (276, 389, 49, 45), "sample-layout"),
]


MACHINE_KEYWORDS = {
    "agitator",
    "analyzer",
    "autoclave",
    "barrel",
    "blender",
    "boiler",
    "chiller",
    "cnc",
    "compressor",
    "conveyor",
    "cooler",
    "cutter",
    "dryer",
    "elevator",
    "equipment",
    "extruder",
    "fan",
    "feeder",
    "filler",
    "furnace",
    "generator",
    "grinder",
    "gauge",
    "heater",
    "injector",
    "kiln",
    "labeler",
    "labeller",
    "laminator",
    "lathe",
    "machine",
    "mill",
    "mixer",
    "molder",
    "moulder",
    "oven",
    "packer",
    "palletizer",
    "press",
    "printer",
    "printing",
    "pump",
    "reactor",
    "roller",
    "rollers",
    "separator",
    "tank",
    "tester",
    "tunnel",
    "washer",
    "winder",
    "wrapper",
}

MACHINE_PHRASES = {
    "assembly line",
    "blow film",
    "cooling tunnel",
    "cutting machine",
    "die facing",
    "filling machine",
    "heat sealing",
    "injection molding",
    "injection moulding",
    "labeling machine",
    "labelling machine",
    "packing machine",
    "storage barrel",
    "vertical flammability",
}

FACILITY_WORDS = {
    "area",
    "bay",
    "building",
    "department",
    "exit",
    "hall",
    "laboratory",
    "legend",
    "office",
    "packaging",
    "plant",
    "room",
    "section",
    "storage",
    "warehouse",
    "washroom",
    "waste",
}

FACILITY_PHRASES = {
    "control room",
    "emergency exit",
    "emergency kit",
    "fire alarm",
    "fire extinguisher",
    "in process materials storage area",
    "logistics office",
    "materials handling section",
    "packaging",
    "processing department",
    "quality assurance",
    "quality control",
    "quality control laboratory",
    "raw materials storage area",
    "visitor change over room",
    "waste area",
}


def slugify(text: str) -> str:
    text = text.strip().lower().replace("&", "and")
    text = re.sub(r"[^a-z0-9]+", "_", text)
    return re.sub(r"_+", "_", text).strip("_") or "machine"


def unique_png_file_name(name: str, used_names: dict[str, int]) -> str:
    slug = slugify(name)
    used_names[slug] = used_names.get(slug, 0) + 1
    suffix = "" if used_names[slug] == 1 else f"_{used_names[slug]}"
    return f"{slug}{suffix}.png"


def normalize_text(text: str) -> str:
    text = text.lower().replace("&", "and")
    return re.sub(r"[^a-z0-9]+", " ", text).strip()


def clean_ocr_text(text: str) -> str:
    text = text.replace("|", "I")
    text = re.sub(r"[^A-Za-z0-9&()/ -]+", " ", text)
    text = re.sub(r"\s+", " ", text).strip(" -")
    return text


def display_name(text: str) -> str:
    text = clean_ocr_text(text)
    if not text:
        return "Machine"
    small_words = {"and", "of", "in", "to", "for", "the"}
    words = []
    for index, word in enumerate(text.replace("&", " & ").split()):
        if word == "&":
            words.append("&")
        elif index > 0 and word.lower() in small_words:
            words.append(word.lower())
        else:
            words.append(word[:1].upper() + word[1:].lower())
    return " ".join(words)


def has_machine_signal(text: str) -> bool:
    normalized = normalize_text(text)
    if not normalized:
        return False
    tokens = set(normalized.split())
    return bool(tokens & MACHINE_KEYWORDS) or any(phrase in normalized for phrase in MACHINE_PHRASES)


def is_facility_label(text: str) -> bool:
    normalized = normalize_text(text)
    if not normalized:
        return True
    if normalized in FACILITY_PHRASES:
        return True
    if any(phrase in normalized for phrase in FACILITY_PHRASES) and not has_machine_signal(normalized):
        return True
    tokens = set(normalized.split())
    return bool(tokens) and tokens <= FACILITY_WORDS


# Legend/icon captions and other non-room chrome that should never be treated
# as a room name, even though they are short, clean, alphabetic text.
NON_ROOM_LABELS = {
    "legend",
    "fire extinguisher",
    "fire alarm",
    "emergency exit",
    "emergency kit",
    "n",
    "s",
    "e",
    "w",
}


def looks_like_room_label(text: str) -> bool:
    """True if text plausibly names a room/area on *any* floor plan.

    Unlike is_facility_label, this does not require the text to match a
    fixed factory vocabulary (e.g. "office", "storage"). Any short, clean,
    alphabetic phrase that isn't a known machine name or legend/icon caption
    is treated as a candidate room label. This lets arbitrary layouts (e.g.
    a school with "Classroom 1", "Staff Room", "Reception") be recognized,
    not just the bioplastics-factory rooms this script was first tuned on.
    """
    normalized = normalize_text(text)
    if not normalized:
        return False
    if len(normalized) < 3:
        return False
    if not re.search(r"[a-z]", normalized):
        return False
    word_count = len(normalized.split())
    if word_count == 0 or word_count > 6:
        return False
    if normalized in NON_ROOM_LABELS:
        return False
    # Don't let a machine-equipment caption get treated as the room's name.
    if has_machine_signal(normalized):
        return False
    return True


def is_useful_label(text: str) -> bool:
    normalized = normalize_text(text)
    if len(normalized) < 3:
        return False
    if not re.search(r"[a-z]", normalized):
        return False
    if len(normalized.split()) > 8:
        return False
    return not is_facility_label(text)


def best_name_match(text: str, names: Iterable[str], threshold: float) -> str | None:
    normalized = normalize_text(text)
    if not normalized:
        return None

    best_score = 0.0
    best_name: str | None = None
    for name in names:
        known = normalize_text(name)
        if not known:
            continue
        if normalized in known or known in normalized:
            return name
        score = SequenceMatcher(None, normalized, known).ratio()
        if score > best_score:
            best_score = score
            best_name = name

    return best_name if best_name and best_score >= threshold else None


def canonical_machine_name(
    text: str,
    custom_machine_names: Iterable[str] = (),
    accept_all_labels: bool = False,
) -> tuple[str, str] | None:
    """Return (canonical_name, hint) when OCR text looks like a machine label."""

    text = clean_ocr_text(text)
    if not is_useful_label(text):
        return None

    custom_match = best_name_match(text, custom_machine_names, threshold=0.72)
    if custom_match:
        return custom_match, "context"

    known_match = best_name_match(text, (item.name for item in KNOWN_MACHINES), threshold=0.72)
    if known_match:
        hint = next((item.hint for item in KNOWN_MACHINES if item.name == known_match), "context")
        return known_match, hint

    if has_machine_signal(text):
        return display_name(text), "context"

    if accept_all_labels:
        return display_name(text), "context"

    return None


def clipped_box(
    x: float,
    y: float,
    w: float,
    h: float,
    image_w: int,
    image_h: int,
) -> tuple[int, int, int, int]:
    left = max(0, int(round(x)))
    top = max(0, int(round(y)))
    right = min(image_w, int(round(x + w)))
    bottom = min(image_h, int(round(y + h)))
    return left, top, max(1, right - left), max(1, bottom - top)


def expand_box(
    box: tuple[int, int, int, int],
    padding: int,
    image_w: int,
    image_h: int,
) -> tuple[int, int, int, int]:
    x, y, w, h = box
    return clipped_box(x - padding, y - padding, w + padding * 2, h + padding * 2, image_w, image_h)


def scale_sample_box(box: tuple[int, int, int, int], image_w: int, image_h: int) -> tuple[int, int, int, int]:
    base_w, base_h = BASE_IMAGE_SIZE
    x, y, w, h = box
    return clipped_box(
        x * image_w / base_w,
        y * image_h / base_h,
        w * image_w / base_w,
        h * image_h / base_h,
        image_w,
        image_h,
    )


def detect_sample_frame(image: np.ndarray) -> tuple[int, int, int, int] | None:
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    dark = gray < 80
    row_darkness = np.mean(dark, axis=1)
    col_darkness = np.mean(dark, axis=0)

    rows = np.where(row_darkness > 0.45)[0]
    cols = np.where(col_darkness > 0.35)[0]
    if rows.size == 0 or cols.size == 0:
        return None

    top = int(rows[0])
    bottom = int(rows[-1])
    left = int(cols[0])
    right = int(cols[-1])
    image_h, image_w = image.shape[:2]
    width = right - left + 1
    height = bottom - top + 1
    if width < image_w * 0.72 or height < image_h * 0.55:
        return None
    return left, top, width, height


def map_sample_box_to_frame(
    box: tuple[int, int, int, int],
    target_frame: tuple[int, int, int, int],
    image_w: int,
    image_h: int,
) -> tuple[int, int, int, int]:
    base_x, base_y, base_w, base_h = BASE_SAMPLE_FRAME
    target_x, target_y, target_w, target_h = target_frame
    x, y, w, h = box
    scale_x = target_w / base_w
    scale_y = target_h / base_h
    return clipped_box(
        target_x + (x - base_x) * scale_x,
        target_y + (y - base_y) * scale_y,
        w * scale_x,
        h * scale_y,
        image_w,
        image_h,
    )


def looks_like_sample_layout(image: np.ndarray) -> bool:
    image_h, image_w = image.shape[:2]
    frame = detect_sample_frame(image)
    if frame is None:
        return False
    _, _, frame_w, frame_h = frame
    _, _, base_w, base_h = BASE_SAMPLE_FRAME
    if abs((frame_w / frame_h) - (base_w / base_h)) >= 0.08:
        return False

    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    anchors = [
        map_sample_box_to_frame((249, 134, 597, 423), frame, image_w, image_h),
        map_sample_box_to_frame((356, 142, 63, 30), frame, image_w, image_h),
        map_sample_box_to_frame((640, 151, 80, 23), frame, image_w, image_h),
        map_sample_box_to_frame((614, 427, 198, 122), frame, image_w, image_h),
    ]
    dark_scores = []
    for x, y, w, h in anchors:
        crop = gray[y : y + h, x : x + w]
        if crop.size == 0:
            return False
        dark_scores.append(float(np.mean(crop < 120)))
    return dark_scores[0] > 0.035 and all(score > 0.01 for score in dark_scores[1:])


def tesseract_candidate_paths(command: str | None = None) -> list[str]:
    candidates: list[str] = []
    if command:
        candidates.append(command)
    found_on_path = shutil.which("tesseract")
    if found_on_path:
        candidates.append(found_on_path)

    for env_name in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
        base = os.environ.get(env_name)
        if base:
            candidates.append(str(Path(base) / "Tesseract-OCR" / "tesseract.exe"))
    candidates.extend(COMMON_TESSERACT_PATHS)

    unique: list[str] = []
    for candidate in candidates:
        if candidate and candidate not in unique:
            unique.append(candidate)
    return unique


def configure_tesseract(command: str | None) -> None:
    try:
        import pytesseract
    except ImportError as exc:
        if not command:
            return
        raise SystemExit(
            "pytesseract is not installed. Run: py -3 -m pip install -r requirements.txt"
        ) from exc

    if command:
        pytesseract.pytesseract.tesseract_cmd = command
        return

    if shutil.which("tesseract"):
        return

    for candidate in tesseract_candidate_paths():
        if Path(candidate).is_file():
            pytesseract.pytesseract.tesseract_cmd = candidate
            return


def tesseract_status() -> tuple[bool, str]:
    try:
        import pytesseract
    except ImportError:
        return False, "pytesseract is not installed"

    configured = getattr(pytesseract.pytesseract, "tesseract_cmd", "")
    if shutil.which("tesseract") is None:
        if configured in {"", "tesseract"}:
            checked = ", ".join(tesseract_candidate_paths())
            return False, f"Tesseract OCR was not found. Checked: {checked}"
        if not Path(configured).is_file():
            return False, f"Tesseract OCR path does not exist: {configured}"

    try:
        pytesseract.get_tesseract_version()
    except Exception as exc:  # pragma: no cover - depends on local Tesseract
        return False, str(exc)
    return True, "ready"


def rotate_image(image: np.ndarray, angle: int) -> np.ndarray:
    if angle == 0:
        return image
    if angle == 90:
        return cv2.rotate(image, cv2.ROTATE_90_CLOCKWISE)
    if angle == 180:
        return cv2.rotate(image, cv2.ROTATE_180)
    if angle == 270:
        return cv2.rotate(image, cv2.ROTATE_90_COUNTERCLOCKWISE)
    raise ValueError(f"Unsupported rotation angle: {angle}")


def map_point_to_original(rx: float, ry: float, angle: int, image_w: int, image_h: int) -> tuple[float, float]:
    if angle == 0:
        return rx, ry
    if angle == 90:
        return ry, image_h - rx
    if angle == 180:
        return image_w - rx, image_h - ry
    if angle == 270:
        return image_w - ry, rx
    raise ValueError(f"Unsupported rotation angle: {angle}")


def map_box_to_original(
    box: tuple[float, float, float, float],
    angle: int,
    image_w: int,
    image_h: int,
) -> tuple[int, int, int, int]:
    x, y, w, h = box
    points = [
        map_point_to_original(x, y, angle, image_w, image_h),
        map_point_to_original(x + w, y, angle, image_w, image_h),
        map_point_to_original(x, y + h, angle, image_w, image_h),
        map_point_to_original(x + w, y + h, angle, image_w, image_h),
    ]
    xs = [point[0] for point in points]
    ys = [point[1] for point in points]
    return clipped_box(min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys), image_w, image_h)


def preprocess_for_ocr(image: np.ndarray, scale: float) -> np.ndarray:
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    if scale != 1.0:
        gray = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    gray = cv2.GaussianBlur(gray, (3, 3), 0)
    _, binary = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    return binary


def parse_confidence(value: object) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return -1.0


def ocr_words_for_orientation(
    image: np.ndarray,
    angle: int,
    min_confidence: float,
    scale: float,
) -> list[OCRWord]:
    try:
        import pytesseract
    except ImportError:
        return []

    image_h, image_w = image.shape[:2]
    rotated = rotate_image(image, angle)
    prepared = preprocess_for_ocr(rotated, scale=scale)
    config = "--oem 3 --psm 11 -c preserve_interword_spaces=1"

    try:
        data = pytesseract.image_to_data(prepared, output_type=pytesseract.Output.DICT, config=config)
    except Exception:
        return []

    words: list[OCRWord] = []
    for index, raw_text in enumerate(data.get("text", [])):
        text = clean_ocr_text(str(raw_text))
        confidence = parse_confidence(data.get("conf", [])[index])
        if not text or confidence < min_confidence:
            continue

        x = float(data["left"][index]) / scale
        y = float(data["top"][index]) / scale
        w = float(data["width"][index]) / scale
        h = float(data["height"][index]) / scale
        box = map_box_to_original((x, y, w, h), angle, image_w, image_h)
        line_key = (
            angle,
            int(data.get("block_num", [0])[index]),
            int(data.get("par_num", [0])[index]),
            int(data.get("line_num", [0])[index]),
        )
        words.append(OCRWord(text=text, box=box, confidence=confidence, line_key=line_key, orientation=angle))

    return words


def union_many_boxes(boxes: Iterable[tuple[int, int, int, int]]) -> tuple[int, int, int, int]:
    boxes = list(boxes)
    left = min(x for x, _, _, _ in boxes)
    top = min(y for _, y, _, _ in boxes)
    right = max(x + w for x, _, w, _ in boxes)
    bottom = max(y + h for _, y, _, h in boxes)
    return left, top, right - left, bottom - top


def words_to_lines(words: list[OCRWord]) -> list[OCRLabel]:
    grouped: dict[tuple[int, int, int, int], list[OCRWord]] = defaultdict(list)
    for word in words:
        grouped[word.line_key].append(word)

    lines: list[OCRLabel] = []
    for group in grouped.values():
        group = sorted(group, key=lambda item: (item.box[1], item.box[0]))
        text = clean_ocr_text(" ".join(word.text for word in group))
        if not text:
            continue
        box = union_many_boxes(word.box for word in group)
        confidence = sum(word.confidence for word in group) / len(group)
        orientation = group[0].orientation
        lines.append(OCRLabel(text=text, box=box, confidence=confidence, orientation=orientation))
    return sorted(lines, key=lambda item: (item.orientation, item.box[1], item.box[0]))


def interval_overlap(a_start: int, a_end: int, b_start: int, b_end: int) -> int:
    return max(0, min(a_end, b_end) - max(a_start, b_start))


def line_belongs_to_cluster(line: OCRLabel, cluster: list[OCRLabel]) -> bool:
    if not cluster or line.orientation != cluster[0].orientation:
        return False

    cluster_box = union_many_boxes(item.box for item in cluster)
    cx, cy, cw, ch = cluster_box
    lx, ly, lw, lh = line.box
    vertical_gap = ly - (cy + ch)
    if vertical_gap < -max(ch, lh) * 0.45:
        return False
    if vertical_gap > max(12, min(ch, lh) * 1.6):
        return False

    overlap = interval_overlap(cx, cx + cw, lx, lx + lw)
    min_width = max(1, min(cw, lw))
    center_distance = abs((cx + cw / 2) - (lx + lw / 2))
    return overlap / min_width >= 0.18 or center_distance <= max(cw, lw) * 0.55


def merge_lines_to_labels(lines: list[OCRLabel]) -> list[OCRLabel]:
    clusters: list[list[OCRLabel]] = []
    for line in lines:
        placed = False
        for cluster in clusters:
            if line_belongs_to_cluster(line, cluster):
                cluster.append(line)
                placed = True
                break
        if not placed:
            clusters.append([line])

    labels: list[OCRLabel] = []
    for cluster in clusters:
        cluster = sorted(cluster, key=lambda item: (item.box[1], item.box[0]))
        text = clean_ocr_text(" ".join(item.text for item in cluster))
        if not text:
            continue
        box = union_many_boxes(item.box for item in cluster)
        confidence = sum(item.confidence for item in cluster) / len(cluster)
        orientation = cluster[0].orientation
        labels.append(OCRLabel(text=text, box=box, confidence=confidence, orientation=orientation))
    return labels


def dedupe_ocr_labels(labels: list[OCRLabel]) -> list[OCRLabel]:
    kept: list[OCRLabel] = []
    for label in sorted(labels, key=lambda item: item.confidence, reverse=True):
        normalized = normalize_text(label.text)
        duplicate = False
        for old in kept:
            same_text = normalized == normalize_text(old.text)
            same_place = intersection_over_union(label.box, old.box) > 0.35
            if same_place and (same_text or normalized in normalize_text(old.text) or normalize_text(old.text) in normalized):
                duplicate = True
                break
        if not duplicate:
            kept.append(label)
    return sorted(kept, key=lambda item: (item.box[1], item.box[0]))


_EASYOCR_READER = None

def ocr_labels_from_image(
    image: np.ndarray,
    min_confidence: float,
    read_rotated_text: bool,
) -> list[OCRLabel]:
    try:
        import easyocr
    except ImportError:
        return []
    
    global _EASYOCR_READER
    if _EASYOCR_READER is None:
        try:
            import torch
            use_gpu = torch.cuda.is_available()
        except ImportError:
            use_gpu = False
        _EASYOCR_READER = easyocr.Reader(['en'], gpu=use_gpu)
        
    image_h, image_w = image.shape[:2]
    max_dim = max(image_w, image_h)
    
    # HF Spaces memory optimization: constrain maximum scale to prevent OOM
    if max_dim > 3500:
        scale = 3500.0 / max_dim
    else:
        scale = 2.0 if max_dim < 1800 else 1.4
        
    angles = [0, 90, 270] if read_rotated_text else [0]
    
    labels: list[OCRLabel] = []
    
    for angle in angles:
        rotated = rotate_image(image, angle)
        if scale != 1.0:
            rotated = cv2.resize(rotated, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
            
        results = _EASYOCR_READER.readtext(rotated)
        for (bbox, text, prob) in results:
            text = clean_ocr_text(text)
            if not text or prob * 100.0 < min_confidence:
                continue
                
            xs = [p[0] for p in bbox]
            ys = [p[1] for p in bbox]
            
            x = min(xs) / scale
            y = min(ys) / scale
            w = (max(xs) - min(xs)) / scale
            h = (max(ys) - min(ys)) / scale
            
            box = map_box_to_original((x, y, w, h), angle, image_w, image_h)
            labels.append(OCRLabel(text=text, box=box, confidence=prob * 100.0, orientation=angle))

    return dedupe_ocr_labels(labels)


def find_label_boxes(image: np.ndarray) -> list[tuple[int, int, int, int]]:
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    _, dark = cv2.threshold(gray, 210, 255, cv2.THRESH_BINARY_INV)
    contours, _ = cv2.findContours(dark, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    image_h, image_w = gray.shape
    boxes: list[tuple[int, int, int, int]] = []
    for contour in contours:
        x, y, w, h = cv2.boundingRect(contour)
        if w < 18 or h < 12:
            continue
        if w > image_w * 0.32 or h > image_h * 0.22:
            continue
        if w * h < 250:
            continue
        if not has_rectangular_border(gray, x, y, w, h):
            continue
        boxes.append((x, y, w, h))

    return non_max_suppression(boxes)


def has_rectangular_border(gray: np.ndarray, x: int, y: int, w: int, h: int) -> bool:
    if w < 2 or h < 2:
        return False

    crop = gray[y : y + h, x : x + w]
    top = crop[0:2, :]
    bottom = crop[-2:, :]
    left = crop[:, 0:2]
    right = crop[:, -2:]
    border_dark = np.mean(
        [
            np.mean(top < 120),
            np.mean(bottom < 120),
            np.mean(left < 120),
            np.mean(right < 120),
        ]
    )
    interior = crop[2:-2, 2:-2] if w > 4 and h > 4 else crop
    interior_light = np.mean(interior > 170)
    return border_dark > 0.22 and interior_light > 0.58


def non_max_suppression(boxes: Iterable[tuple[int, int, int, int]]) -> list[tuple[int, int, int, int]]:
    kept: list[tuple[int, int, int, int]] = []
    for box in sorted(boxes, key=lambda item: item[2] * item[3]):
        if all(intersection_over_union(box, old) < 0.55 for old in kept):
            kept.append(box)
    return sorted(kept, key=lambda item: (item[1], item[0]))


def intersection_over_union(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    left = max(ax, bx)
    top = max(ay, by)
    right = min(ax + aw, bx + bw)
    bottom = min(ay + ah, by + bh)
    inter = max(0, right - left) * max(0, bottom - top)
    if inter == 0:
        return 0.0
    union = aw * ah + bw * bh - inter
    return inter / union


def ocr_box(image: np.ndarray, box: tuple[int, int, int, int]) -> str:
    ready, _ = tesseract_status()
    if not ready:
        try:
            import easyocr
            global _EASYOCR_READER
            if _EASYOCR_READER is None:
                try:
                    import torch
                    use_gpu = torch.cuda.is_available()
                except ImportError:
                    use_gpu = False
                _EASYOCR_READER = easyocr.Reader(['en'], gpu=use_gpu)
                
            x, y, w, h = box
            crop = image[y : y + h, x : x + w]
            gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
            gray = cv2.copyMakeBorder(gray, 10, 10, 10, 10, cv2.BORDER_CONSTANT, value=255)
            gray = cv2.resize(gray, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)
            
            results = _EASYOCR_READER.readtext(gray)
            candidates = []
            for (bbox, text, prob) in results:
                text = clean_ocr_text(text)
                if text:
                    candidates.append(text)
            if not candidates:
                return ""
            return max(candidates, key=lambda value: (len(normalize_text(value)), machine_score(value)))
        except ImportError:
            return ""

    try:
        import pytesseract
    except ImportError:
        return ""

    x, y, w, h = box
    crop = image[y : y + h, x : x + w]
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    gray = cv2.copyMakeBorder(gray, 10, 10, 10, 10, cv2.BORDER_CONSTANT, value=255)
    gray = cv2.resize(gray, None, fx=4, fy=4, interpolation=cv2.INTER_CUBIC)
    _, gray = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)

    candidates: list[str] = []
    rotations = [gray]
    if h > w * 1.2:
        rotations.extend(
            [
                cv2.rotate(gray, cv2.ROTATE_90_CLOCKWISE),
                cv2.rotate(gray, cv2.ROTATE_90_COUNTERCLOCKWISE),
            ]
        )

    configs = [
        "--oem 3 --psm 6",
        "--oem 3 --psm 7",
        "--oem 3 --psm 11",
    ]
    for candidate in rotations:
        for config in configs:
            try:
                text = pytesseract.image_to_string(candidate, config=config)
            except Exception:
                continue
            text = clean_ocr_text(text)
            if text:
                candidates.append(text)

    if not candidates:
        return ""

    return max(candidates, key=lambda value: (len(normalize_text(value)), machine_score(value)))


def ocr_labels_from_label_boxes(image: np.ndarray, min_confidence: float) -> list[OCRLabel]:
    ready, _ = tesseract_status()
    if not ready:
        return []

    labels: list[OCRLabel] = []
    for box in find_label_boxes(image):
        text = ocr_box(image, box)
        if not text:
            continue
        labels.append(
            OCRLabel(
                text=text,
                box=box,
                confidence=max(1.0, min_confidence),
                orientation=0,
            )
        )
    return dedupe_ocr_labels(labels)


def machine_score(text: str) -> int:
    normalized = normalize_text(text)
    return sum(word in normalized for word in MACHINE_KEYWORDS)


def search_regions_for_label(
    label_box: tuple[int, int, int, int],
    image_w: int,
    image_h: int,
    search_scale: float,
) -> list[tuple[str, tuple[int, int, int, int]]]:
    x, y, w, h = label_box
    min_side = max(52.0, min(image_w, image_h) * 0.035)
    horizontal = max(w * (search_scale + 0.8), min_side * 2.2)
    vertical = max(h * (search_scale + 1.2), min_side * 1.6)
    side_width = max(w * (search_scale + 1.5), min_side * 2.0)
    side_height = max(h * (search_scale + 1.4), min_side * 1.6)

    return [
        (
            "below",
            clipped_box(x + w / 2 - horizontal / 2, y + h * 0.75, horizontal, vertical, image_w, image_h),
        ),
        (
            "above",
            clipped_box(x + w / 2 - horizontal / 2, y - vertical + h * 0.25, horizontal, vertical, image_w, image_h),
        ),
        (
            "right",
            clipped_box(x + w * 0.75, y + h / 2 - side_height / 2, side_width, side_height, image_w, image_h),
        ),
        (
            "left",
            clipped_box(x - side_width + w * 0.25, y + h / 2 - side_height / 2, side_width, side_height, image_w, image_h),
        ),
        (
            "around",
            clipped_box(
                x + w / 2 - max(horizontal, side_width) / 2,
                y + h / 2 - max(vertical, side_height) / 2,
                max(horizontal, side_width),
                max(vertical, side_height),
                image_w,
                image_h,
            ),
        ),
    ]


def erase_boxes_from_mask(
    mask: np.ndarray,
    region: tuple[int, int, int, int],
    boxes: Iterable[tuple[int, int, int, int]],
    padding: int,
) -> None:
    rx, ry, rw, rh = region
    for bx, by, bw, bh in boxes:
        left = max(0, bx - padding - rx)
        top = max(0, by - padding - ry)
        right = min(rw, bx + bw + padding - rx)
        bottom = min(rh, by + bh + padding - ry)
        if left < right and top < bottom:
            mask[top:bottom, left:right] = 0


def visual_mask_for_region(image: np.ndarray, region: tuple[int, int, int, int]) -> np.ndarray:
    x, y, w, h = region
    roi = image[y : y + h, x : x + w]
    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
    dark = gray < 215
    edges = cv2.Canny(gray, 60, 160) > 0
    mask = np.where(dark | edges, 255, 0).astype("uint8")
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    return mask


def tight_box_from_mask(
    mask: np.ndarray,
    component_box: tuple[int, int, int, int],
    region: tuple[int, int, int, int],
    image_w: int,
    image_h: int,
    padding: int,
) -> tuple[int, int, int, int] | None:
    cx, cy, cw, ch = component_box
    sub = mask[cy : cy + ch, cx : cx + cw]
    points = cv2.findNonZero(sub)
    if points is None:
        return None
    tx, ty, tw, th = cv2.boundingRect(points)
    rx, ry, _, _ = region
    return clipped_box(rx + cx + tx - padding, ry + cy + ty - padding, tw + padding * 2, th + padding * 2, image_w, image_h)


def merge_nearby_boxes(
    boxes: list[tuple[int, int, int, int]],
    gap: int,
    image_w: int,
    image_h: int,
) -> list[tuple[int, int, int, int]]:
    merged = boxes[:]
    changed = True
    while changed:
        changed = False
        next_boxes: list[tuple[int, int, int, int]] = []
        used = [False] * len(merged)
        for i, box in enumerate(merged):
            if used[i]:
                continue
            current = box
            used[i] = True
            for j in range(i + 1, len(merged)):
                if used[j]:
                    continue
                if boxes_are_near(current, merged[j], gap):
                    current = union_boxes(current, merged[j], image_w, image_h)
                    used[j] = True
                    changed = True
            next_boxes.append(current)
        merged = next_boxes
    return merged


def boxes_are_near(a: tuple[int, int, int, int], b: tuple[int, int, int, int], gap: int) -> bool:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    return not (
        ax + aw + gap < bx
        or bx + bw + gap < ax
        or ay + ah + gap < by
        or by + bh + gap < ay
    )


def visual_boxes_in_region(
    image: np.ndarray,
    region: tuple[int, int, int, int],
    blocker_boxes: list[tuple[int, int, int, int]],
    padding: int,
) -> list[tuple[int, int, int, int]]:
    image_h, image_w = image.shape[:2]
    rx, ry, rw, rh = region
    mask = visual_mask_for_region(image, region)
    erase_boxes_from_mask(mask, region, blocker_boxes, padding=max(2, padding // 2))

    grouped = cv2.dilate(mask, np.ones((5, 5), np.uint8), iterations=2)
    contours, _ = cv2.findContours(grouped, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    boxes: list[tuple[int, int, int, int]] = []
    image_area = image_w * image_h

    for contour in contours:
        cx, cy, cw, ch = cv2.boundingRect(contour)
        area = cw * ch
        if area < 30:
            continue
        if area > image_area * 0.18:
            continue
        if cw > rw * 0.96 and ch < 8:
            continue
        if ch > rh * 0.96 and cw < 8:
            continue
        tight = tight_box_from_mask(mask, (cx, cy, cw, ch), region, image_w, image_h, padding)
        if tight is None:
            continue
        tx, ty, tw, th = tight
        if tw * th < 40:
            continue
        if tw > image_w * 0.75 or th > image_h * 0.75:
            continue
        if tx < rx - padding or ty < ry - padding or tx + tw > rx + rw + padding or ty + th > ry + rh + padding:
            tight = clipped_box(tx, ty, tw, th, image_w, image_h)
        boxes.append(tight)

    return merge_nearby_boxes(non_max_suppression(boxes), gap=max(8, padding * 2), image_w=image_w, image_h=image_h)


def direction_alignment(
    label_box: tuple[int, int, int, int],
    candidate_box: tuple[int, int, int, int],
    direction: str,
) -> float:
    lx, ly, lw, lh = label_box
    cx, cy, cw, ch = candidate_box
    if direction in {"above", "below", "around"}:
        overlap = interval_overlap(lx, lx + lw, cx, cx + cw)
        return overlap / max(1, min(lw, cw))
    overlap = interval_overlap(ly, ly + lh, cy, cy + ch)
    return overlap / max(1, min(lh, ch))


def direction_is_valid(
    label_box: tuple[int, int, int, int],
    candidate_box: tuple[int, int, int, int],
    direction: str,
) -> bool:
    lx, ly, lw, lh = label_box
    cx, cy, cw, ch = candidate_box
    label_center = (lx + lw / 2, ly + lh / 2)
    candidate_center = (cx + cw / 2, cy + ch / 2)
    if direction == "below":
        return candidate_center[1] >= label_center[1]
    if direction == "above":
        return candidate_center[1] <= label_center[1]
    if direction == "right":
        return candidate_center[0] >= label_center[0]
    if direction == "left":
        return candidate_center[0] <= label_center[0]
    return True


def score_visual_candidate(
    label_box: tuple[int, int, int, int],
    candidate_box: tuple[int, int, int, int],
    direction: str,
    image_area: int,
) -> float:
    if not direction_is_valid(label_box, candidate_box, direction):
        return -999.0
    if intersection_over_union(label_box, candidate_box) > 0.2:
        return -999.0

    lx, ly, lw, lh = label_box
    cx, cy, cw, ch = candidate_box
    label_center = (lx + lw / 2, ly + lh / 2)
    candidate_center = (cx + cw / 2, cy + ch / 2)
    distance = math.dist(label_center, candidate_center) / max(40.0, max(lw, lh))
    area_ratio = min((cw * ch) / max(1.0, image_area * 0.012), 1.8)
    alignment = direction_alignment(label_box, candidate_box, direction)
    direction_bonus = 0.35 if direction != "around" else 0.0
    long_line_penalty = 0.5 if max(cw / max(1, ch), ch / max(1, cw)) > 12 else 0.0
    return alignment * 2.3 + area_ratio * 1.25 + direction_bonus - distance * 0.65 - long_line_penalty


def infer_generic_machine_crop(
    image: np.ndarray,
    label_box: tuple[int, int, int, int],
    all_label_boxes: list[tuple[int, int, int, int]],
    include_label: bool,
    crop_padding: int,
    search_scale: float,
) -> tuple[int, int, int, int]:
    image_h, image_w = image.shape[:2]
    candidates: list[VisualCandidate] = []
    blockers = all_label_boxes[:]

    for direction, region in search_regions_for_label(label_box, image_w, image_h, search_scale):
        for box in visual_boxes_in_region(image, region, blockers, padding=crop_padding):
            score = score_visual_candidate(label_box, box, direction, image_w * image_h)
            if score > -100:
                candidates.append(VisualCandidate(box=box, direction=direction, score=score))

    if not candidates:
        fallback = infer_machine_crop(image, label_box, "context", include_label)
        return expand_box(fallback, crop_padding, image_w, image_h)

    best = max(candidates, key=lambda item: item.score)
    crop = expand_box(best.box, crop_padding, image_w, image_h)
    if include_label:
        crop = union_boxes(crop, label_box, image_w, image_h)
    return crop


def infer_machine_crop(
    image: np.ndarray,
    label_box: tuple[int, int, int, int],
    hint: str,
    include_label: bool,
) -> tuple[int, int, int, int]:
    image_h, image_w = image.shape[:2]
    x, y, w, h = label_box
    min_w = max(54, w)
    min_h = max(45, h)

    if hint == "below":
        rough = clipped_box(x - w * 0.15, y + h * 0.85, max(min_w, w * 1.25), max(min_h, h * 2.2), image_w, image_h)
    elif hint == "above":
        rough = clipped_box(x - w * 0.25, y - max(min_h, h * 2.2), max(min_w, w * 1.5), max(min_h, h * 2.2), image_w, image_h)
    elif hint == "left":
        rough = clipped_box(x - max(min_w, w * 1.7), y - h * 0.35, max(min_w, w * 1.7), max(min_h, h * 1.9), image_w, image_h)
    elif hint == "right":
        rough = clipped_box(x + w * 0.85, y - h * 0.45, max(min_w, w * 2.0), max(min_h, h * 2.3), image_w, image_h)
    else:
        rough = clipped_box(x - w * 0.45, y - h * 0.45, max(min_w, w * 1.9), max(min_h, h * 2.0), image_w, image_h)

    tight = tighten_to_dark_pixels(image, rough)
    if include_label:
        tight = union_boxes(tight, label_box, image_w, image_h)
    return tight


def tighten_to_dark_pixels(image: np.ndarray, box: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    x, y, w, h = box
    roi = image[y : y + h, x : x + w]
    if roi.size == 0:
        return box

    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
    non_white = gray < 238
    dark = gray < 170
    mask = np.where(non_white | dark, 255, 0).astype("uint8")
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))

    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    component_boxes: list[tuple[int, int, int, int]] = []
    for contour in contours:
        cx, cy, cw, ch = cv2.boundingRect(contour)
        area = cw * ch
        if area < 12:
            continue
        if cw > w * 0.96 and ch < 5:
            continue
        if ch > h * 0.96 and cw < 5:
            continue
        component_boxes.append((cx, cy, cw, ch))

    if not component_boxes:
        return box

    left = min(cx for cx, _, _, _ in component_boxes)
    top = min(cy for _, cy, _, _ in component_boxes)
    right = max(cx + cw for cx, _, cw, _ in component_boxes)
    bottom = max(cy + ch for _, cy, _, ch in component_boxes)
    pad = 5
    return clipped_box(x + left - pad, y + top - pad, right - left + pad * 2, bottom - top + pad * 2, image.shape[1], image.shape[0])


def union_boxes(
    a: tuple[int, int, int, int],
    b: tuple[int, int, int, int],
    image_w: int,
    image_h: int,
) -> tuple[int, int, int, int]:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    left = min(ax, bx)
    top = min(ay, by)
    right = max(ax + aw, bx + bw)
    bottom = max(ay + ah, by + bh)
    return clipped_box(left, top, right - left, bottom - top, image_w, image_h)


def detect_with_ocr(
    image: np.ndarray,
    include_label: bool,
    custom_machine_names: list[str],
    accept_all_labels: bool,
    min_confidence: float,
    crop_padding: int,
    search_scale: float,
    read_rotated_text: bool,
) -> list[CropTarget]:
    labels = ocr_labels_from_image(image, min_confidence=min_confidence, read_rotated_text=read_rotated_text)
    labels = dedupe_ocr_labels(labels + ocr_labels_from_label_boxes(image, min_confidence=min_confidence))
    if not labels:
        return []

    all_label_boxes = [label.box for label in labels]
    targets: list[CropTarget] = []
    for label in labels:
        canonical = canonical_machine_name(label.text, custom_machine_names, accept_all_labels)
        if not canonical:
            continue
        name, hint = canonical
        crop = infer_generic_machine_crop(
            image,
            label.box,
            all_label_boxes,
            include_label=include_label,
            crop_padding=crop_padding,
            search_scale=search_scale,
        )
        if crop[2] * crop[3] < 40:
            crop = infer_machine_crop(image, label.box, hint, include_label)
        targets.append(
            CropTarget(
                name=name,
                crop=crop,
                source="generic-ocr",
                label_box=label.box,
                detected_text=label.text,
            )
        )
    return unique_targets(targets)


def detect_room_boundaries(
    image: np.ndarray,
    label_box: tuple[int, int, int, int],
    crop_padding: int,
) -> tuple[int, int, int, int]:
    """Find the enclosing rectangular room boundary around a facility label.

    Rooms on factory floor plans are typically enclosed by thick black lines
    (walls).  We look for the tightest rectangular contour that fully contains
    the label.
    """
    image_h, image_w = image.shape[:2]
    lx, ly, lw, lh = label_box
    label_cx = lx + lw // 2
    label_cy = ly + lh // 2

    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)

    # Detect thick black lines (walls) – they appear as dark pixels
    _, wall_mask = cv2.threshold(gray, 80, 255, cv2.THRESH_BINARY_INV)

    # Use morphological operations to connect wall segments
    kernel_h = cv2.getStructuringElement(cv2.MORPH_RECT, (15, 3))
    kernel_v = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 15))
    walls_h = cv2.morphologyEx(wall_mask, cv2.MORPH_CLOSE, kernel_h)
    walls_v = cv2.morphologyEx(wall_mask, cv2.MORPH_CLOSE, kernel_v)
    walls = cv2.bitwise_or(walls_h, walls_v)

    # Dilate to connect nearby wall segments
    walls = cv2.dilate(walls, np.ones((5, 5), np.uint8), iterations=2)

    # Find contours of enclosed regions
    contours, hierarchy = cv2.findContours(
        walls, cv2.RETR_TREE, cv2.CHAIN_APPROX_SIMPLE
    )

    best_room: tuple[int, int, int, int] | None = None
    best_area = float("inf")

    min_room_area = max(lw * lh * 4, 2000)  # Room must be bigger than the label
    max_room_area = image_w * image_h * 0.6  # Room can't be more than 60% of image

    for contour in contours:
        x, y, w, h = cv2.boundingRect(contour)
        area = w * h

        # Filter by size
        if area < min_room_area or area > max_room_area:
            continue

        # The room must contain the label center
        if not (x <= label_cx <= x + w and y <= label_cy <= y + h):
            continue

        # Prefer the smallest enclosing room
        if area < best_area:
            best_area = area
            best_room = (x, y, w, h)

    if best_room is not None:
        return expand_box(best_room, crop_padding, image_w, image_h)

    # Fallback: search outward from the label for wall boundaries
    # Look in each direction for the nearest thick dark line
    top_bound = 0
    bottom_bound = image_h
    left_bound = 0
    right_bound = image_w

    # Probe strip padding scales with the label's own size so that, for
    # narrow labels in narrow cells (e.g. small office names like "Admin
    # Office" sitting in a ~95px-wide compartment), the sampling strip
    # doesn't extend past the cell's own thin divider line into the
    # neighboring room and average its darkness away.
    h_probe_pad = max(4, min(20, int(lw * 0.25)))
    v_probe_pad = max(4, min(20, int(lh * 0.6)))
    darkness_threshold = 140

    # Search upward from label
    for row in range(label_cy, -1, -1):
        line_darkness = np.mean(wall_mask[row, max(0, lx - h_probe_pad):min(image_w, lx + lw + h_probe_pad)])
        if line_darkness > darkness_threshold:
            top_bound = row
            break

    # Search downward from label
    for row in range(label_cy, image_h):
        line_darkness = np.mean(wall_mask[row, max(0, lx - h_probe_pad):min(image_w, lx + lw + h_probe_pad)])
        if line_darkness > darkness_threshold:
            bottom_bound = row
            break

    # Search left from label
    for col in range(label_cx, -1, -1):
        line_darkness = np.mean(wall_mask[max(0, ly - v_probe_pad):min(image_h, ly + lh + v_probe_pad), col])
        if line_darkness > darkness_threshold:
            left_bound = col
            break

    # Search right from label
    for col in range(label_cx, image_w):
        line_darkness = np.mean(wall_mask[max(0, ly - v_probe_pad):min(image_h, ly + lh + v_probe_pad), col])
        if line_darkness > darkness_threshold:
            right_bound = col
            break

    room_w = right_bound - left_bound
    room_h = bottom_bound - top_bound
    if room_w > lw * 1.2 and room_h > lh * 1.2:
        return expand_box(
            (left_bound, top_bound, room_w, room_h),
            crop_padding, image_w, image_h,
        )

    # Last resort fallback: generous crop around the label
    fallback_w = max(lw * 4, 200)
    fallback_h = max(lh * 4, 150)
    return clipped_box(
        label_cx - fallback_w // 2,
        label_cy - fallback_h // 2,
        fallback_w,
        fallback_h,
        image_w,
        image_h,
    )


def room_wall_mask(image: np.ndarray) -> np.ndarray:
    """Return a mask of likely thick grey/black room walls."""
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    wall_mask = np.where(gray < 130, 255, 0).astype("uint8")
    wall_mask = cv2.morphologyEx(wall_mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    return cv2.dilate(wall_mask, np.ones((3, 3), np.uint8), iterations=1)


def room_component_boxes(image: np.ndarray) -> list[tuple[int, int, int, int]]:
    """Find large open spaces enclosed by the wall mask.

    This catches room containers even when there is no readable room label. It
    deliberately filters out small table, storage, and equipment boxes.
    """
    image_h, image_w = image.shape[:2]
    image_area = image_w * image_h
    free_space = cv2.bitwise_not(room_wall_mask(image))
    component_count, _, stats, _ = cv2.connectedComponentsWithStats(free_space, 8)

    min_box_area = max(2500, int(image_area * 0.04))
    max_box_area = int(image_area * 0.48)
    min_w = max(45, int(image_w * 0.08))
    min_h = max(40, int(image_h * 0.08))

    boxes: list[tuple[int, int, int, int]] = []
    for component_index in range(1, component_count):
        x, y, w, h, area = (int(value) for value in stats[component_index])
        box_area = w * h
        if box_area < min_box_area or box_area > max_box_area:
            continue
        if w < min_w or h < min_h:
            continue
        if x <= 1 or y <= 1 or x + w >= image_w - 1 or y + h >= image_h - 1:
            continue

        fill_ratio = area / max(1, box_area)
        if fill_ratio < 0.35:
            continue
        boxes.append((x, y, w, h))

    return sorted(boxes, key=lambda item: (item[1], item[0]))


def should_merge_room_row(
    a: tuple[int, int, int, int],
    b: tuple[int, int, int, int],
    image_w: int,
    image_h: int,
) -> bool:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    vertical_overlap = interval_overlap(ay, ay + ah, by, by + bh)
    if vertical_overlap / max(1, min(ah, bh)) < 0.82:
        return False

    top_delta = abs(ay - by)
    bottom_delta = abs((ay + ah) - (by + bh))
    tolerance = max(8, int(min(ah, bh) * 0.16))
    if top_delta > tolerance or bottom_delta > tolerance:
        return False

    gap = max(bx - (ax + aw), ax - (bx + bw), 0)
    if gap > max(18, int(image_w * 0.03)):
        return False

    # Treat shallow same-row compartments as one room container when they are
    # split only by an internal partition. Taller blocks like the central hall
    # and right wing should remain separate containers.
    return max(ah, bh) <= image_h * 0.32


def merge_aligned_room_rows(
    boxes: list[tuple[int, int, int, int]],
    image_w: int,
    image_h: int,
) -> list[tuple[int, int, int, int]]:
    merged = boxes[:]
    changed = True
    while changed:
        changed = False
        next_boxes: list[tuple[int, int, int, int]] = []
        used = [False] * len(merged)
        for index, box in enumerate(merged):
            if used[index]:
                continue
            current = box
            used[index] = True
            for other_index in range(index + 1, len(merged)):
                if used[other_index]:
                    continue
                if should_merge_room_row(current, merged[other_index], image_w, image_h):
                    current = union_boxes(current, merged[other_index], image_w, image_h)
                    used[other_index] = True
                    changed = True
            next_boxes.append(current)
        merged = next_boxes
    return sorted(merged, key=lambda item: (item[1], item[0]))


def room_label_for_box(
    box: tuple[int, int, int, int],
    labels: list[OCRLabel],
) -> tuple[str, tuple[int, int, int, int] | None, str]:
    x, y, w, h = box
    room_center = (x + w / 2, y + h / 2)
    label_candidates: list[OCRLabel] = []
    for label in labels:
        lx, ly, lw, lh = label.box
        label_cx = lx + lw / 2
        label_cy = ly + lh / 2
        if x <= label_cx <= x + w and y <= label_cy <= y + h:
            text = clean_ocr_text(label.text)
            if looks_like_room_label(text):
                label_candidates.append(label)

    if not label_candidates:
        return "", None, ""

    def label_score(label: OCRLabel) -> float:
        lx, ly, lw, lh = label.box
        label_center = (lx + lw / 2, ly + lh / 2)
        distance = math.dist(room_center, label_center) / max(1.0, max(w, h))
        normalized = normalize_text(label.text)
        priority = 0.0
        for phrase in (
            "processing department",
            "control room",
            "materials handling section",
            "quality control laboratory",
            "quality assurance",
            "packaging",
            "storage area",
        ):
            if phrase in normalized:
                priority += 2.0
        return priority + label.confidence / 100.0 + min(len(normalized), 50) / 50.0 - distance

    best = max(
        label_candidates,
        key=label_score,
    )
    return display_name(best.text), best.box, best.text


def fallback_room_name_from_geometry(
    box: tuple[int, int, int, int],
    image_w: int,
    image_h: int,
    index: int,
) -> str:
    x, y, w, h = box
    center_x = (x + w / 2) / max(1, image_w)
    center_y = (y + h / 2) / max(1, image_h)
    relative_w = w / max(1, image_w)
    relative_h = h / max(1, image_h)

    if center_y > 0.72:
        return "Quality Control and Packaging Area"
    if center_x < 0.30 and center_y < 0.35:
        return "Control Room"
    if center_x < 0.32:
        return "Materials Handling Section"
    if center_x > 0.78:
        return "Quality Control Laboratory"
    if relative_w > 0.42 and relative_h > 0.45:
        return "Processing Department"
    return f"Room {index}"


def detect_rooms_from_wall_enclosures(
    image: np.ndarray,
    labels: list[OCRLabel],
    crop_padding: int,
) -> list[RoomCropTarget]:
    image_h, image_w = image.shape[:2]
    wall_padding = max(crop_padding + 3, 8)
    boxes = merge_aligned_room_rows(room_component_boxes(image), image_w, image_h)

    rooms: list[RoomCropTarget] = []
    used_names: dict[str, int] = {}
    for index, box in enumerate(boxes, start=1):
        crop = expand_box(box, wall_padding, image_w, image_h)
        label_name, label_box, detected_text = room_label_for_box(crop, labels)
        name = label_name or fallback_room_name_from_geometry(crop, image_w, image_h, index)
        slug = slugify(name)
        used_names[slug] = used_names.get(slug, 0) + 1
        if used_names[slug] > 1:
            name = f"{name} {used_names[slug]}"

        rooms.append(
            RoomCropTarget(
                name=name,
                crop=crop,
                label_box=label_box,
                detected_text=detected_text,
                source="wall-enclosure",
            )
        )

    return rooms


def detect_rooms_with_ocr(
    image: np.ndarray,
    min_confidence: float,
    crop_padding: int,
    read_rotated_text: bool,
) -> list[RoomCropTarget]:
    """Detect room/facility areas and crop their boundaries.

    Strategy: find every OCR'd label that plausibly names a room, then draw
    a boundary around *each one individually* by searching outward from the
    label for the nearest walls (detect_room_boundaries). This is tried
    first because it correctly separates densely-labeled layouts -- e.g. a
    "Staff Room" block subdivided into six labeled offices, or a grid of
    classrooms connected by open archways -- which a single wall-enclosed
    blob detector would otherwise merge into one oversized room or miss
    entirely (open archways break the "fully enclosed" assumption).

    Wall-enclosure blob detection (detect_rooms_from_wall_enclosures) is
    used only as a fallback, for floor plans with no readable room labels.
    """
    labels = ocr_labels_from_image(
        image, min_confidence=min_confidence, read_rotated_text=read_rotated_text,
    )
    labels = dedupe_ocr_labels(
        labels + ocr_labels_from_label_boxes(image, min_confidence=min_confidence)
    )

    rooms: list[RoomCropTarget] = []
    seen_names: set[str] = set()

    for label in labels:
        text = clean_ocr_text(label.text)
        if not looks_like_room_label(text):
            continue

        room_name = display_name(text)
        name_key = slugify(room_name)

        # Skip duplicates
        if name_key in seen_names:
            continue
        seen_names.add(name_key)

        # Detect the room boundary around this label
        room_crop = detect_room_boundaries(image, label.box, crop_padding)

        # Sanity check: room crop must be meaningfully larger than the label
        rx, ry, rw, rh = room_crop
        if rw * rh < 500:
            continue

        rooms.append(
            RoomCropTarget(
                name=room_name,
                crop=room_crop,
                label_box=label.box,
                detected_text=label.text,
            )
        )

    if rooms:
        return rooms

    # Fallback for floor plans with no readable room labels at all: detect
    # wall-enclosed open spaces and name them generically/by geometry.
    return detect_rooms_from_wall_enclosures(image, labels, crop_padding)


def sample_layout_targets(image: np.ndarray) -> list[CropTarget]:
    image_h, image_w = image.shape[:2]
    frame = detect_sample_frame(image)
    return [
        CropTarget(
            target.name,
            map_sample_box_to_frame(target.crop, frame, image_w, image_h)
            if frame is not None
            else scale_sample_box(target.crop, image_w, image_h),
            target.source,
        )
        for target in SAMPLE_LAYOUT_TARGETS
    ]


def unique_targets(targets: Iterable[CropTarget]) -> list[CropTarget]:
    kept: list[CropTarget] = []
    for target in targets:
        duplicate = False
        for old in kept:
            same_name = slugify(target.name) == slugify(old.name)
            same_crop = intersection_over_union(target.crop, old.crop) > 0.45
            same_label = (
                target.label_box is not None
                and old.label_box is not None
                and intersection_over_union(target.label_box, old.label_box) > 0.45
            )
            if same_name and (same_crop or same_label):
                duplicate = True
                break
        if not duplicate:
            kept.append(target)
    return kept


def matches_filter(target: CropTarget, filters: list[str]) -> bool:
    if not filters:
        return True
    target_name = normalize_text(target.name)
    target_slug = slugify(target.name)
    for value in filters:
        normalized = normalize_text(value)
        if normalized and normalized in target_name:
            return True
        if slugify(value) and slugify(value) in target_slug:
            return True
    return False


def save_targets(
    image: np.ndarray,
    targets: list[CropTarget],
    output_dir: Path,
    name_filters: list[str],
) -> list[dict[str, str]]:
    output_dir.mkdir(parents=True, exist_ok=True)
    used_names: dict[str, int] = {}
    rows: list[dict[str, str]] = []

    for target in targets:
        if not matches_filter(target, name_filters):
            continue

        x, y, w, h = target.crop
        crop = image[y : y + h, x : x + w]
        file_name = unique_png_file_name(target.name, used_names)
        out_path = output_dir / file_name
        cv2.imwrite(str(out_path), crop)

        rows.append(
            {
                "name": target.name,
                "file": file_name,
                "x": str(x),
                "y": str(y),
                "width": str(w),
                "height": str(h),
                "source": target.source,
                "detected_text": target.detected_text,
            }
        )

    write_manifest(output_dir / "manifest.csv", rows)
    return rows


def save_room_targets(
    image: np.ndarray,
    rooms: list[RoomCropTarget],
    output_dir: Path,
) -> list[dict[str, str]]:
    output_dir.mkdir(parents=True, exist_ok=True)
    used_names: dict[str, int] = {}
    rows: list[dict[str, str]] = []

    for room in rooms:
        x, y, w, h = room.crop
        crop = image[y : y + h, x : x + w]
        file_name = unique_png_file_name(room.name, used_names)
        cv2.imwrite(str(output_dir / file_name), crop)
        rows.append(
            {
                "name": room.name,
                "file": file_name,
                "x": str(x),
                "y": str(y),
                "width": str(w),
                "height": str(h),
                "source": room.source,
                "detected_text": room.detected_text,
            }
        )

    write_manifest(output_dir / "manifest.csv", rows)
    return rows


def png_data_url(image: np.ndarray) -> str:
    _, buffer = cv2.imencode(".png", image)
    return "data:image/png;base64," + base64.b64encode(buffer).decode("utf-8")


def encode_machine_targets_for_firebase(
    image: np.ndarray,
    targets: list[CropTarget],
) -> dict[str, dict[str, object]]:
    crops_data: dict[str, dict[str, object]] = {}
    used_names: dict[str, int] = {}
    for index, target in enumerate(targets):
        x, y, w, h = target.crop
        crop_img = image[y : y + h, x : x + w]
        file_name = unique_png_file_name(target.name, used_names)
        crops_data[f"crop_{index}"] = {
            "name": target.name,
            "file": file_name,
            "fileName": file_name,
            "base64Data": png_data_url(crop_img),
            "box": [x, y, w, h],
            "source": target.source,
            "detectedText": target.detected_text,
        }
    return crops_data


def box_center(box: tuple[int, int, int, int]) -> tuple[float, float]:
    x, y, w, h = box
    return x + w / 2, y + h / 2


def box_contains_point(box: tuple[int, int, int, int], point: tuple[float, float]) -> bool:
    x, y, w, h = box
    px, py = point
    return x <= px <= x + w and y <= py <= y + h


def machine_refs_inside_room(
    room: RoomCropTarget,
    machine_targets: list[CropTarget],
) -> list[dict[str, object]]:
    refs: list[dict[str, object]] = []
    for index, machine in enumerate(machine_targets):
        if box_contains_point(room.crop, box_center(machine.crop)):
            refs.append(
                {
                    "machineNumber": index,
                    "machineNodeId": f"crop_{index}",
                    "machineName": machine.name,
                }
            )
    return refs


def encode_room_targets_for_firebase(
    image: np.ndarray,
    rooms: list[RoomCropTarget],
    machine_targets: list[CropTarget],
) -> dict[str, dict[str, object]]:
    rooms_data: dict[str, dict[str, object]] = {}
    used_names: dict[str, int] = {}
    for index, room in enumerate(rooms):
        x, y, w, h = room.crop
        crop_img = image[y : y + h, x : x + w]
        file_name = unique_png_file_name(room.name, used_names)
        machine_refs = machine_refs_inside_room(room, machine_targets)
        node_id = f"room_machine_{index}"
        rooms_data[node_id] = {
            "roomMachineNumber": node_id,
            "name": room.name,
            "file": file_name,
            "fileName": file_name,
            "base64Data": png_data_url(crop_img),
            "box": [x, y, w, h],
            "source": room.source,
            "detectedText": room.detected_text,
            "machineRefs": machine_refs,
            "machineNumbers": [ref["machineNumber"] for ref in machine_refs],
            "machineNodeIds": [ref["machineNodeId"] for ref in machine_refs],
        }
    return rooms_data


def write_manifest(path: Path, rows: list[dict[str, str]]) -> None:
    fieldnames = ["name", "file", "x", "y", "width", "height", "source", "detected_text"]
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)


def save_debug_image(image: np.ndarray, targets: list[CropTarget], output_dir: Path) -> None:
    debug = image.copy()
    for target in targets:
        x, y, w, h = target.crop
        cv2.rectangle(debug, (x, y), (x + w, y + h), (0, 180, 0), 2)
        cv2.putText(
            debug,
            slugify(target.name)[:28],
            (x, max(15, y - 5)),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.42,
            (0, 110, 0),
            1,
            cv2.LINE_AA,
        )
        if target.label_box:
            lx, ly, lw, lh = target.label_box
            cv2.rectangle(debug, (lx, ly), (lx + lw, ly + lh), (255, 0, 0), 1)
    cv2.imwrite(str(output_dir / "debug_detected_crops.png"), debug)


def load_machine_names(paths: list[str]) -> list[str]:
    names: list[str] = []
    for raw_path in paths:
        path = Path(raw_path)
        if not path.exists():
            print(f"Machine list not found: {path}", file=sys.stderr)
            continue
        with path.open(newline="", encoding="utf-8-sig") as handle:
            reader = csv.reader(handle)
            for row in reader:
                if not row:
                    continue
                value = clean_ocr_text(row[0])
                if not value or value.lower() in {"name", "machine", "machine name"}:
                    continue
                names.append(value)
    return names


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Crop named machine drawings from a layout image.")
    parser.add_argument("image", nargs="?", default="image (2).png", help="Input layout image.")
    parser.add_argument("-o", "--output", default="cropped_machines", help="Folder where crops will be saved.")
    parser.add_argument(
        "--method",
        choices=("auto", "generic", "ocr", "sample"),
        default="auto",
        help="auto/generic use OCR for arbitrary labeled maps; sample uses calibrated boxes for this layout family.",
    )
    parser.add_argument(
        "--machine-list",
        action="append",
        default=[],
        help="Text/CSV file with known machine names, one name per line or first CSV column.",
    )
    parser.add_argument(
        "--only",
        action="append",
        default=[],
        help="Save only matching machine names. Example: --only 'Pelletizing Extruder'",
    )
    parser.add_argument(
        "--all-labels",
        action="store_true",
        help="Treat useful OCR labels as machine names even when they do not contain equipment keywords.",
    )
    parser.add_argument(
        "--include-label",
        action="store_true",
        help="Include the text label in generated crops.",
    )
    parser.add_argument(
        "--min-confidence",
        type=float,
        default=35.0,
        help="Minimum OCR word confidence from 0 to 100.",
    )
    parser.add_argument(
        "--crop-padding",
        type=int,
        default=8,
        help="Pixels of padding added around each detected machine crop.",
    )
    parser.add_argument(
        "--search-scale",
        type=float,
        default=3.0,
        help="How far around each label to search for its machine drawing.",
    )
    parser.add_argument(
        "--tesseract",
        default=None,
        help="Path to tesseract.exe when it is not on PATH.",
    )
    parser.add_argument(
        "--no-rotated-text",
        action="store_true",
        help="Skip OCR passes for rotated vertical labels.",
    )
    parser.add_argument(
        "--no-sample-fallback",
        action="store_true",
        help="Do not use the calibrated fallback for this known bioplastics layout when generic OCR finds nothing.",
    )
    parser.add_argument("--debug", action="store_true", help="Save a debug image with crop rectangles.")
    parser.add_argument(
        "--firebase-watch",
        action="store_true",
        help="Listen to Firebase Realtime Database for new uploaded images in an infinite loop.",
    )
    return parser.parse_args()


def firebase_watch_loop(args: argparse.Namespace, custom_machine_names: list[str]) -> None:
    if "requests" not in sys.modules:
        print("Error: The 'requests' library is required for --firebase-watch. Install it with pip install requests.", file=sys.stderr)
        sys.exit(1)
        
    db_url = "https://carbonlens3-1b4d1-default-rtdb.firebaseio.com/accounts"
    print("Starting Firebase watcher. Waiting for new images...")
    
    while True:
        try:
            resp = requests.get(f"{db_url}.json")
            if resp.status_code != 200:
                time.sleep(5)
                continue
            
            data = resp.json()
            if not data:
                time.sleep(5)
                continue
            
            for google_id, account_data in data.items():
                if not isinstance(account_data, dict):
                    continue
                docs = account_data.get("uploadedDocuments", {})
                for doc_id, doc_data in docs.items():
                    if not isinstance(doc_data, dict):
                        continue
                    if doc_data.get("processingStatus") in ("completed", "processing", "error"):
                        continue
                        
                    base64_data = doc_data.get("base64Data")
                    if not base64_data:
                        continue
                        
                    print(f"\nProcessing document {doc_id} for user {google_id}...")
                    
                    # Mark as processing
                    requests.patch(f"{db_url}/{google_id}/uploadedDocuments/{doc_id}.json", json={"processingStatus": "processing"})
                    
                    try:
                        if "," in base64_data:
                            base64_str = base64_data.split(",", 1)[1]
                        else:
                            base64_str = base64_data
                            
                        img_bytes = base64.b64decode(base64_str)
                        nparr = np.frombuffer(img_bytes, np.uint8)
                        image = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
                        if image is None:
                            raise ValueError("Failed to decode image from base64 data.")
                            
                        targets: list[CropTarget] = []
                        if args.method in {"auto", "generic", "ocr"}:
                            targets = detect_with_ocr(
                                image,
                                include_label=args.include_label,
                                custom_machine_names=custom_machine_names,
                                accept_all_labels=args.all_labels,
                                min_confidence=args.min_confidence,
                                crop_padding=args.crop_padding,
                                search_scale=args.search_scale,
                                read_rotated_text=not args.no_rotated_text,
                            )

                        # NOTE: the hardcoded SAMPLE_LAYOUT_TARGETS fallback is
                        # calibrated to one specific bioplastics-factory demo
                        # image and must never be applied to arbitrary
                        # user-uploaded floor plans (e.g. a school layout),
                        # even if looks_like_sample_layout() loosely matches
                        # on frame geometry alone. Firebase-watched uploads
                        # are always real, arbitrary user images, so this
                        # fallback is intentionally skipped here regardless
                        # of --no-sample-fallback.
                        if args.method == "sample":
                            targets = sample_layout_targets(image)
                            
                        # Encode machine crops
                        crops_data = encode_machine_targets_for_firebase(image, targets)

                        # Detect and encode room crops
                        room_targets = detect_rooms_with_ocr(
                            image,
                            min_confidence=args.min_confidence,
                            crop_padding=args.crop_padding,
                            read_rotated_text=not args.no_rotated_text,
                        )
                        rooms_data = encode_room_targets_for_firebase(image, room_targets, targets)

                        patch_data = {
                            "processingStatus": "completed",
                            "crops": crops_data,
                            "rooms": rooms_data
                        }
                        requests.patch(f"{db_url}/{google_id}/uploadedDocuments/{doc_id}.json", json=patch_data)
                        print(f"Completed processing document {doc_id}. Uploaded {len(targets)} machine crops and {len(room_targets)} room crops to Firebase.")
                        
                    except Exception as e:
                        print(f"Error processing {doc_id}: {e}", file=sys.stderr)
                        requests.patch(f"{db_url}/{google_id}/uploadedDocuments/{doc_id}.json", json={"processingStatus": "error", "error": str(e)})

        except Exception as e:
            print(f"Watcher error: {e}", file=sys.stderr)
            
        time.sleep(5)


def main() -> int:
    args = parse_args()
    configure_tesseract(args.tesseract)
    custom_machine_names = load_machine_names(args.machine_list)

    if args.firebase_watch:
        firebase_watch_loop(args, custom_machine_names)
        return 0

    image_path = Path(args.image)
    output_dir = Path(args.output)

    image = cv2.imread(str(image_path))
    if image is None:
        print(f"Could not read image: {image_path}", file=sys.stderr)
        return 1

    targets: list[CropTarget] = []

    if args.method in {"auto", "generic", "ocr"}:
        targets = detect_with_ocr(
            image,
            include_label=args.include_label,
            custom_machine_names=custom_machine_names,
            accept_all_labels=args.all_labels,
            min_confidence=args.min_confidence,
            crop_padding=args.crop_padding,
            search_scale=args.search_scale,
            read_rotated_text=not args.no_rotated_text,
        )
        if args.method in {"generic", "ocr"} and not targets:
            ready, message = tesseract_status()
            if not ready:
                print(
                    "Generic floor-map mode needs Tesseract OCR. "
                    f"Current status: {message}. Install Tesseract OCR or use --tesseract if it is installed elsewhere.",
                    file=sys.stderr,
                )
            else:
                print("OCR ran, but no machine labels were detected.", file=sys.stderr)
            return 2

    if args.method == "sample" or (
        args.method == "auto"
        and not targets
        and not args.no_sample_fallback
        and looks_like_sample_layout(image)
    ):
        targets = sample_layout_targets(image)

    if not targets:
        ready, message = tesseract_status()
        print(
            "No machine crops were found. For arbitrary floor maps, this program needs readable machine labels "
            "and Tesseract OCR. Install Tesseract OCR or pass --tesseract C:\\path\\to\\tesseract.exe. "
            f"OCR status: {message if not ready else 'ready but no machine-like labels found'}.",
            file=sys.stderr,
        )
        return 3

    rows = save_targets(image, targets, output_dir, args.only)
    if args.debug:
        save_debug_image(image, targets, output_dir)

    # Detect and save room crops
    room_targets = detect_rooms_with_ocr(
        image,
        min_confidence=args.min_confidence,
        crop_padding=args.crop_padding,
        read_rotated_text=not args.no_rotated_text,
    )
    room_output_dir = output_dir / "rooms"
    room_rows = save_room_targets(image, room_targets, room_output_dir) if room_targets else []
    for row in room_rows:
        print(f"  Room: {row['name']} -> rooms/{row['file']}")

    if args.debug and room_targets:
        debug = image.copy()
        for room in room_targets:
            x, y, w, h = room.crop
            cv2.rectangle(debug, (x, y), (x + w, y + h), (0, 0, 220), 2)
            debug_label = slugify(room.name)[:32]
            (label_w, label_h), label_baseline = cv2.getTextSize(
                debug_label,
                cv2.FONT_HERSHEY_SIMPLEX,
                0.42,
                1,
            )
            label_x = max(3, min(x + 3, debug.shape[1] - label_w - 3))
            label_y = max(label_h + 3, min(y + label_h + 5, debug.shape[0] - label_baseline - 3))
            cv2.putText(
                debug,
                debug_label,
                (label_x, label_y),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.42,
                (0, 0, 160),
                1,
                cv2.LINE_AA,
            )
            if room.label_box:
                lx, ly, lw, lh = room.label_box
                cv2.rectangle(debug, (lx, ly), (lx + lw, ly + lh), (0, 165, 255), 1)
        cv2.imwrite(str(output_dir / "debug_detected_rooms.png"), debug)

    if not rows and not room_rows:
        print("No crops matched the --only filter.", file=sys.stderr)
        return 4

    print(f"Saved {len(rows)} machine crop(s) and {len(room_rows)} room crop(s) to {output_dir.resolve()}")
    for row in rows:
        print(f"  Machine: {row['name']} -> {row['file']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
