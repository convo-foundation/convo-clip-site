import { createGifSink, createWebmSink, webmSupported } from './encoders.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const tick = () => new Promise((r) => setTimeout(r, 0));
const abortError = () => new DOMException('Cancelled', 'AbortError');

const MIN_CLIP = 0.1;    // seconds
const MIN_CROP = 0.05;   // fraction of the frame
const LONG_CLIP = 15;    // seconds before we warn about size
const CORNER_RADIUS = 20; // px on the exported file
const FORMAT_NAMES = { gif: 'GIF', webm: 'WebM', both: 'GIF + WebM' };

const PRESETS = {
  'email-gif': { format: 'gif', fps: 10, width: 480, gifColors: 128 },
  'docs-gif': { format: 'gif', fps: 12, width: 640, gifColors: 256 },
  'web-webm': { format: 'webm', fps: 30, width: 720, webmQuality: 'medium' },
  'sign-webm': { format: 'webm', fps: 30, width: 640, webmQuality: 'high' },
};

const state = {
  name: 'clip',
  url: null,
  duration: 0,
  vw: 0,
  vh: 0,
  start: 0,
  end: 0,
  crop: { x: 0, y: 0, w: 1, h: 1 },
  aspect: null,
  format: 'gif',
  fps: 12,
  width: 480,
  gifColors: 256,
  gifDither: true,
  webmQuality: 'medium',
  corners: 'rounded', // 'rounded' | 'none'
  maxSizeMB: 0, // 0 = no limit
  busy: false,
};

// Which encoders the current format needs.
const wantsGif = () => state.format !== 'webm';
const wantsWebm = () => state.format !== 'gif';

const inViewer = 'claude' in window;
const video = $('video');
// A second, hidden element does all frame grabbing so the preview keeps playing.
const work = document.createElement('video');
work.muted = true;
work.playsInline = true;
work.preload = 'auto';
// iPhone Safari doesn't decode frames for a video that isn't on the page, so it sits in the
// page, too small and faint to see.
work.className = 'work-video';
work.setAttribute('aria-hidden', 'true');
document.body.append(work);

// iOS ignores preload until a video has played, so play it for a moment, muted.
async function primeWork() {
  try {
    await work.play();
    work.pause();
  } catch { /* not allowed or not needed; seeking still works on most browsers */ }
}

/* ---------- Loading ---------- */

function once(target, event) {
  return new Promise((resolve, reject) => {
    const ok = () => { target.removeEventListener('error', fail); resolve(); };
    const fail = () => { target.removeEventListener(event, ok); reject(new Error('unplayable')); };
    target.addEventListener(event, ok, { once: true });
    target.addEventListener('error', fail, { once: true });
  });
}

// MediaRecorder WebM files report an infinite duration until the browser scans to the end.
async function ensureDuration(v) {
  if (Number.isFinite(v.duration) && v.duration > 0) return;
  await new Promise((resolve) => {
    const check = () => {
      if (Number.isFinite(v.duration)) {
        v.removeEventListener('durationchange', check);
        resolve();
      }
    };
    v.addEventListener('durationchange', check);
    v.currentTime = 1e101;
    setTimeout(resolve, 4000);
  });
  v.currentTime = 0;
}

async function loadSource(blob, name, fromRecording = false) {
  hideError($('sourceError'));
  const url = URL.createObjectURL(blob);
  try {
    video.src = url;
    work.src = url;
    await Promise.all([once(video, 'loadedmetadata'), once(work, 'loadedmetadata')]);
    await Promise.all([ensureDuration(video), ensureDuration(work)]);
    await primeWork();
  } catch {
    URL.revokeObjectURL(url);
    showError($('sourceError'), 'This browser can’t play that file. Try MP4 (H.264) or WebM.');
    return;
  }
  if (state.url) URL.revokeObjectURL(state.url);
  state.url = url;
  state.name = (name || 'clip').replace(/\.[^.]+$/, '') || 'clip';
  state.fromRecording = fromRecording;
  state.duration = video.duration;
  state.vw = video.videoWidth;
  state.vh = video.videoHeight;
  state.start = 0;
  state.end = state.duration <= 10 ? state.duration : 5;
  state.crop = { x: 0, y: 0, w: 1, h: 1 };
  setAspect(null);

  $('empty').hidden = true;
  $('recView').hidden = true;
  $('editor').hidden = false;
  document.body.classList.add('has-video');
  $('exportBtn').disabled = false;
  clearResults();
  // A seek, even a tiny one, makes iPhone Safari show the first frame instead of black.
  video.currentTime = 0.001;
  renderTrim();
  renderCrop();
  renderSettings();
  scheduleEstimate();
}

$('fileInput').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (file) loadSource(file, file.name);
  e.target.value = '';
});
$('replaceBtn').addEventListener('click', () => $('fileInput').click());

// Clears the loaded video and any export, and shows the "Drop a video here" screen again.
function startOver() {
  clearTimeout(estimateTimer);
  estimateAbort?.abort();
  video.pause();
  for (const v of [video, work]) { v.removeAttribute('src'); v.load(); }
  if (state.url) URL.revokeObjectURL(state.url);
  clearResults();
  Object.assign(state, { url: null, duration: 0, start: 0, end: 0, fromRecording: false });

  $('exportBtn').disabled = true;
  $('gifEst').textContent = $('webmEst').textContent = '–';
  $('gifBar').style.width = $('webmBar').style.width = '0';
  $('estStatus').textContent = $('estNote').textContent = '';
  $('warnInfo').hidden = true;
  for (const el of ['sourceError', 'exportError']) hideError($(el));
  $('editor').hidden = true;
  $('recView').hidden = true;
  $('empty').hidden = false;
  document.body.classList.remove('has-video');
  renderSettings();
  window.scrollTo({ top: 0 });
}

