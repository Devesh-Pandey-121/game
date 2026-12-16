import {
  COLS,
  ROWS,
  mulberry32,
  generateArena,
  wrapCoord,
  openNeighbors,
  chooseBotStep,
} from "./arena.js";
import { RelayClient } from "./network.js";

const COUNTDOWN_MS = 2500;
const GO_FLASH_MS = 500;
const TAG_ROUND_SEC = 45;
const ICE_ROUND_SEC = 60;
const CORES_TO_WIN = 5;

const BASE_STEP_MS = 118;
const HUNTER_STEP_MS = 108;
const BOOST_STEP_MS = 66;
const SLOW_STEP_MS = 175;
const BUFFER_MS = 135;
const THAW_HOLD_MS = 550;
const THAW_IMMUNE_MS = 1600;

const POD_TYPES = ["boost", "phase", "nova", "decoy"];
const BOT_STYLES = ["DFS", "BFS", "ASTAR"];
const PALETTE = ["#38bdf8", "#34d399", "#fbbf24", "#a78bfa", "#f472b6", "#fb923c"];

const canvas = document.getElementById("arenaCanvas");
const ctx = canvas.getContext("2d");

const homeModal = document.getElementById("homeModal");
const multiModal = document.getElementById("multiModal");
const resultModal = document.getElementById("resultModal");
const countdownBadge = document.getElementById("countdownBadge");

const modePill = document.getElementById("modePill");
const rolePill = document.getElementById("rolePill");
const clockLabel = document.getElementById("clockLabel");
const subPill = document.getElementById("subPill");
const rosterChips = document.getElementById("rosterChips");
const activeBuffLabel = document.getElementById("activeBuffLabel");

const nicknameInput = document.getElementById("nicknameInput");
const scoreboardEl = document.getElementById("scoreboard");
const relayUrlInput = document.getElementById("relayUrlInput");
const roomCodeInput = document.getElementById("roomCodeInput");
const activeRoomCode = document.getElementById("activeRoomCode");
const lobbyList = document.getElementById("lobbyList");
const hostStartBtn = document.getElementById("hostStartBtn");
const roomNote = document.getElementById("roomNote");

nicknameInput.value = localStorage.getItem("signalTagNick") || "";
nicknameInput.addEventListener("input", () => {
  localStorage.setItem("signalTagNick", nicknameInput.value.trim().toUpperCase());
});

const defaultProto = location.protocol === "https:" ? "wss://" : "ws://";
relayUrlInput.value = location.hostname
  ? `${defaultProto}${location.hostname}:8765`
  : "ws://localhost:8765";

const params = new URLSearchParams(location.search);
const presetRoom = (params.get("room") || "").toUpperCase().slice(0, 4);
if (presetRoom) {
  roomCodeInput.value = presetRoom;
  homeModal.classList.add("hidden");
  multiModal.classList.remove("hidden");
}

let audioCtx = null;
let muted = false;
let lastHeartbeat = 0;

function tone(freq, dur = 0.09, type = "sine", gain = 0.07) {
  if (muted) return;
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === "suspended") audioCtx.resume();
  const now = audioCtx.currentTime;
  const osc = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  g.gain.setValueAtTime(gain, now);
  g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
  osc.connect(g).connect(audioCtx.destination);
  osc.start(now);
  osc.stop(now + dur);
}

let soloVariant = "TAG";
let soloStartRole = "RUNNER";
let mpVariant = "TAG";

let isMultiplayer = false;
let myId = "p0";
let roomCode = "";
let isHost = false;
let lobbyMembers = [];
const soloScores = {};

let roundNum = 0;
let match = null;
let active = false;

const heldDirs = [];
let bufferedDir = null;
let bufferedAt = 0;

function getMe() {
  return match.players.find((p) => p.id === myId) || match.players[0];
}

function renderRoster() {
  if (!match) return;
  rosterChips.innerHTML = match.players
    .map((p) => {
      const label =
        match.variant === "ICE"
          ? `${p.name} (${p.frozen ? "FROZEN" : p.role})`
          : `${p.name} (${p.role === "ICE" ? "HUNTER" : "RUNNER"})`;
      const cls = p.frozen ? "chip frozen" : p.role === "ICE" ? "chip ice" : "chip";
      return `<span class="${cls}"><i class="dot" style="background:${p.color}"></i>${label}</span>`;
    })
    .join("");
}

function renderScoreboard() {
  if (!match) return;
  const rows = isMultiplayer
    ? lobbyMembers.map((m) => ({ name: m.name, score: m.score || 0 }))
    : match.players.map((p) => ({ name: p.name, score: soloScores[p.id] || 0 }));
  rows.sort((a, b) => b.score - a.score);
  const top = rows.length ? rows[0].score : 0;

  scoreboardEl.innerHTML = rows
    .map(
      (r, idx) =>
        `<div class="score-row ${r.score === top && top > 0 ? "leader" : ""}">
          <span>#${idx + 1} ${r.name}</span>
          <strong>${r.score} PTS</strong>
        </div>`
    )
    .join("");
}

