// Generates a GitHub contribution-graph snake SVG where the snake
// starts 4 segments long and grows by 1 segment every time it eats
// a contribution dot (a day with contributions), up to MAX_LENGTH.
//
// Usage:
//   node scripts/generate-snake.mjs --user <login> [--out-dir dist]
//   node scripts/generate-snake.mjs --fixture <file.json> [--out-dir dist]
//
// Fixture format: GraphQL contributionCalendar JSON, or a plain
// 2D array of levels: levels[col][row] with values 0..4.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CELL = 12;
export const PITCH = 16;
export const STEP_MS = 90;
export const INITIAL_LENGTH = 4;
export const MAX_LENGTH = 72;
export const ENTER_STEPS = 3; // steps the head takes above the grid before entering

const LEVEL_BY_NAME = {
  NONE: 0,
  FIRST_QUARTER: 1,
  SECOND_QUARTER: 2,
  THIRD_QUARTER: 3,
  FOURTH_QUARTER: 4,
};

const PALETTES = {
  light: {
    empty: "#ebedf0",
    stroke: "rgba(27,31,35,0.08)",
    levels: ["#9be9a8", "#40c463", "#30a14e", "#216e39"],
  },
  dark: {
    empty: "#161b22",
    stroke: "rgba(255,255,255,0.09)",
    levels: ["#0e4429", "#006d32", "#26a641", "#39d353"],
  },
};

// Snake body gradient: pink -> purple -> blue (matches the profile theme).
const SNAKE_STOPS = ["#ff00cc", "#7a00ff", "#00d4ff"];
const HEAD_COLOR = "#ff00cc";

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex([r, g, b]) {
  const p = (v) => Math.round(v).toString(16).padStart(2, "0");
  return `#${p(r)}${p(g)}${p(b)}`;
}

export function snakeColor(t) {
  // t in [0, 1] along the body.
  const seg = Math.min(1, Math.max(0, t)) * (SNAKE_STOPS.length - 1);
  const i = Math.min(SNAKE_STOPS.length - 2, Math.floor(seg));
  const f = seg - i;
  const a = hexToRgb(SNAKE_STOPS[i]);
  const b = hexToRgb(SNAKE_STOPS[i + 1]);
  return rgbToHex(a.map((v, k) => v + (b[k] - v) * f));
}

function levelOf(day) {
  if (typeof day === "number") return Math.min(4, Math.max(0, day));
  if (day.contributionLevel in LEVEL_BY_NAME) return LEVEL_BY_NAME[day.contributionLevel];
  const c = day.contributionCount ?? 0;
  if (c === 0) return 0;
  if (c < 4) return 1;
  if (c < 7) return 2;
  if (c < 10) return 3;
  return 4;
}

export function normalizeGrid(input) {
  // Accept the GraphQL calendar shape or a plain levels[col][row] array.
  let weeks;
  if (Array.isArray(input)) {
    weeks = input.map((col) => col.map((level) => ({ level, count: level > 0 ? 1 : 0 })));
  } else {
    const days = input.contributionCalendar?.weeks ?? input.weeks;
    weeks = days.map((week) =>
      week.contributionDays.map((d) => ({ level: levelOf(d), count: d.contributionCount ?? 0 }))
    );
  }
  const cols = weeks.length;
  const rows = 7;
  const cells = [];
  for (let x = 0; x < cols; x++) {
    for (let y = 0; y < rows; y++) {
      const day = weeks[x]?.[y];
      cells.push({ x, y, level: day?.level ?? 0, count: day?.count ?? 0 });
    }
  }
  return { cols, rows, cells };
}

// Serpentine (boustrophedon) traversal: down column 0, up column 1, ...
// Every grid cell is visited exactly once, in adjacent steps.
export function buildPath({ cols, rows, cells }) {
  const levelAt = new Map(cells.map((c) => [`${c.x},${c.y}`, c]));
  const path = [];
  for (let x = 0; x < cols; x++) {
    const ys = Array.from({ length: rows }, (_, i) => i);
    if (x % 2 === 1) ys.reverse();
    for (const y of ys) {
      const c = levelAt.get(`${x},${y}`);
      path.push({ x, y, level: c.level, count: c.count, pellet: c.level > 0 });
    }
  }
  // Enter from above the first cell.
  const enter = [];
  for (let i = ENTER_STEPS; i >= 1; i--) {
    enter.push({ x: path[0].x, y: path[0].y - i, level: 0, count: 0, pellet: false });
  }
  return { entered: [...enter, ...path], gridStart: ENTER_STEPS };
}

// Length after each step: +1 per pellet eaten, capped at MAX_LENGTH.
export function computeLengths(positions) {
  let pellets = 0;
  return positions.map((p) => {
    if (p.pellet) pellets++;
    return Math.min(MAX_LENGTH, INITIAL_LENGTH + pellets);
  });
}