$('startOverBtn').addEventListener('click', () => {
  if (state.busy) return;
  // A recording exists only in this tab, so check before throwing it away.
  if (state.fromRecording && !results.length && !confirm('Discard this recording? It isn’t saved anywhere.')) return;
  startOver();
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const file = [...e.dataTransfer.files].find((f) => f.type.startsWith('video/')) || e.dataTransfer.files[0];
  if (file && !state.busy) loadSource(file, file.name);
});

/* ---------- Recording ---------- */

const COUNTDOWN = 3; // seconds before a self-recording starts
let recorder = null;
let recTimer = null;
let countdownCancel = null;
let discardRecording = false;

// In-page capture needs these APIs, and the hosted artifact viewer (window.claude) refuses it.
const canCapture = !inViewer && !!navigator.mediaDevices?.getUserMedia && !!window.MediaRecorder;
// Phones and tablets can still film through the native camera via the file input's capture attribute.
const touchDevice = matchMedia('(pointer: coarse)').matches;

function showRecView(label) {
  $('empty').hidden = true;
  $('editor').hidden = true;
  $('recView').hidden = false;
  $('recLabel').innerHTML = label;
}

function backToEmpty() {
  $('recView').hidden = true;
  $('recDiscard').hidden = true;
  $('empty').hidden = !!state.duration;
  $('editor').hidden = !state.duration;
}

// Resolves true when the countdown finishes, false if the person cancels it.
function runCountdown(seconds) {
  const el = $('countdown');
  el.hidden = false;
  $('recDot').classList.add('idle');
  $('recStop').textContent = 'Cancel';
  return new Promise((resolve) => {
    let n = seconds;
    el.textContent = n;
    const timer = setInterval(() => {
      if (--n > 0) { el.textContent = n; return; }
      finish(true);
    }, 1000);
    const finish = (ok) => {
      clearInterval(timer);
      countdownCancel = null;
      el.hidden = true;
      $('recDot').classList.remove('idle');
      $('recStop').textContent = 'Stop and edit';
      resolve(ok);
    };
    countdownCancel = () => finish(false);
  });
}

async function startRecording(kind) {
  hideError($('sourceError'));
  let stream;
  try {
    stream = kind === 'screen'
      ? await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false })
      : await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
  } catch (e) {
    showError($('sourceError'), e.name === 'NotAllowedError'
      ? `${kind === 'screen' ? 'Screen' : 'Camera'} access was blocked. Allow it in your browser, or choose a file instead.`
      : e.name === 'NotFoundError'
        ? 'No camera was found. Connect one, or choose a file instead.'
        : `Couldn’t start recording: ${e.message}`);
    return;
  }
  const stopStream = () => stream.getTracks().forEach((t) => t.stop());
  const live = $('liveVideo');
  live.srcObject = stream;
  live.classList.toggle('mirror', kind === 'camera');

  if (kind === 'camera') {
    showRecView('Get ready…');
    const ok = await runCountdown(COUNTDOWN);
    if (!ok) { stopStream(); live.srcObject = null; backToEmpty(); return; }
  }

  const mimeType = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4']
    .find((t) => MediaRecorder.isTypeSupported(t));
  recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = () => {
    clearInterval(recTimer);
    stopStream();
    live.srcObject = null;
    const type = recorder.mimeType || 'video/webm';
    recorder = null;
    $('recDiscard').hidden = true;
    const blob = new Blob(chunks, { type });
    const ext = type.includes('mp4') ? 'mp4' : 'webm';
    if (blob.size && !discardRecording) loadSource(blob, `${kind === 'camera' ? 'selfie' : 'screen'}-recording.${ext}`, true);
    else backToEmpty();
    discardRecording = false;
  };
  // The browser's own "Stop sharing" button ends the track; treat it like our Stop.
  stream.getVideoTracks()[0].addEventListener('ended', () => recorder?.state === 'recording' && recorder.stop());

  showRecView('Recording <strong id="recTime">0:00</strong>');
  $('recDiscard').hidden = false;
  const t0 = performance.now();
  recTimer = setInterval(() => { $('recTime').textContent = fmtTime((performance.now() - t0) / 1000, false); }, 250);
  recorder.start(250);
}

$('recScreen').addEventListener('click', () => startRecording('screen'));
$('recCamera').addEventListener('click', () => {
  if (canCapture) startRecording('camera');
  else $('captureInput').click();
});
$('refilmBtn').addEventListener('click', () => !state.busy && $('recCamera').click());
$('captureInput').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (file) loadSource(file, file.name || 'selfie.mp4');
  e.target.value = '';
});
$('recDiscard').addEventListener('click', () => {
  if (recorder?.state !== 'recording') return;
  discardRecording = true;
  recorder.stop();
});
$('recStop').addEventListener('click', () => {
  if (countdownCancel) countdownCancel();
  else if (recorder?.state === 'recording') recorder.stop();
});

// There's nothing to drag a file from on a phone or tablet.
if (touchDevice) $('emptyTitle').textContent = 'Add a video';
// Phones and tablets can't share their screen with a web page, even where the API exists.
if (!canCapture || touchDevice || !navigator.mediaDevices?.getDisplayMedia) $('recScreen').hidden = true;
if (!canCapture && !touchDevice) {
  $('recCamera').hidden = true;
  $('refilmBtn').hidden = true;
  $('camNote').hidden = false;
}

