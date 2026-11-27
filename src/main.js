import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { ask, open, save } from "@tauri-apps/plugin-dialog";

// ------------------------------------------------------------------ state
const state = {
  audio: [], // { path, name, beats:[], strength:[], duration, tempo }
  clips: [], // { path, name, duration|null, fps, width, height, probing, error }
  timeline: null, // last generated Timeline from the backend
};
// Bumped when the audio bin is cleared, so an Add music batch still detecting
// beats stops rather than adding the rest of its songs.
let audioEpoch = 0;

// Sequence rates a probed clip rate snaps to. Non-integer rates are NTSC: they
// export as the rounded timebase with ntsc=TRUE.
const SEQUENCE_RATES = [23.976, 24, 25, 29.97, 30, 47.952, 48, 50, 59.94, 60, 100, 119.88, 120];
// What "Auto" falls back to when no clip has readable video info.
const FALLBACK = { rate: 30, width: 1920, height: 1080 };

const $ = (id) => document.getElementById(id);
const baseName = (p) => p.split(/[\\/]/).pop();
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const fmtTime = (s) => {
  if (s == null) return "--:--";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60).toString().padStart(2, "0");
  return h ? `${h}:${m.toString().padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};
const removeButton = (list, index, name) =>
  `<button class="remove" type="button" data-list="${list}" data-index="${index}" aria-label="Remove ${esc(name)}" title="Remove">×</button>`;

function setStatus(msg, isError = false) {
  const el = $("status");
  el.textContent = msg;
  el.classList.toggle("error", isError);
}

// ------------------------------------------------------------------ add folders
// Extensions a folder scan picks up. Music leaves out video containers (the
// file picker still allows a song in an .mp4/.mov) so a mixed folder doesn't
// pour its footage into the audio bin.
const AUDIO_EXTS = ["wav", "mp3", "aiff", "aif", "flac", "m4a"];
const VIDEO_EXTS = ["mp4", "mov", "mkv", "m4v", "avi", "mxf"];

// Pick folders and list the eligible files inside them, recursively. Returns
// null when nothing was picked or nothing was found (the status says which).
async function pickFolderFiles(extensions, what) {
  const picked = await open({ directory: true, multiple: true });
  if (!picked) return null;
  const folders = Array.isArray(picked) ? picked : [picked];
  setStatus(`Looking for ${what} in ${plural(folders.length, "folder")}…`);
  try {
    const { files, truncated } = await invoke("list_media_files", { folders, extensions });
    if (!files.length) {
      setStatus(`No ${what} in ${folders.map(baseName).join(", ")} (looked for .${extensions.join(", .")}).`, true);
      return null;
    }
    setStatus(
      truncated
        ? `Added the first ${files.length} ${what}; the folder has more. Pick a smaller folder for the rest.`
        : `Added ${plural(files.length, what.replace(/s$/, ""))} from ${plural(folders.length, "folder")}.`,
      truncated
    );
    return files;
  } catch (e) {
    setStatus(String(e), true);
    return null;
  }
}

// ------------------------------------------------------------------ audio
$("addAudio").addEventListener("click", async () => {
  const picked = await open({
    multiple: true,
    filters: [{ name: "Audio", extensions: [...AUDIO_EXTS, "mp4", "mov"] }],
  });
  if (picked) addAudioPaths(Array.isArray(picked) ? picked : [picked]);
});

$("addAudioFolder").addEventListener("click", async () => {
  const files = await pickFolderFiles(AUDIO_EXTS, "songs");
  if (files) addAudioPaths(files);
});

async function addAudioPaths(paths) {
  zoom.fit = true; // show everything as the new songs land

  // List the whole batch up front, grayed out, then detect one song at a time.
  const entries = paths.map((path) => ({
    path, name: baseName(path), beats: [], strength: [], duration: null, tempo: null, working: true, started: false,
  }));
  state.audio.push(...entries);
  renderAudioList();
  updateTempoReadout();

  const epoch = audioEpoch;
  for (const entry of entries) {
    if (epoch !== audioEpoch) break; // the bin was cleared mid-batch
    if (!state.audio.includes(entry)) continue; // removed while it waited
    entry.started = true;
    renderAudioList();
    try {
      const res = await invoke("detect_beats_cmd", { audioPath: entry.path });
      entry.beats = res.beats || [];
      entry.strength = res.strength || [];
      entry.tempo = res.tempo;
      entry.duration = res.duration;
    } catch (e) {
      entry.error = String(e);
      // A song removed before detection finished gets no error message.
      if (state.audio.includes(entry)) setStatus(`Beat detection failed for ${entry.name}`, true);
    } finally {
      entry.working = false;
      renderAudioList();
      renderTimeline();
      updateTempoReadout();
    }
  }
}

function updateTempoReadout() {
  const withTempo = state.audio.find((a) => a.tempo);
  const totalDur = state.audio.reduce((sum, a) => sum + (a.duration || 0), 0);
  $("tempoReadout").textContent = state.audio.length
    ? `${state.audio.length} track(s) · ${fmtTime(totalDur)}${withTempo ? ` · ~${withTempo.tempo} bpm` : ""}`
    : "no audio yet";
}

function renderAudioList() {
  updateClearButtons();
  const ul = $("audioList");
  if (!state.audio.length) {
    ul.innerHTML = `<li class="empty">Add the song stems or full tracks. Beats are detected on drop.</li>`;
    return;
  }
  // Re-rendering replaces the rows, so keep keyboard focus on the same control.
  const focused = ul.contains(document.activeElement) ? document.activeElement : null;
  const refocus = focused?.matches("button.play")
    ? `button.play[data-index="${focused.dataset.index}"]`
    : focused?.matches(".scrub")
    ? ".scrub"
    : null;
  ul.innerHTML = state.audio
    .map((a, i) => {
      const active = a === playing;
      const right = active
        ? `<span class="tc playtime">${fmtTime(player.currentTime)} / ${fmtTime(playerDuration())}</span>`
        : a.working
        ? a.started
          ? `<span class="tc working">detecting…</span>`
          : `<span class="tc">queued</span>`
        : a.error
        ? `<span class="tc" style="color:var(--danger)">error</span>`
        : `<span class="tc">${a.beats.length} beats · ${fmtTime(a.duration)}</span>`;
      const cls = [a.working && "pending", active && "active"].filter(Boolean).join(" ");
      return `<li${cls ? ` class="${cls}"` : ""}>${playButton(i, a.name, active && !player.paused)}<span class="name">${esc(a.name)}</span>${right}${removeButton("audio", i, a.name)}${active ? scrubBar(a.name) : ""}</li>`;
    })
    .join("");
  if (playing) updateProgress();
  if (refocus) ul.querySelector(refocus)?.focus();
}

// ------------------------------------------------------------------ preview player
// One shared <audio>: playing a song stops whichever one was playing. Files
// load through Tauri's asset protocol, which only serves files picked in the
// open dialog.
const player = new Audio();
let playing = null; // the state.audio entry loaded in the player, playing or paused
let progressFrame = 0;

const ICON_PLAY = `<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 1.8v8.4L10 6z" fill="currentColor"/></svg>`;
const ICON_PAUSE = `<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 1.5h2.6v9H2.5zM6.9 1.5h2.6v9H6.9z" fill="currentColor"/></svg>`;
const playButton = (index, name, isPlaying) =>
  `<button class="play${isPlaying ? " playing" : ""}" type="button" data-index="${index}" aria-label="${isPlaying ? "Pause" : "Play"} ${esc(name)}" title="${isPlaying ? "Pause" : "Play"}">${isPlaying ? ICON_PAUSE : ICON_PLAY}</button>`;