function awardPoints(deltas) {
  if (isMultiplayer) {
    if (isHost) relay.send({ type: "score", deltas });
    for (const m of lobbyMembers) {
      m.score = (m.score || 0) + (deltas[m.id] || 0);
    }
  } else {
    for (const [id, pts] of Object.entries(deltas)) {
      soloScores[id] = (soloScores[id] || 0) + pts;
    }
  }
  renderScoreboard();
}

function spawnBurst(gx, gy, color) {
  const tile = canvas.width / COLS;
  const cx = (gx + 0.5) * tile;
  const cy = (gy + 0.5) * tile;
  for (let i = 0; i < 18; i++) {
    const a = (Math.PI * 2 * i) / 18 + Math.random() * 0.2;
    const s = 1.5 + Math.random() * 3.5;
    match.particles.push({ x: cx, y: cy, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 1, color });
  }
}

function buildMatch(seed, variant, playersMeta, iceIndex = 0) {
  const arena = generateArena(seed);
  const rng = mulberry32(seed ^ 0x51a7);
  const now = performance.now();
  const durationSec = variant === "ICE" ? ICE_ROUND_SEC : TAG_ROUND_SEC;

  const players = playersMeta.map((meta, idx) => {
    const sp = arena.spawns[idx % arena.spawns.length];
    const isIce = idx === iceIndex;
    return {
      id: meta.id,
      name: meta.name,
      color: PALETTE[idx % PALETTE.length],
      isBot: !!meta.isBot,
      botAlgo: BOT_STYLES[idx % BOT_STYLES.length],
      role: isIce ? "ICE" : "WATER",
      frozen: false,
      thawProgress: 0,
      immuneUntil: 0,
      x: sp[0],
      y: sp[1],
      fromX: sp[0],
      fromY: sp[1],
      renderX: sp[0],
      renderY: sp[1],
      moveStart: now,
      moveDur: isIce ? HUNTER_STEP_MS : BASE_STEP_MS,
      moving: false,
      boostUntil: 0,
      phaseUntil: 0,
      slowUntil: 0,
      stunUntil: 0,
      trail: [Array.of(sp[0], sp[1])],
      lastBotTick: now + COUNTDOWN_MS,
    };
  });

  const cores = [];
  if (variant === "TAG") {
    const pool = arena.openCells.filter(
      (c) => (c[0] > 3 || c[1] > 3) && (c[0] < COLS - 4 || c[1] < ROWS - 4)
    );
    for (let i = 0; i < CORES_TO_WIN && pool.length; i++) {
      const pick = Math.floor(rng() * pool.length);
      const cell = pool.splice(pick, 1)[0];
      cores.push({ id: i, x: cell[0], y: cell[1], taken: false });
    }
  }

  const pods = [];
  const podPool = arena.openCells.filter(
    (c) => c[0] > 2 && c[0] < COLS - 3 && c[1] > 2 && c[1] < ROWS - 3
  );
  for (let i = 0; i < 4 && podPool.length; i++) {
    const pick = Math.floor(rng() * podPool.length);
    const cell = podPool.splice(pick, 1)[0];
    pods.push({ id: i, x: cell[0], y: cell[1], type: POD_TYPES[i % POD_TYPES.length], respawnAt: 0 });
  }

  match = {
    seed,
    rng,
    variant,
    arena,
    players,
    cores,
    pods,
    decoys: [],
    particles: [],
    goAt: now + COUNTDOWN_MS,
    endAt: now + COUNTDOWN_MS + durationSec * 1000,
    finished: false,
    coresCollected: 0,
  };

  const me = getMe();
  modePill.textContent = isMultiplayer
    ? `ROOM ${roomCode} · ${variant === "ICE" ? "ICE & WATER" : "1v1 TAG"}`
    : `SOLO · ${variant === "ICE" ? "ICE & WATER" : "1v1 TAG"}`;
  rolePill.className = `pill ${me.role === "ICE" ? "ice" : "water"}`;
  rolePill.innerHTML =
    variant === "ICE"
      ? `TEAM <strong>${me.role}</strong>`
      : `ROLE <strong>${me.role === "ICE" ? "HUNTER" : "RUNNER"}</strong>`;
  subPill.style.display = variant === "TAG" ? "inline-block" : "none";
  subPill.innerHTML = `CORES <strong>0/${CORES_TO_WIN}</strong>`;

  renderRoster();
  resultModal.classList.add("hidden");
  active = true;
}

