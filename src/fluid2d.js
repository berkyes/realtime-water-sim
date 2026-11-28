// Fluid2D — lightweight 2D particle liquid for playable ads.
// Clavet et al. 2005 "Particle-based viscoelastic fluid simulation" (double density relaxation),
// one relaxation pass per step, fixed-size typed-array pool, counting-sort spatial hash.
// Engine agnostic: no three.js dependency. Units are world units (1 ≈ 1 m), y up.

export class Fluid2D {
  constructor(opts = {}) {
    const o = (this.o = Object.assign(
      {
        spacing: 0.11, // rest distance between particles
        maxParticles: 1500,
        gravity: -9.8,
        bounds: { x0: -3, y0: -1, x1: 3, y1: 9 }, // hash grid extent; particles outside are killed
        substeps: 2,
        stiffness: 100, // pressure k (at spacing 0.11, 2 substeps; scaled with spacing below)
        nearStiffness: 200, // near-pressure k (anti-clustering / surface tension)
        cohesion: 0.6, // 0..1, scales negative pressure (0 = no attraction)
        viscosity: 0, // XSPH-style velocity smoothing 0..1 (higher = thicker, calmer)
        maxSpeed: 9,
        gravityScale: 2, // gravity multiplier (also scales pressure and speed limit): 2 = drains ~30% faster
        friction: 0.01, // tangential damping on solid contact (per step)
        killY: -0.9,
        dMaxFrac: 0.1, // cap on per-pair relaxation displacement (fraction of h); prevents tunnelling spikes
        collisionRadius: 0.5, // wall contact distance in spacings
      },
      opts
    ));
    if (!opts.stiffness) o.stiffness *= o.spacing / 0.11;
    if (!opts.nearStiffness) o.nearStiffness *= o.spacing / 0.11;
    this.s = o.spacing;
    this.h = o.spacing * 2.0; // interaction radius
    this.r = o.spacing * o.collisionRadius; // collision radius
    const N = (this.max = o.maxParticles);
    this.count = 0;
    this.px = new Float32Array(N);
    this.py = new Float32Array(N);
    this.vx = new Float32Array(N);
    this.vy = new Float32Array(N);
    this.ox = new Float32Array(N);
    this.oy = new Float32Array(N);
    this.rho = new Float32Array(N); // last relaxation density (used for surface / foam)

    const b = o.bounds;
    this.gx0 = b.x0;
    this.gy0 = b.y0;
    this.gw = Math.ceil((b.x1 - b.x0) / this.h) + 1;
    this.gh = Math.ceil((b.y1 - b.y0) / this.h) + 1;
    const cells = this.gw * this.gh;
    this.cellStart = new Int32Array(cells + 1);
    this.cursor = new Int32Array(cells + 1);
    this.cellOf = new Int32Array(N);
    this.sorted = new Int32Array(N);

    this.NB = 96;
    this.nbIdx = new Int32Array(this.NB);
    this.nbQ = new Float32Array(this.NB);
    this.nbX = new Float32Array(this.NB);
    this.nbY = new Float32Array(this.NB);

    this.rho0 = this._latticeDensity();
    this.field = null; // CollisionField (static solids)
    this.boxes = []; // dynamic oriented boxes {x,y,a,hw,hh,vx,vy,w, ix,iy,it}
    this.emitters = [];
    this.zones = []; // {x0,x1,y0,y1, ay}: extra vertical acceleration inside a box
    this.removedBelow = 0; // particles that left through killY this step
    this._g = new Float32Array(2);
  }

  // Density a particle sees inside a perfect hex lattice at the rest spacing.
  _latticeDensity() {
    const s = this.s, h = this.h, k = Math.sqrt(3) / 2;
    let rho = 0;
    for (let j = -4; j <= 4; j++)
      for (let i = -4; i <= 4; i++) {
        const x = (i + (j & 1) * 0.5) * s, y = j * s * k;
        const d = Math.hypot(x, y);
        if (d > 1e-6 && d < h) { const q = 1 - d / h; rho += q * q; }
      }
    return rho;
  }

  spawn(x, y, vx = 0, vy = 0) {
    if (this.count >= this.max) return -1;
    const i = this.count++;
    this.px[i] = this.ox[i] = x;
    this.py[i] = this.oy[i] = y;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.rho[i] = this.rho0;
    return i;
  }

  remove(i) {
    const l = --this.count;
    if (i === l) return;
    this.px[i] = this.px[l]; this.py[i] = this.py[l];
    this.vx[i] = this.vx[l]; this.vy[i] = this.vy[l];
    this.ox[i] = this.ox[l]; this.oy[i] = this.oy[l];
    this.rho[i] = this.rho[l];
  }

