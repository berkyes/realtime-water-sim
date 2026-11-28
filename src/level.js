// Peril map layout in map-local units (front view: x right, y up). Measured from map.gltf.
import { sdBox, sdHexPointy } from './collisionField.js';

export const MAP = {
  tank: { x0: -2.36, x1: 2.40, floor: 3.97, ceiling: 7.52 },
  slab: { x0: -2.5, x1: 2.55, y0: -0.01, y1: 3.97 }, // board block incl. frame (solid unless carved)
  board: { x0: -2.112, x1: 2.221, y0: 0.18, y1: 3.78 }, // inner board area
  gap: { x0: -0.27, x1: 0.38 }, // opening in the top frame
  drain: { x0: -0.54, x1: 0.16 }, // opening in the bottom frame (outer_ring sits here)
  // pipe mouth, from pipe node transform (points down-left)
  pipe: { x: 1.83, y: 6.06, dirX: -0.966, dirY: -0.26, width: 0.2 },
  waterPlaneZ: 1.9, // z of the flat (2D) water plane — legacy renderer
  waterZ: 0.9, // centre depth of the 3D water slab (between back wall z≈-1.76 and board front z≈2.1)
  waterHalfDepth: 0.85,
  startLevel: 5.0,
};

export class Board {
  // shape 'grid' (default): Toon Blast style board — blocks in straight rows and columns, edge to edge, filling the
  // inner board wall to wall (9 × 8 cells of 0.481 × 0.45); neighbours are the 4 orthogonal cells.
  // 'hex': the original pointy-top hex stacks in offset rows (6 neighbours).
  constructor({ cols = 9, rows = 8, shape = 'grid' } = {}) {
    const b = MAP.board;
    this.cols = cols; this.rows = rows; this.shape = shape;
    const W = b.x1 - b.x0, H = b.y1 - b.y0, cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    this.cells = [];
    if (shape === 'grid') {
      this.cw = W / cols; this.ch = H / rows;
      this.a = Math.min(this.cw, this.ch) / 2; // half the short side
      this.R = Math.hypot(this.cw, this.ch) / 2; // half diagonal (used for rebuild radii)
      this.carveScale = 1;
      for (let r = 0; r < rows; r++)
        for (let c = 0; c < cols; c++)
          this.cells.push({ r, c, x: b.x0 + (c + 0.5) * this.cw, y: b.y1 - (r + 0.5) * this.ch, open: false, id: r * cols + c });
    } else {
      this.carveScale = 1.12;
      this.R = W / ((cols + 0.5) * Math.sqrt(3)); // circumradius
      this.a = (this.R * Math.sqrt(3)) / 2; // apothem
      const w = Math.sqrt(3) * this.R;
      for (let r = 0; r < rows; r++)
        for (let c = 0; c < cols; c++) {
          const x = cx - (cols * w) / 2 + w / 2 - w / 4 + c * w + (r & 1) * (w / 2);
          const y = cy + ((rows - 1) / 2 - r) * 1.5 * this.R;
          this.cells.push({ r, c, x, y, open: false, id: r * cols + c });
        }
    }
    // connectors: carve the frame gap down into the top-row cell, and the drain up into the bottom-row cell
    const top = this.nearest(0, (MAP.gap.x0 + MAP.gap.x1) / 2);
    const bot = this.nearest(rows - 1, (MAP.drain.x0 + MAP.drain.x1) / 2);
    this.topCell = top; this.drainCell = bot;
    if (shape === 'grid') {
      // each frame opening = exactly one column; the connector stops at the board edge, so the single block next
      // to an opening is all that separates it from the board (the frame mesh is snapped to match in main.js)
      // A connector is the full-width passage through the frame plus a narrower 'neck' overlapping its board cell:
      // the neck joins passage and cell without a seam, and its inset keeps it from touching the neighbouring
      // column (so only the one block next to the opening seals it).
      // Each opening is a full-column-width passage through the frame. While the block next to it is intact the
      // passage stops g = 0.1 inside the frame (a thick wall: fast particles tunnel through thin ones, and the
      // neighbouring column's corner stays far away); once that block is broken it runs o into the cell, so water
      // flows through the full width without a seam. (Live: see openSdfGrid.)
      this.gapX = [top.x - this.cw / 2, top.x + this.cw / 2];
      this.drainX = [bot.x - this.cw / 2, bot.x + this.cw / 2];
      this.connectors = [
        { x0: this.gapX[0], x1: this.gapX[1], y0: b.y1, y1: MAP.slab.y1 + 0.2, fill: true, cell: top, side: 'top' },
        { x0: this.drainX[0], x1: this.drainX[1], y0: MAP.slab.y0 - 0.6, y1: b.y0, fill: false, drain: true, cell: bot, side: 'bottom' },
      ];
      return;
    }
    const ta = this.a * 0.86, ba = this.a * 0.82;
    this.connectors = [
      { x0: Math.max(top.x - ta, MAP.gap.x0), x1: Math.min(top.x + ta, MAP.gap.x1), y0: top.y, y1: MAP.slab.y1 + 0.2, fill: true },
      { x0: Math.max(bot.x - ba, MAP.drain.x0), x1: Math.min(bot.x + ba, MAP.drain.x1), y0: MAP.slab.y0 - 0.6, y1: bot.y, fill: false },
    ];
  }
  cell(r, c) { return r >= 0 && r < this.rows && c >= 0 && c < this.cols ? this.cells[r * this.cols + c] : null; }
  nearest(r, x) {
    let best = null;
    for (let c = 0; c < this.cols; c++) { const k = this.cell(r, c); if (!best || Math.abs(k.x - x) < Math.abs(best.x - x)) best = k; }
    return best;
  }
  // Pre-carved channel: a zig-zag funnel from the top gap, like the original level.
  carveDefault() {
    const t = this.topCell.c;
    const open = [[0, t], [1, t - 1], [1, t], [2, t], [3, t - 1], [3, t], [4, t]];
    for (const k of this.cells) { k.open = false; k.wet = false; }
    for (const [r, c] of open) { const k = this.cell(r, c); if (k) { k.open = true; k.wet = true; } }
    this.drainOpen = true;
  }