function applyPodEffect(player, pod, now) {
  pod.respawnAt = now + 7500;
  spawnBurst(pod.x, pod.y, "#facc15");
  tone(660, 0.11, "triangle", 0.08);

  if (pod.type === "boost") {
    player.boostUntil = now + 4000;
  } else if (pod.type === "phase") {
    player.phaseUntil = now + 3500;
  } else if (pod.type === "decoy") {
    for (let i = 0; i < 2; i++) {
      match.decoys.push({
        x: player.x,
        y: player.y,
        color: player.color,
        expiresAt: now + 4000,
        lastTick: now,
      });
    }
  } else if (pod.type === "nova") {
    if (match.variant === "ICE" && player.role === "WATER") {
      let thawedAny = false;
      for (const other of match.players) {
        if (other.frozen && Math.hypot(other.x - player.x, other.y - player.y) <= 6.5) {
          other.frozen = false;
          other.thawProgress = 0;
          other.immuneUntil = now + THAW_IMMUNE_MS;
          spawnBurst(other.x, other.y, "#38bdf8");
          thawedAny = true;
        }
      }
      if (thawedAny) renderRoster();
    } else {
      for (const other of match.players) {
        if (other.id === player.id) continue;
        if (Math.hypot(other.x - player.x, other.y - player.y) <= 6.5) {
          if (player.role === "WATER") other.stunUntil = now + 1300;
          else other.slowUntil = now + 3800;
          spawnBurst(other.x, other.y, "#c084fc");
        }
      }
    }
  }
}

function endMatch(title, subtitle) {
  if (!match || match.finished) return;
  match.finished = true;
  document.getElementById("resultTitle").textContent = title;
  document.getElementById("resultSub").textContent = subtitle;
  renderScoreboard();
  const nextBtn = document.getElementById("nextRoundBtn");
  nextBtn.style.display = !isMultiplayer || isHost ? "block" : "none";
  resultModal.classList.remove("hidden");
}

function queueDir(dx, dy) {
  bufferedDir = Array.of(dx, dy);
  bufferedAt = performance.now();
}

const keyMap = {
  ArrowUp: Array.of(0, -1),
  w: Array.of(0, -1),
  W: Array.of(0, -1),
  ArrowDown: Array.of(0, 1),
  s: Array.of(0, 1),
  S: Array.of(0, 1),
  ArrowLeft: Array.of(-1, 0),
  a: Array.of(-1, 0),
  A: Array.of(-1, 0),
  ArrowRight: Array.of(1, 0),
  d: Array.of(1, 0),
  D: Array.of(1, 0),
};

window.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT") return;
  const d = keyMap[e.key];
  if (!d) return;
  e.preventDefault();
  queueDir(d[0], d[1]);
  if (!heldDirs.some((h) => h[0] === d[0] && h[1] === d[1])) {
    heldDirs.unshift(d);
  }
});

window.addEventListener("keyup", (e) => {
  const d = keyMap[e.key];
  if (!d) return;
  const idx = heldDirs.findIndex((h) => h[0] === d[0] && h[1] === d[1]);
  if (idx >= 0) heldDirs.splice(idx, 1);
});

document.querySelectorAll("#dpad button").forEach((btn) => {
  const parts = btn.dataset.dir.split(",").map(Number);
  const dx = parts[0];
  const dy = parts[1];
  btn.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    queueDir(dx, dy);
    heldDirs.unshift(Array.of(dx, dy));
  });
  btn.addEventListener("pointerup", () => {
    heldDirs.length = 0;
  });
  btn.addEventListener("pointercancel", () => {
    heldDirs.length = 0;
  });
});

let touchOrigin = null;
canvas.addEventListener(
  "touchstart",
  (e) => {
    touchOrigin = Array.of(e.touches[0].clientX, e.touches[0].clientY);
  },
  { passive: true }
);

canvas.addEventListener(
  "touchend",
  (e) => {
    if (!touchOrigin) return;
    const dx = e.changedTouches[0].clientX - touchOrigin[0];
    const dy = e.changedTouches[0].clientY - touchOrigin[1];
    touchOrigin = null;
    if (Math.hypot(dx, dy) < 20) return;
    if (Math.abs(dx) > Math.abs(dy)) queueDir(dx > 0 ? 1 : -1, 0);
    else queueDir(0, dy > 0 ? 1 : -1);
  },
  { passive: true }
);

function stepDuration(p, now) {
  if (now < p.boostUntil) return BOOST_STEP_MS;
  if (now < p.slowUntil) return SLOW_STEP_MS;
  return p.role === "ICE" ? HUNTER_STEP_MS : BASE_STEP_MS;
}