/* ---------- Trim and playback ---------- */

function fmtTime(s, tenths = true) {
  s = Math.max(0, s);
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return tenths ? `${m}:${sec.toFixed(1).padStart(4, '0')}` : `${m}:${String(Math.floor(sec)).padStart(2, '0')}`;
}

function renderTrim() {
  const d = state.duration || 1;
  const a = (state.start / d) * 100;
  const b = (state.end / d) * 100;
  $('hStart').style.left = `${a}%`;
  $('hEnd').style.left = `${b}%`;
  $('range').style.left = `${a}%`;
  $('range').style.width = `${b - a}%`;
  $('timeDur').textContent = fmtTime(state.duration);
  if (document.activeElement !== $('startInput')) $('startInput').value = state.start.toFixed(1);
  if (document.activeElement !== $('endInput')) $('endInput').value = state.end.toFixed(1);
  $('startInput').max = $('endInput').max = state.duration.toFixed(1);
  $('clipLen').textContent = `Length ${(state.end - state.start).toFixed(1)} s`;
  renderSettings();
}

function setStart(t) { state.start = clamp(t, 0, state.end - MIN_CLIP); renderTrim(); }
function setEnd(t) { state.end = clamp(t, state.start + MIN_CLIP, state.duration); renderTrim(); }

function timeAt(clientX) {
  const r = $('timeline').getBoundingClientRect();
  return clamp((clientX - r.left) / r.width, 0, 1) * state.duration;
}

let trimDrag = null;
$('timeline').addEventListener('pointerdown', (e) => {
  if (state.busy) return;
  $('timeline').setPointerCapture(e.pointerId);
  if (e.target === $('hStart') || e.target === $('hEnd')) {
    trimDrag = e.target === $('hStart') ? 'start' : 'end';
    video.pause();
  } else {
    trimDrag = 'seek';
    video.currentTime = timeAt(e.clientX);
  }
});
$('timeline').addEventListener('pointermove', (e) => {
  if (!trimDrag) return;
  const t = timeAt(e.clientX);
  if (trimDrag === 'start') { setStart(t); video.currentTime = state.start; }
  else if (trimDrag === 'end') { setEnd(t); video.currentTime = state.end; }
  else video.currentTime = t;
});
$('timeline').addEventListener('pointerup', () => {
  if (trimDrag === 'start' || trimDrag === 'end') scheduleEstimate();
  trimDrag = null;
});
$('timeline').addEventListener('pointercancel', () => {
  if (trimDrag === 'start' || trimDrag === 'end') scheduleEstimate();
  trimDrag = null;
});

for (const [id, set] of [['hStart', setStart], ['hEnd', setEnd]]) {
  $(id).addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 1 : 0.1;
    const cur = id === 'hStart' ? state.start : state.end;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      set(cur + (e.key === 'ArrowRight' ? step : -step));
      scheduleEstimate();
    }
  });
}

$('startInput').addEventListener('change', (e) => { setStart(parseFloat(e.target.value) || 0); scheduleEstimate(); });
$('endInput').addEventListener('change', (e) => { setEnd(parseFloat(e.target.value) || 0); scheduleEstimate(); });
$('setStart').addEventListener('click', () => { setStart(video.currentTime); scheduleEstimate(); });
$('setEnd').addEventListener('click', () => { setEnd(video.currentTime); scheduleEstimate(); });

// Lucide replaces each <i data-lucide> with an svg, so swapping an icon means a fresh <i>.
function setIcon(el, name) {
  el.innerHTML = `<i data-lucide="${name}"></i>`;
  window.lucide?.createIcons({ nameAttr: 'data-lucide' });
}
$('playBtn').addEventListener('click', togglePlay);
function togglePlay() {
  if (video.paused) {
    if (video.currentTime < state.start || video.currentTime >= state.end - 0.05) video.currentTime = state.start;
    video.play();
  } else video.pause();
}
video.addEventListener('play', () => { setIcon($('playBtn'), 'pause'); $('playBtn').ariaLabel = 'Pause'; });
video.addEventListener('pause', () => { setIcon($('playBtn'), 'play'); $('playBtn').ariaLabel = 'Play'; });

// Keep the playhead in sync and loop playback inside the trim range.
(function frameLoop() {
  if (state.duration) {
    if (!video.paused && video.currentTime >= state.end) video.currentTime = state.start;
    $('playhead').style.left = `${(video.currentTime / state.duration) * 100}%`;
    $('timeNow').textContent = fmtTime(video.currentTime);
  }
  requestAnimationFrame(frameLoop);
})();

/* ---------- Crop ---------- */

function renderCrop() {
  const c = state.crop;
  const el = $('crop');
  el.style.left = `${c.x * 100}%`;
  el.style.top = `${c.y * 100}%`;
  el.style.width = `${c.w * 100}%`;
  el.style.height = `${c.h * 100}%`;
  el.classList.toggle('full', c.w > 0.999 && c.h > 0.999);
  renderCropRadius();
  $('cropSize').textContent = `${Math.round(c.w * state.vw)} × ${Math.round(c.h * state.vh)}`;
  renderSettings();
}

// Shows the export's corner radius on the crop box, scaled from output pixels to screen pixels.
function renderCropRadius() {
  const el = $('crop');
  const { w, sw, r } = outputDims();
  const shown = $('frame').getBoundingClientRect().width;
  el.classList.toggle('rounded', r > 0);
  el.style.borderRadius = r > 0 && state.vw ? `${(r * (sw / w) * shown) / state.vw}px` : '';
}
window.addEventListener('resize', () => { if (state.duration) renderCropRadius(); });