function fmtPct(n) {
  return String(Number(n.toFixed(4)));
}

// Keyframe indices (into `positions`) where a segment following the path
// changes direction. Between these, linear interpolation is exact.
function turnIndices(positions) {
  const turns = new Set([0, positions.length - 1]);
  for (let j = 1; j < positions.length - 1; j++) {
    const dx1 = positions[j].x - positions[j - 1].x;
    const dy1 = positions[j].y - positions[j - 1].y;
    const dx2 = positions[j + 1].x - positions[j].x;
    const dy2 = positions[j + 1].y - positions[j].y;
    if (dx1 !== dx2 || dy1 !== dy2) turns.add(j);
  }
  return [...turns].sort((a, b) => a - b);
}

export function renderSnakeSvg(grid, paletteName) {
  const palette = PALETTES[paletteName];
  const rows = grid.rows;
  const cols = grid.cols;

  const { entered, gridStart } = buildPath(grid);
  const pellets = entered.filter((p) => p.pellet).length;
  const finalLength = Math.min(MAX_LENGTH, INITIAL_LENGTH + pellets);

  // Exit steps: keep moving past the last cell until the whole body
  // has left the grid, so the loop restarts cleanly.
  const last = entered[entered.length - 1];
  const exit = [];
  for (let i = 1; i <= finalLength + 2; i++) {
    exit.push({ x: last.x, y: last.y + i, level: 0, count: 0, pellet: false });
  }
  const positions = [...entered, ...exit];
  const lengths = computeLengths(positions);
  const steps = positions.length;
  const duration = steps * STEP_MS;
  const pct = (i) => (i / steps) * 100;

  const width = cols * PITCH - (PITCH - CELL);
  const height = rows * PITCH - (PITCH - CELL);

  const css = [];
  css.push(
    `.e{fill:${palette.empty};stroke:${palette.stroke};stroke-width:1px}`,
    `.p{animation-duration:${duration}ms;animation-timing-function:linear;animation-iteration-count:infinite}`,
    `.s{animation-duration:${duration}ms;animation-timing-function:linear;animation-iteration-count:infinite}`
  );

  // Empty cells.
  const cellRects = grid.cells
    .map((c) => `<rect class="e" x="${c.x * PITCH}" y="${c.y * PITCH}" width="${CELL}" height="${CELL}" rx="2"/>`)
    .join("");

  // Pellet cells: visible until the head reaches them, then eaten.
  const pelletCss = [];
  const pelletRects = [];
  entered.forEach((p, i) => {
    if (!p.pellet) return;
    const name = `p${i}`;
    const eat = pct(i);
    const before = pct(Math.max(0, i - 0.5)) ;
    pelletCss.push(
      `@keyframes ${name}{0%,${fmtPct(before)}{opacity:1}${fmtPct(eat)}%,100%{opacity:0}}`,
      `.${name}{animation-name:${name}}`
    );
    pelletRects.push(
      `<rect class="p ${name}" x="${p.x * PITCH}" y="${p.y * PITCH}" width="${CELL}" height="${CELL}" rx="2" fill="${palette.levels[p.level - 1]}"/>`
    );
  });

  // Snake segments. Segment k trails the head by k steps and only
  // exists once the snake has grown longer than k (i.e. after it has
  // eaten enough dots) -- it appears at the tail, which is growth.
  const turns = turnIndices(positions);
  const segCss = [];
  const segRects = [];
  for (let k = 0; k < finalLength; k++) {
    const name = `s${k}`;
    const activation = lengths.findIndex((len) => len > k);
    const lastStep = steps - 1;
    const posAt = (i) => positions[Math.max(0, i - k)];
    const translate = (pos) => `translate(${pos.x * PITCH}px,${pos.y * PITCH}px)`;

    // Keyframe steps: start, every direction change of the trailing
    // position, the activation step (growth), and the final step.
    // Between keyframes, linear interpolation follows the path exactly.
    const indices = new Set([0, lastStep]);
    for (const j of turns) {
      if (j + k < steps) indices.add(j + k);
    }
    if (activation > 0) indices.add(activation);
    const sorted = [...indices].sort((a, b) => a - b);

    const frames = sorted.map((i) => {
      const opacity = activation > 0 ? `;opacity:${i >= activation ? 1 : 0}` : "";
      return `${fmtPct(pct(i))}%{transform:${translate(posAt(i))}${opacity}}`;
    });

    if (activation > 0) {
      // Hidden half a step before activation (at the interpolated
      // position), fully visible at activation: the new segment
      // appears at the tail exactly when the dot is eaten.
      const prev = posAt(activation - 1);
      const at = posAt(activation);
      const mid = {
        x: (prev.x + at.x) / 2,
        y: (prev.y + at.y) / 2,
      };
      const preFrame = `${fmtPct(pct(activation - 0.5))}%{transform:${translate(mid)};opacity:0}`;
      const insertAt = frames.findIndex((f) => parseFloat(f) >= pct(activation - 0.5));
      frames.splice(insertAt === -1 ? frames.length : insertAt, 0, preFrame);
    }

    // Hold the final (off-grid) position until 100% so the loop
    // does not glide the snake back across the grid.
    const holdOpacity = activation > 0 ? ";opacity:1" : "";
    segCss.push(
      `@keyframes ${name}{${frames.join("")}100%{transform:${translate(posAt(lastStep))}${holdOpacity}}}`,
      `.${name}{animation-name:${name}${activation > 0 ? ";opacity:0" : ""}}`
    );

    const isHead = k === 0;
    const color = isHead ? HEAD_COLOR : snakeColor(finalLength <= 1 ? 1 : k / (finalLength - 1));
    if (isHead) {
      segRects.push(
        `<g class="s ${name}"><rect width="${CELL}" height="${CELL}" rx="3" fill="${color}"/>` +
          `<circle cx="4" cy="4.5" r="1.7" fill="#fff"/><circle cx="8" cy="4.5" r="1.7" fill="#fff"/>` +
          `<circle cx="4" cy="5" r="0.9" fill="#1b1f23"/><circle cx="8" cy="5" r="0.9" fill="#1b1f23"/></g>`
      );
    } else {
      segRects.push(
        `<rect class="s ${name}" width="${CELL}" height="${CELL}" rx="3" fill="${color}"/>`
      );
    }
  }

  const svg =
    `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">` +
    `<desc>Generated with scripts/generate-snake.mjs - the snake grows by one segment per contribution dot eaten</desc>` +
    `<style>${[...css, ...pelletCss, ...segCss].join("")}</style>` +
    cellRects +
    pelletRects.join("") +
    segRects.join("") +
    `</svg>`;

  return {
    svg,
    stats: {
      pellets,
      finalLength,
      initialLength: INITIAL_LENGTH,
      steps,
      durationMs: duration,
      totalContributions: grid.cells.reduce((sum, c) => sum + c.count, 0),
    },
  };
}