function tryMovePlayer(p, now) {
  if (p.frozen || now < p.stunUntil) return;
  const phase = now < p.phaseUntil;
  const candidates = [];
  if (bufferedDir && now - bufferedAt <= BUFFER_MS) candidates.push(bufferedDir);
  for (const d of heldDirs) candidates.push(d);

  for (const cand of candidates) {
    const dx = cand[0];
    const dy = cand[1];
    const wrapped = wrapCoord(p.x + dx, p.y + dy, match.arena.midRow);
    const nx = wrapped[0];
    const ny = wrapped[1];
    if (ny < 0 || ny >= ROWS || nx < 0 || nx >= COLS) continue;
    const passable = phase
      ? ny > 0 && ny < ROWS - 1 && nx > 0 && nx < COLS - 1
      : match.arena.grid[ny][nx] === 0;
    if (passable) {
      p.fromX = p.x;
      p.fromY = p.y;
      p.x = nx;
      p.y = ny;
      p.moveStart = now;
      p.moveDur = stepDuration(p, now);
      p.moving = true;
      p.trail.push(Array.of(nx, ny));
      if (bufferedDir && bufferedDir[0] === dx && bufferedDir[1] === dy) {
        bufferedDir = null;
      }
      return;
    }
  }
}

function update(now, dt) {
  if (!active || !match) return;

  const cdLeft = match.goAt - now;
  if (cdLeft > 0) {
    countdownBadge.classList.remove("hidden", "go");
    countdownBadge.textContent = Math.ceil(cdLeft / 1000);
    return;
  }
  if (now - match.goAt < GO_FLASH_MS && !match.finished) {
    countdownBadge.classList.remove("hidden");
    countdownBadge.classList.add("go");
    countdownBadge.textContent = "GO!";
  } else {
    countdownBadge.classList.add("hidden");
  }

  if (match.finished) return;

  const timeLeft = Math.max(0, (match.endAt - now) / 1000);
  clockLabel.textContent = `${timeLeft.toFixed(1)}s`;
  if (timeLeft <= 0) {
    tone(520, 0.25, "triangle", 0.09);
    const deltas = {};
    for (const p of match.players) {
      if (p.role === "WATER" && !p.frozen) deltas[p.id] = 2;
    }
    awardPoints(deltas);
    endMatch(
      match.variant === "ICE" ? "WATER SURVIVES!" : "RUNNER ESCAPES!",
      "The clock ran out before everyone could be tagged."
    );
    return;
  }

  for (const pod of match.pods) {
    if (pod.respawnAt > 0 && now >= pod.respawnAt) {
      pod.respawnAt = 0;
      const spot = match.arena.openCells[Math.floor(match.rng() * match.arena.openCells.length)];
      pod.x = spot[0];
      pod.y = spot[1];
    }
  }

  const me = getMe();
  if (me.moving) {
    if (now - me.moveStart >= me.moveDur) {
      me.moving = false;
      me.fromX = me.x;
      me.fromY = me.y;
      if (now >= me.phaseUntil && match.arena.grid[me.y][me.x] === 1) {
        const safe = match.arena.openCells.reduce((best, c) =>
          Math.hypot(c[0] - me.x, c[1] - me.y) < Math.hypot(best[0] - me.x, best[1] - me.y)
            ? c
            : best
        );
        me.x = safe[0];
        me.y = safe[1];
        me.fromX = me.x;
        me.fromY = me.y;
      }
      onTileEntered(me, now, true);
      tryMovePlayer(me, now);
    }
  } else {
    tryMovePlayer(me, now);
  }

  if (me.frozen) {
    activeBuffLabel.textContent = "FROZEN! Wait for a Water teammate to touch you";
  } else if (now < me.phaseUntil) {
    activeBuffLabel.textContent = `PHASE CLOAK ${((me.phaseUntil - now) / 1000).toFixed(1)}s`;
  } else if (now < me.boostUntil) {
    activeBuffLabel.textContent = `OVERDRIVE ${((me.boostUntil - now) / 1000).toFixed(1)}s`;
  } else if (now < me.slowUntil) {
    activeBuffLabel.textContent = "SLOWED BY PULSE";
  } else {
    activeBuffLabel.textContent = "WASD / Arrows · Wrap tunnels on middle row";
  }

  for (const p of match.players) {
    if (!p.isBot || p.frozen || now < p.stunUntil) continue;
    const dur = stepDuration(p, now);
    if (now - p.lastBotTick >= dur) {
      p.lastBotTick = now;
      const hunter = match.players.find((o) => o.role === "ICE");
      let nextCell;
      if (p.role === "ICE") {
        const targets = match.players.filter((o) => o.role === "WATER" && !o.frozen);
        nextCell = chooseBotStep(
          match.arena.grid,
          p,
          targets,
          null,
          match.arena.midRow,
          p.botAlgo,
          match.rng
        );
      } else {
        const frozenFriends = match.players.filter((o) => o.role === "WATER" && o.frozen);
        const fleeing = hunter && Math.hypot(hunter.x - p.x, hunter.y - p.y) < 6;
        if (!fleeing && frozenFriends.length) {
          nextCell = chooseBotStep(
            match.arena.grid,
            p,
            frozenFriends,
            null,
            match.arena.midRow,
            "BFS",
            match.rng
          );
        } else if (!fleeing && match.variant === "TAG" && match.cores.some((c) => !c.taken)) {
          const openCores = match.cores.filter((c) => !c.taken);
          nextCell = chooseBotStep(
            match.arena.grid,
            p,
            openCores,
            null,
            match.arena.midRow,
            "ASTAR",
            match.rng
          );
        } else {
          nextCell = chooseBotStep(
            match.arena.grid,
            p,
            [p],
            hunter,
            match.arena.midRow,
            p.botAlgo,
            match.rng
          );
        }
      }
      p.x = nextCell[0];
      p.y = nextCell[1];
      p.trail.push(Array.of(p.x, p.y));
      onTileEntered(p, now, false);
    }
  }

  for (let i = match.decoys.length - 1; i >= 0; i--) {
    const d = match.decoys[i];
    if (now >= d.expiresAt) {
      match.decoys.splice(i, 1);
      continue;
    }
    if (now - d.lastTick >= 110) {
      d.lastTick = now;
      const nbs = openNeighbors(match.arena.grid, d.x, d.y, match.arena.midRow, false);
      if (nbs.length) {
        const pick = nbs[Math.floor(Math.random() * nbs.length)];
        d.x = pick[0];
        d.y = pick[1];
      }
    }
  }

  for (const p of match.players) {
    if (p.id === myId && p.moving) {
      const t = Math.min(1, (now - p.moveStart) / p.moveDur);
      if (Math.abs(p.x - p.fromX) > 2) {
        p.renderX = p.x;
        p.renderY = p.y;
      } else {
        p.renderX = p.fromX + (p.x - p.fromX) * t;
        p.renderY = p.fromY + (p.y - p.fromY) * t;
      }
    } else {
      p.renderX += (p.x - p.renderX) * 0.35;
      p.renderY += (p.y - p.renderY) * 0.35;
    }
  }

  const icePlayer = match.players.find((p) => p.role === "ICE");
  if (icePlayer && me.role === "WATER" && !me.frozen) {
    const dist = Math.hypot(icePlayer.x - me.x, icePlayer.y - me.y);
    if (dist < 4.5 && now - lastHeartbeat > 420) {
      lastHeartbeat = now;
      tone(110, 0.08, "sine", 0.09);
    }
  }

  resolveInteractions(now, dt);
}