// Largest centred crop with the given width/height ratio, or the full frame for "Free".
function setAspect(aspect) {
  state.aspect = aspect;
  for (const b of $('aspectSeg').children) b.classList.toggle('on', (parseFloat(b.dataset.aspect) || null) === aspect);
  if (aspect) {
    const r = (aspect * state.vh) / state.vw; // width/height in normalised units
    let w = 1, h = 1 / r;
    if (h > 1) { h = 1; w = r; }
    state.crop = { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
  }
}

$('aspectSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || state.busy) return;
  setAspect(parseFloat(b.dataset.aspect) || null);
  renderCrop();
  scheduleEstimate();
});
$('cropReset').addEventListener('click', () => {
  if (state.busy) return;
  state.crop = { x: 0, y: 0, w: 1, h: 1 };
  setAspect(null);
  renderCrop();
  scheduleEstimate();
});

function resizeCrop(handle, px, py, c) {
  const west = handle.includes('w');
  const north = handle.includes('n');
  const ax = west ? c.x + c.w : c.x; // opposite corner stays fixed
  const ay = north ? c.y + c.h : c.y;
  const maxW = west ? ax : 1 - ax;
  const maxH = north ? ay : 1 - ay;
  let w = clamp(west ? ax - px : px - ax, MIN_CROP, maxW);
  let h = clamp(north ? ay - py : py - ay, MIN_CROP, maxH);
  if (state.aspect) {
    const r = (state.aspect * state.vh) / state.vw;
    if (w / h > r) w = h * r; else h = w / r;
    if (w > maxW) { w = maxW; h = w / r; }
    if (h > maxH) { h = maxH; w = h * r; }
  }
  state.crop = { x: west ? ax - w : ax, y: north ? ay - h : ay, w, h };
}

let cropDrag = null;
const overlay = $('overlay');
const TAP_SLOP = 6; // px a finger or mouse can wander and still count as a tap
let cropDragEndedAt = 0; // the click that follows a drag must not also play or pause

overlay.addEventListener('pointerdown', (e) => {
  if (state.busy || !$('crop').contains(e.target)) return; // taps outside the box play/pause on click
  const r = $('frame').getBoundingClientRect();
  const mode = e.target.dataset.h || 'move';
  // A full-frame box can't move, so leave the gesture to the browser and let a swipe scroll the page.
  const passive = mode === 'move' && $('crop').classList.contains('full');
  if (!passive) {
    e.preventDefault();
    overlay.setPointerCapture(e.pointerId);
  }
  cropDrag = {
    mode,
    passive,
    r,
    x0: e.clientX,
    y0: e.clientY,
    px: (e.clientX - r.left) / r.width,
    py: (e.clientY - r.top) / r.height,
    c: { ...state.crop },
  };
});
overlay.addEventListener('pointermove', (e) => {
  if (!cropDrag || cropDrag.passive) return;
  const { r, c } = cropDrag;
  const px = clamp((e.clientX - r.left) / r.width, 0, 1);
  const py = clamp((e.clientY - r.top) / r.height, 0, 1);
  if (cropDrag.mode === 'move') {
    state.crop = { ...c, x: clamp(c.x + px - cropDrag.px, 0, 1 - c.w), y: clamp(c.y + py - cropDrag.py, 0, 1 - c.h) };
  } else {
    resizeCrop(cropDrag.mode, px, py, c);
  }
  renderCrop();
});
overlay.addEventListener('pointerup', (e) => {
  if (!cropDrag) return;
  const tapped = cropDrag.mode === 'move' && Math.hypot(e.clientX - cropDrag.x0, e.clientY - cropDrag.y0) < TAP_SLOP;
  cropDrag = null;
  cropDragEndedAt = performance.now();
  if (tapped) togglePlay();
  else scheduleEstimate();
});
// The browser took the gesture over (usually a scroll); nothing was changed.
overlay.addEventListener('pointercancel', () => { cropDrag = null; });
overlay.addEventListener('click', (e) => {
  if (performance.now() - cropDragEndedAt < 400) return;
  if (!state.busy && !$('crop').contains(e.target)) togglePlay();
});

/* ---------- Settings ---------- */

function outputDims(width = state.width) {
  const sw = state.crop.w * state.vw;
  const sh = state.crop.h * state.vh;
  let w = width ? Math.min(width, sw) : sw;
  let h = (w * sh) / sw;
  // Even sizes keep VP8/VP9 happy and cost nothing for GIF.
  w = Math.max(2, Math.round(w / 2) * 2);
  h = Math.max(2, Math.round(h / 2) * 2);
  const r = state.corners === 'rounded' ? Math.min(CORNER_RADIUS, w / 2, h / 2) : 0;
  return { w, h, r, sx: state.crop.x * state.vw, sy: state.crop.y * state.vh, sw, sh };
}

const frameCount = (fps = state.fps) => Math.max(1, Math.floor((state.end - state.start) * fps));