  // grid: 4 orthogonal neighbours; hex: 6 (odd rows are shifted right by half a cell)
  neighbors(k) {
    const r = k.r, c = k.c, odd = r & 1;
    if (this.shape === 'grid') return [[0, -1], [0, 1], [-1, 0], [1, 0]].map(([dr, dc]) => this.cell(r + dr, c + dc)).filter(Boolean);
    const d = [[0, -1], [0, 1], [-1, odd ? 0 : -1], [-1, odd ? 1 : 0], [1, odd ? 0 : -1], [1, odd ? 1 : 0]];
    return d.map(([dr, dc]) => this.cell(r + dr, c + dc)).filter(Boolean);
  }

  // Fill test: only the ring of stacks walling the default channel remains, everything else is open and the
  // drain is closed — breaking any ring hex lets the water flood the whole board.
  carveFillTest() {
    this.carveDefault();
    const ring = new Set();
    for (const k of this.cells) if (k.wet) for (const n of this.neighbors(k)) if (!n.wet) ring.add(n);
    for (const k of this.cells) if (!k.wet) k.open = !ring.has(k);
    this.drainOpen = false;
  }

  // SDF of the open (carved) space inside the board: negative inside a carved region.
  openSdf(x, y) {
    if (this.shape === 'grid') return this.openSdfGrid(x, y);
    let d = 1e3;
    // carve a bit wider than the cell: widens the hex-to-hex throats (hidden behind neighbouring prisms)
    const a = this.a * this.carveScale;
    const grid = this.shape === 'grid';
    // grid: each open cell is a box 0.004 larger than the cell, so neighbouring open cells join seamlessly
    const Bd = MAP.board, a0 = (grid ? this.cw / 2 : this.a) + 0.004, hy = (grid ? this.ch / 2 : this.R * 0.75) + 0.004;
    for (const k of this.cells) {
      if (!k.open) continue;
      const dx = x - k.x, dy = y - k.y;
      if (dx * dx + dy * dy > 1.0) continue;
      let s = grid ? sdBox(x, y, k.x, k.y, a0, hy) : sdHexPointy(x, y, k.x, k.y, a);
      // Open cells on the board's edge extend to the frame, so the collision walls match the visible flat
      // frame (otherwise the floor/sides are the zigzag of hex tips and water rests on a sawtooth).
      const L = k.c === 0, Rt = k.c === this.cols - 1, Bt = k.r === this.rows - 1, Tp = k.r === 0;
      const rect = (x0, y0, x1, y1) => { s = Math.min(s, sdBox(x, y, (x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2)); };
      // edge strips; corner cells stretch theirs all the way into the corner
      if (Bt) rect(L ? Bd.x0 : k.x - a0, Bd.y0, Rt ? Bd.x1 : k.x + a0, k.y);
      if (Tp) rect(L ? Bd.x0 : k.x - a0, k.y, Rt ? Bd.x1 : k.x + a0, Bd.y1);
      if (L) rect(Bd.x0, Bt ? Bd.y0 : k.y - hy, k.x, Tp ? Bd.y1 : k.y + hy);
      if (Rt) rect(k.x, Bt ? Bd.y0 : k.y - hy, Bd.x1, Tp ? Bd.y1 : k.y + hy);
      if (s < d) d = s;
    }
    for (let i = 0; i < this.connectors.length; i++) {
      if ((i === 1 || this.connectors[i].drain) && this.drainOpen === false) continue;
      const c = this.connectors[i];
      const s = sdBox(x, y, (c.x0 + c.x1) / 2, (c.y0 + c.y1) / 2, (c.x1 - c.x0) / 2, (c.y1 - c.y0) / 2);
      if (s < d) d = s;
    }
    return d;
  }

  // Grid: exact union of the open cells. Each open cell is its exact box; two orthogonally open neighbours are also
  // joined by a centre-to-centre bridge, so the union is deep inside along their shared edge (no near-zero seam
  // that would act as a fake wall). Diagonal cells only touch at a point, so nothing passes there.
  openSdfGrid(x, y) {
    let d = 1e3;
    const hx = this.cw / 2, hy = this.ch / 2, reach = this.cw + this.ch;
    const box = (x0, y0, x1, y1) => sdBox(x, y, (x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2);
    for (const k of this.cells) {
      if (!k.open || Math.abs(x - k.x) > reach || Math.abs(y - k.y) > reach) continue;
      let s = sdBox(x, y, k.x, k.y, hx, hy);
      const right = this.cell(k.r, k.c + 1), down = this.cell(k.r + 1, k.c); // each pair bridged once
      if (right && right.open) s = Math.min(s, box(k.x, k.y - hy, right.x, k.y + hy));
      if (down && down.open) s = Math.min(s, box(k.x - hx, down.y, k.x + hx, k.y));
      if (s < d) d = s;
    }
    // Corner plugs: where two cells touch only diagonally (one diagonal pair open, the other closed), the open
    // regions meet at a single point — a zero-width throat that fast particles squeeze through. Make a small
    // disc around that grid vertex solid (hidden behind the blocks, which overlap their edges by 10%).
    {
      const Bd = MAP.board, vc = Math.round((x - Bd.x0) / this.cw), vr = Math.round((Bd.y1 - y) / this.ch);
      if (vc >= 1 && vc < this.cols && vr >= 1 && vr < this.rows) {
        const tl = this.cell(vr - 1, vc - 1).open, tr = this.cell(vr - 1, vc).open, bl = this.cell(vr, vc - 1).open, br = this.cell(vr, vc).open;
        if ((tl && br && !tr && !bl) || (tr && bl && !tl && !br)) {
          const P = 0.08, dist = Math.hypot(x - (Bd.x0 + vc * this.cw), y - (Bd.y1 - vr * this.ch));
          if (P - dist > d) d = P - dist;
        }
      }
    }
    const g = 0.1, o = 0.06;
    for (const c of this.connectors) {
      if (c.drain && this.drainOpen === false) continue;
      const open = c.cell.open;
      const s = c.side === 'top'
        ? box(c.x0, open ? c.y0 - o : c.y0 + g, c.x1, c.y1)
        : box(c.x0, c.y0, c.x1, open ? c.y1 + o : c.y1 - g);
      if (s < d) d = s;
    }
    return d;
  }

  // Whole-level SDF: positive in free space.
  sdf(x, y) {
    const T = MAP.tank, S = MAP.slab;
    let d = Math.min(x - T.x0, T.x1 - x, T.ceiling - y);
    const slab = sdBox(x, y, (S.x0 + S.x1) / 2, (S.y0 + S.y1) / 2, (S.x1 - S.x0) / 2, (S.y1 - S.y0) / 2);
    if (slab < 0.6) d = Math.min(d, Math.max(slab, -this.openSdf(x, y)));
    return d;
  }

  inCell(k, x, y) {
    return this.shape === 'grid' ? Math.abs(x - k.x) < this.cw / 2 && Math.abs(y - k.y) < this.ch / 2 : sdHexPointy(x, y, k.x, k.y, this.a) < 0;
  }

  // true if (x,y) should start filled with water
  initiallyWet(x, y, level) {
    if (y > level) return false;
    if (y > MAP.tank.floor) return true;
    // inside an open cell or the top connector
    for (const k of this.cells) if (k.wet && this.inCell(k, x, y)) return true;
    const c = this.connectors[0];
    return x > c.x0 && x < c.x1 && y > c.y0 && y < c.y1;
  }
}
