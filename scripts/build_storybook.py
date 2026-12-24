#!/usr/bin/env python3
"""
Convert .pptx files in StoryPPT/ into web storybook assets without modifying
the source PPTX documents.

Usage:
    python scripts/build_storybook.py
    python scripts/build_storybook.py --input StoryPPT --output stories
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import posixpath
import shutil
import subprocess
import sys
import tempfile
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timezone
from pathlib import Path

NS = {
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
}

R_ID_ATTR = f"{{{NS['r']}}}id"
R_EMBED_ATTR = f"{{{NS['r']}}}embed"


def make_story_id(stem: str) -> str:
    digest = hashlib.sha1(stem.encode("utf-8")).hexdigest()[:10]
    return f"story_{digest}"


def parse_slide_size(pres_root: ET.Element) -> tuple[int, int]:
    sld_sz = pres_root.find(".//p:sldSz", NS)
    if sld_sz is not None:
        cx = int(sld_sz.attrib.get("cx", "12192000"))
        cy = int(sld_sz.attrib.get("cy", "6858000"))
        if cx > 0 and cy > 0:
            return cx, cy
    return 12192000, 6858000


def get_ordered_slide_paths(z: zipfile.ZipFile) -> tuple[list[str], tuple[int, int]]:
    pres_root = ET.fromstring(z.read("ppt/presentation.xml"))
    slide_size = parse_slide_size(pres_root)

    prels_root = ET.fromstring(z.read("ppt/_rels/presentation.xml.rels"))
    rel_map = {rel.attrib["Id"]: rel.attrib["Target"] for rel in prels_root}

    slide_paths: list[str] = []
    for sld in pres_root.findall(".//p:sldIdLst/p:sldId", NS):
        rid = sld.attrib.get(R_ID_ATTR)
        if not rid or rid not in rel_map:
            continue
        target = rel_map[rid]
        if target.startswith("/"):
            slide_path = target.lstrip("/")
        else:
            slide_path = posixpath.normpath(posixpath.join("ppt", target))
        slide_paths.append(slide_path)

    return slide_paths, slide_size


def inspect_slide_single_image(
    z: zipfile.ZipFile, slide_path: str, slide_size: tuple[int, int]
) -> str | None:
    """
    Return the internal media path if the slide consists purely of a single
    full-bleed/dominant image with no overlaid text or shapes.
    """
    rels_path = posixpath.join(
        posixpath.dirname(slide_path), "_rels", posixpath.basename(slide_path) + ".rels"
    )
    if rels_path not in z.namelist():
        return None

    srels_root = ET.fromstring(z.read(rels_path))
    srel_map = {rel.attrib["Id"]: rel.attrib["Target"] for rel in srels_root}

    sroot = ET.fromstring(z.read(slide_path))

    # Check if there is any visible text on the slide.
    texts = [
        el.text.strip()
        for el in sroot.findall(".//a:t", NS)
        if el.text and el.text.strip()
    ]
    if texts:
        return None

    # Check for visible vector shapes (ignore empty invisible PowerPoint placeholders
    # and completely transparent decorative/designer shapes with noFill + no line + no text).
    visible_shapes = []
    for sp in sroot.findall(".//p:spTree/p:sp", NS):
        sp_texts = [
            el.text.strip()
            for el in sp.findall(".//a:t", NS)
            if el.text and el.text.strip()
        ]
        if sp_texts:
            visible_shapes.append(sp)
            continue
        sp_pr = sp.find("p:spPr", NS)
        has_visual_pr = sp_pr is not None and len(list(sp_pr)) > 0
        is_placeholder = sp.find(".//p:nvPr/p:ph", NS) is not None
        if is_placeholder and not has_visual_pr:
            continue
        if sp_pr is not None:
            has_no_fill = sp_pr.find("a:noFill", NS) is not None
            ln = sp_pr.find("a:ln", NS)
            has_no_line = ln is None or ln.find("a:noFill", NS) is not None
            has_effect = sp_pr.find("a:effectLst", NS) is not None
            if has_no_fill and has_no_line and not has_effect:
                continue
        visible_shapes.append(sp)
    if visible_shapes:
        return None

    pics = sroot.findall(".//p:spTree/p:pic", NS)
    if len(pics) != 1:
        return None

    blip = pics[0].find(".//a:blip", NS)
    if blip is None:
        return None
    embed_id = blip.attrib.get(R_EMBED_ATTR)
    if not embed_id or embed_id not in srel_map:
        return None

    # Verify the picture covers most of the slide.
    ext = pics[0].find(".//p:spPr/a:xfrm/a:ext", NS)
    if ext is not None:
        cx = int(ext.attrib.get("cx", "0"))
        cy = int(ext.attrib.get("cy", "0"))
        sld_cx, sld_cy = slide_size
        if sld_cx > 0 and sld_cy > 0:
            coverage = (cx * cy) / (sld_cx * sld_cy)
            if coverage < 0.70:
                return None

    target = srel_map[embed_id]
    if target.startswith("/"):
        media_path = target.lstrip("/")
    else:
        media_path = posixpath.normpath(posixpath.join(posixpath.dirname(slide_path), target))
    return media_path if media_path in z.namelist() else None


def try_render_with_powerpoint_com(pptx_path: Path, out_dir: Path) -> list[Path] | None:
    """Render all slides to PNG using installed Microsoft PowerPoint COM on Windows."""
    if os.name != "nt":
        return None

    ps_script = r"""