function renderSettings() {
  for (const b of $('formatSeg').children) b.classList.toggle('on', b.dataset.format === state.format);
  for (const b of $('cornerSeg').children) b.classList.toggle('on', b.dataset.corners === state.corners);
  for (const b of $('ditherSeg').children) b.classList.toggle('on', (b.dataset.dither === 'on') === state.gifDither);
  for (const b of $('maxSizeSeg').children) b.classList.toggle('on', +b.dataset.max === state.maxSizeMB);
  $('maxSizeHint').textContent = state.maxSizeMB
    ? `If the file would be bigger than ${state.maxSizeMB} MB, the width and frame rate are lowered until it fits. The settings above are the most it will use.`
    : '';
  $('fpsSel').value = String(state.fps);
  $('widthSel').value = String(state.width);
  $('colorsSel').value = String(state.gifColors);
  $('qualitySel').value = state.webmQuality;
  $('gifOpts').hidden = !wantsGif();
  $('webmOpts').hidden = !wantsWebm();
  $('exportLabel').textContent = `Export ${FORMAT_NAMES[state.format]}`;
  for (const row of document.querySelectorAll('.est-row')) {
    row.classList.toggle('on', row.dataset.format === 'gif' ? wantsGif() : wantsWebm());
  }
  $('cornerHint').textContent = state.corners === 'rounded'
    ? (wantsWebm()
      ? 'The corners are see-through. WebM keeps them see-through in Chrome, Edge and Firefox.'
      : 'The corners are see-through, so the clip sits on any background.')
    : '';
  if (state.duration) renderCropRadius();

  if (!state.duration) { $('outInfo').textContent = 'Load a video to get started.'; return; }
  const { w, h } = outputDims();
  $('outInfo').textContent = `Output ${w} × ${h} px · ${state.fps} fps · ${frameCount()} frames`;

  const warnings = [];
  if (wantsGif() && state.fps > 30) warnings.push('Many viewers play GIFs above 30 fps unevenly. Pick 30 fps or less, or use WebM.');
  if (state.end - state.start > LONG_CLIP) warnings.push(`This clip is over ${LONG_CLIP} s. Expect a large file and a slower export.`);
  if (wantsWebm() && !webmSupported()) warnings.push('This browser can’t encode WebM. Use Chrome, Edge or Firefox.');
  $('warnInfo').hidden = !warnings.length;
  $('warnInfo').textContent = warnings.join(' ');
}

function onSettingChange(update) {
  Object.assign(state, update);
  $('presetSel').value = 'custom';
  renderSettings();
  scheduleEstimate();
}

$('formatSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || state.busy) return;
  state.format = b.dataset.format;
  renderSettings(); // format alone doesn't change either estimate, only the size-limit note
  if (lastEstimate) renderEstimate(lastEstimate);
});
$('ditherSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b && !state.busy) onSettingChange({ gifDither: b.dataset.dither === 'on' });
});
$('maxSizeSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || state.busy) return;
  state.maxSizeMB = +b.dataset.max;
  renderSettings();
  if (lastEstimate) renderEstimate(lastEstimate); // the limit only changes the note
});
$('cornerSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b && !state.busy) onSettingChange({ corners: b.dataset.corners });
});
$('fpsSel').addEventListener('change', (e) => onSettingChange({ fps: +e.target.value }));
$('widthSel').addEventListener('change', (e) => onSettingChange({ width: +e.target.value }));
$('colorsSel').addEventListener('change', (e) => onSettingChange({ gifColors: +e.target.value }));
$('qualitySel').addEventListener('change', (e) => onSettingChange({ webmQuality: e.target.value }));
$('presetSel').addEventListener('change', (e) => {
  const p = PRESETS[e.target.value];
  if (!p) return;
  Object.assign(state, p);
  renderSettings();
  $('presetSel').value = e.target.value;
  scheduleEstimate();
});

/* ---------- Frame grabbing ---------- */

// Jobs share the hidden video element, so they run one at a time.
let jobChain = Promise.resolve();
function runExclusive(fn) {
  const p = jobChain.then(fn);
  jobChain = p.catch(() => {});
  return p;
}

const SEEK_TIMEOUT = 10000; // ms; a phone that can't decode the video must not hang the export

// Resolves once the frame at `t` can be drawn: seeked, and with picture data (Safari can fire
// "seeked" before the frame has decoded).
function seek(v, t) {
  return new Promise((resolve, reject) => {
    if (Math.abs(v.currentTime - t) < 1e-4 && v.readyState >= 2) return resolve();
    const check = () => { if (v.readyState >= 2 && !v.seeking) { cleanup(); resolve(); } };
    const fail = () => { cleanup(); reject(new Error('Couldn’t read a frame from this video.')); };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('This device stopped reading the video. Try a shorter clip, or a smaller width.'));
    }, SEEK_TIMEOUT);
    const cleanup = () => {
      clearTimeout(timer);
      for (const e of ['seeked', 'loadeddata', 'canplay']) v.removeEventListener(e, check);
      v.removeEventListener('error', fail);
    };
    for (const e of ['seeked', 'loadeddata', 'canplay']) v.addEventListener(e, check);
    v.addEventListener('error', fail);
    v.currentTime = t;
  });
}

function makeCanvas(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return { canvas, ctx: canvas.getContext('2d', { willReadFrequently: true }) };
}

function roundedRectPath(ctx, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) { ctx.roundRect(0, 0, w, h, r); return; }
  ctx.moveTo(r, 0);
  ctx.arcTo(w, 0, w, h, r);
  ctx.arcTo(w, h, 0, h, r);
  ctx.arcTo(0, h, 0, 0, r);
  ctx.arcTo(0, 0, w, 0, r);
  ctx.closePath();
}

async function renderFrames({ from, count, fps, dims, ctx, signal, onFrame }) {
  const last = Math.min(state.end, work.duration) - 0.001;
  for (let i = 0; i < count; i++) {
    if (signal.aborted) throw abortError();
    await seek(work, Math.min(from + i / fps, last));
    ctx.clearRect(0, 0, dims.w, dims.h);
    if (dims.r) {
      // Everything outside the rounded rectangle stays transparent.
      ctx.save();
      roundedRectPath(ctx, dims.w, dims.h, dims.r);
      ctx.clip();
    }
    ctx.drawImage(work, dims.sx, dims.sy, dims.sw, dims.sh, 0, 0, dims.w, dims.h);
    if (dims.r) ctx.restore();
    await onFrame(i);
  }
}

