// Mirrors main.js pour controller: does the level hit the cap at ~fillSeconds on every quality?
import { Fluid2D, StreamEmitter } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const sp = +(process.argv[2] || 0.11), fillSeconds = 40, capY = 6.17;
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const board = new Board(); board.carveDefault();
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
const sim = new Fluid2D({ spacing: sp, maxParticles: 3000, bounds: B, killY: -1 }); sim.field = field;
sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
const tankW = MAP.tank.x1 - MAP.tank.x0, base = (tankW * (capY + 0.02 - MAP.startLevel)) / (sp * sp * 0.866) / fillSeconds;
const P = MAP.pipe, em = new StreamEmitter({ x: P.x, y: P.y, dirX: P.dirX, dirY: P.dirY, speed: Math.max(1.0, base * sp * 0.95), width: P.width, rate: base });
sim.emitters = [em];
for (let i = 0; i < 40; i++) sim.step(1 / 60);
const COLS = 48, cols = new Float32Array(COLS), sm = new Float32Array(COLS).fill(MAP.startLevel);
let level = MAP.startLevel, hitAt = null; const dt = 1 / 60;
for (let s = 0; s < 60 * 55; s++) {
  const t = s * dt;
  const target = MAP.startLevel + (capY + 0.05 - MAP.startLevel) * Math.min(1, t / fillSeconds);
  em.rate = base * Math.min(2.5, Math.max(0.35, 1 + (target - level) * 6));
  sim.step(dt);
  sim.surfaceColumns(MAP.tank.x0, MAP.tank.x1, cols, MAP.tank.floor, MAP.tank.floor - 0.1);
  for (let i = 0; i < COLS; i++) { const v = (cols[Math.max(0, i - 1)] + 2 * cols[i] + cols[Math.min(COLS - 1, i + 1)]) / 4; sm[i] += (v - sm[i]) * Math.min(1, dt * 20); }
  const so = Array.from(sm).sort((a, b) => a - b); let lv = 0; for (let i = 9; i < 38; i++) lv += so[i]; lv /= 29;
  level += (lv - level) * Math.min(1, dt * 4);
  if (s % 600 === 0) console.log(`sp ${sp} t=${t.toFixed(0)}s level ${level.toFixed(2)} target ${target.toFixed(2)} rate x${(em.rate / base).toFixed(2)} n=${sim.count}`);
  if (hitAt === null && level > capY - 0.03) hitAt = t;
}
console.log(`sp ${sp}: level reached cap at ${hitAt?.toFixed(1)}s (design ${fillSeconds}s)`);
