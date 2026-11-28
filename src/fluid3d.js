// Fluid3D — the same double-density-relaxation liquid as Fluid2D (Clavet et al. 2005), in 3D.
// Collisions: the level's 2D collision field extruded along z (walls, board, carved hex cells) plus the
// tank's front/back walls at z = zMin / zMax, and floating oriented boxes (rotated about z).
// Fixed-size typed arrays, counting-sort spatial hash, 2 substeps per frame by default.

export class Fluid3D {
  constructor(opts = {}) {
    const o = (this.o = Object.assign(
      {
        spacing: 0.2,
        maxParticles: 4000,
        gravity: -9.8,
        bounds: { x0: -3, y0: -1, z0: -1, x1: 3, y1: 9, z1: 2 },
        zMin: 0, zMax: 1.8, // tank front/back walls
        hFactor: 1.8, // interaction radius in spacings
        substeps: 2,
        stiffness: 100,
        nearStiffness: 200,
        cohesion: 0.6,
        viscosity: 0,
        maxSpeed: 9,
        gravityScale: 2, // gravity multiplier (also scales pressure and speed limit): 2 = drains ~30% faster
        friction: 0.01,
        killY: -0.9,
        dMaxFrac: 0.1,
        collisionRadius: 0.1, // wall contact distance in spacings (smaller = water sits closer to walls)
      },
      opts
    ));
    this.s = o.spacing;
    this.h = o.spacing * o.hFactor;
    this.r = o.spacing * o.collisionRadius;
    const N = (this.max = o.maxParticles);
    this.count = 0;
    for (const k of ['px', 'py', 'pz', 'vx', 'vy', 'vz', 'ox', 'oy', 'oz', 'rho']) this[k] = new Float32Array(N);
    const b = o.bounds;
    this.g0 = [b.x0, b.y0, b.z0];
    this.gw = Math.ceil((b.x1 - b.x0) / this.h) + 1;
    this.gh = Math.ceil((b.y1 - b.y0) / this.h) + 1;
    this.gd = Math.ceil((b.z1 - b.z0) / this.h) + 1;
    const cells = this.gw * this.gh * this.gd;
    this.cellStart = new Int32Array(cells + 1);
    this.cursor = new Int32Array(cells + 1);
    this.cellOf = new Int32Array(N);
    this.sorted = new Int32Array(N);
    this.NB = 128;
    this.nbIdx = new Int32Array(this.NB);
    this.nbQ = new Float32Array(this.NB);
    this.nbX = new Float32Array(this.NB); this.nbY = new Float32Array(this.NB); this.nbZ = new Float32Array(this.NB);
    this.rho0 = this._latticeDensity();
    this.field = null;
    this.boxes = []; // {x,y,z,a,hw,hh,hd,vx,vy,w}
    this.emitters = [];
    this.zones = []; // {x0,x1,y0,y1, ay}: extra vertical acceleration inside a box
    this.removedBelow = 0;
    this._g = new Float32Array(2);
  }

  // rest density of the simple-cubic lattice used by fill()
  _latticeDensity() {
    const s = this.s, h = this.h;
    let rho = 0;
    for (let k = -4; k <= 4; k++) for (let j = -4; j <= 4; j++) for (let i = -4; i <= 4; i++) {
      const d = Math.hypot(i * s, j * s, k * s);
      if (d > 1e-6 && d < h) { const q = 1 - d / h; rho += q * q; }
    }
    return rho;
  }

  spawn(x, y, z, vx = 0, vy = 0, vz = 0) {
    if (this.count >= this.max) return -1;
    const i = this.count++;
    this.px[i] = this.ox[i] = x; this.py[i] = this.oy[i] = y; this.pz[i] = this.oz[i] = z;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.rho[i] = this.rho0;
    return i;
  }

  remove(i) {
    const l = --this.count;
    if (i === l) return;
    for (const k of ['px', 'py', 'pz', 'vx', 'vy', 'vz', 'ox', 'oy', 'oz', 'rho']) this[k][i] = this[k][l];
  }

  fill(x0, y0, z0, x1, y1, z1, accept) {
    const s = this.s;
    let n = 0;
    for (let z = z0; z <= z1; z += s)
      for (let y = y0; y <= y1; y += s)
        for (let x = x0; x <= x1; x += s)
          if (!accept || accept(x, y, z)) { if (this.spawn(x, y, z) < 0) return n; n++; }
    return n;
  }

  step(dt) {
    // above 2x gravity the (gravity-scaled) pressure needs smaller steps or it pushes particles through corners
    const n = this.o.substeps * Math.max(1, Math.ceil(this.o.gravityScale / 2)), h = dt / n;
    this.removedBelow = 0;
    for (let s = 0; s < n; s++) this._substep(h);
  }

