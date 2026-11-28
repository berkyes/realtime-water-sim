// Density the renderer sees inside the settled body: splat kernel (1-r²/R²)² with R = 1.5*spacing
import { Fluid2D } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const sp = 0.11, R = 1.5 * sp;
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const board = new Board(); board.carveDefault();
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
const sim = new Fluid2D({ spacing: sp, maxParticles: 3000, bounds: B, killY: -1 }); sim.field = field;
sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
for (let s = 0; s < 300; s++) sim.step(1 / 60);
const D = (x, y) => { let d = 0; for (let i = 0; i < sim.count; i++) { const q = ((sim.px[i] - x) ** 2 + (sim.py[i] - y) ** 2) / (R * R); if (q < 1) d += (1 - q) ** 2; } return d; };
for (const band of [[4.1, 4.4], [4.4, 4.7], [4.7, 4.85]]) {
  const v = []; for (let x = -1.8; x < 2.2; x += 0.013) for (let y = band[0]; y < band[1]; y += 0.017) v.push(D(x, y));
  v.sort((a, b) => a - b);
  console.log(`y ${band[0]}-${band[1]}: min ${v[0].toFixed(2)}  p5 ${v[(v.length * 0.05) | 0].toFixed(2)}  median ${v[v.length >> 1].toFixed(2)}  max ${v[v.length - 1].toFixed(2)}`);
}