  // Fill every hex-lattice point where accept(x,y) is true.
  fill(x0, y0, x1, y1, accept) {
    const s = this.s, k = (Math.sqrt(3) / 2) * s;
    let n = 0;
    for (let j = 0, y = y0; y <= y1; j++, y = y0 + j * k)
      for (let x = x0 + (j & 1) * s * 0.5; x <= x1; x += s)
        if (!accept || accept(x, y)) { if (this.spawn(x, y) < 0) return n; n++; }
    return n;
  }

  // Advance by dt (one frame). Runs o.substeps relaxation steps: one pass per step is cheap but deep,
  // confined water boils at 60 Hz; two 120 Hz substeps keep it still and allow stiffer (livelier) pressure.
  step(dt) {
    // above 2x gravity the (gravity-scaled) pressure needs smaller steps or it pushes particles through corners
    const n = this.o.substeps * Math.max(1, Math.ceil(this.o.gravityScale / 2)), h = dt / n;
    this.removedBelow = 0;
    for (let s = 0; s < n; s++) this._substep(h);
  }

  _substep(dt) {
    for (let e = 0; e < this.emitters.length; e++) this.emitters[e].update(this, dt);
    const n = this.count, o = this.o;
    const px = this.px, py = this.py, vx = this.vx, vy = this.vy, ox = this.ox, oy = this.oy;
    // gravityScale speeds everything up (flow through openings ~ sqrt(g)); stiffness scales with it so the water
    // compresses the same amount at rest
    // (speed limit grows with gravity only up to 2x: faster particles skip across thin walls and corners)
    const gs = o.gravityScale, g = o.gravity * gs * dt, vmax = o.maxSpeed * Math.sqrt(Math.min(gs, 2)), vmax2 = vmax * vmax;
    const zones = this.zones, nz = zones.length;

    // integrate gravity, predict
    for (let i = 0; i < n; i++) {
      let x = vx[i], y = vy[i] + g;
      const v2 = x * x + y * y;
      if (v2 > vmax2) { const f = vmax / Math.sqrt(v2); x *= f; y *= f; }
      // acceleration zones (e.g. drain suction): extra vertical acceleration inside an xy box
      for (let k = 0; k < nz; k++) { const Z = zones[k]; if (px[i] > Z.x0 && px[i] < Z.x1 && py[i] > Z.y0 && py[i] < Z.y1) y += Z.ay * dt; }
      vx[i] = x; vy[i] = y;
      ox[i] = px[i]; oy[i] = py[i];
      px[i] += x * dt; py[i] += y * dt;
    }

    this._buildGrid();
    this._relax(dt);

    const inv = 1 / dt;
    for (let i = 0; i < n; i++) {
      vx[i] = (px[i] - ox[i]) * inv;
      vy[i] = (py[i] - oy[i]) * inv;
    }
    if (o.viscosity > 0) this._viscosity();
    this._collide(dt);

    // kill escaped particles
    const b = o.bounds, ky = o.killY;
    for (let i = this.count - 1; i >= 0; i--) {
      const y = py[i], x = px[i];
      if (y < ky || x < b.x0 || x > b.x1 || y > b.y1 || y !== y) {
        if (y < ky) this.removedBelow++;
        this.remove(i);
      }
    }
  }

  _buildGrid() {
    const n = this.count, gw = this.gw, gh = this.gh, inv = 1 / this.h, x0 = this.gx0, y0 = this.gy0;
    const start = this.cellStart, cursor = this.cursor, cellOf = this.cellOf, sorted = this.sorted;
    const px = this.px, py = this.py;
    start.fill(0);
    for (let i = 0; i < n; i++) {
      let cx = ((px[i] - x0) * inv) | 0, cy = ((py[i] - y0) * inv) | 0;
      if (cx < 0) cx = 0; else if (cx >= gw) cx = gw - 1;
      if (cy < 0) cy = 0; else if (cy >= gh) cy = gh - 1;
      const c = cy * gw + cx;
      cellOf[i] = c;
      start[c + 1]++;
    }
    const cells = gw * gh;
    for (let c = 1; c <= cells; c++) start[c] += start[c - 1];
    cursor.set(start);
    for (let i = 0; i < n; i++) sorted[cursor[cellOf[i]]++] = i;
  }

