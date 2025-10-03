// ChatGPT Focus Mask — React-safe overlays + smooth fades + zig-zag trigger
// - Idle -> fade chrome (header/nav/aside/composer/disclaimer) and show overlays
// - Zig-zag mouse (or key/click) -> bring chrome back (scroll alone won't)
// - Fills to bottom (no bottom haze). Shift+F toggles manually.

// ---------- Tunables ----------
const IDLE_MS = 4000;         // idle before focus
const TRANSITION_MS = 2000;   // fade duration (ms)

// Zig-zag (left<->right) detection to restore/postpone
const ZIGZAG_WINDOW_MS = 700; // time window to detect pattern
const ZIGZAG_TURNS = 3;       // min direction alternations
const ZIGZAG_MIN_DX = 6;      // min dx per sample (px)
const ZIGZAG_MIN_TOTAL_X = 60;// min total |dx| in window (px)

const KEYBOARD_BREAKS_FOCUS = true;
const CLICK_BREAKS_FOCUS = true;

// ---------- State ----------
let idleTimer = null;
let focused = false;

let overlays = null;
let mainEl = null;
let mainResizeObs = null;
let domObs = null;
let fadeHideTimer = null;   // after fade, hard-hide chrome to remove layout gap

// Zig-zag state
let lastX = null;
let lastDir = 0;            // -1 left, +1 right, 0 unknown
let turnTimes = [];         // timestamps of alternations
let moves = [];             // [absDx, ts]

// ---------- Helpers ----------
function qsMain() {
  // Prefer ARIA landmark; fallback to <main>
  return document.querySelector('[role="main"]') || document.querySelector('main');
}

function makeOverlays() {
  if (overlays) return overlays;

  const bg = getComputedStyle(document.body).backgroundColor || '#000';
  const mk = (id) => {
    const d = document.createElement('div');
    d.id = id;
    d.setAttribute('data-focus-mask', '1');
    Object.assign(d.style, {
      position: 'fixed',
      zIndex: '2147483647',
      background: bg,
      pointerEvents: 'none',                      // when hidden
      opacity: '0',
      transition: `opacity ${TRANSITION_MS/1000}s ease`,
      display: 'block'
    });
    document.documentElement.appendChild(d);
    return d;
  };

  overlays = {
    top: mk('__focus_top'),
    left: mk('__focus_left'),
    right: mk('__focus_right'),
    bottom: mk('__focus_bottom')
  };
  return overlays;
}

function showOverlays() {
  const o = makeOverlays();
  void o.top.offsetHeight; // reflow to ensure transition triggers
  Object.values(o).forEach(el => {
    el.style.pointerEvents = 'auto';
    el.style.opacity = '1';
  });
}

function hideOverlays() {
  if (!overlays) return;
  Object.values(overlays).forEach(el => {
    el.style.opacity = '0';
    el.style.pointerEvents = 'none';
  });
}

function updateOverlayPositions() {
  if (!mainEl || !document.contains(mainEl)) {
    mainEl = qsMain();
    if (!mainEl) return;
  }

  const rect = mainEl.getBoundingClientRect();
  const vw = Math.max(document.documentElement.clientWidth, window.innerWidth || 0);
  const vh = Math.max(document.documentElement.clientHeight, window.innerHeight || 0);
  const o = makeOverlays();

  // Define the "hole" we keep clear
  const holeTop = Math.max(0, rect.top);
  const holeLeft = Math.max(0, rect.left);
  const holeRight = Math.min(vw, rect.right);
  // key: when focused, stretch the hole to viewport bottom (no bottom haze)
  const holeBottom = focused ? vh : Math.min(vh, rect.bottom);

  // Top overlay
  Object.assign(o.top.style, {
    top: '0px',
    left: '0px',
    width: vw + 'px',
    height: holeTop + 'px'
  });

  // Left overlay
  Object.assign(o.left.style, {
    top: holeTop + 'px',
    left: '0px',
    width: holeLeft + 'px',
    height: (holeBottom - holeTop) + 'px'
  });

  // Right overlay
  Object.assign(o.right.style, {
    top: holeTop + 'px',
    left: holeRight + 'px',
    width: Math.max(0, vw - holeRight) + 'px',
    height: (holeBottom - holeTop) + 'px'
  });

  // Bottom overlay
  Object.assign(o.bottom.style, {
    top: holeBottom + 'px',
    left: '0px',
    width: vw + 'px',
    height: Math.max(0, vh - holeBottom) + 'px'
  });
}