param([string]$InputPath, [string]$OutputDir)
$ErrorActionPreference = 'Stop'
$ppt = $null
$pres = $null
try {
    $ppt = New-Object -ComObject PowerPoint.Application
    $pres = $ppt.Presentations.Open($InputPath, $true, $false, $false)
    $idx = 1
    foreach ($slide in $pres.Slides) {
        $file = Join-Path $OutputDir ("page_{0:D3}.png" -f $idx)
        $slide.Export($file, "PNG", 1920, 1080)
        $idx++
    }
} finally {
    if ($pres) { $pres.Close() }
    if ($ppt) { $ppt.Quit() }
}
"""
    with tempfile.NamedTemporaryFile("w", suffix=".ps1", delete=False, encoding="utf-8") as tf:
        tf.write(ps_script)
        ps_file = Path(tf.name)

    try:
        res = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(ps_file),
                "-InputPath",
                str(pptx_path.resolve()),
                "-OutputDir",
                str(out_dir.resolve()),
            ],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if res.returncode == 0:
            pages = sorted(out_dir.glob("page_*.png"))
            if pages:
                return pages
    except Exception:
        pass
    finally:
        ps_file.unlink(missing_ok=True)
    return None


def try_render_with_libreoffice(pptx_path: Path, out_dir: Path) -> list[Path] | None:
    """Render slides via LibreOffice -> PDF -> pdftoppm if available."""
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    pdftoppm = shutil.which("pdftoppm")
    if not soffice or not pdftoppm:
        return None

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        res = subprocess.run(
            [soffice, "--headless", "--convert-to", "pdf", "--outdir", str(tmp_path), str(pptx_path)],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if res.returncode != 0:
            return None
        pdf_files = list(tmp_path.glob("*.pdf"))
        if not pdf_files:
            return None

        prefix = tmp_path / "slide"
        res2 = subprocess.run(
            [pdftoppm, "-png", "-r", "180", str(pdf_files[0]), str(prefix)],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if res2.returncode != 0:
            return None

        rendered = sorted(tmp_path.glob("slide-*.png"))
        if not rendered:
            return None

        out_pages: list[Path] = []
        for idx, src in enumerate(rendered, 1):
            dst = out_dir / f"page_{idx:03d}.png"
            shutil.copy2(src, dst)
            out_pages.append(dst)
        return out_pages


def extract_largest_image_fallback(z: zipfile.ZipFile, slide_path: str) -> str | None:
    rels_path = posixpath.join(
        posixpath.dirname(slide_path), "_rels", posixpath.basename(slide_path) + ".rels"
    )
    if rels_path not in z.namelist():
        return None
    srels_root = ET.fromstring(z.read(rels_path))
    srel_map = {rel.attrib["Id"]: rel.attrib["Target"] for rel in srels_root}
    sroot = ET.fromstring(z.read(slide_path))

    best_path = None
    best_size = -1
    for blip in sroot.findall(".//a:blip", NS):
        embed_id = blip.attrib.get(R_EMBED_ATTR)
        if not embed_id or embed_id not in srel_map:
            continue
        target = srel_map[embed_id]
        media_path = (
            target.lstrip("/")
            if target.startswith("/")
            else posixpath.normpath(posixpath.join(posixpath.dirname(slide_path), target))
        )
        if media_path in z.namelist():
            size = z.getinfo(media_path).file_size
            if size > best_size:
                best_size = size
                best_path = media_path
    return best_path


def process_pptx(pptx_path: Path, output_root: Path) -> dict:
    title = pptx_path.stem
    story_id = make_story_id(title)
    story_dir = output_root / story_id
    version = hashlib.sha1(pptx_path.read_bytes()).hexdigest()[:8]

    if story_dir.exists():
        shutil.rmtree(story_dir)
    story_dir.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(pptx_path, "r") as z:
        slide_paths, slide_size = get_ordered_slide_paths(z)
        aspect_ratio = round(slide_size[0] / slide_size[1], 6)

        direct_media: list[str | None] = [
            inspect_slide_single_image(z, sp, slide_size) for sp in slide_paths
        ]

        pages_rel: list[str] = []
        mode = "direct-image"

        if slide_paths and all(m is not None for m in direct_media):
            for idx, media_path in enumerate(direct_media, 1):
                assert media_path is not None
                ext = Path(media_path).suffix.lower() or ".png"
                out_file = story_dir / f"page_{idx:03d}{ext}"
                out_file.write_bytes(z.read(media_path))
                pages_rel.append(f"{output_root.name}/{story_id}/{out_file.name}?v={version}")
        else:
            # Multi-element slide(s): prefer full slide renderer (PowerPoint COM / LibreOffice).
            rendered = try_render_with_powerpoint_com(pptx_path, story_dir)
            if rendered:
                mode = "powerpoint-com"
                pages_rel = [f"{output_root.name}/{story_id}/{p.name}?v={version}" for p in rendered]
            else:
                rendered = try_render_with_libreoffice(pptx_path, story_dir)
                if rendered:
                    mode = "libreoffice"
                    pages_rel = [f"{output_root.name}/{story_id}/{p.name}?v={version}" for p in rendered]
                else:
                    mode = "best-effort-image"
                    print(
                        f"  [WARN] '{pptx_path.name}' contains text/shapes and neither "
                        "PowerPoint nor LibreOffice is installed. Falling back to slide image extraction.",
                        file=sys.stderr,
                    )
                    for idx, sp in enumerate(slide_paths, 1):
                        media_path = direct_media[idx - 1] or extract_largest_image_fallback(z, sp)
                        if not media_path:
                            continue
                        ext = Path(media_path).suffix.lower() or ".png"
                        out_file = story_dir / f"page_{idx:03d}{ext}"
                        out_file.write_bytes(z.read(media_path))
                        pages_rel.append(f"{output_root.name}/{story_id}/{out_file.name}?v={version}")

    if len(pages_rel) >= 2:
        story_pages = pages_rel[:-1]
        ending_bg = pages_rel[-1]
    else:
        story_pages = pages_rel
        ending_bg = pages_rel[0] if pages_rel else ""

    return {
        "id": story_id,
        "title": title,
        "sourceFile": pptx_path.name,
        "version": version,
        "pageCount": len(story_pages),
        "totalSlides": len(pages_rel),
        "aspectRatio": aspect_ratio,
        "mode": mode,
        "cover": story_pages[0] if story_pages else "",
        "endingBackground": ending_bg,
        "pages": story_pages,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Build web storybook assets from StoryPPT.")
    parser.add_argument("--input", default="StoryPPT", help="Folder containing .pptx files")
    parser.add_argument("--output", default="stories", help="Output folder for extracted pages and manifest")
    args = parser.parse_args()

    input_dir = Path(args.input)
    output_dir = Path(args.output)

    if not input_dir.exists():
        print(f"Error: Input folder '{input_dir}' does not exist.", file=sys.stderr)
        return 1

    output_dir.mkdir(parents=True, exist_ok=True)

    pptx_files = sorted(
        [
            p
            for p in input_dir.iterdir()
            if p.is_file() and p.suffix.lower() == ".pptx" and not p.name.startswith("~$")
        ],
        key=lambda p: (
            unicodedata.normalize("NFC", p.stem).strip().casefold(),
            unicodedata.normalize("NFC", p.stem),
        ),
    )

    stories: list[dict] = []
    valid_ids: set[str] = set()

    for pptx_path in pptx_files:
        print(f"Processing: {pptx_path.name}")
        story_info = process_pptx(pptx_path, output_dir)
        stories.append(story_info)
        valid_ids.add(story_info["id"])
        print(
            f"  -> {story_info['pageCount']} pages extracted "
            f"(id={story_info['id']}, mode={story_info['mode']})"
        )

    # Remove stale story directories no longer in StoryPPT.
    for child in output_dir.iterdir():
        if child.is_dir() and child.name.startswith("story_") and child.name not in valid_ids:
            shutil.rmtree(child)
            print(f"Removed stale folder: {child.name}")

    manifest = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "sourceFolder": str(input_dir),
        "storyCount": len(stories),
        "stories": stories,
    }

    manifest_json_path = output_dir / "manifest.json"
    manifest_json_path.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    manifest_js_path = output_dir / "manifest.js"
    manifest_js_path.write_text(
        "// Auto-generated by scripts/build_storybook.py — do not edit manually.\n"
        f"window.STORYBOOK_MANIFEST = {json.dumps(manifest, ensure_ascii=False, indent=2)};\n",
        encoding="utf-8",
    )

    print(f"\nDone! Built {len(stories)} stories into '{output_dir}/'.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