  _substep(dt) {
    for (let e = 0; e < this.emitters.length; e++) this.emitters[e].update(this, dt);
    const n = this.count, o = this.o;
    const px = this.px, py = this.py, pz = this.pz, vx = this.vx, vy = this.vy, vz = this.vz, ox = this.ox, oy = this.oy, oz = this.oz;
    // gravityScale speeds everything up (flow through openings ~ sqrt(g)); stiffness scales with it so the water
    // compresses the same amount at rest
    // (speed limit grows with gravity only up to 2x: faster particles skip across thin walls and corners)
    const gs = o.gravityScale, g = o.gravity * gs * dt, vmax = o.maxSpeed * Math.sqrt(Math.min(gs, 2)), vmax2 = vmax * vmax;
    const zones = this.zones, nz = zones.length;
    for (let i = 0; i < n; i++) {
      let x = vx[i], y = vy[i] + g, z = vz[i];
      const v2 = x * x + y * y + z * z;
      if (v2 > vmax2) { const f = vmax / Math.sqrt(v2); x *= f; y *= f; z *= f; }
      // acceleration zones (e.g. drain suction): extra vertical acceleration inside an xy box
      for (let k = 0; k < nz; k++) { const Z = zones[k]; if (px[i] > Z.x0 && px[i] < Z.x1 && py[i] > Z.y0 && py[i] < Z.y1) y += Z.ay * dt; }
      vx[i] = x; vy[i] = y; vz[i] = z;
      ox[i] = px[i]; oy[i] = py[i]; oz[i] = pz[i];
      px[i] += x * dt; py[i] += y * dt; pz[i] += z * dt;
    }
    this._buildGrid();
    this._relax(dt);
    const inv = 1 / dt;
    for (let i = 0; i < n; i++) {
      vx[i] = (px[i] - ox[i]) * inv; vy[i] = (py[i] - oy[i]) * inv; vz[i] = (pz[i] - oz[i]) * inv;
    }
    if (o.viscosity > 0) this._viscosity();
    this._collide();
    const b = o.bounds, ky = o.killY;
    for (let i = this.count - 1; i >= 0; i--) {
      const x = px[i], y = py[i], z = pz[i];
      if (y < ky || x < b.x0 || x > b.x1 || y > b.y1 || z < b.z0 || z > b.z1 || y !== y) {
        if (y < ky) this.removedBelow++;
        this.remove(i);
      }
    }
  }

  _cellCoord(x, y, z) {
    const inv = 1 / this.h;
    let cx = ((x - this.g0[0]) * inv) | 0, cy = ((y - this.g0[1]) * inv) | 0, cz = ((z - this.g0[2]) * inv) | 0;
    if (cx < 0) cx = 0; else if (cx >= this.gw) cx = this.gw - 1;
    if (cy < 0) cy = 0; else if (cy >= this.gh) cy = this.gh - 1;
    if (cz < 0) cz = 0; else if (cz >= this.gd) cz = this.gd - 1;
    return (cz * this.gh + cy) * this.gw + cx;
  }

  _buildGrid() {
    const n = this.count, start = this.cellStart, cursor = this.cursor, cellOf = this.cellOf, sorted = this.sorted;
    start.fill(0);
    for (let i = 0; i < n; i++) { const c = this._cellCoord(this.px[i], this.py[i], this.pz[i]); cellOf[i] = c; start[c + 1]++; }
    const cells = this.gw * this.gh * this.gd;
    for (let c = 1; c <= cells; c++) start[c] += start[c - 1];
    cursor.set(start);
    for (let i = 0; i < n; i++) sorted[cursor[cellOf[i]]++] = i;
  }

