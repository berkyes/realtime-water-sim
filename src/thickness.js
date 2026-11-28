// "Thickness" macro: one control from thin/splashy (0) to thick/gloopy (1) that drives the physics knobs which
// make water feel thick — cohesion (stickiness), viscosity (velocity smoothing) and wall friction.
// 0.5 reproduces the default physics (cohesion 0.6, viscosity 0, friction 0.01).
// Measured (2D dam-break): front reaches the far wall in 0.70 s at 0, 0.78 s at 0.5, 1.03 s at 1;
// splash height 7.44 -> 6.20 -> 5.12. Drain speed stays about the same.
export function thicknessParams(t) {
  const a = Math.min(t, 0.5) / 0.5, b = Math.max(t - 0.5, 0) / 0.5; // thin half -> a, thick half -> b
  return {
    cohesion: 0.05 + 0.55 * a + 0.6 * b,
    viscosity: 0.3 * b * b, // viscosity only on the thick half
    friction: 0.01 * a + 0.14 * b,
  };
}
