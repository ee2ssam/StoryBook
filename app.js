(() => {
  "use strict";

  const TURN_DURATION_MS = 840;
  const REDUCED_MOTION_DURATION_MS = 220;
  const HOVER_PEEK_PROGRESS = 0.068;

  const state = {
    stories: [],
    currentStory: null,
    // 0 .. pages.length - 1 are PPT slides; pages.length is the Ending Spread
    pageIndex: 0,
    isTurning: false,
    turnRafId: null,
    activeTurnTarget: null,
    soundEnabled: true,
    audioCtx: null,
    isFullscreen: false,
    nativeFullscreenActive: false,
    // Interactive corner hover peek state
    hoverTarget: 0,
    hoverCurrent: 0,
    hoverRafId: null,
    hoverPreparedForPage: -1,
  };

  // Cached HTMLImageElements keyed by src URL for instant 60fps canvas rendering
  const imageCache = new Map();

  // DOM references
  const libraryView = document.getElementById("library-view");
  const readerView = document.getElementById("reader-view");
  const storyGrid = document.getElementById("story-grid");
  const emptyState = document.getElementById("empty-state");
  const storyCountPill = document.getElementById("story-count-pill");

  const btnBackLibrary = document.getElementById("btn-back-library");
  const readerStoryTitle = document.getElementById("reader-story-title");
  const pageCounter = document.getElementById("page-counter");
  const btnSound = document.getElementById("btn-sound");
  const iconSoundOn = document.getElementById("icon-sound-on");
  const iconSoundOff = document.getElementById("icon-sound-off");
  const btnFullscreen = document.getElementById("btn-fullscreen");
  const iconFsEnter = document.getElementById("icon-fs-enter");
  const iconFsExit = document.getElementById("icon-fs-exit");

  const bookShell = document.getElementById("book-shell");
  const bookThickness = document.getElementById("book-thickness");
  const bookStage = document.getElementById("book-stage");
  const underSlot = document.getElementById("under-slot");
  const currentSlot = document.getElementById("current-slot");
  const pageCurrent = document.getElementById("page-current");
  const curlCanvas = document.getElementById("curl-canvas");
  const curlCtx = curlCanvas.getContext("2d");

  const btnPrev = document.getElementById("btn-prev");
  const btnNext = document.getElementById("btn-next");
  const btnNextLabel = document.getElementById("btn-next-label");
  const progressDots = document.getElementById("progress-dots");
  const readerHint = document.getElementById("reader-hint");
  const endingTemplate = document.getElementById("ending-spread-template");

  const reducedMotionQuery = window.matchMedia
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : { matches: false };

  const coarsePointerQuery = window.matchMedia
    ? window.matchMedia("(pointer: coarse)")
    : { matches: false };

  const koreanTitleCollator = new Intl.Collator("ko-KR", {
    numeric: true,
    sensitivity: "base",
  });

  // =========================================================
  // MANIFEST LOADING (supports both file:// and http(s)://)
  // =========================================================

  async function loadManifest() {
    if (window.STORYBOOK_MANIFEST && Array.isArray(window.STORYBOOK_MANIFEST.stories)) {
      return window.STORYBOOK_MANIFEST;
    }
    try {
      const response = await fetch("stories/manifest.json", { cache: "no-store" });
      if (response.ok) {
        return await response.json();
      }
    } catch (err) {
      console.warn("Failed to fetch stories/manifest.json:", err);
    }
    return { stories: [] };
  }

  function getCachedImage(src) {
    if (!src) return null;
    let entry = imageCache.get(src);
    if (!entry) {
      const img = new Image();
      img.decoding = "async";
      entry = { img, loaded: false, promise: null };
      entry.promise = new Promise((resolve) => {
        img.onload = () => {
          entry.loaded = true;
          resolve(img);
        };
        img.onerror = () => {
          resolve(null);
        };
      });
      img.src = src;
      if (img.complete && img.naturalWidth > 0) {
        entry.loaded = true;
      }
      imageCache.set(src, entry);
    }
    return entry;
  }

  // =========================================================
  // SUBTLE SYNTHESIZED PAPER PAGE-TURN SOUND (Web Audio API)
  // =========================================================

  function playPageTurnSound() {
    if (!state.soundEnabled) return;
    try {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCtor) return;
      if (!state.audioCtx) {
        state.audioCtx = new AudioContextCtor();
      }
      const ctx = state.audioCtx;
      if (ctx.state === "suspended") {
        ctx.resume();
      }

      const duration = 0.34;
      const sampleRate = ctx.sampleRate;
      const bufferSize = Math.floor(sampleRate * duration);
      const buffer = ctx.createBuffer(1, bufferSize, sampleRate);
      const data = buffer.getChannelData(0);

      for (let i = 0; i < bufferSize; i++) {
        const t = i / bufferSize;
        // Soft two-phase paper friction envelope (lift + smooth sweep)
        const lift = Math.pow(Math.sin(Math.PI * t), 0.85);
        const shimmer = 0.82 + 0.18 * Math.sin(t * 28);
        data[i] = (Math.random() * 2 - 1) * lift * shimmer;
      }

      const noise = ctx.createBufferSource();
      noise.buffer = buffer;

      const filter = ctx.createBiquadFilter();
      filter.type = "bandpass";
      filter.frequency.setValueAtTime(950, ctx.currentTime);
      filter.frequency.exponentialRampToValueAtTime(2200, ctx.currentTime + 0.14);
      filter.frequency.exponentialRampToValueAtTime(720, ctx.currentTime + duration);
      filter.Q.value = 1.25;

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(0.085, ctx.currentTime + 0.055);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);

      noise.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);

      noise.start();
    } catch {
      // Audio playback is optional.
    }
  }

  // =========================================================
  // LIBRARY VIEW (STORY SELECTION)
  // =========================================================

  function renderLibrary() {
    storyGrid.innerHTML = "";
    const sortedStories = [...state.stories].sort((a, b) =>
      koreanTitleCollator.compare((a.title || "").trim(), (b.title || "").trim())
    );
    const count = sortedStories.length;

    if (count === 0) {
      storyCountPill.textContent = "등록된 이야기 0편";
      emptyState.classList.remove("hidden");
      return;
    }

    emptyState.classList.add("hidden");
    storyCountPill.textContent = `총 ${count}편의 동화책`;

    sortedStories.forEach((story) => {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "story-card";
      card.setAttribute("role", "listitem");
      card.setAttribute("aria-label", `${story.title} 동화책 읽기 (${story.pageCount}쪽)`);

      const coverWrap = document.createElement("div");
      coverWrap.className = "story-cover-wrap";
      if (story.aspectRatio) {
        coverWrap.style.aspectRatio = String(story.aspectRatio);
      }

      const coverImg = document.createElement("img");
      coverImg.className = "story-cover-img";
      coverImg.src = story.cover;
      coverImg.alt = `${story.title} 표지`;
      coverImg.loading = "lazy";
      coverWrap.appendChild(coverImg);

      const body = document.createElement("div");
      body.className = "story-card-body";

      const info = document.createElement("div");
      info.className = "story-card-info";

      const titleEl = document.createElement("h2");
      titleEl.className = "story-card-title";
      titleEl.textContent = story.title;

      const pagesEl = document.createElement("p");
      pagesEl.className = "story-card-pages";
      pagesEl.textContent = `총 ${story.pageCount}페이지`;

      info.appendChild(titleEl);
      info.appendChild(pagesEl);

      const pill = document.createElement("span");
      pill.className = "story-open-pill";
      pill.innerHTML = `읽기 <span aria-hidden="true">→</span>`;

      body.appendChild(info);
      body.appendChild(pill);

      card.appendChild(coverWrap);
      card.appendChild(body);

      card.addEventListener("click", () => openStory(story));
      storyGrid.appendChild(card);
    });
  }

  function showLibraryView() {
    if (state.isFullscreen) {
      exitFullscreenMode();
    }
    cancelAllCurlActivity();
    state.currentStory = null;
    state.pageIndex = 0;

    readerView.classList.add("hidden");
    libraryView.classList.remove("hidden");
    document.title = "규천이 동화책방";

    if (window.location.hash) {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }

  // =========================================================
  // PAPER PAGE-CURL GEOMETRY & CANVAS 2D RENDERER
  // =========================================================

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  // Sutherland-Hodgman polygon clip against half-plane: sign * ((X - M)·u) <= 0
  // keepPositive = false -> keeps s(X) <= 0 (flat side)
  // keepPositive = true  -> keeps s(X) >= 0 (lifted side)
  function clipPolygonHalfPlane(poly, mx, my, ux, uy, keepPositive) {
    const out = [];
    const n = poly.length;
    if (n === 0) return out;

    const evalDist = (pt) => (pt.x - mx) * ux + (pt.y - my) * uy;
    const isInside = (d) => (keepPositive ? d >= 0 : d <= 0);

    for (let i = 0; i < n; i++) {
      const curr = poly[i];
      const next = poly[(i + 1) % n];
      const dCurr = evalDist(curr);
      const dNext = evalDist(next);
      const inCurr = isInside(dCurr);
      const inNext = isInside(dNext);

      if (inCurr && inNext) {
        out.push(next);
      } else if (inCurr && !inNext) {
        const denom = dCurr - dNext;
        if (Math.abs(denom) > 1e-6) {
          const ratio = dCurr / denom;
          out.push({
            x: curr.x + ratio * (next.x - curr.x),
            y: curr.y + ratio * (next.y - curr.y),
          });
        }
      } else if (!inCurr && inNext) {
        const denom = dCurr - dNext;
        if (Math.abs(denom) > 1e-6) {
          const ratio = dCurr / denom;
          out.push({
            x: curr.x + ratio * (next.x - curr.x),
            y: curr.y + ratio * (next.y - curr.y),
          });
        }
        out.push(next);
      }
    }
    return out;
  }

  function tracePolygon(ctx, poly) {
    if (poly.length < 3) return;
    ctx.beginPath();
    ctx.moveTo(poly[0].x, poly[0].y);
    for (let i = 1; i < poly.length; i++) {
      ctx.lineTo(poly[i].x, poly[i].y);
    }
    ctx.closePath();
  }

  function traceBookRoundedRect(ctx, W, H) {
    const rTL = 4;
    const rTR = 12;
    const rBR = 12;
    const rBL = 4;
    ctx.beginPath();
    ctx.moveTo(rTL, 0);
    ctx.lineTo(W - rTR, 0);
    ctx.quadraticCurveTo(W, 0, W, rTR);
    ctx.lineTo(W, H - rBR);
    ctx.quadraticCurveTo(W, H, W - rBR, H);
    ctx.lineTo(rBL, H);
    ctx.quadraticCurveTo(0, H, 0, H - rBL);
    ctx.lineTo(0, rTL);
    ctx.quadraticCurveTo(0, 0, rTL, 0);
    ctx.closePath();
  }

  // Equivalent of CSS `object-fit: contain` on a crisp black backdrop
  function drawImageContain(ctx, img, W, H) {
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    if (!img || !img.naturalWidth || !img.naturalHeight) return;

    const imgRatio = img.naturalWidth / img.naturalHeight;
    const boxRatio = W / H;
    let drawW = W;
    let drawH = H;
    let offsetX = 0;
    let offsetY = 0;

    if (imgRatio > boxRatio) {
      drawH = W / imgRatio;
      offsetY = (H - drawH) * 0.5;
    } else {
      drawW = H * imgRatio;
      offsetX = (W - drawW) * 0.5;
    }
    ctx.drawImage(img, offsetX, offsetY, drawW, drawH);
  }

  // Size canvas to cover #book-stage plus generous bleed margin for lifted paper corner
  function syncCanvasLayout() {
    const rect = bookStage.getBoundingClientRect();
    const W = Math.max(1, rect.width);
    const H = Math.max(1, rect.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    const padLeft = Math.round(W * 0.24);
    const padRight = 24;
    const padTop = Math.round(H * 0.22);
    const padBottom = Math.round(H * 0.14);

    const totalW = W + padLeft + padRight;
    const totalH = H + padTop + padBottom;

    curlCanvas.style.left = `${-padLeft}px`;
    curlCanvas.style.top = `${-padTop}px`;
    curlCanvas.style.width = `${totalW}px`;
    curlCanvas.style.height = `${totalH}px`;

    const pixelW = Math.round(totalW * dpr);
    const pixelH = Math.round(totalH * dpr);
    if (curlCanvas.width !== pixelW || curlCanvas.height !== pixelH) {
      curlCanvas.width = pixelW;
      curlCanvas.height = pixelH;
    }

    return { W, H, dpr, padLeft, padRight, padTop, padBottom, totalW, totalH };
  }

  /**
   * Render one frame of a realistic paper page curl.
   *
   * progress = 0 -> turning page lies 100% flat on top
   * progress = 1 -> turning page has completely curled past the left spine,
   *                 leaving the underlying DOM page 100% unobstructed.
   */
  function renderCurlFrame(turningImg, progress) {
    const layout = syncCanvasLayout();
    const { W, H, dpr, padLeft, padTop, totalW, totalH } = layout;
    const ctx = curlCtx;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, totalW, totalH);

    const p = clamp(progress, 0, 1);
    if (p >= 0.999) return;

    ctx.save();
    ctx.translate(padLeft, padTop);

    // Flat state (no curl yet)
    if (p <= 0.001) {
      traceBookRoundedRect(ctx, W, H);
      ctx.clip();
      drawImageContain(ctx, turningImg, W, H);
      ctx.restore();
      return;
    }

    // Natural hand-pull trajectory for the bottom-right corner C = (W, H)
    // Moves right-to-left across the book while lifting in a gentle upward arc,
    // then straightens parallel to the left spine as it completes the turn.
    const px = W - 2.18 * W * p;
    const arcLift = Math.sin(Math.PI * Math.pow(p, 0.72));
    const py = H - 0.20 * H * arcLift;

    const dx = W - px;
    const dy = H - py;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.5) {
      traceBookRoundedRect(ctx, W, H);
      ctx.clip();
      drawImageContain(ctx, turningImg, W, H);
      ctx.restore();
      return;
    }

    // Fold line L passes through midpoint M with unit normal u pointing toward (W, H)
    const ux = dx / dist;
    const uy = dy / dist;
    const mx = (W + px) * 0.5;
    const my = (H + py) * 0.5;

    const bookRect = [
      { x: 0, y: 0 },
      { x: W, y: 0 },
      { x: W, y: H },
      { x: 0, y: H },
    ];

    const flatPoly = clipPolygonHalfPlane(bookRect, mx, my, ux, uy, false);
    const liftedPoly = clipPolygonHalfPlane(bookRect, mx, my, ux, uy, true);

    // Measure how wide the curled flap currently is (max distance from fold line)
    let maxFlapDepth = 0;
    for (let i = 0; i < liftedPoly.length; i++) {
      const d = (liftedPoly[i].x - mx) * ux + (liftedPoly[i].y - my) * uy;
      if (d > maxFlapDepth) maxFlapDepth = d;
    }

    // Smooth fade-out once the rolling page glides past the left spine
    const spineFade = 1 - smoothstep(0.74, 0.99, p);

    // ---------------------------------------------------------
    // PASS 1: Cast shadow on the revealed page underneath (liftedPoly)
    // Leaves the rest of liftedPoly completely transparent so DOM #page-under shines through!
    // ---------------------------------------------------------
    if (liftedPoly.length >= 3 && maxFlapDepth > 1) {
      ctx.save();
      traceBookRoundedRect(ctx, W, H);
      ctx.clip();
      tracePolygon(ctx, liftedPoly);
      ctx.clip();

      const shadowSpan = clamp(maxFlapDepth * 0.52, 18, Math.min(135, W * 0.16));
      const shadowStrength = (0.48 * Math.min(1, maxFlapDepth / 55)) * spineFade;
      const grad = ctx.createLinearGradient(
        mx,
        my,
        mx + ux * shadowSpan,
        my + uy * shadowSpan
      );
      grad.addColorStop(0, `rgba(14, 9, 4, ${shadowStrength.toFixed(3)})`);
      grad.addColorStop(0.28, `rgba(14, 9, 4, ${(shadowStrength * 0.48).toFixed(3)})`);
      grad.addColorStop(0.68, `rgba(14, 9, 4, ${(shadowStrength * 0.13).toFixed(3)})`);
      grad.addColorStop(1, "rgba(14, 9, 4, 0)");

      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
    }

    // ---------------------------------------------------------
    // PASS 2: Remaining flat portion of the turning page (flatPoly)
    // ---------------------------------------------------------
    if (flatPoly.length >= 3) {
      ctx.save();
      traceBookRoundedRect(ctx, W, H);
      ctx.clip();
      tracePolygon(ctx, flatPoly);
      ctx.clip();

      drawImageContain(ctx, turningImg, W, H);

      // Subtle pre-fold curvature shading on the flat side right before the crease
      const bendWidth = clamp(maxFlapDepth * 0.22, 10, 42);
      const bendGrad = ctx.createLinearGradient(
        mx - ux * bendWidth,
        my - uy * bendWidth,
        mx,
        my
      );
      bendGrad.addColorStop(0, "rgba(25, 16, 6, 0)");
      bendGrad.addColorStop(0.7, "rgba(25, 16, 6, 0.08)");
      bendGrad.addColorStop(1, "rgba(18, 10, 3, 0.22)");
      ctx.fillStyle = bendGrad;
      ctx.fillRect(0, 0, W, H);

      ctx.restore();
    }

    // ---------------------------------------------------------
    // PASS 3 & 4: Curled-back paper flap (reflected across fold line L)
    // ---------------------------------------------------------
    if (liftedPoly.length >= 3 && maxFlapDepth > 1 && spineFade > 0.01) {
      const mDotU = mx * ux + my * uy;
      const curledPoly = liftedPoly.map((pt) => {
        const d = (pt.x - mx) * ux + (pt.y - my) * uy;
        return {
          x: pt.x - 2 * d * ux,
          y: pt.y - 2 * d * uy,
        };
      });

      ctx.save();
      ctx.globalAlpha = spineFade;

      // Pass 3: Soft drop shadow cast by the curled paper onto the book below
      ctx.save();
      tracePolygon(ctx, curledPoly);
      ctx.shadowColor = "rgba(12, 7, 2, 0.36)";
      ctx.shadowBlur = clamp(maxFlapDepth * 0.14, 10, 30);
      ctx.shadowOffsetX = -ux * clamp(maxFlapDepth * 0.04, 2, 9);
      ctx.shadowOffsetY = -uy * clamp(maxFlapDepth * 0.04, 2, 9) + 3;
      ctx.fillStyle = "#f5ede0";
      ctx.fill();
      ctx.restore();

      // Pass 4: Paper reverse texture, translucent mirrored artwork, and cylindrical curl light
      ctx.save();
      tracePolygon(ctx, curledPoly);
      ctx.clip();

      // Warm cream book-paper reverse surface
      ctx.fillStyle = "#f5ede0";
      ctx.fillRect(-padLeft, -padTop, totalW, totalH);

      // Faint mirrored ink bleed-through of the turning page onto the paper back
      if (turningImg && turningImg.naturalWidth > 0) {
        ctx.save();
        const a = 1 - 2 * ux * ux;
        const b = -2 * ux * uy;
        const c = -2 * ux * uy;
        const d = 1 - 2 * uy * uy;
        const e = 2 * mDotU * ux;
        const f = 2 * mDotU * uy;
        ctx.transform(a, b, c, d, e, f);
        ctx.globalAlpha = 0.19 * spineFade;
        drawImageContain(ctx, turningImg, W, H);
        ctx.restore();
      }

      // Cylindrical curl highlight & shadow gradient across the arched paper sheet
      const curlGrad = ctx.createLinearGradient(
        mx,
        my,
        mx - ux * maxFlapDepth,
        my - uy * maxFlapDepth
      );
      curlGrad.addColorStop(0.0, "rgba(42, 26, 10, 0.26)");
      curlGrad.addColorStop(0.06, "rgba(255, 253, 248, 0.68)");
      curlGrad.addColorStop(0.16, "rgba(255, 252, 244, 0.42)");
      curlGrad.addColorStop(0.36, "rgba(245, 236, 220, 0.08)");
      curlGrad.addColorStop(0.72, "rgba(86, 62, 36, 0.14)");
      curlGrad.addColorStop(0.94, "rgba(54, 36, 18, 0.21)");
      curlGrad.addColorStop(1.0, "rgba(28, 18, 8, 0.28)");

      ctx.fillStyle = curlGrad;
      ctx.fillRect(-padLeft, -padTop, totalW, totalH);

      // Subtle paper fiber sheen along the outer curled paper rim
      tracePolygon(ctx, curledPoly);
      ctx.strokeStyle = "rgba(255, 250, 240, 0.72)";
      ctx.lineWidth = 1.25;
      ctx.stroke();

      ctx.restore();
      ctx.restore();
    }

    ctx.restore();

    // Soft left-edge feather mask so the curled page never hits a sharp canvas boundary
    if (p > 0.42) {
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalCompositeOperation = "destination-in";
      const fadeW = Math.max(40, padLeft * 0.72);
      const maskGrad = ctx.createLinearGradient(0, 0, fadeW, 0);
      maskGrad.addColorStop(0, "rgba(0, 0, 0, 0)");
      maskGrad.addColorStop(1, "rgba(0, 0, 0, 1)");
      ctx.fillStyle = maskGrad;
      ctx.fillRect(0, 0, fadeW, totalH);
      ctx.fillStyle = "#000";
      ctx.fillRect(fadeW, 0, totalW - fadeW, totalH);
      ctx.restore();
    }
  }

  // =========================================================
  // STORYBOOK READER & PAGE MANAGEMENT
  // =========================================================

  function isEndingIndex(index, story = state.currentStory) {
    return Boolean(story && index >= story.pages.length);
  }

  function createPageContent(story, index, { interactive = true } = {}) {
    if (isEndingIndex(index, story)) {
      const fragment = endingTemplate.content.cloneNode(true);
      const root = fragment.querySelector(".ending-spread");
      const bgImg = root.querySelector(".ending-bg-img");
      const titleEl = root.querySelector(".ending-title");
      const btnLibrary = root.querySelector('[data-action="library"]');
      const btnReplay = root.querySelector('[data-action="replay"]');

      const endingBgSrc =
        story.endingBackground ||
        story.pages[story.pages.length - 1] ||
        story.cover;
      bgImg.src = endingBgSrc;
      titleEl.textContent = `《${story.title}》`;

      if (interactive) {
        btnLibrary.addEventListener("click", (e) => {
          e.stopPropagation();
          showLibraryView();
        });
        btnReplay.addEventListener("click", (e) => {
          e.stopPropagation();
          replayStory();
        });
      } else {
        btnLibrary.tabIndex = -1;
        btnReplay.tabIndex = -1;
      }

      return root;
    }

    const img = document.createElement("img");
    img.className = "slide-image";
    img.src = story.pages[index];
    img.alt = `${story.title} - ${index + 1}페이지`;
    img.draggable = false;
    return img;
  }

  function setSlotContent(slotEl, node) {
    slotEl.innerHTML = "";
    if (node) {
      slotEl.appendChild(node);
    }
  }

  function preloadAround(story, index) {
    [index - 1, index, index + 1, index + 2].forEach((i) => {
      if (i >= 0 && i < story.pages.length) {
        getCachedImage(story.pages[i]);
      }
    });
    if (story.endingBackground && index >= story.pages.length - 2) {
      getCachedImage(story.endingBackground);
    }
  }

  function openStory(story) {
    cancelAllCurlActivity();
    state.currentStory = story;
    state.pageIndex = 0;

    const aspect = story.aspectRatio || 16 / 9;
    bookShell.style.setProperty("--book-aspect", String(aspect));
    readerStoryTitle.textContent = story.title;
    document.title = `${story.title} — 규천이 동화책방`;

    libraryView.classList.add("hidden");
    readerView.classList.remove("hidden");
    window.scrollTo(0, 0);

    buildProgressDots(story);
    renderStaticPage(0);
    preloadAround(story, 0);

    try {
      history.replaceState(null, "", `#${encodeURIComponent(story.id)}`);
    } catch {
      // Ignore if running in a restricted origin.
    }

    bookStage.focus({ preventScroll: true });
  }

  function buildProgressDots(story) {
    progressDots.innerHTML = "";
    const totalSteps = story.pages.length + 1;
    for (let i = 0; i < totalSteps; i++) {
      const dot = document.createElement("button");
      dot.type = "button";
      const isEnd = i === story.pages.length;
      dot.className = isEnd ? "progress-dot dot-end" : "progress-dot";
      dot.setAttribute("role", "tab");
      dot.setAttribute(
        "aria-label",
        isEnd ? "이야기 마무리 화면" : `${i + 1}페이지로 이동`
      );
      dot.addEventListener("click", (e) => {
        e.stopPropagation();
        goToPage(i);
      });
      progressDots.appendChild(dot);
    }
  }

  function updateReaderChrome() {
    const story = state.currentStory;
    if (!story) return;

    const totalPages = story.pages.length;
    const onEnding = isEndingIndex(state.pageIndex, story);

    if (onEnding) {
      pageCounter.textContent = "이야기 끝";
      bookStage.classList.add("is-ending");
      bookStage.removeAttribute("role");
      bookStage.removeAttribute("tabindex");
      btnNext.disabled = true;
      btnNextLabel.textContent = "끝";
      readerHint.innerHTML = `<strong>다른 이야기 보러가기</strong> 또는 <strong>다시 보기</strong>를 선택하세요`;
    } else {
      pageCounter.textContent = `${state.pageIndex + 1} / ${totalPages}`;
      bookStage.classList.remove("is-ending");
      bookStage.setAttribute("role", "button");
      bookStage.setAttribute("tabindex", "0");
      btnNext.disabled = false;
      btnNextLabel.textContent = state.pageIndex === totalPages - 1 ? "이야기 끝" : "다음";
      readerHint.innerHTML = coarsePointerQuery.matches
        ? `화면을 터치하거나 좌우로 밀어 넘기세요`
        : `클릭 또는 <kbd>Space</kbd> 로 다음 페이지`;
    }

    btnPrev.disabled = state.pageIndex <= 0;

    const remainingRatio = Math.max(0, (totalPages - state.pageIndex) / totalPages);
    const depthPx = Math.round(3 + remainingRatio * 9);
    bookThickness.style.setProperty("--stack-depth", `${depthPx}px`);

    const dots = progressDots.querySelectorAll(".progress-dot");
    dots.forEach((dot, idx) => {
      const active = idx === state.pageIndex;
      dot.classList.toggle("active", active);
      dot.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  function renderStaticPage(index) {
    const story = state.currentStory;
    if (!story) return;

    state.pageIndex = index;
    state.hoverCurrent = 0;
    state.hoverTarget = 0;
    state.hoverPreparedForPage = -1;

    setSlotContent(currentSlot, createPageContent(story, index, { interactive: true }));
    setSlotContent(underSlot, null);

    pageCurrent.classList.remove("hidden");
    curlCanvas.classList.add("hidden");

    updateReaderChrome();
  }

  function stopHoverAnimation() {
    if (state.hoverRafId) {
      cancelAnimationFrame(state.hoverRafId);
      state.hoverRafId = null;
    }
  }

  function cancelAllCurlActivity() {
    stopHoverAnimation();
    if (state.turnRafId) {
      cancelAnimationFrame(state.turnRafId);
      state.turnRafId = null;
    }
    state.isTurning = false;
    state.activeTurnTarget = null;
    state.hoverCurrent = 0;
    state.hoverTarget = 0;
    state.hoverPreparedForPage = -1;
    curlCanvas.classList.add("hidden");
    pageCurrent.classList.remove("hidden");
  }

  // Interactive gentle corner peek when hovering near the bottom-right paper corner
  function updateCornerHoverPeek(targetProgress) {
    const story = state.currentStory;
    if (!story || state.isTurning || isEndingIndex(state.pageIndex, story)) return;
    if (reducedMotionQuery.matches) return;

    state.hoverTarget = targetProgress;
    if (state.hoverRafId) return;

    const currentIdx = state.pageIndex;
    const imgEntry = getCachedImage(story.pages[currentIdx]);
    if (!imgEntry || !imgEntry.loaded) return;

    const stepHover = () => {
      state.hoverRafId = null;
      if (!state.currentStory || state.isTurning || state.pageIndex !== currentIdx) return;

      const diff = state.hoverTarget - state.hoverCurrent;
      state.hoverCurrent += diff * 0.22;

      if (Math.abs(diff) < 0.0015) {
        state.hoverCurrent = state.hoverTarget;
      }

      if (state.hoverCurrent > 0.002) {
        if (state.hoverPreparedForPage !== currentIdx) {
          setSlotContent(
            underSlot,
            createPageContent(story, currentIdx + 1, { interactive: false })
          );
          state.hoverPreparedForPage = currentIdx;
        }
        pageCurrent.classList.add("hidden");
        curlCanvas.classList.remove("hidden");
        renderCurlFrame(imgEntry.img, state.hoverCurrent);
      } else {
        state.hoverCurrent = 0;
        pageCurrent.classList.remove("hidden");
        curlCanvas.classList.add("hidden");
        if (state.hoverPreparedForPage === currentIdx) {
          setSlotContent(underSlot, null);
          state.hoverPreparedForPage = -1;
        }
      }

      if (Math.abs(state.hoverTarget - state.hoverCurrent) >= 0.0015) {
        state.hoverRafId = requestAnimationFrame(stepHover);
      }
    };

    state.hoverRafId = requestAnimationFrame(stepHover);
  }

  async function turnToPage(targetIndex, direction) {
    const story = state.currentStory;
    if (!story) return;

    const maxIndex = story.pages.length;
    const clamped = Math.max(0, Math.min(maxIndex, targetIndex));
    if (clamped === state.pageIndex && !state.isTurning) return;

    // If a turn is already playing, snap-complete it cleanly before starting the new turn
    if (state.isTurning) {
      const settledIndex = state.activeTurnTarget ?? state.pageIndex;
      cancelAllCurlActivity();
      renderStaticPage(settledIndex);
      if (clamped === settledIndex) return;
    }

    const fromIndex = state.pageIndex;
    const dir = direction || (clamped > fromIndex ? "forward" : "backward");

    // Capture any active corner hover peek so the turn continues seamlessly from it
    const initialHoverProgress =
      dir === "forward" && state.hoverPreparedForPage === fromIndex
        ? state.hoverCurrent
        : 0;
    stopHoverAnimation();
    state.hoverTarget = 0;
    state.hoverCurrent = 0;
    state.hoverPreparedForPage = -1;

    // Forward: `fromIndex` (always a slide) curls away to reveal `clamped` (slide or Ending).
    // Backward: `clamped` (always a slide) uncurls back over `fromIndex` (slide or Ending).
    const turningSlideIndex = dir === "forward" ? fromIndex : clamped;
    const underPageIndex = dir === "forward" ? clamped : fromIndex;

    state.isTurning = true;
    state.activeTurnTarget = clamped;
    state.pageIndex = clamped;
    updateReaderChrome();
    preloadAround(story, clamped);
    playPageTurnSound();

    const imgEntry = getCachedImage(story.pages[turningSlideIndex]);
    const turningImg = imgEntry
      ? imgEntry.loaded
        ? imgEntry.img
        : await imgEntry.promise
      : null;

    // Abort cleanly if user navigated away while waiting for image decode
    if (!state.isTurning || state.currentStory !== story || state.activeTurnTarget !== clamped) {
      return;
    }

    if (!turningImg) {
      state.isTurning = false;
      state.activeTurnTarget = null;
      renderStaticPage(clamped);
      return;
    }

    setSlotContent(
      underSlot,
      createPageContent(story, underPageIndex, { interactive: dir === "forward" })
    );
    pageCurrent.classList.add("hidden");
    curlCanvas.classList.remove("hidden");

    const startP = dir === "forward" ? initialHoverProgress : 1;
    const endP = dir === "forward" ? 1 : 0;
    const baseDuration = reducedMotionQuery.matches
      ? REDUCED_MOTION_DURATION_MS
      : TURN_DURATION_MS;
    const duration = baseDuration * Math.max(0.35, Math.abs(endP - startP));
    const startTime = performance.now();

    // Render initial frame immediately to prevent any 1-frame flash
    renderCurlFrame(turningImg, startP);

    const tick = (now) => {
      if (!state.isTurning || state.activeTurnTarget !== clamped) return;

      const rawT = clamp((now - startTime) / duration, 0, 1);
      const eased = easeInOutCubic(rawT);
      const progress = startP + (endP - startP) * eased;

      renderCurlFrame(turningImg, progress);

      if (rawT < 1) {
        state.turnRafId = requestAnimationFrame(tick);
      } else {
        state.turnRafId = null;
        state.isTurning = false;
        state.activeTurnTarget = null;
        renderStaticPage(clamped);
      }
    };

    state.turnRafId = requestAnimationFrame(tick);
  }

  function nextPage() {
    const story = state.currentStory;
    if (!story) return;
    if (isEndingIndex(state.pageIndex, story)) return;
    turnToPage(state.pageIndex + 1, "forward");
  }

  function prevPage() {
    const story = state.currentStory;
    if (!story) return;
    if (state.pageIndex <= 0) return;
    turnToPage(state.pageIndex - 1, "backward");
  }

  function goToPage(index) {
    if (!state.currentStory) return;
    if (index === state.pageIndex) return;
    turnToPage(index, index > state.pageIndex ? "forward" : "backward");
  }

  function replayStory() {
    if (!state.currentStory) return;
    turnToPage(0, "backward");
  }

  // =========================================================
  // EVENT LISTENERS (MOUSE CLICK, HOVER PEEK, SPACEBAR, TOUCH)
  // =========================================================

  // Track recent swipe so a touch swipe never double-triggers a synthetic click
  let lastSwipeAt = 0;

  // Mouse click / tap anywhere on the book page turns to the next page
  bookStage.addEventListener("click", (e) => {
    if (performance.now() - lastSwipeAt < 350) return;
    if (!state.currentStory) return;
    if (isEndingIndex(state.pageIndex)) return;
    if (e.target.closest("button")) return;
    nextPage();
  });

  // Gentle real-paper corner peek when hovering near the bottom-right corner (desktop/mouse only)
  bookStage.addEventListener("mousemove", (e) => {
    if (coarsePointerQuery.matches) return;
    if (!state.currentStory || state.isTurning || isEndingIndex(state.pageIndex)) return;
    const rect = bookStage.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;
    const relY = (e.clientY - rect.top) / rect.height;

    if (relX > 0.68 && relY > 0.56) {
      const proximity = clamp((relX - 0.68) / 0.32, 0, 1) * clamp((relY - 0.56) / 0.44, 0, 1);
      updateCornerHoverPeek(0.032 + HOVER_PEEK_PROGRESS * Math.sqrt(proximity));
    } else if (state.hoverTarget > 0 || state.hoverCurrent > 0) {
      updateCornerHoverPeek(0);
    }
  });

  bookStage.addEventListener("mouseleave", () => {
    if (state.hoverTarget > 0 || state.hoverCurrent > 0) {
      updateCornerHoverPeek(0);
    }
  });

  // Keyboard controls: Spacebar / ArrowRight -> Next, ArrowLeft / Backspace -> Prev, Esc -> Library
  window.addEventListener("keydown", (e) => {
    if (!state.currentStory) return;

    if (e.code === "Space" || e.key === " ") {
      if (isEndingIndex(state.pageIndex) && document.activeElement?.tagName === "BUTTON") {
        return;
      }
      e.preventDefault();
      if (!isEndingIndex(state.pageIndex)) {
        nextPage();
      }
      return;
    }

    if (e.key === "ArrowRight") {
      e.preventDefault();
      nextPage();
    } else if (e.key === "ArrowLeft" || e.key === "Backspace") {
      e.preventDefault();
      prevPage();
    } else if (e.key === "Escape") {
      if (state.isFullscreen) {
        e.preventDefault();
        exitFullscreenMode();
      } else if (!getNativeFullscreenElement()) {
        showLibraryView();
      }
    }
  });

  // Touch swipe support for tablets & phones
  let touchStartX = null;
  let touchStartY = null;

  bookStage.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    },
    { passive: true }
  );

  bookStage.addEventListener(
    "touchend",
    (e) => {
      if (touchStartX === null || touchStartY === null) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      touchStartX = null;
      touchStartY = null;

      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        lastSwipeAt = performance.now();
        if (dx < 0) {
          nextPage();
        } else {
          prevPage();
        }
      }
    },
    { passive: true }
  );

  btnPrev.addEventListener("click", (e) => {
    e.stopPropagation();
    prevPage();
  });

  btnNext.addEventListener("click", (e) => {
    e.stopPropagation();
    nextPage();
  });

  btnBackLibrary.addEventListener("click", () => {
    showLibraryView();
  });

  btnSound.addEventListener("click", () => {
    state.soundEnabled = !state.soundEnabled;
    btnSound.setAttribute("aria-pressed", String(state.soundEnabled));
    iconSoundOn.classList.toggle("hidden", !state.soundEnabled);
    iconSoundOff.classList.toggle("hidden", state.soundEnabled);
  });

  function getNativeFullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function applyFullscreenUI(active) {
    state.isFullscreen = active;
    readerView.classList.toggle("is-fullscreen", active);
    btnFullscreen.setAttribute("aria-pressed", String(active));
    btnFullscreen.title = active ? "전체 화면 나가기" : "전체 화면";
    btnFullscreen.setAttribute("aria-label", active ? "전체 화면 나가기" : "전체 화면");
    iconFsEnter.classList.toggle("hidden", active);
    iconFsExit.classList.toggle("hidden", !active);

    // Reset any hover peek so curl canvas re-measures the new stage size cleanly
    if (!state.isTurning && state.hoverCurrent > 0) {
      stopHoverAnimation();
      renderStaticPage(state.pageIndex);
    }
  }

  async function enterFullscreenMode() {
    applyFullscreenUI(true);
    const root = document.documentElement;
    try {
      if (!getNativeFullscreenElement()) {
        if (root.requestFullscreen) {
          await root.requestFullscreen({ navigationUI: "hide" });
          state.nativeFullscreenActive = Boolean(getNativeFullscreenElement());
        } else if (root.webkitRequestFullscreen) {
          root.webkitRequestFullscreen();
          state.nativeFullscreenActive = Boolean(getNativeFullscreenElement());
        }
      }
    } catch {
      // Native Fullscreen API unavailable (e.g., iOS Safari or embedded webview):
      // keep CSS immersive fullscreen active seamlessly.
      state.nativeFullscreenActive = false;
    }
  }

  async function exitFullscreenMode() {
    applyFullscreenUI(false);
    state.nativeFullscreenActive = false;
    try {
      if (document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
      } else if (document.webkitFullscreenElement && document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      }
    } catch {
      // Ignore exit errors if browser already exited native fullscreen.
    }
  }

  btnFullscreen.addEventListener("click", (e) => {
    e.stopPropagation();
    if (state.isFullscreen) {
      exitFullscreenMode();
    } else {
      enterFullscreenMode();
    }
  });

  function handleNativeFullscreenChange() {
    const nativeEl = getNativeFullscreenElement();
    if (nativeEl) {
      state.nativeFullscreenActive = true;
      if (!state.isFullscreen && state.currentStory) {
        applyFullscreenUI(true);
      }
    } else if (state.nativeFullscreenActive) {
      // User exited native fullscreen via system Escape / OS gesture
      state.nativeFullscreenActive = false;
      if (state.isFullscreen) {
        applyFullscreenUI(false);
      }
    }
  }

  document.addEventListener("fullscreenchange", handleNativeFullscreenChange);
  document.addEventListener("webkitfullscreenchange", handleNativeFullscreenChange);

  window.addEventListener("resize", () => {
    if (!state.currentStory) return;
    if (!state.isTurning && state.hoverCurrent > 0) {
      stopHoverAnimation();
      renderStaticPage(state.pageIndex);
    }
  });

  // =========================================================
  // INITIALIZE APP
  // =========================================================

  async function init() {
    const manifest = await loadManifest();
    state.stories = Array.isArray(manifest.stories) ? manifest.stories : [];
    renderLibrary();

    const hashId = decodeURIComponent((window.location.hash || "").replace(/^#/, ""));
    if (hashId) {
      const matched = state.stories.find((s) => s.id === hashId);
      if (matched) {
        openStory(matched);
      }
    }
  }

  init();
})();