function onTileEntered(player, now, broadcastLocal) {
  if (broadcastLocal && isMultiplayer) {
    relay.send({ type: "pos", x: player.x, y: player.y });
  }

  for (const pod of match.pods) {
    if (pod.respawnAt === 0 && pod.x === player.x && pod.y === player.y) {
      applyPodEffect(player, pod, now);
      if (broadcastLocal && isMultiplayer) {
        relay.send({ type: "pod", podId: pod.id });
      }
    }
  }

  if (match.variant === "TAG" && player.role === "WATER") {
    for (const c of match.cores) {
      if (!c.taken && c.x === player.x && c.y === player.y) {
        c.taken = true;
        match.coresCollected++;
        subPill.innerHTML = `CORES <strong>${match.coresCollected}/${CORES_TO_WIN}</strong>`;
        spawnBurst(c.x, c.y, "#34d399");
        tone(780, 0.1, "sine", 0.08);
        if (broadcastLocal && isMultiplayer) {
          relay.send({ type: "core", coreId: c.id });
        }
        if (match.coresCollected >= CORES_TO_WIN) {
          awardPoints({ [player.id]: 2 });
          endMatch("RUNNER CAPTURED ALL CORES!", "Early extraction complete.");
        }
      }
    }
  }
}

function resolveInteractions(now, dt) {
  const ice = match.players.find((p) => p.role === "ICE");
  if (!ice) return;

  for (const w of match.players) {
    if (w.role !== "WATER" || w.frozen || now < w.immuneUntil) continue;
    if (Math.hypot(ice.renderX - w.renderX, ice.renderY - w.renderY) < 0.65) {
      if (match.variant === "TAG") {
        spawnBurst(w.x, w.y, "#fb7185");
        tone(220, 0.22, "sawtooth", 0.08);
        if (isMultiplayer) {
          relay.send({ type: "tag", targetId: w.id });
        }
        awardPoints({ [ice.id]: 2 });
        endMatch("HUNTER TAGGED RUNNER!", `${ice.name} closed the gap.`);
        return;
      } else {
        w.frozen = true;
        w.thawProgress = 0;
        spawnBurst(w.x, w.y, "#7dd3fc");
        tone(260, 0.16, "triangle", 0.08);
        renderRoster();
        if (isMultiplayer) {
          relay.send({ type: "freeze", targetId: w.id });
        }
        const anyUnfrozen = match.players.some((p) => p.role === "WATER" && !p.frozen);
        const deltas = { [ice.id]: 1 };
        if (!anyUnfrozen) deltas[ice.id] += 2;
        awardPoints(deltas);
        if (!anyUnfrozen) {
          endMatch("ICE WINS!", "Every Water runner is frozen solid.");
          return;
        }
      }
    }
  }

  if (match.variant === "ICE") {
    for (const frozenP of match.players) {
      if (frozenP.role !== "WATER" || !frozenP.frozen) continue;
      const rescuer = match.players.find(
        (r) =>
          r.role === "WATER" &&
          !r.frozen &&
          Math.hypot(r.renderX - frozenP.renderX, r.renderY - frozenP.renderY) < 1.15
      );
      if (rescuer) {
        frozenP.thawProgress += dt;
        if (frozenP.thawProgress >= THAW_HOLD_MS) {
          frozenP.frozen = false;
          frozenP.thawProgress = 0;
          frozenP.immuneUntil = now + THAW_IMMUNE_MS;
          spawnBurst(frozenP.x, frozenP.y, "#38bdf8");
          tone(580, 0.14, "sine", 0.09);
          renderRoster();
          awardPoints({ [rescuer.id]: 1 });
          if (isMultiplayer) {
            relay.send({ type: "thaw", targetId: frozenP.id });
          }
        }
      } else {
        frozenP.thawProgress = Math.max(0, frozenP.thawProgress - dt * 0.5);
      }
    }
  }
}

