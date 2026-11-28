import { Fluid2D } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const sp = +(process.argv[2] || 0.13);
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const board = new Board(); board.carveDefault();
const d = board.drainCell, t = board.topCell.c;
for (const [r, c] of [...[5, 6, 7].map((r) => [r, t]), ...Array.from({ length: Math.abs(t - d.c) + 1 }, (_, i) => [7, Math.min(t, d.c) + i])]) board.cell(r, c).open = true;
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
const sim = new Fluid2D({ spacing: sp, maxParticles: 3000, bounds: B, killY: -1 }); sim.field = field;
sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
let dr = 0; for (let s = 0; s < 600; s++) { sim.step(1 / 60); dr += sim.removedBelow; }
console.log('drained', dr, 'left', sim.count);
// ascii of particles in the lower board
let out = '';
for (let y = 2.4; y > -0.3; y -= 0.06) { let row = y.toFixed(2).padStart(6) + ' ';
  for (let x = -1.2; x < 0.8; x += 0.04) { let c = ' '; const s = field.sample(x, y); if (s < 0) c = '#'; for (let i = 0; i < sim.count; i++) if (Math.abs(sim.px[i] - x) < 0.02 && Math.abs(sim.py[i] - y) < 0.03) c = 'o'; row += c; } out += row + '\n'; }
console.log(out);