  _relax(dt) {
    const n = this.count, o = this.o, h = this.h, invh = 1 / h, h2 = h * h;
    const dt2 = dt * dt, k = o.stiffness * o.gravityScale, kn = o.nearStiffness * o.gravityScale, rho0 = this.rho0, coh = o.cohesion;
    const px = this.px, py = this.py, rhoA = this.rho;
    const gw = this.gw, gh = this.gh, start = this.cellStart, sorted = this.sorted, cellOf = this.cellOf;
    const nbIdx = this.nbIdx, nbQ = this.nbQ, nbX = this.nbX, nbY = this.nbY, NB = this.NB;
    const dMax = h * o.dMaxFrac;

    for (let i = 0; i < n; i++) {
      const xi = px[i], yi = py[i];
      const ci = cellOf[i], cx = ci % gw, cy = (ci / gw) | 0;
      const xa = cx > 0 ? cx - 1 : 0, xb = cx < gw - 1 ? cx + 1 : cx;
      const ya = cy > 0 ? cy - 1 : 0, yb = cy < gh - 1 ? cy + 1 : cy;
      let m = 0, rho = 0, rhon = 0;
      for (let yy = ya; yy <= yb; yy++) {
        const row = yy * gw;
        for (let xx = xa; xx <= xb; xx++) {
          const c = row + xx, e = start[c + 1];
          for (let s = start[c]; s < e; s++) {
            const j = sorted[s];
            if (j === i) continue;
            const dx = px[j] - xi, dy = py[j] - yi, d2 = dx * dx + dy * dy;
            if (d2 >= h2 || d2 < 1e-12 || m >= NB) continue;
            const d = Math.sqrt(d2), q = 1 - d * invh, q2 = q * q;
            rho += q2; rhon += q2 * q;
            nbIdx[m] = j; nbQ[m] = q; nbX[m] = dx / d; nbY[m] = dy / d; m++;
          }
        }
      }
      rhoA[i] = rho;
      let P = k * (rho - rho0);
      if (P < 0) P *= coh;
      const Pn = kn * rhon;
      let dxi = 0, dyi = 0;
      for (let a = 0; a < m; a++) {
        const q = nbQ[a];
        let D = dt2 * (P * q + Pn * q * q) * 0.5;
        if (D > dMax) D = dMax; else if (D < -dMax) D = -dMax; // no pressure spikes -> no tunnelling
        const ux = nbX[a] * D, uy = nbY[a] * D, j = nbIdx[a];
        px[j] += ux; py[j] += uy;
        dxi -= ux; dyi -= uy;
      }
      px[i] += dxi; py[i] += dyi;
    }
  }

  // cheap XSPH velocity smoothing using the grid built this step
  _viscosity() {
    const n = this.count, h = this.h, h2 = h * h, invh = 1 / h, c = this.o.viscosity;
    const px = this.px, py = this.py, vx = this.vx, vy = this.vy;
    const gw = this.gw, gh = this.gh, start = this.cellStart, sorted = this.sorted, cellOf = this.cellOf;
    for (let i = 0; i < n; i++) {
      const ci = cellOf[i], cx = ci % gw, cy = (ci / gw) | 0;
      let sx = 0, sy = 0, sw = 0;
      for (let yy = Math.max(cy - 1, 0); yy <= Math.min(cy + 1, gh - 1); yy++)
        for (let xx = Math.max(cx - 1, 0); xx <= Math.min(cx + 1, gw - 1); xx++) {
          const cc = yy * gw + xx, e = start[cc + 1];
          for (let s = start[cc]; s < e; s++) {
            const j = sorted[s];
            if (j === i) continue;
            const dx = px[j] - px[i], dy = py[j] - py[i], d2 = dx * dx + dy * dy;
            if (d2 >= h2) continue;
            const w = 1 - Math.sqrt(d2) * invh;
            sx += (vx[j] - vx[i]) * w; sy += (vy[j] - vy[i]) * w; sw += w;
          }
        }
      if (sw > 0) { vx[i] += (c * sx) / (sw + 1); vy[i] += (c * sy) / (sw + 1); }
    }
  }