const scrubBar = (name) =>
  `<div class="scrub" role="slider" tabindex="0" aria-label="Position in ${esc(name)}" aria-valuemin="0"><div class="scrub-fill"></div></div>`;

// The element's duration is NaN until metadata loads; beat detection's is a fallback.
const playerDuration = () => (Number.isFinite(player.duration) ? player.duration : playing?.duration ?? null);

function togglePlay(entry) {
  if (playing !== entry) {
    playing = entry;
    player.src = convertFileSrc(entry.path);
  }
  if (player.paused) {
    player.play().catch((e) => {
      if (e.name === "AbortError") return; // another song took over before this one started
      setStatus(`Couldn't play ${entry.name}.`, true);
      stopPlayer();
    });
  } else {
    player.pause();
  }
  renderAudioList();
}

function stopPlayer() {
  player.pause();
  player.removeAttribute("src");
  player.load();
  playing = null;
  renderAudioList();
}

// Moves the playing row's bar and time without re-rendering the list.
function updateProgress() {
  const row = document.querySelector("#audioList li.active");
  if (!row) return;
  const dur = playerDuration();
  const t = player.currentTime;
  row.querySelector(".scrub-fill").style.width = dur ? `${Math.min(100, (t / dur) * 100)}%` : "0";
  row.querySelector(".playtime").textContent = `${fmtTime(t)} / ${fmtTime(dur)}`;
  const bar = row.querySelector(".scrub");
  bar.setAttribute("aria-valuemax", String(Math.round(dur || 0)));
  bar.setAttribute("aria-valuenow", String(Math.round(t)));
  bar.setAttribute("aria-valuetext", `${fmtTime(t)} of ${fmtTime(dur)}`);
}

