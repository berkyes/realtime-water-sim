// Headless gameplay scenario: pour for a while, then carve to the drain and watch it empty.
// usage: node tools/scenario.mjs [spacing] [fillSeconds]
import { Fluid2D, StreamEmitter } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';

const [sp = 0.11, fillSeconds = 40, visc = 0, coh = 0.6] = process.argv.slice(2).map(Number);
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const board = new Board();
board.carveDefault();
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02);
field.build((x, y) => board.sdf(x, y));
const sim = new Fluid2D({ spacing: sp, maxParticles: 3000, bounds: B, killY: -1, viscosity: visc, cohesion: coh });
sim.field = field;
sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
const tankW = MAP.tank.x1 - MAP.tank.x0, capY = 6.17;
const rate = (tankW * (capY + 0.02 - MAP.startLevel)) / (sp * sp * 0.866) / fillSeconds;
const P = MAP.pipe;
const em = new StreamEmitter({ x: P.x, y: P.y, dirX: P.dirX, dirY: P.dirY, speed: Math.max(1.0, rate * sp * 0.95), width: P.width, rate });
sim.emitters = [em];
const cols = new Float32Array(48);
const level = () => {
  sim.surfaceColumns(MAP.tank.x0, MAP.tank.x1, cols, MAP.tank.floor, MAP.tank.floor - 0.1);
  const s = Array.from(cols).sort((a, b) => a - b);
  let l = 0; for (let i = 10; i < 38; i++) l += s[i]; return l / 28;
};
console.log(`rate ${rate.toFixed(1)}/s speed ${em.speed.toFixed(2)}`);
let drained = 0, t = 0, tStep = 0, ms = 0;
const carve = () => {
  // open a path from the channel bottom (r4) to the drain cell (r7)
  const d = board.drainCell;
  for (const [r, c] of [...[5, 6, 7].map((r) => [r, board.topCell.c]), ...Array.from({ length: Math.abs(board.topCell.c - d.c) + 1 }, (_, i) => [7, Math.min(board.topCell.c, d.c) + i])]) { const k = board.cell(r, c); if (k) k.open = true; }
  field.build((x, y) => board.sdf(x, y));
};
for (let s = 0; s < 60 * 40; s++) {
  t = s / 60;
  if (s === 60 * 20) { carve(); console.log('--- carved path at t=20s'); }
  if (drained > 25) em.enabled = false;
  const a = performance.now(); sim.step(1 / 60); ms += performance.now() - a; tStep++;
  drained += sim.removedBelow;
  if (s % 120 === 0) console.log(`t=${t.toFixed(0).padStart(2)}s n=${sim.count} level=${level().toFixed(2)} drained=${drained} emit=${em.enabled}`);
}
console.log(`avg step ${(ms / tStep).toFixed(3)} ms, max particles seen ok`);