// The encoders a job needs, all reading the same canvas, so "Both" renders each frame once.
async function createSinks(formats, dims, fps, canvas) {
  const rounded = dims.r > 0;
  const sinks = {};
  if (formats.includes('gif')) {
    sinks.gif = createGifSink({ width: dims.w, height: dims.h, fps, colors: state.gifColors, transparent: rounded, dither: state.gifDither });
  }
  if (formats.includes('webm')) {
    sinks.webm = await createWebmSink({
      width: dims.w, height: dims.h, fps, quality: state.webmQuality, canvas, alpha: rounded,
    });
  }
  return {
    async add(ctx) {
      sinks.gif?.add(ctx);
      await sinks.webm?.add();
    },
    async finish() {
      const out = {};
      if (sinks.gif) out.gif = sinks.gif.finish();
      if (sinks.webm) out.webm = await sinks.webm.finish();
      return out;
    },
    close() { sinks.webm?.close(); },
  };
}

/* ---------- Size estimate ---------- */

let estimateTimer = null;
let estimateAbort = null;

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function scheduleEstimate() {
  clearTimeout(estimateTimer);
  estimateAbort?.abort();
  if (!state.duration) return;
  $('estStatus').textContent = 'Calculating…';
  estimateTimer = setTimeout(runEstimate, 450);
}

let lastEstimate = null;

// Encodes a short window from the middle of the clip and scales up to the whole clip.
// Call inside runExclusive. Formats the browser can't encode come back as null.
async function sampleSizes({ formats, dims, fps, signal }) {
  const total = frameCount(fps);
  const n = Math.min(total, Math.max(4, Math.round(fps * 2)));
  const mid = (state.start + state.end) / 2;
  const from = Math.max(state.start, mid - n / fps / 2);
  const { canvas, ctx } = makeCanvas(dims.w, dims.h);
  let sinks;
  try { sinks = await createSinks(formats, dims, fps, canvas); }
  catch { sinks = await createSinks(formats.filter((f) => f === 'gif'), dims, fps, canvas); }
  try {
    await renderFrames({ from, count: n, fps, dims, ctx, signal, onFrame: () => sinks.add(ctx) });
    const out = await sinks.finish();
    const scale = total / n;
    return { gif: out.gif ? out.gif.size * scale : null, webm: out.webm ? out.webm.size * scale : null };
  } finally {
    sinks.close();
  }
}

async function runEstimate() {
  if (state.busy || !state.duration) return;
  const ac = new AbortController();
  estimateAbort = ac;
  const dims = outputDims();
  const { fps } = state;

  try {
    const est = await runExclusive(() => {
      if (ac.signal.aborted) throw abortError();
      // Always estimate both, so the bars compare them whichever format is picked.
      return sampleSizes({ formats: webmSupported() ? ['gif', 'webm'] : ['gif'], dims, fps, signal: ac.signal });
    });
    if (ac.signal.aborted) return;
    lastEstimate = est;
    renderEstimate(est);
  } catch (e) {
    if (e.name === 'AbortError') return;
    $('estStatus').textContent = 'Couldn’t estimate';
  }
}

function renderEstimate({ gif, webm }) {
  const max = Math.max(gif, webm || 0);
  $('gifEst').textContent = `≈ ${fmtBytes(gif)}`;
  $('gifBar').style.width = `${(gif / max) * 100}%`;
  $('webmEst').textContent = webm ? `≈ ${fmtBytes(webm)}` : 'n/a';
  $('webmBar').style.width = webm ? `${(webm / max) * 100}%` : '0';
  $('estStatus').textContent = '';
  const notes = [];
  if (!webm) notes.push('WebM encoding isn’t available in this browser.');
  const picked = Math.max(wantsGif() ? gif : 0, wantsWebm() ? webm || 0 : 0);
  if (state.maxSizeMB && picked > state.maxSizeMB * MB) {
    notes.push(`Over ${state.maxSizeMB} MB at these settings. Export will lower the width or frame rate to fit.`);
  }
  $('estNote').textContent = notes.join(' ');
}

/* ---------- Max file size ---------- */

const MB = 1024 * 1024;
const FIT_MARGIN = 0.93; // aim a little under the limit, since the estimate is from a sample
const FIT_WIDTHS = [1280, 960, 720, 640, 480, 320, 240];
const FIT_FPS = [30, 24, 20, 15, 12, 10];
const MIN_FIT_FPS = 10; // below this, motion looks choppy; shrink the width instead

// Every width and frame rate up to the chosen ones, biggest output first.
function fitCandidates() {
  const top = outputDims();
  const widths = [top.w, ...FIT_WIDTHS.filter((w) => w < top.w)];
  const rates = [state.fps, ...FIT_FPS.filter((f) => f < state.fps && f >= MIN_FIT_FPS)];
  const list = [];
  for (const width of widths) {
    for (const fps of rates) {
      const dims = outputDims(width);
      list.push({ dims, fps, score: dims.w * dims.h * fps });
    }
  }
  // Same pixel rate: keep the sharper picture.
  return list.sort((a, b) => b.score - a.score || b.dims.w - a.dims.w);
}

// Largest of a set of sizes in bytes, or of blobs.
const biggest = (sizes) => Math.max(...Object.values(sizes).map((s) => s?.size ?? s ?? 0));

