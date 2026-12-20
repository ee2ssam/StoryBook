---
name: ppt-to-storybook
description: >-
  Converts PowerPoint (.pptx) files in the StoryPPT folder into an interactive
  web storybook without modifying the source PPT slides. Use this skill whenever
  the user adds new PPT/PPTX files to StoryPPT, wants to rebuild or update the
  web storybook catalog, or asks to turn PPT documents into a web-based
  page-turning storybook.
---

# PPT to Web Storybook Builder

This skill documents the workflow for converting `.pptx` presentations in `StoryPPT/` into a web-based interactive storybook with a story selection bookshelf, 3D book page-turning animation, mouse click / Spacebar navigation, and an ending choice spread ("다른 이야기 보러가기" / "다시 보기").

## Core Rules

1. **Never modify source PPTX files**: Treat everything inside `StoryPPT/` as strictly read-only.
2. **Preserve slides verbatim**: Each storybook page must display the original PPT slide untouched (no cropping, no re-layout, exact slide aspect ratio preserved via `object-fit: contain`).
3. **Preserve exact slide order**: Always follow `ppt/presentation.xml` (`<p:sldIdLst>`) rather than sorting `slide*.xml` or `image*.png` alphabetically.
4. **Keep URL-safe asset paths**: Store extracted page images under deterministic ASCII folder names (`stories/story_<sha1>/page_001.png`) while keeping the original filename (without `.pptx`) as the display `title` in the manifest.
5. **Dual-mode loading**: Generate both `stories/manifest.json` and `stories/manifest.js` (`window.STORYBOOK_MANIFEST = ...`) so `index.html` works both via direct `file://` double-click and via any HTTP server.

## Procedure: Adding or Updating Stories

1. Confirm the `.pptx` files are placed in `StoryPPT/` (ignore temporary Office lock files starting with `~$`).
2. Run the bundled conversion script from the project root:
   ```bash
   python scripts/build_storybook.py
   ```
   (Or run the skill's bundled copy directly: `python .agents/skills/ppt-to-storybook/scripts/build_storybook.py --input StoryPPT --output stories`.)
3. How the converter processes each `.pptx`:
   - **Full-image slides (default for illustrated story PPTs)**: If every slide contains a single dominant image with no overlaid text or vector shapes, the script extracts the original embedded image bytes losslessly (`mode: "direct-image"`).
   - **Slides with editable text/shapes**: Automatically attempts full-slide rendering via Microsoft PowerPoint COM (Windows) or LibreOffice + `pdftoppm`. If neither is installed, it warns and falls back to extracting the largest embedded image per slide.
   - **Cleanup**: Removes stale `stories/story_*` folders if a `.pptx` was removed from `StoryPPT/`.
   - **Manifest generation**: Writes UTF-8 `stories/manifest.json` and `stories/manifest.js` containing `id`, `title`, `sourceFile`, `version`, `pageCount`, `totalSlides`, `aspectRatio`, `cover`, `endingBackground` (the final slide of the PPT when >= 2 slides), and ordered `pages` (slides `1..N-1`).

## Web Storybook Viewer Requirements

If setting up the viewer from scratch (or verifying existing `index.html`, `styles.css`, `app.js`):

- **First page (Story Selection / Bookshelf)**:
  - Reads `window.STORYBOOK_MANIFEST` (with `fetch('stories/manifest.json')` fallback).
  - Sorts stories in Korean alphabetical (**가나다라**) order by `title` (`ko-KR` collation with numeric sorting).
  - Displays each story as a clickable book card with its Slide 1 cover image, title, and total page count.
  - Selecting a story opens the storybook reader at Page 1.
- **Storybook Reader**:
  - Renders each slide inside a responsive book stage matching `story.aspectRatio` (`16:9` by default).
  - Turning pages plays a realistic 60fps Canvas 2D **paper page-curl** animation (diagonal corner lift, rolling curved highlight, warm paper back face with faint ink bleed-through, cast shadow onto the revealed next page, and gentle bottom-right corner hover peek).
  - **Next page controls**: Mouse click anywhere on the book page OR pressing `Space` (`ArrowRight` also supported).
  - **Previous page controls**: Bottom `이전` button, `ArrowLeft` / `Backspace`, or progress dots.
- **Ending Spread (after the last story page)**:
  - The PPT's final slide (`endingBackground`) is excluded from the reading pages (`pages` contains slides `1..N-1`) and used exclusively as the full-bleed background of the Ending menu, with a translucent menu card overlaid on top offering two actions:
    - **다른 이야기 보러가기**: Returns to the Story Selection page.
    - **다시 보기**: Turns back to Page 1 of the current story.

## Validation Steps

1. Inspect `stories/manifest.json` and confirm:
   - `storyCount` matches the number of `.pptx` files in `StoryPPT/`.
   - Every story has the expected Korean/UTF-8 `title`, `pageCount`, and non-empty `pages` array.
   - Every referenced `stories/story_*/page_*.png` exists on disk.
2. Start a local static server and verify in a browser:
   ```bash
   python -m http.server 8000
   ```
   Open `http://localhost:8000/` and check:
   - All stories appear on the first selection page with crisp cover thumbnails.
   - Clicking a story opens Page 1 cleanly without cropping or covering slide text.
   - Clicking the page and pressing `Space` both trigger the 3D page-turn effect and advance pages.
   - Turning past the final slide displays **다른 이야기 보러가기** and **다시 보기**, and both buttons navigate properly.

## Files

- Converter script (skill copy): [build_storybook.py](./scripts/build_storybook.py)
- Project converter script: `scripts/build_storybook.py`
- Web viewer files: `index.html`, `styles.css`, `app.js`
- Generated output: `stories/manifest.json`, `stories/manifest.js`, `stories/story_*/page_*.png`