function progressLoop() {
  updateProgress();
  progressFrame = player.paused ? 0 : requestAnimationFrame(progressLoop);
}

player.addEventListener("play", () => {
  renderAudioList();
  if (!progressFrame) progressFrame = requestAnimationFrame(progressLoop);
});
player.addEventListener("pause", () => renderAudioList());
player.addEventListener("loadedmetadata", updateProgress);
player.addEventListener("seeked", updateProgress);
player.addEventListener("ended", () => {
  player.currentTime = 0;
  renderAudioList();
});
player.addEventListener("error", () => {
  if (!playing) return; // stopPlayer() clearing the source
  setStatus(`Couldn't play ${playing.name}.`, true);
  stopPlayer();
});

function seekTo(e, bar) {
  const dur = playerDuration();
  if (!dur) return;
  const rect = bar.getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  player.currentTime = frac * dur;
  updateProgress();
}

$("audioList").addEventListener("click", (e) => {
  const btn = e.target.closest("button.play");
  if (!btn) return;
  const entry = state.audio[Number(btn.dataset.index)];
  if (entry) togglePlay(entry);
});

// Click the bar to jump; hold and drag to scrub.
$("audioList").addEventListener("pointerdown", (e) => {
  const bar = e.target.closest(".scrub");
  if (!bar || e.button !== 0) return;
  bar.setPointerCapture(e.pointerId);
  seekTo(e, bar);
  const move = (ev) => seekTo(ev, bar);
  const up = () => {
    bar.removeEventListener("pointermove", move);
    bar.removeEventListener("pointerup", up);
    bar.removeEventListener("lostpointercapture", up);
  };
  bar.addEventListener("pointermove", move);
  bar.addEventListener("pointerup", up);
  bar.addEventListener("lostpointercapture", up);
});

$("audioList").addEventListener("keydown", (e) => {
  if (!e.target.classList.contains("scrub")) return;
  const dur = playerDuration();
  const step = { ArrowLeft: -5, ArrowRight: 5, PageDown: -30, PageUp: 30 }[e.key];
  if (e.key === "Home") player.currentTime = 0;
  else if (e.key === "End" && dur) player.currentTime = Math.max(0, dur - 0.1);
  else if (step) player.currentTime = Math.min(dur || Infinity, Math.max(0, player.currentTime + step));
  else return;
  e.preventDefault();
  updateProgress();
});

// ------------------------------------------------------------------ reorder songs
// Songs play in list order. Drag a row up or down (anywhere but its buttons and
// progress bar), or focus its play button and press Alt+Up / Alt+Down.
const DRAG_THRESHOLD = 4; // px of movement before a press becomes a drag
let drag = null;

$("audioList").addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || e.target.closest("button, .scrub")) return;
  const li = e.target.closest("li");
  if (!li || li.classList.contains("empty")) return;
  const ul = $("audioList");
  const rows = [...ul.children];
  const rects = rows.map((r) => r.getBoundingClientRect());
  const from = rows.indexOf(li);
  drag = {
    li, rows, rects, from, to: from, startY: e.clientY, pointerId: e.pointerId, moved: false,
    step: rects[from].height + parseFloat(getComputedStyle(ul).rowGap || 0),
  };
});

window.addEventListener("pointermove", (e) => {
  if (!drag || e.pointerId !== drag.pointerId) return;
  // A re-render (beat detection finishing, play/pause) replaced the rows.
  if (!drag.li.isConnected) return endDrag(false);
  const { li, rows, rects, from, step } = drag;
  let dy = e.clientY - drag.startY;
  if (!drag.moved) {
    if (Math.abs(dy) < DRAG_THRESHOLD) return;
    drag.moved = true;
    $("audioList").classList.add("reordering");
    li.classList.add("dragging");
    // Keeps the drag if the pointer leaves the window; not essential.
    try {
      li.setPointerCapture(e.pointerId);
    } catch {}
  }
  // Keep the row within the list.
  dy = Math.min(rects.at(-1).bottom - rects[from].bottom, Math.max(rects[0].top - rects[from].top, dy));
  // The dragged row swaps with a neighbor once its leading edge passes that
  // neighbor's midpoint. Rows can differ in height (the playing one has a bar).
  const top = rects[from].top + dy;
  const bottom = rects[from].bottom + dy;
  let to = 0;
  rects.forEach((r, i) => {
    const mid = r.top + r.height / 2;
    if ((i < from && top >= mid) || (i > from && bottom > mid)) to++;
  });
  drag.to = to;
  li.style.transform = `translateY(${dy}px)`;
  rows.forEach((row, i) => {
    if (i === from) return;
    const shift = from < to && i > from && i <= to ? -step : to < from && i >= to && i < from ? step : 0;
    row.style.transform = shift ? `translateY(${shift}px)` : "";
  });
});