  _collide(dt) {
    const n = this.count, r = this.r, fr = 1 - this.o.friction, f = this.field, gr = this._g;
    const px = this.px, py = this.py, vx = this.vx, vy = this.vy;
    const boxes = this.boxes, nb = boxes.length;
    for (let b = 0; b < nb; b++) { const B = boxes[b]; B.ix = B.iy = B.it = 0; B._c = Math.cos(B.a); B._s = Math.sin(B.a); }

    for (let i = 0; i < n; i++) {
      if (f) {
        // swept check: if the straight move from the previous position crosses solid (midpoint or end inside a
        // wall while the start was free), put the particle back — stops fast particles skipping across thin
        // walls and diagonal corner contacts
        const sx = this.ox[i], sy = this.oy[i];
        if ((f.sample((sx + px[i]) * 0.5, (sy + py[i]) * 0.5) < 0 || f.sample(px[i], py[i]) < 0) && f.sample(sx, sy) > 0) {
          px[i] = sx; py[i] = sy; vx[i] *= 0.2; vy[i] *= 0.2;
        }
        const d = f.sample(px[i], py[i]);
        if (d < r) {
          f.gradient(px[i], py[i], gr);
          const nx = gr[0], ny = gr[1], pen = r - d;
          px[i] += nx * pen; py[i] += ny * pen;
          let vn = vx[i] * nx + vy[i] * ny;
          if (vn < 0) { vx[i] -= vn * nx; vy[i] -= vn * ny; vn = 0; }
          // damp only the tangential part
          const tx = vx[i] - vn * nx, ty = vy[i] - vn * ny;
          vx[i] = vn * nx + tx * fr; vy[i] = vn * ny + ty * fr;
        }
      }
      for (let b = 0; b < nb; b++) {
        const B = boxes[b], rx = px[i] - B.x, ry = py[i] - B.y, c = B._c, s = B._s;
        const lx = rx * c + ry * s, ly = -rx * s + ry * c; // world -> box local
        const ex = B.hw + r, ey = B.hh + r, ax = Math.abs(lx), ay = Math.abs(ly);
        if (ax >= ex || ay >= ey) continue;
        let nlx = 0, nly = 0, pen;
        if (ex - ax < ey - ay) { nlx = lx < 0 ? -1 : 1; pen = ex - ax; } else { nly = ly < 0 ? -1 : 1; pen = ey - ay; }
        const nx = nlx * c - nly * s, ny = nlx * s + nly * c; // local -> world
        px[i] += nx * pen; py[i] += ny * pen;
        if (nly > 0 && B.shed) {
          // water resting on the top face runs off toward the nearer edge (no puddles stuck on the lid)
          const k = (lx < 0 ? -B.shed : B.shed) * dt;
          vx[i] += k * c; vy[i] += k * s;
        }
        const bvx = B.vx - B.w * ry, bvy = B.vy + B.w * rx;
        const rvx = vx[i] - bvx, rvy = vy[i] - bvy, vn = rvx * nx + rvy * ny;
        if (vn < 0) {
          vx[i] -= vn * nx; vy[i] -= vn * ny;
          const jx = vn * nx, jy = vn * ny; // impulse on the box (per unit particle mass)
          B.ix += jx; B.iy += jy; B.it += rx * jy - ry * jx;
        }
      }
    }
  }

  // Column surface heights. Per column takes the 3rd-highest particle, so 1–2 spray drops above the
  // surface are ignored without depending on density (bulk density varies with solver settings).
  // out: Float32Array(cols) receives the surface y per column, `base` where the column is (nearly) empty.
  surfaceColumns(x0, x1, out, base, minY) {
    const cols = out.length, w = (x1 - x0) / cols, n = this.count;
    if (!this._top || this._top.length < cols * 3) this._top = new Float32Array(cols * 3);
    const top = this._top;
    top.fill(-1e9);
    const px = this.px, py = this.py, r = this.r;
    for (let i = 0; i < n; i++) {
      const y = py[i];
      if (y < minY) continue;
      const c = ((px[i] - x0) / w) | 0;
      if (c < 0 || c >= cols) continue;
      const k = c * 3;
      if (y > top[k]) { top[k + 2] = top[k + 1]; top[k + 1] = top[k]; top[k] = y; }
      else if (y > top[k + 1]) { top[k + 2] = top[k + 1]; top[k + 1] = y; }
      else if (y > top[k + 2]) top[k + 2] = y;
    }
    for (let c = 0; c < cols; c++) { const t = top[c * 3 + 2]; out[c] = t > base ? t + r : base; }
    return out;
  }
}

// Continuous stream emitter (e.g. a pipe). rate in particles/second.
export class StreamEmitter {
  constructor({ x, y, dirX, dirY, speed, width, rate, jitter = 0.15 }) {
    Object.assign(this, { x, y, dirX, dirY, speed, width, rate, jitter });
    this.enabled = true;
    this.acc = 0;
    this.lane = 0;
  }
  update(sim, dt) {
    if (!this.enabled) { this.acc = 0; return; }
    this.acc += this.rate * dt;
    // perpendicular to the stream direction
    const nx = -this.dirY, ny = this.dirX;
    while (this.acc >= 1) {
      this.acc -= 1;
      // alternate across the mouth so the jet stays a coherent ribbon
      this.lane = (this.lane + 0.618034) % 1;
      const o = (this.lane - 0.5) * this.width;
      const sp = this.speed * (1 + (Math.random() - 0.5) * this.jitter);
      sim.spawn(this.x + nx * o, this.y + ny * o, this.dirX * sp, this.dirY * sp);
    }
  }
}