// The first candidate after `from` whose pixel rate is at most `score` (the last one if none is).
function candidateAtMost(candidates, score, from) {
  const i = candidates.findIndex((c, j) => j > from && c.score <= score);
  return i < 0 ? candidates.length - 1 : i;
}

// Finds the largest candidate that fits. File size grows roughly with pixels per second, so one
// sample predicts the rest; a sample of the prediction checks it, a few rounds at most.
async function fitToLimit({ candidates, formats, limit, signal }) {
  let i = 0;
  for (let round = 0; round < 3; round++) {
    const { dims, fps, score } = candidates[i];
    const size = biggest(await sampleSizes({ formats, dims, fps, signal }));
    if (size <= limit * FIT_MARGIN || i === candidates.length - 1) return i;
    i = candidateAtMost(candidates, score * (limit * FIT_MARGIN) / size, i);
  }
  return i;
}

/* ---------- Export ---------- */

let exportAbort = null;
// Each exported file: { format, blob, url, file }.
let results = [];

function setBusy(busy) {
  state.busy = busy;
  $('exportBtn').disabled = busy;
  $('progress').hidden = !busy;
  for (const el of $('panel').querySelectorAll('select, .segmented button')) el.disabled = busy;
  for (const el of $('editor').querySelectorAll('input, .link-btn')) el.disabled = busy;
}

function progress(fraction, text) {
  $('progBar').style.width = `${Math.round(fraction * 100)}%`;
  $('progText').textContent = text;
}

async function exportClip() {
  hideError($('exportError'));
  clearTimeout(estimateTimer);
  estimateAbort?.abort();
  video.pause();

  const formats = state.format === 'both' ? ['gif', 'webm'] : [state.format];
  const limit = state.maxSizeMB * MB;
  const ac = new AbortController();
  exportAbort = ac;
  setBusy(true);
  progress(0, 'Starting…');

  const encode = async ({ dims, fps }, label = '') => {
    const count = frameCount(fps);
    const { canvas, ctx } = makeCanvas(dims.w, dims.h);
    const sinks = await createSinks(formats, dims, fps, canvas);
    try {
      await renderFrames({
        from: state.start, count, fps, dims, ctx, signal: ac.signal,
        onFrame: async (i) => {
          await sinks.add(ctx);
          progress((i + 1) / count, `${label}Frame ${i + 1} of ${count}`);
          if (i % 3 === 2) await tick();
        },
      });
      progress(1, 'Finishing…');
      return await sinks.finish();
    } finally {
      sinks.close();
    }
  };

  try {
    const { blobs, pick, note } = await runExclusive(async () => {
      if (!limit) {
        const pick = { dims: outputDims(), fps: state.fps };
        return { blobs: await encode(pick), pick, note: '' };
      }
      const candidates = fitCandidates();
      progress(0, `Finding the largest size under ${state.maxSizeMB} MB…`);
      let i = await fitToLimit({ candidates, formats, limit, signal: ac.signal });
      let blobs = await encode(candidates[i]);
      // The fit is from a sample, so the whole clip can still come out over. Step down by
      // how far over it went, a few times at most.
      for (let tries = 0; tries < 3 && biggest(blobs) > limit && i < candidates.length - 1; tries++) {
        i = candidateAtMost(candidates, candidates[i].score * (limit * FIT_MARGIN) / biggest(blobs), i);
        const { dims, fps } = candidates[i];
        blobs = await encode(candidates[i], `Over ${state.maxSizeMB} MB, trying ${dims.w} px at ${fps} fps. `);
      }
      const pick = candidates[i];
      let note = '';
      if (biggest(blobs) > limit) {
        note = `Still over ${state.maxSizeMB} MB at ${pick.dims.w} px and ${pick.fps} fps. Shorten the clip or lower the colours to get it under.`;
      } else if (i > 0) {
        note = `Lowered to ${pick.dims.w} px and ${pick.fps} fps to fit under ${state.maxSizeMB} MB.`;
      }
      return { blobs, pick, note };
    });
    showResults(formats.map((format) => ({ format, blob: blobs[format] })), pick.dims, pick.fps, note);
  } catch (e) {
    if (e.name !== 'AbortError') showError($('exportError'), e.message || 'Export failed.');
  } finally {
    exportAbort = null;
    setBusy(false);
    // Exporting cancels an estimate that was still running; finish it now.
    if ($('estStatus').textContent) scheduleEstimate();
  }
}

function clearResults() {
  for (const r of results) URL.revokeObjectURL(r.url);
  results = [];
  $('result').replaceChildren();
  $('result').hidden = true;
}

/* ---------- Save to Photos (phones) ---------- */

// A download on a phone goes to Files or Drive. The share menu is the web's only route to the
// photo library: on iPhone it offers "Save Image" or "Save Video", on Android the photos app.
// iPadOS reports itself as a Mac, so a touch-capable "Mac" counts too.
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

// What the phone can do with this file: 'photos', 'webm-not-in-photos' or null (plain download).
function photosRoute(file, format) {
  let canShare = false;
  try { canShare = touchDevice && !!navigator.canShare?.({ files: [file] }); } catch { canShare = false; }
  if (!canShare) return null;
  // Photos on iPhone can't store WebM; sharing would only offer Files.
  return isIOS() && format === 'webm' ? 'webm-not-in-photos' : 'photos';
}

