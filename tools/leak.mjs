import { Fluid2D, StreamEmitter } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const board = new Board(); board.carveDefault();
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
const sim = new Fluid2D({ spacing: 0.11, maxParticles: 3000, bounds: B, killY: -1 }); sim.field = field;
sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
const P = MAP.pipe;
sim.emitters = [new StreamEmitter({ x: P.x, y: P.y, dirX: P.dirX, dirY: P.dirY, speed: 1.41, width: P.width, rate: 13.5 })];
const seen = new Set();
for (let s = 0; s < 60 * 20; s++) {
  sim.step(1 / 60);
  for (let i = 0; i < sim.count; i++) {
    const x = sim.px[i], y = sim.py[i];
    if (y < 3.9 && field.sample(x, y) < -0.02) { const key = (x * 10 | 0) + ',' + (y * 10 | 0); if (!seen.has(key)) { seen.add(key); console.log(`t=${(s/60).toFixed(2)} inside solid x=${x.toFixed(3)} y=${y.toFixed(3)} d=${field.sample(x, y).toFixed(3)} v=${sim.vx[i].toFixed(2)},${sim.vy[i].toFixed(2)}`); } }
  }
  if (sim.removedBelow) console.log('removed', s / 60);
}