async function fetchCalendar(user, token) {
  const query = `query($login: String!) {
    user(login: $login) {
      contributionsCollection {
        contributionCalendar {
          totalContributions
          weeks { contributionDays { contributionCount contributionLevel } }
        }
      }
    }
  }`;
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "generate-snake.mjs",
    },
    body: JSON.stringify({ query, variables: { login: user } }),
  });
  if (!res.ok) throw new Error(`GitHub GraphQL request failed: ${res.status} ${await res.text()}`);
  const json = await res.json();
  const calendar = json.data?.user?.contributionsCollection?.contributionCalendar;
  if (!calendar) throw new Error(`No contribution calendar for user "${user}": ${JSON.stringify(json).slice(0, 300)}`);
  return calendar;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      args[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = args["out-dir"] || "dist";

  let calendar;
  if (args.fixture) {
    calendar = JSON.parse(await readFile(args.fixture, "utf8"));
  } else {
    const user = args.user || process.env.GITHUB_USER || process.env.GITHUB_REPOSITORY_OWNER;
    const token = process.env.GITHUB_TOKEN;
    if (!user) throw new Error("Pass --user <login> or set GITHUB_USER");
    if (!token) throw new Error("Set GITHUB_TOKEN to fetch the contribution graph");
    calendar = await fetchCalendar(user, token);
  }

  const grid = normalizeGrid(calendar);
  await mkdir(outDir, { recursive: true });

  let stats;
  for (const [name, file] of [
    ["light", "github-contribution-grid-snake.svg"],
    ["dark", "github-contribution-grid-snake-dark.svg"],
  ]) {
    const result = renderSnakeSvg(grid, name);
    stats = result.stats;
    await writeFile(path.join(outDir, file), result.svg);
  }

  // shields.io endpoint badge data (used in the README).
  const badge = {
    schemaVersion: 1,
    label: "dots eaten by snake",
    message: `${stats.pellets} dots · ${stats.finalLength} segments`,
    color: "FF00CC",
  };
  await writeFile(path.join(outDir, "snake-stats.json"), JSON.stringify(badge));

  console.log(
    `snake: ${stats.pellets} pellets, length ${stats.initialLength} -> ${stats.finalLength}, ` +
      `${stats.steps} steps, ${stats.durationMs}ms loop, ${stats.totalContributions} total contributions`
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