  // iterate the 3x3x3 neighbourhood of particle i's cell: calls fn(j) for every candidate
  _relax(dt) {
    const n = this.count, o = this.o, h = this.h, invh = 1 / h, h2 = h * h;
    const dt2 = dt * dt, k = o.stiffness * o.gravityScale, kn = o.nearStiffness * o.gravityScale, rho0 = this.rho0, coh = o.cohesion, dMax = h * o.dMaxFrac;
    const px = this.px, py = this.py, pz = this.pz, rhoA = this.rho;
    const gw = this.gw, gh = this.gh, gd = this.gd, gwh = gw * gh, start = this.cellStart, sorted = this.sorted, cellOf = this.cellOf;
    const nbIdx = this.nbIdx, nbQ = this.nbQ, nbX = this.nbX, nbY = this.nbY, nbZ = this.nbZ, NB = this.NB;
    for (let i = 0; i < n; i++) {
      const xi = px[i], yi = py[i], zi = pz[i];
      const ci = cellOf[i], cz = (ci / gwh) | 0, rem = ci - cz * gwh, cy = (rem / gw) | 0, cx = rem - cy * gw;
      const xa = cx > 0 ? cx - 1 : 0, xb = cx < gw - 1 ? cx + 1 : cx;
      const ya = cy > 0 ? cy - 1 : 0, yb = cy < gh - 1 ? cy + 1 : cy;
      const za = cz > 0 ? cz - 1 : 0, zb = cz < gd - 1 ? cz + 1 : cz;
      let m = 0, rho = 0, rhon = 0;
      for (let zz = za; zz <= zb; zz++)
        for (let yy = ya; yy <= yb; yy++) {
          const row = (zz * gh + yy) * gw;
          for (let xx = xa; xx <= xb; xx++) {
            const c = row + xx, e = start[c + 1];
            for (let s = start[c]; s < e; s++) {
              const j = sorted[s];
              if (j === i) continue;
              const dx = px[j] - xi, dy = py[j] - yi, dz = pz[j] - zi, d2 = dx * dx + dy * dy + dz * dz;
              if (d2 >= h2 || d2 < 1e-12 || m >= NB) continue;
              const d = Math.sqrt(d2), q = 1 - d * invh, q2 = q * q;
              rho += q2; rhon += q2 * q;
              nbIdx[m] = j; nbQ[m] = q; nbX[m] = dx / d; nbY[m] = dy / d; nbZ[m] = dz / d; m++;
            }
          }
        }
      rhoA[i] = rho;
      let P = k * (rho - rho0);
      if (P < 0) P *= coh;
      const Pn = kn * rhon;
      let dxi = 0, dyi = 0, dzi = 0;
      for (let a = 0; a < m; a++) {
        const q = nbQ[a];
        let D = dt2 * (P * q + Pn * q * q) * 0.5;
        if (D > dMax) D = dMax; else if (D < -dMax) D = -dMax;
        const ux = nbX[a] * D, uy = nbY[a] * D, uz = nbZ[a] * D, j = nbIdx[a];
        px[j] += ux; py[j] += uy; pz[j] += uz;
        dxi -= ux; dyi -= uy; dzi -= uz;
      }
      px[i] += dxi; py[i] += dyi; pz[i] += dzi;
    }
  }

  _viscosity() {
    const n = this.count, h = this.h, h2 = h * h, invh = 1 / h, c = this.o.viscosity;
    const px = this.px, py = this.py, pz = this.pz, vx = this.vx, vy = this.vy, vz = this.vz;
    const gw = this.gw, gh = this.gh, gd = this.gd, gwh = gw * gh, start = this.cellStart, sorted = this.sorted, cellOf = this.cellOf;
    for (let i = 0; i < n; i++) {
      const ci = cellOf[i], cz = (ci / gwh) | 0, rem = ci - cz * gwh, cy = (rem / gw) | 0, cx = rem - cy * gw;
      let sx = 0, sy = 0, sz = 0, sw = 0;
      for (let zz = Math.max(cz - 1, 0); zz <= Math.min(cz + 1, gd - 1); zz++)
        for (let yy = Math.max(cy - 1, 0); yy <= Math.min(cy + 1, gh - 1); yy++)
          for (let xx = Math.max(cx - 1, 0); xx <= Math.min(cx + 1, gw - 1); xx++) {
            const cc = (zz * gh + yy) * gw + xx, e = start[cc + 1];
            for (let s = start[cc]; s < e; s++) {
              const j = sorted[s];
              if (j === i) continue;
              const dx = px[j] - px[i], dy = py[j] - py[i], dz = pz[j] - pz[i], d2 = dx * dx + dy * dy + dz * dz;
              if (d2 >= h2) continue;
              const w = 1 - Math.sqrt(d2) * invh;
              sx += (vx[j] - vx[i]) * w; sy += (vy[j] - vy[i]) * w; sz += (vz[j] - vz[i]) * w; sw += w;
            }
          }
      if (sw > 0) { const f = c / (sw + 1); vx[i] += sx * f; vy[i] += sy * f; vz[i] += sz * f; }
    }
  }