window.addEventListener("pointerup", (e) => {
  if (drag && e.pointerId === drag.pointerId) endDrag(true);
});
window.addEventListener("pointercancel", (e) => {
  if (drag && e.pointerId === drag.pointerId) endDrag(false);
});

function endDrag(commit) {
  const { rows, from, to, moved } = drag;
  drag = null;
  $("audioList").classList.remove("reordering");
  rows.forEach((row) => {
    row.style.transform = "";
    row.classList.remove("dragging");
  });
  if (commit && moved && to !== from) moveSong(from, to);
}

function moveSong(from, to) {
  if (to < 0 || to >= state.audio.length || to === from) return;
  const [song] = state.audio.splice(from, 1);
  state.audio.splice(to, 0, song);
  const hadCut = state.timeline !== null;
  refreshAfterBinChange();
  setStatus(`Moved ${song.name} to position ${to + 1}.${hadCut ? " Generate again to update the cut." : ""}`);
}

$("audioList").addEventListener("keydown", (e) => {
  const btn = e.target.closest("button.play");
  if (!btn || !e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
  e.preventDefault();
  const from = Number(btn.dataset.index);
  const to = from + (e.key === "ArrowUp" ? -1 : 1);
  moveSong(from, to);
  $("audioList").querySelector(`button.play[data-index="${Math.max(0, Math.min(to, state.audio.length - 1))}"]`)?.focus();
});

// ------------------------------------------------------------------ clips
$("addClips").addEventListener("click", async () => {
  const picked = await open({
    multiple: true,
    filters: [{ name: "Video", extensions: VIDEO_EXTS }],
  });
  if (picked) addClipPaths(Array.isArray(picked) ? picked : [picked]);
});

$("addClipsFolder").addEventListener("click", async () => {
  const files = await pickFolderFiles(VIDEO_EXTS, "clips");
  if (files) addClipPaths(files);
});

function addClipPaths(paths) {
  fitTimeline();
  for (const path of paths) {
    const entry = { path, name: baseName(path), duration: null, probing: true };
    state.clips.push(entry);
    queueProbe(entry);
  }
  renderClipList();
}

// ffprobe gives the duration (required to place a clip) plus the frame rate
// and size that "Auto" reads from the first clip. A few run at once, so a
// folder of hundreds of clips doesn't start hundreds of ffprobes. A clip
// removed before its turn is never probed; one removed mid-probe gets no
// status message.
const PROBE_LIMIT = 4;
const probeWaiting = [];
let probesRunning = 0;

function queueProbe(entry) {
  probeWaiting.push(entry);
  pumpProbes();
}

function pumpProbes() {
  while (probesRunning < PROBE_LIMIT && probeWaiting.length) {
    const entry = probeWaiting.shift();
    if (!state.clips.includes(entry)) continue;
    probesRunning++;
    invoke("probe_media", { path: entry.path })
      .then((info) => {
        Object.assign(entry, info);
        if (!info.width && state.clips.includes(entry)) setStatus(`${entry.name} has no video. Songs go in Add music.`, true);
      })
      .catch((e) => {
        entry.error = String(e);
        if (state.clips.includes(entry)) setStatus(entry.error, true); // e.g. how to install ffprobe
      })
      .finally(() => {
        entry.probing = false;
        probesRunning--;
        renderClipList();
        updateAutoLabels();
        pumpProbes();
      });
  }
}

function renderClipList() {
  updateClearButtons();
  const ul = $("clipList");
  if (!state.clips.length) {
    ul.innerHTML = `<li class="empty">Add the video clips to draw from. Order doesn't matter.</li>`;
    return;
  }
  const unused = unusedClips();
  ul.innerHTML = state.clips
    .map((c, i) => {
      const right = c.probing
        ? `<span class="tc working">measuring…</span>`
        : c.error
        ? `<span class="tc" style="color:var(--danger)">error</span>`
        : !c.width
        ? `<span class="tc" style="color:var(--danger)">no video</span>`
        : `<span class="tc">${unused.has(c) ? "unused · " : ""}${c.duration ? fmtTime(c.duration) : "—"}</span>`;
      const tip = c.probing
        ? ""
        : c.error ||
          (c.width
            ? `${unused.has(c) ? "Not in the current cut · " : ""}${c.width}×${c.height} · ${c.fps ? +c.fps.toFixed(3) : "?"} fps`
            : "No video stream. Songs go in Add music.");
      return `<li${unused.has(c) ? ' class="unused"' : ""} title="${esc(tip)}"><span class="name">${esc(c.name)}</span>${right}${removeButton("clips", i, c.name)}</li>`;
    })
    .join("");
}

// Clips the current cut leaves out. Matched on full path, since cameras reuse
// names like DJI_0001.MP4 across cards, and counted, since a file added twice
// is two clips. Only clips Generate could place are considered; the rest keep
// their own tag (error, no video).
function unusedClips() {
  const unused = new Set();
  if (!state.timeline) return unused;
  const slots = new Map();
  for (const { path } of state.timeline.video) slots.set(path, (slots.get(path) || 0) + 1);
  for (const c of state.clips) {
    if (!(c.duration > 0 && c.width)) continue;
    const left = slots.get(c.path) || 0;
    if (left) slots.set(c.path, left - 1);
    else unused.add(c);
  }
  return unused;
}

// Remove buttons in either bin.
for (const id of ["audioList", "clipList"]) {
  $(id).addEventListener("click", (e) => {
    const btn = e.target.closest("button.remove");
    if (!btn) return;
    const list = btn.dataset.list === "audio" ? state.audio : state.clips;
    const [removed] = list.splice(Number(btn.dataset.index), 1);
    if (!removed) return;
    const hadCut = state.timeline !== null;
    refreshAfterBinChange();
    setStatus(`Removed ${removed.name}.${hadCut ? " Generate again to update the cut." : ""}`);
  });
}

// Taking files out of a bin or reordering songs invalidates the last cut;
// repaint everything that reads the bins.
function refreshAfterBinChange() {
  if (playing && !state.audio.includes(playing)) stopPlayer();
  state.timeline = null;
  zoom.fit = true;
  $("export").disabled = true;
  renderAudioList();
  renderClipList();
  renderTimeline();
  updateTempoReadout();
  updateAutoLabels();
}

// "Auto" frame rate and resolution come from the first clip with readable video.
function firstClipMedia(clips = state.clips) {
  return clips.find((c) => c.fps && c.width && c.height) || null;
}

function snapRate(fps) {
  const nearest = SEQUENCE_RATES.reduce((a, b) => (Math.abs(b - fps) < Math.abs(a - fps) ? b : a));
  return Math.abs(nearest - fps) < 0.05 ? nearest : Math.round(fps);
}

// 30 + ntsc → 29.97, for display.
const rateLabel = ({ fps, ntsc }) => (ntsc ? +((fps * 1000) / 1001).toFixed(3) : fps);

function updateAutoLabels() {
  const media = firstClipMedia();
  $("fps").querySelector('option[value="auto"]').textContent = media
    ? `Auto — ${snapRate(media.fps)} fps (first clip)`
    : "Auto (from first clip)";
  $("resolution").querySelector('option[value="auto"]').textContent = media
    ? `Auto — ${media.width} × ${media.height} (first clip)`
    : "Auto (from first clip)";
}

// ------------------------------------------------------------------ clear
// "Clear all" in a bin empties that bin; the one above the timeline empties
// both. The cut goes too; settings stay. Beat detection is slow to redo, so a
// native dialog confirms first.
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
// ["7 songs", "42 clips", "the cut"] → "7 songs, 42 clips and the cut"
const joinList = (items) =>
  items.slice(0, -1).join(", ") + (items.length > 1 ? " and " : "") + items[items.length - 1];

// Each Clear all is live only while there's something to clear.
function updateClearButtons() {
  $("clearAudio").disabled = !state.audio.length;
  $("clearClips").disabled = !state.clips.length;
  $("clearAll").disabled = !state.audio.length && !state.clips.length;
}

async function clearBins({ audio = false, clips = false }) {
  const items = [];
  if (audio && state.audio.length) items.push(plural(state.audio.length, "song"));
  if (clips && state.clips.length) items.push(plural(state.clips.length, "clip"));
  if (!items.length) return;
  if (state.timeline) items.push("the cut");
  const what = joinList(items);
  const confirmed = await ask(`Removes ${what}. This can't be undone.`, {
    title: audio && clips ? "Clear all?" : audio ? "Clear all songs?" : "Clear all clips?",
    kind: "warning",
    okLabel: "Clear",
    cancelLabel: "Cancel",
  });
  if (!confirmed) return;
  if (audio) {
    state.audio = [];
    audioEpoch++;
  }
  if (clips) state.clips = [];
  refreshAfterBinChange();
  setStatus(`Cleared ${what}.`);
}

$("clearAudio").addEventListener("click", () => clearBins({ audio: true }));
$("clearClips").addEventListener("click", () => clearBins({ clips: true }));
$("clearAll").addEventListener("click", () => clearBins({ audio: true, clips: true }));

// ------------------------------------------------------------------ generate
function readSettings(media) {
  const fpsSel = $("fps").value;
  const rate = fpsSel === "auto" ? (media ? snapRate(media.fps) : FALLBACK.rate) : parseFloat(fpsSel);

  let width;
  let height;
  const resSel = $("resolution").value;
  if (resSel === "auto") {
    ({ width, height } = media || FALLBACK);
  } else if (resSel === "custom") {
    width = Math.max(16, parseInt($("resW").value, 10) || FALLBACK.width);
    height = Math.max(16, parseInt($("resH").value, 10) || FALLBACK.height);
  } else {
    [width, height] = resSel.split("x").map(Number);
  }

  const seedVal = $("seed").value.trim();
  const capOn = $("capOn").checked;
  return {
    fps: Math.round(rate),
    ntsc: !Number.isInteger(rate), // 23.976 / 29.97 / 59.94 → ntsc
    width,
    height,
    seed: seedVal ? Number(seedVal) : null,
    maxClipSecs: capOn ? Math.max(1, parseFloat($("maxClip").value) || 12) : null,
    cutMode: $("cutMode").value, // "strongHits" | "lastBeat"
    shuffleSongs: $("shuffleSongs").checked, // off = the bin's drag order
  };
}

// Custom resolution reveals width/height inputs, seeded from the first clip.
$("resolution").addEventListener("change", () => {
  const custom = $("resolution").value === "custom";
  $("customResField").hidden = !custom;
  const media = firstClipMedia();
  if (custom && media) {
    $("resW").value = media.width;
    $("resH").value = media.height;
  }
});

// cap toggle shows/hides the seconds field
$("capOn").addEventListener("change", () => {
  $("capField").hidden = !$("capOn").checked;
});

// re-roll = new random seed, then generate
$("reroll").addEventListener("click", () => {
  $("seed").value = Math.floor(Math.random() * 1_000_000);
  $("generate").click();
});

$("generate").addEventListener("click", async () => {
  if (state.audio.some((a) => a.working)) {
    setStatus("Still detecting beats — hang on a sec.", true);
    return;
  }
  if (state.clips.some((c) => c.probing)) {
    setStatus("Still measuring clips — hang on a sec.", true);
    return;
  }
  if (!state.audio.length || !state.clips.length) {
    setStatus("Add at least one song and one clip.", true);
    return;
  }

  // A clip needs a duration (ffprobe) and a video stream. Drop the rest and
  // say why: no duration usually means ffprobe is missing; no video usually
  // means a song went into the clips bin.
  const measured = state.clips.filter((c) => typeof c.duration === "number" && c.duration > 0);
  const usable = measured.filter((c) => c.width);
  const unmeasured = state.clips.length - measured.length;
  const noVideo = measured.length - usable.length;
  if (!usable.length) {
    setStatus(
      noVideo
        ? "None of the clips have video. Songs go in Add music, footage in Add clips."
        : "No clip durations — install ffmpeg/ffprobe so clips can be measured.",
      true
    );
    return;
  }

  const songs = state.audio.map((a) => ({
    path: a.path,
    beats: a.beats,
    strength: a.strength || [],
    duration: a.duration || (a.beats.length ? a.beats[a.beats.length - 1] : 0),
  }));
  const clips = usable.map((c) => ({ path: c.path, duration: c.duration }));
  const media = firstClipMedia(usable);
  const settings = readSettings(media);
  // Songs without strength scores fall back to the last beat in "strong hits" mode.
  const noStrength =
    settings.cutMode === "strongHits" ? state.audio.filter((a) => a.beats.length && !(a.strength || []).length).length : 0;

  try {
    const timeline = await invoke("generate_timeline", { songs, clips, settings });
    state.timeline = timeline;
    zoom.fit = true;
    renderTimeline();
    renderClipList(); // mark the clips this cut leaves out
    $("export").disabled = false;
    const unused = timeline.unused_clips || [];
    let msg = `${timeline.video.length} clips placed.`;
    if (unused.length) msg += ` ${unused.length} didn't fit: ${unused.join(", ")}.`;
    if (unmeasured) msg += ` (${unmeasured} clip(s) skipped — no duration.)`;
    if (noVideo) msg += ` (${noVideo} file(s) skipped — no video.)`;
    if (noStrength) msg += ` (${noStrength} song(s) had no hit analysis, so they cut on the last beat.)`;
    msg += ` Sequence: ${rateLabel(settings)} fps, ${settings.width}×${settings.height}.`;
    setStatus(msg);
    firePulse();
  } catch (e) {
    setStatus(String(e), true);
  }
});

function firePulse() {
  const p = document.querySelector(".pulse");
  p.classList.remove("beating");
  void p.offsetWidth; // restart animation
  p.classList.add("beating");
}

// ------------------------------------------------------------------ export
$("export").addEventListener("click", async () => {
  if (!state.timeline) return;
  const outPath = await save({
    defaultPath: "beatcut-rough.xml",
    filters: [{ name: "Final Cut Pro 7 XML", extensions: ["xml"] }],
  });
  if (!outPath) return;
  try {
    await invoke("export_xml", {
      timeline: state.timeline,
      outPath,
      // Premiere shows this as the sequence name, so match the file name.
      sequenceName: baseName(outPath).replace(/\.xml$/i, "") || "BeatCut rough cut",
    });
    setStatus(`Exported → ${baseName(outPath)}. Import it in Premiere with File ▸ Import.`);
  } catch (e) {
    setStatus(String(e), true);
  }
});

// ------------------------------------------------------------------ render timeline
// Positions are in seconds times var(--pps), so a zoom only changes --pps.
const atPps = (secs) => `calc(var(--pps) * ${secs}px)`;

function renderTimeline() {
  const totalDur = state.audio.reduce((sum, a) => sum + (a.duration || 0), 0);

  // audio lane: one block per file, beat ticks overlaid. After a cut, in the
  // order and at the positions the songs play (they may have been shuffled);
  // before one, back to back in bin order.
  const audioLane = $("audioLane");
  audioLane.innerHTML = "";
  let cursor = 0;
  let beatCount = 0;
  let beatSpan = 0;
  for (const { song: a, start } of laneSongs()) {
    if (!a.duration) continue;
    if (start !== undefined) cursor = start;
    const block = document.createElement("div");
    block.className = "audio-block";
    block.style.left = atPps(cursor);
    block.style.width = atPps(a.duration);
    block.innerHTML = `<span class="cap">${esc(a.name)}</span>`;
    for (const b of a.beats) {
      const tick = document.createElement("div");
      tick.className = "beat-tick";
      tick.style.left = atPps(b);
      block.appendChild(tick);
    }
    audioLane.appendChild(block);
    cursor += a.duration;
    beatCount += a.beats.length;
    beatSpan += a.duration;
  }
  zoom.end = Math.max(totalDur, cursor, state.timeline ? frameSecs(state.timeline.total_frames) : 0);
  zoom.beatGap = beatCount ? beatSpan / beatCount : Infinity;
  const laneWidth = `max(200px, ${atPps(zoom.end)})`;
  audioLane.style.minWidth = laneWidth;

  // video lane: generated slots
  const videoLane = $("videoLane");
  videoLane.style.minWidth = laneWidth;
  if (!state.timeline || !state.timeline.video.length) {
    videoLane.innerHTML = `<p class="lane-empty">Your beat-synced slots land here once you generate.</p>`;
  } else {
    videoLane.innerHTML = "";
    for (const slot of state.timeline.video) {
      const el = document.createElement("div");
      el.className = "slot";
      el.style.left = atPps(frameSecs(slot.start));
      el.style.width = `max(1px, calc(${atPps(frameSecs(slot.end - slot.start))} - 2px))`;
      el.innerHTML = `<span class="slot-name">${esc(baseName(slot.path))}</span>`;
      el.title = `${baseName(slot.path)} · in ${slot.in_frame}f · ${slot.end - slot.start}f`;
      videoLane.appendChild(el);
    }
  }
  applyZoom();
}

// ------------------------------------------------------------------ zoom
// zoom.pps is pixels per second. In fit mode it tracks the window so the whole
// timeline is in view; zooming in leaves fit mode, and adding or removing media
// or generating goes back to it.
const ZOOM_STEP = 2;
const MAX_PPS = 400; // ~13 px per frame at 30 fps
const DEFAULT_PPS = 26; // an empty timeline
const zoom = { fit: true, pps: DEFAULT_PPS, end: 0, beatGap: Infinity };
let pinchFrom = null; // pps when a Safari/WKWebView pinch began

// Width a lane shows without scrolling.
function visibleLaneWidth() {
  const tl = $("timeline");
  const cs = getComputedStyle(tl);
  const track = $("audioTrack");
  const label = track.querySelector(".track-label");
  const gap = parseFloat(getComputedStyle(track).columnGap) || 0;
  const w = tl.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - label.offsetWidth - gap - 2; // 2 = lane borders
  return Math.max(w, 100);
}

const fitPps = () => (zoom.end > 0 ? (visibleLaneWidth() - 1) / zoom.end : DEFAULT_PPS);

function applyZoom() {
  const fit = fitPps();
  if (zoom.fit || zoom.pps < fit) {
    zoom.fit = true;
    zoom.pps = fit;
  }
  const tl = $("timeline");
  tl.style.setProperty("--pps", zoom.pps);
  if (zoom.fit) tl.scrollLeft = 0;
  // Ticks closer than a few px just paint the block solid; skip them.
  tl.classList.toggle("dense-beats", zoom.pps * zoom.beatGap < 3);

  placeEmptyNote();

  const empty = zoom.end <= 0;
  $("zoomOut").disabled = empty || zoom.fit;
  $("zoomFit").disabled = empty || zoom.fit;
  $("zoomIn").disabled = empty || zoom.pps >= MAX_PPS;
  $("zoomReadout").textContent = empty
    ? ""
    : zoom.fit
      ? fmtTime(zoom.end)
      : `${fmtTime(Math.min(zoom.end, visibleLaneWidth() / zoom.pps))} of ${fmtTime(zoom.end)} in view`;
}

// Zoom to `pps`, keeping the moment under clientX (default: the middle of the
// view) where it is.
function setZoom(pps, clientX) {
  if (zoom.end <= 0) return;
  const tl = $("timeline");
  const lane = $("audioLane");
  const view = tl.getBoundingClientRect();
  const x = clientX ?? view.left + tl.clientWidth / 2;
  const secs = Math.max(0, (x - lane.getBoundingClientRect().left) / zoom.pps);

  const fit = fitPps();
  zoom.pps = Math.min(MAX_PPS, Math.max(fit, pps));
  zoom.fit = zoom.pps <= fit * 1.001;
  applyZoom();
  if (!zoom.fit) tl.scrollLeft += lane.getBoundingClientRect().left + secs * zoom.pps - x;
}

// The empty video lane's note stays over the visible part of a zoomed lane.
function placeEmptyNote() {
  const note = document.querySelector("#videoLane .lane-empty");
  if (!note) return;
  note.style.right = "auto";
  note.style.width = `${visibleLaneWidth()}px`;
  note.style.transform = `translateX(${$("timeline").scrollLeft}px)`;
}
$("timeline").addEventListener("scroll", placeEmptyNote, { passive: true });

function fitTimeline() {
  zoom.fit = true;
  applyZoom();
}

$("zoomIn").addEventListener("click", () => setZoom(zoom.pps * ZOOM_STEP));
$("zoomOut").addEventListener("click", () => setZoom(zoom.pps / ZOOM_STEP));
$("zoomFit").addEventListener("click", fitTimeline);

// ⌘/Ctrl + scroll (and trackpad pinch in Chromium, which arrives as ctrl+wheel)
// zooms at the pointer. A plain vertical scroll pans sideways, since the two
// tracks never need vertical room.
$("timeline").addEventListener(
  "wheel",
  (e) => {
    const tl = e.currentTarget;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (pinchFrom === null) setZoom(zoom.pps * Math.exp(-e.deltaY * 0.01), e.clientX);
      return;
    }
    const vertical = Math.abs(e.deltaY) > Math.abs(e.deltaX);
    if (vertical && tl.scrollHeight <= tl.clientHeight && tl.scrollWidth > tl.clientWidth) {
      e.preventDefault();
      tl.scrollLeft += e.deltaY;
    }
  },
  { passive: false }
);

