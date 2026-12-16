export const COLS = 25;
export const ROWS = 15;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateArena(seed) {
  const rng = mulberry32(seed);
  const grid = Array.from({ length: ROWS }, () => Array(COLS).fill(1));
  const stack = [Array.of(1, 1)];
  grid[1][1] = 0;

  const dirs = Array.of(
    Array.of(0, -2),
    Array.of(2, 0),
    Array.of(0, 2),
    Array.of(-2, 0)
  );

  let carveGuard = 0;
  while (stack.length && carveGuard++ < 5000) {
    const cur = stack[stack.length - 1];
    const x = cur[0];
    const y = cur[1];
    const nexts = [];
    for (const d of dirs) {
      const nx = x + d[0];
      const ny = y + d[1];
      if (nx >= 1 && nx < COLS - 1 && ny >= 1 && ny < ROWS - 1 && grid[ny][nx] === 1) {
        nexts.push(Array.of(nx, ny, x + d[0] / 2, y + d[1] / 2));
      }
    }
    if (nexts.length) {
      const pick = nexts[Math.floor(rng() * nexts.length)];
      grid[pick[3]][pick[2]] = 0;
      grid[pick[1]][pick[0]] = 0;
      stack.push(Array.of(pick[0], pick[1]));
    } else {
      stack.pop();
    }
  }

  for (let r = 1; r < ROWS - 1; r++) {
    for (let c = 1; c < COLS - 1; c++) {
      if (grid[r][c] !== 1) continue;
      const hBridge = r % 2 === 1 && c % 2 === 0 && grid[r][c - 1] === 0 && grid[r][c + 1] === 0;
      const vBridge = r % 2 === 0 && c % 2 === 1 && grid[r - 1][c] === 0 && grid[r + 1][c] === 0;
      if ((hBridge || vBridge) && rng() < 0.24) grid[r][c] = 0;
    }
  }

  const midRow = Math.floor(ROWS / 2) | 1;
  grid[midRow][0] = 0;
  grid[midRow][1] = 0;
  grid[midRow][COLS - 1] = 0;
  grid[midRow][COLS - 2] = 0;

  const openCells = [];
  for (let r = 1; r < ROWS - 1; r++) {
    for (let c = 1; c < COLS - 1; c++) {
      if (grid[r][c] === 0) openCells.push(Array.of(c, r));
    }
  }

  const spawns = Array.of(
    Array.of(1, 1),
    Array.of(COLS - 2, ROWS - 2),
    Array.of(COLS - 2, 1),
    Array.of(1, ROWS - 2),
    Array.of(Math.floor(COLS / 2) | 1, 1),
    Array.of(Math.floor(COLS / 2) | 1, ROWS - 2)
  );

  return { grid, openCells, spawns, midRow };
}

export function wrapCoord(x, y, midRow) {
  if (y === midRow) {
    if (x < 0) return Array.of(COLS - 1, y);
    if (x >= COLS) return Array.of(0, y);
  }
  return Array.of(x, y);
}

export function openNeighbors(grid, x, y, midRow, phaseActive) {
  const out = [];
  const stepDirs = Array.of(
    Array.of(0, -1),
    Array.of(1, 0),
    Array.of(0, 1),
    Array.of(-1, 0)
  );
  for (const d of stepDirs) {
    const wrapped = wrapCoord(x + d[0], y + d[1], midRow);
    const nx = wrapped[0];
    const ny = wrapped[1];
    if (ny < 0 || ny >= ROWS || nx < 0 || nx >= COLS) continue;
    if (phaseActive) {
      if (ny > 0 && ny < ROWS - 1 && nx > 0 && nx < COLS - 1) out.push(Array.of(nx, ny));
    } else if (grid[ny][nx] === 0) {
      out.push(Array.of(nx, ny));
    }
  }
  return out;
}

export function chooseBotStep(grid, bot, targets, avoid, midRow, algo, rng) {
  const startKey = `${bot.x},${bot.y}`;
  const targetSet = new Set(targets.map((t) => `${t.x},${t.y}`));
  if (!targetSet.size) return Array.of(bot.x, bot.y);

  if (avoid) {
    const nbs = openNeighbors(grid, bot.x, bot.y, midRow, bot.phaseUntil > performance.now());
    if (!nbs.length) return Array.of(bot.x, bot.y);
    nbs.sort((a, b) => {
      const da = Math.hypot(a[0] - avoid.x, a[1] - avoid.y);
      const db = Math.hypot(b[0] - avoid.x, b[1] - avoid.y);
      return db - da + (rng() - 0.5) * 1.4;
    });
    return nbs[0];
  }

  const q = [Array.of(bot.x, bot.y)];
  const firstStep = new Map([[startKey, null]]);
  const goal = targets[0];

  let searchGuard = 0;
  while (q.length && searchGuard++ < 1500) {
    if (algo === "ASTAR") {
      q.sort(
        (a, b) =>
          Math.abs(a[0] - goal.x) +
          Math.abs(a[1] - goal.y) -
          (Math.abs(b[0] - goal.x) + Math.abs(b[1] - goal.y))
      );
    }
    const cur = algo === "DFS" ? q.pop() : q.shift();
    const cx = cur[0];
    const cy = cur[1];
    const ck = `${cx},${cy}`;
    if (targetSet.has(ck)) {
      return firstStep.get(ck) || Array.of(cx, cy);
    }
    const nbs = openNeighbors(grid, cx, cy, midRow, false);
    if (algo === "DFS") {
      for (let i = nbs.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = nbs[i];
        nbs[i] = nbs[j];
        nbs[j] = tmp;
      }
    }
    for (const nb of nbs) {
      const nk = `${nb[0]},${nb[1]}`;
      if (!firstStep.has(nk)) {
        firstStep.set(nk, firstStep.get(ck) || Array.of(nb[0], nb[1]));
        q.push(Array.of(nb[0], nb[1]));
      }
    }
  }

  const fallback = openNeighbors(grid, bot.x, bot.y, midRow, false);
  return fallback.length ? fallback[Math.floor(rng() * fallback.length)] : Array.of(bot.x, bot.y);
}