function draw(now) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!match) return;

  const tile = canvas.width / COLS;
  const { grid, midRow } = match.arena;

  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const px = c * tile;
      const py = r * tile;
      if (grid[r][c] === 0) {
        ctx.fillStyle = r === midRow && (c === 0 || c === COLS - 1) ? "#163554" : "#15203d";
        ctx.fillRect(px + 1, py + 1, tile - 2, tile - 2);
      } else {
        ctx.fillStyle = "#070b17";
        ctx.fillRect(px + 1, py + 3, tile - 2, tile - 2);
        ctx.fillStyle = "#22315b";
        ctx.fillRect(px + 1, py + 1, tile - 2, tile - 2);
      }
    }
  }

  const pulse = 0.5 + 0.5 * Math.sin(now * 0.008);

  for (const c of match.cores) {
    if (c.taken) continue;
    const cx = (c.x + 0.5) * tile;
    const cy = (c.y + 0.5) * tile;
    ctx.fillStyle = "#34d399";
    ctx.beginPath();
    ctx.arc(cx, cy, tile * (0.2 + pulse * 0.05), 0, Math.PI * 2);
    ctx.fill();
  }

  const podColors = { boost: "#facc15", phase: "#22d3ee", nova: "#c084fc", decoy: "#f472b6" };
  for (const pod of match.pods) {
    if (pod.respawnAt > 0) continue;
    const cx = (pod.x + 0.5) * tile;
    const cy = (pod.y + 0.5) * tile;
    ctx.strokeStyle = podColors[pod.type];
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, tile * (0.28 + pulse * 0.07), 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = podColors[pod.type];
    ctx.beginPath();
    ctx.arc(cx, cy, tile * 0.16, 0, Math.PI * 2);
    ctx.fill();
  }

  for (const d of match.decoys) {
    ctx.globalAlpha = 0.65;
    ctx.fillStyle = d.color;
    ctx.beginPath();
    ctx.arc((d.x + 0.5) * tile, (d.y + 0.5) * tile, tile * 0.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  for (const p of match.players) {
    const cx = (p.renderX + 0.5) * tile;
    const cy = (p.renderY + 0.5) * tile;

    ctx.strokeStyle = p.role === "ICE" ? "rgba(251, 113, 133, 0.35)" : "rgba(56, 189, 248, 0.3)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    p.trail.slice(-22).forEach((pt, i) => {
      if (i === 0) ctx.moveTo((pt[0] + 0.5) * tile, (pt[1] + 0.5) * tile);
      else ctx.lineTo((pt[0] + 0.5) * tile, (pt[1] + 0.5) * tile);
    });
    ctx.stroke();

    ctx.save();
    if (now < p.phaseUntil) ctx.globalAlpha = 0.45;
    ctx.fillStyle = p.frozen ? "#7dd3fc" : p.role === "ICE" ? "#fb7185" : p.color;
    ctx.beginPath();
    ctx.arc(cx, cy, tile * 0.34, 0, Math.PI * 2);
    ctx.fill();

    if (p.frozen) {
      ctx.strokeStyle = "#e0f2fe";
      ctx.lineWidth = 2.5;
      ctx.strokeRect(cx - tile * 0.38, cy - tile * 0.38, tile * 0.76, tile * 0.76);
      if (p.thawProgress > 0) {
        ctx.strokeStyle = "#34d399";
        ctx.beginPath();
        ctx.arc(
          cx,
          cy,
          tile * 0.46,
          -Math.PI / 2,
          -Math.PI / 2 + (Math.PI * 2 * p.thawProgress) / THAW_HOLD_MS
        );
        ctx.stroke();
      }
    } else if (now < p.immuneUntil) {
      ctx.strokeStyle = "#34d399";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, tile * 0.44, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  for (let i = match.particles.length - 1; i >= 0; i--) {
    const pt = match.particles[i];
    pt.x += pt.vx;
    pt.y += pt.vy;
    pt.life -= 0.03;
    if (pt.life <= 0) {
      match.particles.splice(i, 1);
      continue;
    }
    ctx.globalAlpha = pt.life;
    ctx.fillStyle = pt.color;
    ctx.fillRect(pt.x, pt.y, 4, 4);
    ctx.globalAlpha = 1;
  }
}

let prevNow = performance.now();
function loop(now) {
  const dt = now - prevNow;
  prevNow = now;
  update(now, dt);
  draw(now);
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

function launchSoloRound() {
  isMultiplayer = false;
  myId = "p0";
  const myNick = nicknameInput.value.trim().toUpperCase() || "YOU";
  const seed = (Math.random() * 1e9) | 0;
  if (soloVariant === "TAG") {
    const youAreIce = (soloStartRole === "HUNTER") !== (roundNum % 2 === 1);
    const roster = [
      { id: "p0", name: myNick, isBot: false },
      { id: "b1", name: BOT_STYLES[roundNum % 3], isBot: true },
    ];
    buildMatch(seed, "TAG", roster, youAreIce ? 0 : 1);
  } else {
    const iceIdx = roundNum % 4;
    const roster = [
      { id: "p0", name: myNick, isBot: false },
      { id: "b1", name: "SPARK", isBot: true },
      { id: "b2", name: "PULSE", isBot: true },
      { id: "b3", name: "VECTOR", isBot: true },
    ];
    buildMatch(seed, "ICE", roster, iceIdx);
  }
}

function renderLobby() {
  lobbyList.innerHTML = lobbyMembers
    .map((m) => `<span class="chip">${m.name}${m.id === myId ? " (YOU)" : ""} · ${m.score || 0}</span>`)
    .join("");
  hostStartBtn.classList.toggle("hidden", !(isHost && lobbyMembers.length >= 2));
}

const relay = new RelayClient({
  onError: (message) => {
    roomNote.textContent = message;
  },
  onMessage: (msg) => {
    const now = performance.now();

    if (msg.type === "welcome") {
      myId = msg.playerId;
      roomCode = msg.room;
      mpVariant = msg.variant || mpVariant;
      lobbyMembers = msg.players;
      activeRoomCode.textContent = roomCode;
      activeRoomCode.classList.remove("hidden");
      const shareUrl = `${location.origin}${location.pathname}?room=${roomCode}`;
      roomNote.textContent = `Share code ${roomCode} or ${shareUrl}`;
      renderLobby();
    } else if (msg.type === "roster") {
      lobbyMembers = msg.players;
      mpVariant = msg.variant || mpVariant;
      renderLobby();
      renderScoreboard();
    } else if (msg.type === "start") {
      isMultiplayer = true;
      mpVariant = msg.variant;
      multiModal.classList.add("hidden");
      buildMatch(msg.seed, msg.variant, msg.players, msg.iceIndex);
    } else if (msg.type === "pos" && match) {
      const p = match.players.find((pl) => pl.id === msg.from);
      if (p) {
        p.x = msg.x;
        p.y = msg.y;
        p.trail.push(Array.of(msg.x, msg.y));
      }
    } else if (msg.type === "pod" && match) {
      const p = match.players.find((pl) => pl.id === msg.from);
      const pod = match.pods.find((pd) => pd.id === msg.podId);
      if (p && pod) applyPodEffect(p, pod, now);
    } else if (msg.type === "core" && match) {
      const c = match.cores.find((cr) => cr.id === msg.coreId);
      if (c && !c.taken) {
        c.taken = true;
        match.coresCollected++;
        subPill.innerHTML = `CORES <strong>${match.coresCollected}/${CORES_TO_WIN}</strong>`;
        if (match.coresCollected >= CORES_TO_WIN) {
          endMatch("RUNNER CAPTURED ALL CORES!", "Early extraction complete.");
        }
      }
    } else if (msg.type === "tag" && match) {
      endMatch("HUNTER TAGGED RUNNER!", "The chase ended in a capture.");
    } else if (msg.type === "freeze" && match) {
      const t = match.players.find((pl) => pl.id === msg.targetId);
      if (t) {
        t.frozen = true;
        renderRoster();
        if (!match.players.some((p) => p.role === "WATER" && !p.frozen)) {
          endMatch("ICE WINS!", "Every Water runner is frozen solid.");
        }
      }
    } else if (msg.type === "thaw" && match) {
      const t = match.players.find((pl) => pl.id === msg.targetId);
      if (t) {
        t.frozen = false;
        t.thawProgress = 0;
        t.immuneUntil = now + THAW_IMMUNE_MS;
        renderRoster();
      }
    } else if (msg.type === "error") {
      roomNote.textContent = msg.message;
    }
  },
});

function connectRelay(action) {
  const url = relayUrlInput.value.trim();
  const code = roomCodeInput.value.trim().toUpperCase();
  const name = nicknameInput.value.trim().toUpperCase();
  roomNote.textContent = "Connecting...";
  isHost = action === "create";
  relay.connect(url, action, { variant: mpVariant, roomCode: code, name });
}

function startMultiplayerRound() {
  const seed = (Math.random() * 1e9) | 0;
  const iceIndex = roundNum % lobbyMembers.length;
  relay.send({
    type: "start",
    seed,
    variant: mpVariant,
    players: lobbyMembers,
    iceIndex,
  });
}

document.getElementById("soloTagCard").onclick = () => {
  soloVariant = "TAG";
  document.getElementById("soloTagCard").classList.add("selected");
  document.getElementById("soloIceCard").classList.remove("selected");
  document.getElementById("soloRoleRow").style.display = "flex";
};

document.getElementById("soloIceCard").onclick = () => {
  soloVariant = "ICE";
  document.getElementById("soloIceCard").classList.add("selected");
  document.getElementById("soloTagCard").classList.remove("selected");
  document.getElementById("soloRoleRow").style.display = "none";
};

document.getElementById("pickRunnerBtn").onclick = () => {
  soloStartRole = "RUNNER";
  document.getElementById("pickRunnerBtn").classList.add("active-tab");
  document.getElementById("pickHunterBtn").classList.remove("active-tab");
};

document.getElementById("pickHunterBtn").onclick = () => {
  soloStartRole = "HUNTER";
  document.getElementById("pickHunterBtn").classList.add("active-tab");
  document.getElementById("pickRunnerBtn").classList.remove("active-tab");
};

document.getElementById("mpTagCard").onclick = () => {
  mpVariant = "TAG";
  document.getElementById("mpTagCard").classList.add("selected");
  document.getElementById("mpIceCard").classList.remove("selected");
};

document.getElementById("mpIceCard").onclick = () => {
  mpVariant = "ICE";
  document.getElementById("mpIceCard").classList.add("selected");
  document.getElementById("mpTagCard").classList.remove("selected");
};

document.getElementById("startSoloBtn").onclick = () => {
  roundNum = 0;
  homeModal.classList.add("hidden");
  launchSoloRound();
};

document.getElementById("openMultiBtn").onclick = () => {
  homeModal.classList.add("hidden");
  multiModal.classList.remove("hidden");
};

document.getElementById("closeMultiBtn").onclick = () => {
  multiModal.classList.add("hidden");
  homeModal.classList.remove("hidden");
};

document.getElementById("createRoomBtn").onclick = () => connectRelay("create");
document.getElementById("joinRoomBtn").onclick = () => connectRelay("join");

hostStartBtn.onclick = () => {
  roundNum = 0;
  startMultiplayerRound();
};

document.getElementById("nextRoundBtn").onclick = () => {
  roundNum++;
  if (isMultiplayer) startMultiplayerRound();
  else launchSoloRound();
};

document.getElementById("restartBtn").onclick = () => {
  if (isMultiplayer) {
    if (isHost) startMultiplayerRound();
  } else {
    launchSoloRound();
  }
};

document.getElementById("menuBtn").onclick = () => {
  active = false;
  countdownBadge.classList.add("hidden");
  resultModal.classList.add("hidden");
  homeModal.classList.remove("hidden");
};

document.getElementById("resultMenuBtn").onclick = () => {
  active = false;
  resultModal.classList.add("hidden");
  homeModal.classList.remove("hidden");
};

document.getElementById("muteBtn").onclick = (e) => {
  muted = !muted;
  e.target.textContent = muted ? "SFX OFF" : "SFX ON";
};