function el(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
const icon = (name) => {
  const i = document.createElement('i');
  i.setAttribute('data-lucide', name);
  return i;
};

function resultCard(r, dims, fps, labelled) {
  const name = FORMAT_NAMES[r.format];
  const media = el('div', { className: 'result-media' });
  const loaded = new Promise((resolve) => {
    if (r.format === 'gif') {
      const img = el('img', { alt: `Exported ${name} preview`, onload: resolve, onerror: resolve });
      img.src = r.url;
      media.append(img);
    } else {
      const v = el('video', { autoplay: true, loop: true, muted: true, playsInline: true });
      v.addEventListener('loadeddata', resolve, { once: true });
      v.addEventListener('error', resolve, { once: true });
      v.src = r.url;
      media.append(v);
    }
  });

  const message = el('p', { className: 'error', hidden: true });
  const download = el('a', { className: 'btn block primary', href: r.url, download: r.file.name },
    [icon('download'), el('span', { textContent: `Download ${name}` })]);
  const card = el('div', { className: 'result-item' }, [
    labelled ? el('span', { className: 'label', textContent: name }) : '',
    media,
    el('p', { className: 'help', textContent: `${fmtBytes(r.blob.size)} · ${dims.w} × ${dims.h} · ${fps} fps · ${(state.end - state.start).toFixed(1)} s` }),
  ]);

  const route = photosRoute(r.file, r.format);
  if (route === 'photos') {
    const save = el('button', { className: 'btn primary block', type: 'button' },
      [icon('image-down'), el('span', { textContent: labelled ? `Save ${name} to Photos` : 'Save to Photos' })]);
    save.addEventListener('click', async () => {
      hideError(message);
      try {
        await navigator.share({ files: [r.file] });
      } catch (err) {
        if (err?.name === 'AbortError') return; // closed the menu without choosing
        showError(message, 'Couldn’t open the save menu. Use Save to Files instead.');
      }
    });
    const hint = isIOS()
      ? `In the menu that opens, choose ${r.format === 'gif' ? 'Save Image' : 'Save Video'}.`
      : 'In the menu that opens, choose your photos or gallery app.';
    // When Save to Photos is the main way out, the download becomes the quieter option.
    download.className = 'btn block secondary';
    download.lastChild.textContent = 'Save to Files';
    card.append(save, el('p', { className: 'help', textContent: hint }));
  } else if (route === 'webm-not-in-photos') {
    card.append(el('p', { className: 'help', textContent: 'iPhone Photos can’t store WebM videos. To save to Photos, use the GIF.' }));
  }
  card.append(download, message);
  return { card, loaded, download };
}

function showResults(items, dims, fps, note = '') {
  clearResults();
  if (note) $('result').append(el('p', { className: 'help result-note', textContent: note }));
  const labelled = items.length > 1;
  const cards = items.map((item) => {
    const ext = item.format === 'gif' ? 'gif' : 'webm';
    const r = {
      ...item,
      url: URL.createObjectURL(item.blob),
      file: new File([item.blob], `${state.name}.${ext}`, { type: item.blob.type }),
    };
    results.push(r);
    return resultCard(r, dims, fps, labelled);
  });
  $('result').append(...cards.map((c) => c.card));
  $('result').hidden = false;
  window.lucide?.createIcons();
  // On a phone the result lands below the fold. Scroll once the previews have their size, so the
  // last button ends up on screen rather than being pushed down by the images.
  Promise.all(cards.map((c) => c.loaded)).then(() => {
    cards.at(-1).download.scrollIntoView({
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      block: 'nearest',
    });
  });
}

$('exportBtn').addEventListener('click', exportClip);
$('cancelBtn').addEventListener('click', () => exportAbort?.abort());

/* ---------- Desktop app ---------- */

const INSTALL_SEEN_KEY = 'convo-clip:install-tip-seen';
const installDialog = $('installDialog');
const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
let installPrompt = null;

function setOs(os) {
  for (const b of $('osSeg').children) {
    const on = b.dataset.os === os;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  }
  for (const p of installDialog.querySelectorAll('[data-os-panel]')) p.hidden = p.dataset.osPanel !== os;
}

function openInstallDialog() {
  if (installDialog.open) return;
  installDialog.showModal();
  try { localStorage.setItem(INSTALL_SEEN_KEY, '1'); } catch { /* storage blocked: the tip may show again */ }
}

const platform = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent;
setOs(/mac/i.test(platform) ? 'mac' : 'windows');

$('osSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) setOs(b.dataset.os);
});
$('installBtn').addEventListener('click', openInstallDialog);
$('installClose').addEventListener('click', () => installDialog.close());
// A click on the backdrop lands on the dialog element itself.
installDialog.addEventListener('click', (e) => { if (e.target === installDialog) installDialog.close(); });

// Chrome and Edge can install straight from the page; keep their prompt for our own button.
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('installNow').hidden = false;
});
$('installNow').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  const { outcome } = await installPrompt.userChoice;
  installPrompt = null;
  $('installNow').hidden = true;
  if (outcome === 'accepted') installDialog.close();
});
window.addEventListener('appinstalled', () => { $('installBtn').hidden = true; });

// The steps are for computers, and there's nothing to show inside the installed app.
if (!installed && !touchDevice) {
  $('installBtn').hidden = false;
  let seen = false;
  try { seen = localStorage.getItem(INSTALL_SEEN_KEY) === '1'; } catch { seen = true; }
  // First visit only: pop the tip in once the page has settled, unless work has started.
  if (!seen) setTimeout(() => { if (!state.duration && $('recView').hidden) openInstallDialog(); }, 1500);
}

/* ---------- Errors ---------- */

function showError(el, msg) { el.textContent = msg; el.hidden = false; }
function hideError(el) { el.hidden = true; }

renderSettings();