// Inject CSS that fades chrome, then hard-hides it after fade completes
function injectHideCSS() {
  if (document.getElementById('__focusHideCSS')) return;
  const style = document.createElement('style');
  style.id = '__focusHideCSS';
  style.textContent = `
    /* smooth fade for all non-conversation chrome */
    header, nav, aside,
    [data-testid="composer"],
    form,
    footer,
    [data-testid="system-message"],
    .text-xs.text-center.text-token-text-secondary,
    /* catch sticky/gradient separators near bottom */
    [class*="gradient"], [class*="bg-gradient"], [class*="from-token"], [class*="to-token"],
    [class*="sticky"][class*="bottom"] {
      transition: opacity ${TRANSITION_MS/1000}s ease;
    }

    /* fade out while focused */
    .__focusActive header,
    .__focusActive nav,
    .__focusActive aside,
    .__focusActive [data-testid="composer"],
    .__focusActive form,
    .__focusActive footer,
    .__focusActive [data-testid="system-message"],
    .__focusActive .text-xs.text-center.text-token-text-secondary,
    .__focusActive [class*="gradient"],
    .__focusActive [class*="bg-gradient"],
    .__focusActive [class*="from-token"],
    .__focusActive [class*="to-token"],
    .__focusActive [class*="sticky"][class*="bottom"] {
      opacity: 0 !important;
      pointer-events: none !important;
    }

    /* after fade completes, remove from layout (prevents bottom haze/gap) */
    .__focusActiveDone header,
    .__focusActiveDone nav,
    .__focusActiveDone aside,
    .__focusActiveDone [data-testid="composer"],
    .__focusActiveDone form,
    .__focusActiveDone footer,
    .__focusActiveDone [data-testid="system-message"],
    .__focusActiveDone .text-xs.text-center.text-token-text-secondary,
    .__focusActiveDone [class*="gradient"],
    .__focusActiveDone [class*="bg-gradient"],
    .__focusActiveDone [class*="from-token"],
    .__focusActiveDone [class*="to-token"],
    .__focusActiveDone [class*="sticky"][class*="bottom"] {
      display: none !important;
    }
  `;
  document.head.appendChild(style);
}

// ---------- Zig-zag detection ----------
function pruneZigZag(now) {
  while (turnTimes.length && now - turnTimes[0] > ZIGZAG_WINDOW_MS) turnTimes.shift();
  while (moves.length && now - moves[0][1] > ZIGZAG_WINDOW_MS) moves.shift();
}

function totalAbsDx() {
  let s = 0; for (let i = 0; i < moves.length; i++) s += moves[i][0];
  return s;
}

function onMouseMove(e) {
  const x = e.clientX;
  const now = performance.now();
  if (lastX === null) { lastX = x; return; }

  const dx = x - lastX;
  lastX = x;

  if (Math.abs(dx) < ZIGZAG_MIN_DX) { pruneZigZag(now); return; }

  const dir = Math.sign(dx);
  if (lastDir !== 0 && dir !== 0 && dir !== lastDir) turnTimes.push(now);
  lastDir = dir;

  moves.push([Math.abs(dx), now]);
  pruneZigZag(now);

  if (turnTimes.length >= ZIGZAG_TURNS && totalAbsDx() >= ZIGZAG_MIN_TOTAL_X) {
    turnTimes = []; moves = [];
    if (focused) disableFocus();   // fade chrome back in
    else resetIdle();              // postpone entering focus
  }
}

// ---------- Focus control ----------
function enableFocus() {
  if (focused) return;
  mainEl = qsMain();
  if (!mainEl) return;

  if (!mainResizeObs) mainResizeObs = new ResizeObserver(updateOverlayPositions);
  mainResizeObs.observe(mainEl);

  if (!domObs) {
    domObs = new MutationObserver(() => {
      const current = qsMain();
      if (current !== mainEl) {
        if (mainEl && mainResizeObs) mainResizeObs.unobserve(mainEl);
        mainEl = current;
        if (mainEl && mainResizeObs) mainResizeObs.observe(mainEl);
      }
      if (focused) updateOverlayPositions();
    });
    domObs.observe(document.documentElement, { childList: true, subtree: true });
  }

  injectHideCSS();
  document.documentElement.classList.add('__focusActive');

  // After fade finishes, hard-hide to remove layout gaps (no bottom haze)
  clearTimeout(fadeHideTimer);
  fadeHideTimer = setTimeout(() => {
    document.documentElement.classList.add('__focusActiveDone');
    updateOverlayPositions(); // recompute with chrome removed
  }, TRANSITION_MS + 30);

  updateOverlayPositions();
  showOverlays();
  focused = true;
}

function disableFocus() {
  if (!focused) return;

  hideOverlays();
  if (mainResizeObs && mainEl) mainResizeObs.unobserve(mainEl);

  // Bring chrome back into layout first…
  clearTimeout(fadeHideTimer);
  document.documentElement.classList.remove('__focusActiveDone');
  void document.documentElement.offsetHeight; // force reflow
  // …then remove fade class so it animates back in
  document.documentElement.classList.remove('__focusActive');

  focused = false;
}

function resetIdle() {
  clearTimeout(idleTimer);
  if (focused) disableFocus();
  idleTimer = setTimeout(enableFocus, IDLE_MS);
}

// ---------- Listeners ----------
document.addEventListener('mousemove', onMouseMove, { capture: true, passive: true });

// Scrolling/wheel should NOT restore or postpone by itself
document.addEventListener('wheel', () => {}, { passive: true });

document.addEventListener('keydown', e => {
  if (KEYBOARD_BREAKS_FOCUS) { if (focused) disableFocus(); resetIdle(); }
}, true);

document.addEventListener('mousedown', e => {
  if (CLICK_BREAKS_FOCUS) { if (focused) disableFocus(); resetIdle(); }
}, true);

document.addEventListener('touchstart', e => {
  if (CLICK_BREAKS_FOCUS) { if (focused) disableFocus(); resetIdle(); }
}, { capture: true, passive: true });

// Manual toggle
document.addEventListener('keydown', e => {
  if (e.shiftKey && e.key.toLowerCase() === 'f') {
    focused ? disableFocus() : enableFocus();
  }
}, true);

// Keep overlays aligned
window.addEventListener('resize', () => focused && updateOverlayPositions(), { passive: true });
window.addEventListener('scroll', () => focused && updateOverlayPositions(), { passive: true });

// Kick off
resetIdle();