// Trackpad pinch in WKWebView (the macOS app) arrives as gesture events.
$("timeline").addEventListener("gesturestart", (e) => {
  e.preventDefault();
  pinchFrom = zoom.pps;
});
$("timeline").addEventListener("gesturechange", (e) => {
  e.preventDefault();
  if (pinchFrom !== null) setZoom(pinchFrom * e.scale, e.clientX);
});
$("timeline").addEventListener("gestureend", (e) => {
  e.preventDefault();
  pinchFrom = null;
});

// Keep fit mode fitted (and a zoomed view no wider than fit) as the window resizes.
new ResizeObserver(() => applyZoom()).observe($("timeline"));

// Timeline frames to seconds at the real rate (NTSC runs 1000/1001 slow), so
// slots line up with beat ticks, which are in seconds.
function frameSecs(frames) {
  const { fps, ntsc } = state.timeline;
  return frames / (ntsc ? (fps * 1000) / 1001 : fps);
}

// Songs for the audio lane. With a cut, follow timeline.audio (matched back to
// the bin by path, in turn, since a file can be added twice) and carry each
// song's start; otherwise the bin order with no start.
function laneSongs() {
  if (!state.timeline) return state.audio.map((song) => ({ song }));
  const byPath = new Map();
  for (const song of state.audio) {
    if (!byPath.has(song.path)) byPath.set(song.path, []);
    byPath.get(song.path).push(song);
  }
  return state.timeline.audio
    .map((item) => ({ song: byPath.get(item.path)?.shift(), start: frameSecs(item.start) }))
    .filter((x) => x.song);
}

// initial paint
renderAudioList();
renderClipList();
renderTimeline();