  _collide() {
    const n = this.count, r = this.r, fr = 1 - this.o.friction, f = this.field, gr = this._g;
    const zMin = this.o.zMin, zMax = this.o.zMax;
    const px = this.px, py = this.py, pz = this.pz, vx = this.vx, vy = this.vy, vz = this.vz;
    const boxes = this.boxes, nb = boxes.length;
    for (let b = 0; b < nb; b++) { const B = boxes[b]; B.ix = B.iy = B.it = 0; B._c = Math.cos(B.a); B._s = Math.sin(B.a); }
    for (let i = 0; i < n; i++) {
      // extruded 2D field (walls, board, carved cells)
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
          const tx = vx[i] - vn * nx, ty = vy[i] - vn * ny;
          vx[i] = vn * nx + tx * fr; vy[i] = vn * ny + ty * fr; vz[i] *= fr;
        }
      }
      // tank front / back walls
      if (pz[i] < zMin + r) { pz[i] = zMin + r; if (vz[i] < 0) vz[i] = 0; vx[i] *= fr; vy[i] *= fr; }
      else if (pz[i] > zMax - r) { pz[i] = zMax - r; if (vz[i] > 0) vz[i] = 0; vx[i] *= fr; vy[i] *= fr; }
      // floating boxes (rotated about z)
      for (let b = 0; b < nb; b++) {
        const B = boxes[b], rx = px[i] - B.x, ry = py[i] - B.y, rz = pz[i] - B.z, c = B._c, s = B._s;
        const lx = rx * c + ry * s, ly = -rx * s + ry * c;
        const ex = B.hw + r, ey = B.hh + r, ez = B.hd + r, ax = Math.abs(lx), ay = Math.abs(ly), az = Math.abs(rz);
        if (ax >= ex || ay >= ey || az >= ez) continue;
        const pxp = ex - ax, pyp = ey - ay, pzp = ez - az;
        let nx = 0, ny = 0, nz = 0, pen;
        if (pxp < pyp && pxp < pzp) { const sgn = lx < 0 ? -1 : 1; nx = sgn * c; ny = sgn * s; pen = pxp; }
        else if (pyp < pzp) { const sgn = ly < 0 ? -1 : 1; nx = -sgn * s; ny = sgn * c; pen = pyp; }
        else { nz = rz < 0 ? -1 : 1; pen = pzp; }
        px[i] += nx * pen; py[i] += ny * pen; pz[i] += nz * pen;
        const bvx = B.vx - B.w * ry, bvy = B.vy + B.w * rx;
        const rvx = vx[i] - bvx, rvy = vy[i] - bvy, vn = rvx * nx + rvy * ny + vz[i] * nz;
        if (vn < 0) {
          vx[i] -= vn * nx; vy[i] -= vn * ny; vz[i] -= vn * nz;
          const jx = vn * nx, jy = vn * ny;
          B.ix += jx; B.iy += jy; B.it += rx * jy - ry * jx;
        }
      }
    }
  }

  // same contract as Fluid2D.surfaceColumns (z ignored): per x column, a high-rank particle so spray is ignored
  surfaceColumns(x0, x1, out, base, minY) {
    const cols = out.length, w = (x1 - x0) / cols, n = this.count, RANK = 4;
    if (!this._top || this._top.length < cols * RANK) this._top = new Float32Array(cols * RANK);
    const top = this._top;
    top.fill(-1e9);
    const px = this.px, py = this.py, r = this.r;
    for (let i = 0; i < n; i++) {
      const y = py[i];
      if (y < minY) continue;
      const c = ((px[i] - x0) / w) | 0;
      if (c < 0 || c >= cols) continue;
      const k = c * RANK;
      if (y <= top[k + RANK - 1]) continue;
      let p = RANK - 1;
      while (p > 0 && top[k + p - 1] < y) { top[k + p] = top[k + p - 1]; p--; }
      top[k + p] = y;
    }
    for (let c = 0; c < cols; c++) { const t = top[c * RANK + RANK - 1]; out[c] = t > base ? t + r : base; }
    return out;
  }
}

// Round pipe mouth emitting along an xy direction; rate in particles per second.
export class StreamEmitter3D {
  constructor({ x, y, z, dirX, dirY, speed, radius, rate, jitter = 0.15 }) {
    Object.assign(this, { x, y, z, dirX, dirY, speed, radius, rate, jitter });
    this.enabled = true;
    this.acc = 0;
    this.k = 0;
  }
  update(sim, dt) {
    if (!this.enabled) { this.acc = 0; return; }
    this.acc += this.rate * dt;
    const nx = -this.dirY, ny = this.dirX; // perpendicular in xy; the other perpendicular is z
    while (this.acc >= 1) {
      this.acc -= 1;
      // golden-angle spiral over the mouth disc: even coverage, coherent jet
      this.k++;
      const rr = this.radius * Math.sqrt((this.k % 64) / 64), th = this.k * 2.39996;
      const u = Math.cos(th) * rr, w = Math.sin(th) * rr;
      const sp = this.speed * (1 + (Math.random() - 0.5) * this.jitter);
      sim.spawn(this.x + nx * u, this.y + ny * u, this.z + w, this.dirX * sp, this.dirY * sp, 0);
    }
  }
}
