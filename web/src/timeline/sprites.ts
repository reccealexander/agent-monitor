/**
 * Original vector sprites drawn with canvas paths at high resolution: robots,
 * birds and a few animals, all front-facing and sharing one pose vocabulary.
 * Each pose renders to two layers: a white "body" layer (tinted per agent; its
 * light-grey outline becomes a darker shade of the body colour) and an untinted
 * "detail" layer (faces, eyes, beaks, bellies, feet). A shared soft shadow sits
 * under every sprite. Textures are shared by all agents of the same kind.
 */
import { Texture } from 'pixi.js';
import { hashString } from '../lib/format.ts';
import { SPRITE_KINDS, isSpriteKind, type SpriteChoice, type SpriteKind } from '../../../shared/types.ts';

export type Pose =
  | 'stand' | 'walk1' | 'walk2' | 'think' | 'work1' | 'work2' | 'raise' | 'cheer' | 'fail' | 'sleep' | 'brace';
type Accessory = 'antenna' | 'crest' | 'ears';

/** Texture edge length in pixels. Geometry is authored in a 72-unit box. */
export const SPRITE_TEX = 96;
const UNIT = SPRITE_TEX / 72;

type Eyes = 'open' | 'up' | 'x' | 'closed' | 'happy';
type Legs = 'stand' | 'stepA' | 'stepB';
interface PoseDef { eyes: Eyes; armL: number; armR: number; legs: Legs; mouth: 'smile' | 'flat' | 'frown' | 'open' }

// Arm angles: degrees away from hanging straight down, positive = outward.
const POSES: Record<Pose, PoseDef> = {
  stand: { eyes: 'open', armL: 16, armR: 16, legs: 'stand', mouth: 'smile' },
  walk1: { eyes: 'open', armL: 38, armR: -6, legs: 'stepA', mouth: 'smile' },
  walk2: { eyes: 'open', armL: -6, armR: 38, legs: 'stepB', mouth: 'smile' },
  think: { eyes: 'up', armL: 16, armR: 16, legs: 'stand', mouth: 'flat' },
  work1: { eyes: 'open', armL: 16, armR: 95, legs: 'stand', mouth: 'flat' },
  work2: { eyes: 'open', armL: 16, armR: 120, legs: 'stand', mouth: 'flat' },
  raise: { eyes: 'open', armL: 16, armR: 165, legs: 'stand', mouth: 'open' },
  cheer: { eyes: 'happy', armL: 150, armR: 150, legs: 'stand', mouth: 'open' },
  fail: { eyes: 'x', armL: 8, armR: 8, legs: 'stand', mouth: 'frown' },
  sleep: { eyes: 'closed', armL: 10, armR: 10, legs: 'stand', mouth: 'flat' },
  brace: { eyes: 'closed', armL: 88, armR: 88, legs: 'stand', mouth: 'frown' },
};

interface Palette { body: string; stroke: string; screen: string; eye: string; accent: string; bad: string; stem: string }
const LAYER_BODY: Partial<Palette> = { body: '#ffffff', stroke: '#b3b7c6' };
const DETAIL: Omit<Palette, 'body' | 'stroke'> = { screen: '#283044', eye: '#ffffff', accent: '#ffc94d', bad: '#ff7a85', stem: '#9aa1b6' };

function rr(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function capsule(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, width: number, p: Partial<Palette>) {
  // Outline then fill, so overlapping limbs read as separate shapes.
  ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1);
  ctx.strokeStyle = p.stroke!; ctx.lineWidth = width + 3; ctx.stroke();
  ctx.strokeStyle = p.body!; ctx.lineWidth = width; ctx.stroke();
}

function fillStroke(ctx: CanvasRenderingContext2D, p: Partial<Palette>) {
  ctx.fillStyle = p.body!; ctx.fill();
  ctx.strokeStyle = p.stroke!; ctx.lineWidth = 1.6; ctx.stroke();
}

/** Draw one layer of a robot pose. `layer` = 'body' | 'detail' | 'all' (flattened portrait). */
function drawRobot(ctx: CanvasRenderingContext2D, pose: Pose, acc: Accessory, layer: 'body' | 'detail' | 'all', p: Partial<Palette>) {
  const d = POSES[pose];
  const body = layer !== 'detail', detail = layer !== 'body';
  ctx.save();
  ctx.scale(UNIT, UNIT);
  const headDy = pose === 'fail' ? 2 : 0;

  if (body) {
    // legs
    const feet = d.legs === 'stand' ? [[29, 68], [43, 68]] : d.legs === 'stepA' ? [[24, 68], [45, 65]] : [[27, 65], [48, 68]];
    capsule(ctx, 30, 55, feet[0][0], feet[0][1], 7, p);
    capsule(ctx, 42, 55, feet[1][0], feet[1][1], 7, p);
    // torso
    rr(ctx, 23, 42, 26, 17, 8.5); fillStroke(ctx, p);
    // arms
    const arm = (sx: number, sy: number, deg: number, side: -1 | 1) => {
      const a = (deg * Math.PI) / 180;
      capsule(ctx, sx, sy, sx + side * Math.sin(a) * 12, sy + Math.cos(a) * 12, 6.5, p);
    };
    arm(24, 46, d.armL, -1);
    arm(48, 46, d.armR, 1);
    // accessories behind the head
    if (acc === 'ears') {
      ctx.beginPath(); ctx.arc(15, 13 + headDy, 6.5, 0, Math.PI * 2); fillStroke(ctx, p);
      ctx.beginPath(); ctx.arc(57, 13 + headDy, 6.5, 0, Math.PI * 2); fillStroke(ctx, p);
    }
    if (acc === 'crest') {
      ctx.beginPath(); ctx.ellipse(36, 9 + headDy, 8, 6.5, 0, Math.PI, 0); ctx.closePath(); fillStroke(ctx, p);
      ctx.beginPath(); ctx.ellipse(28, 10 + headDy, 4.5, 4, -0.5, Math.PI, 0); ctx.closePath(); fillStroke(ctx, p);
    }
    // head
    rr(ctx, 13, 8 + headDy, 46, 34, 15); fillStroke(ctx, p);
  }

  if (detail) {
    if (acc === 'antenna') {
      ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(36, 9 + headDy); ctx.lineTo(36, 3.5 + headDy);
      ctx.strokeStyle = p.stem!; ctx.lineWidth = 2.4; ctx.stroke();
      ctx.beginPath(); ctx.arc(36, 3.4 + headDy, 3.1, 0, Math.PI * 2); ctx.fillStyle = p.accent!; ctx.fill();
    }
    // face screen
    rr(ctx, 19, 14 + headDy, 34, 22, 10); ctx.fillStyle = p.screen!; ctx.fill();
    // soft highlight on the screen
    rr(ctx, 22, 16 + headDy, 12, 3, 1.5); ctx.fillStyle = 'rgba(255,255,255,0.10)'; ctx.fill();
    const ey = 24.5 + headDy;
    ctx.fillStyle = p.eye!; ctx.strokeStyle = p.eye!; ctx.lineWidth = 2; ctx.lineCap = 'round';
    switch (d.eyes) {
      case 'open':
        ctx.beginPath(); ctx.ellipse(29, ey, 3.2, 4.2, 0, 0, Math.PI * 2); ctx.ellipse(43, ey, 3.2, 4.2, 0, 0, Math.PI * 2); ctx.fill(); break;
      case 'up':
        ctx.beginPath(); ctx.ellipse(30, ey - 3, 3, 3.6, 0, 0, Math.PI * 2); ctx.ellipse(44, ey - 3, 3, 3.6, 0, 0, Math.PI * 2); ctx.fill(); break;
      case 'closed':
        ctx.beginPath(); ctx.moveTo(26, ey + 1); ctx.quadraticCurveTo(29, ey + 3, 32, ey + 1); ctx.moveTo(40, ey + 1); ctx.quadraticCurveTo(43, ey + 3, 46, ey + 1); ctx.stroke(); break;
      case 'happy':
        ctx.beginPath(); ctx.moveTo(26, ey + 1); ctx.quadraticCurveTo(29, ey - 3.5, 32, ey + 1); ctx.moveTo(40, ey + 1); ctx.quadraticCurveTo(43, ey - 3.5, 46, ey + 1); ctx.stroke(); break;
      case 'x':
        ctx.strokeStyle = p.bad!; ctx.lineWidth = 2.2;
        ctx.beginPath();
        for (const cx of [29, 43]) { ctx.moveTo(cx - 3, ey - 3); ctx.lineTo(cx + 3, ey + 3); ctx.moveTo(cx + 3, ey - 3); ctx.lineTo(cx - 3, ey + 3); }
        ctx.stroke(); break;
    }
    // mouth
    ctx.strokeStyle = 'rgba(255,255,255,0.75)'; ctx.lineWidth = 1.6;
    const my = 31.5 + headDy;
    ctx.beginPath();
    if (d.mouth === 'smile') { ctx.moveTo(33, my); ctx.quadraticCurveTo(36, my + 2.4, 39, my); }
    else if (d.mouth === 'frown') { ctx.moveTo(33, my + 1.5); ctx.quadraticCurveTo(36, my - 1, 39, my + 1.5); }
    else if (d.mouth === 'open') { ctx.ellipse(36, my + 0.5, 2, 1.6, 0, 0, Math.PI * 2); ctx.fillStyle = 'rgba(255,255,255,0.75)'; ctx.fill(); }
    else { ctx.moveTo(34, my + 0.5); ctx.lineTo(38, my + 0.5); }
    ctx.stroke();
    // chest light
    ctx.beginPath(); ctx.arc(36, 50.5, 2.6, 0, Math.PI * 2); ctx.fillStyle = p.accent!; ctx.fill();
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Shared helpers for birds and animals
// ---------------------------------------------------------------------------

const INK = '#283044';
const BAD = '#ff5d6c';
const CHEEK = 'rgba(255,128,150,0.42)';
type Ctx = CanvasRenderingContext2D;

function ell(ctx: Ctx, cx: number, cy: number, rx: number, ry: number, rot = 0) {
  ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, rot, 0, Math.PI * 2);
}
function poly(ctx: Ctx, pts: number[]) {
  ctx.beginPath(); ctx.moveTo(pts[0], pts[1]);
  for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
  ctx.closePath();
}
function paint(ctx: Ctx, color: string) { ctx.fillStyle = color; ctx.fill(); }
/** Mirror an x coordinate about the sprite's vertical centre line. */
const mx = (x: number) => 72 - x;

/** Wing or flipper hinged at (sx, sy); `deg` is measured from hanging straight down, positive = outward. */
function wing(ctx: Ctx, sx: number, sy: number, deg: number, side: -1 | 1, len: number, wid: number, p: Partial<Palette>) {
  const a = (deg * Math.PI) / 180;
  const dx = side * Math.sin(a), dy = Math.cos(a);
  ell(ctx, sx + dx * len * 0.45, sy + dy * len * 0.45, wid / 2, len / 2, -side * a);
  fillStroke(ctx, p);
}

/** Curved limb or tail through three points, outlined like `capsule`. */
function curve(ctx: Ctx, pts: [number, number][], width: number, p: Partial<Palette>) {
  ctx.lineCap = 'round';
  const path = () => { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); ctx.quadraticCurveTo(pts[1][0], pts[1][1], pts[2][0], pts[2][1]); };
  path(); ctx.strokeStyle = p.stroke!; ctx.lineWidth = width + 3; ctx.stroke();
  path(); ctx.strokeStyle = p.body!; ctx.lineWidth = width; ctx.stroke();
}

function eyePair(ctx: Ctx, e: Eyes, cx: number, dx: number, y: number, r: number, color = INK) {
  ctx.save();
  ctx.lineCap = 'round';
  for (const x of [cx - dx, cx + dx]) {
    switch (e) {
      case 'open':
        ell(ctx, x, y, r * 0.9, r); paint(ctx, color);
        ell(ctx, x + r * 0.3, y - r * 0.36, r * 0.32, r * 0.32); paint(ctx, '#ffffff'); break;
      case 'up':
        ell(ctx, x + r * 0.2, y - r * 0.5, r * 0.82, r * 0.88); paint(ctx, color);
        ell(ctx, x + r * 0.45, y - r * 0.85, r * 0.3, r * 0.3); paint(ctx, '#ffffff'); break;
      case 'closed':
        ctx.beginPath(); ctx.moveTo(x - r, y); ctx.quadraticCurveTo(x, y + r * 0.9, x + r, y);
        ctx.strokeStyle = color; ctx.lineWidth = Math.max(1.4, r * 0.5); ctx.stroke(); break;
      case 'happy':
        ctx.beginPath(); ctx.moveTo(x - r, y + r * 0.35); ctx.quadraticCurveTo(x, y - r * 1.1, x + r, y + r * 0.35);
        ctx.strokeStyle = color; ctx.lineWidth = Math.max(1.4, r * 0.5); ctx.stroke(); break;
      case 'x':
        ctx.beginPath();
        ctx.moveTo(x - r * 0.85, y - r * 0.85); ctx.lineTo(x + r * 0.85, y + r * 0.85);
        ctx.moveTo(x + r * 0.85, y - r * 0.85); ctx.lineTo(x - r * 0.85, y + r * 0.85);
        ctx.strokeStyle = BAD; ctx.lineWidth = Math.max(1.6, r * 0.55); ctx.stroke(); break;
    }
  }
  ctx.restore();
}

function cheeks(ctx: Ctx, y: number, dx: number) {
  ell(ctx, 36 - dx, y, 2.9, 1.9); paint(ctx, CHEEK);
  ell(ctx, 36 + dx, y, 2.9, 1.9); paint(ctx, CHEEK);
}

interface LegSpec { dx: number; top: number; color: string; style: 'toes' | 'webbed' | 'flat' | 'none'; w?: number }

/** Thin bird legs and feet in the detail layer; one foot lifts while walking. */
function birdFeet(ctx: Ctx, d: PoseDef, l: LegSpec) {
  if (l.style === 'none') return;
  const lift = d.legs === 'stand' ? [0, 0] : d.legs === 'stepA' ? [0, 2.6] : [2.6, 0];
  const shift = d.legs === 'stand' ? [0, 0] : d.legs === 'stepA' ? [-1.5, 1] : [-1, 1.5];
  ctx.save();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.strokeStyle = l.color; ctx.fillStyle = l.color;
  for (const i of [0, 1]) {
    const x = 36 + (i ? 1 : -1) * l.dx + shift[i];
    const y = 68 - lift[i];
    if (l.top < y - 2) { ctx.beginPath(); ctx.moveTo(x, l.top); ctx.lineTo(x, y - 1.2); ctx.lineWidth = l.w ?? 1.9; ctx.stroke(); }
    if (l.style === 'toes') {
      ctx.beginPath();
      ctx.moveTo(x, y - 1.6); ctx.lineTo(x - 3.3, y);
      ctx.moveTo(x, y - 1.6); ctx.lineTo(x, y + 0.4);
      ctx.moveTo(x, y - 1.6); ctx.lineTo(x + 3.3, y);
      ctx.lineWidth = 1.7; ctx.stroke();
    } else if (l.style === 'webbed') {
      poly(ctx, [x, y - 3.2, x - 4.6, y + 0.3, x + 4.6, y + 0.3]);
      ctx.lineWidth = 1.6; ctx.stroke(); ctx.fill();
    } else {
      ell(ctx, x, y - 1.2, 5.2, 2.4); ctx.fill();
    }
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Birds
// ---------------------------------------------------------------------------

interface BirdSpec {
  natural: string;
  /** One rounded shape for head and body (owl, penguin, chick)... */
  blob?: [number, number, number, number];
  /** ...or a separate body ellipse and head circle. */
  body?: [number, number, number, number];
  head?: [number, number, number];
  /** Left shoulder x, y, wing length, wing width. The right wing is mirrored. */
  wing: [number, number, number, number];
  /** Eye centre y, half-spacing, radius, and optional centre x. */
  eyes: [number, number, number, number?];
  eyeColor?: string;
  legs: LegSpec;
  cheeks?: [number, number];
  /** Body layer, drawn before the body: tails, crests, tufts, long legs. */
  behind?: (ctx: Ctx, p: Partial<Palette>, d: PoseDef) => void;
  /** Detail layer beneath the eyes: bellies, face patches. */
  under?: (ctx: Ctx, d: PoseDef) => void;
  /** Detail layer above the eyes: beaks. */
  over: (ctx: Ctx, d: PoseDef) => void;
}

/** Small cone beak, opening into two halves. */
function coneBeak(ctx: Ctx, d: PoseDef, y: number, w: number, h: number, color: string, lower = color) {
  if (d.mouth === 'open') {
    poly(ctx, [36 - w, y - 0.3, 36 + w, y - 0.3, 36, y + h * 0.6]); paint(ctx, color);
    poly(ctx, [36 - w * 0.8, y + h * 0.75, 36 + w * 0.8, y + h * 0.75, 36, y + h * 1.3]); paint(ctx, lower);
  } else {
    poly(ctx, [36 - w, y, 36 + w, y, 36, y + h]); paint(ctx, color);
  }
}

const BIRDS: Partial<Record<SpriteKind, BirdSpec>> = {
  owl: {
    natural: '#a47b57',
    blob: [36, 40, 21, 24],
    wing: [17.5, 41, 20, 10],
    eyes: [30, 7.2, 3.6],
    legs: { dx: 6, top: 62, color: '#e9a23b', style: 'toes' },
    behind: (ctx, p) => {
      poly(ctx, [17.5, 30, 18, 9, 29, 19.5]); fillStroke(ctx, p);
      poly(ctx, [mx(17.5), 30, mx(18), 9, mx(29), 19.5]); fillStroke(ctx, p);
    },
    under: (ctx) => {
      ell(ctx, 36, 51, 12, 11); paint(ctx, '#f3e5cc');
      ctx.strokeStyle = '#c9ab82'; ctx.lineWidth = 1.3; ctx.lineCap = 'round';
      for (const [x, y] of [[31, 47], [41, 47], [36, 52], [31, 56.5], [41, 56.5]]) {
        ctx.beginPath(); ctx.moveTo(x - 2, y - 1); ctx.lineTo(x, y + 0.7); ctx.lineTo(x + 2, y - 1); ctx.stroke();
      }
      ell(ctx, 28.8, 30, 8.2, 8.2); paint(ctx, '#f3e5cc');
      ell(ctx, 43.2, 30, 8.2, 8.2); paint(ctx, '#f3e5cc');
    },
    over: (ctx, d) => coneBeak(ctx, d, 35, 2.6, 5, '#e9a23b', '#c8862a'),
  },
  penguin: {
    natural: '#3b4561',
    blob: [36, 39, 19, 26],
    wing: [18.5, 39, 21, 7],
    eyes: [27.5, 5.6, 2.7],
    legs: { dx: 7, top: 64, color: '#ff9f40', style: 'flat' },
    cheeks: [33, 10.5],
    under: (ctx) => {
      ell(ctx, 36, 47.5, 13.5, 16.5); paint(ctx, '#ffffff');
      ell(ctx, 30.2, 28.5, 7.4, 7.8); paint(ctx, '#ffffff');
      ell(ctx, 41.8, 28.5, 7.4, 7.8); paint(ctx, '#ffffff');
    },
    over: (ctx, d) => coneBeak(ctx, d, 32.4, 3.2, 4.2, '#ff9f40', '#f08a2a'),
  },
  duck: {
    natural: '#ffd447',
    body: [36, 51, 20, 13],
    head: [36, 26, 14],
    wing: [18.5, 48, 15, 9],
    eyes: [24.5, 5.6, 2.7],
    legs: { dx: 7, top: 63, color: '#ff9533', style: 'webbed' },
    cheeks: [30.5, 9.8],
    behind: (ctx, p) => { ell(ctx, 38, 12.5, 2.8, 4.4, 0.4); fillStroke(ctx, p); },
    over: (ctx, d) => {
      if (d.mouth === 'open') {
        ell(ctx, 36, 30.6, 7, 2.6); paint(ctx, '#ff9533');
        ell(ctx, 36, 34.8, 5.6, 2.2); paint(ctx, '#e57b1f');
      } else {
        ell(ctx, 36, 31.5, 7.4, 3.4); paint(ctx, '#ff9533');
        ctx.beginPath(); ctx.moveTo(30.4, 31.6); ctx.quadraticCurveTo(36, 33.2, 41.6, 31.6);
        ctx.strokeStyle = '#d9711c'; ctx.lineWidth = 1; ctx.stroke();
      }
    },
  },
  parrot: {
    natural: '#3fbf6a',
    body: [36, 48, 15, 15],
    head: [36, 25, 14.5],
    wing: [22.5, 44, 19, 10],
    eyes: [24, 6.5, 2.4],
    legs: { dx: 5.5, top: 62, color: '#7d8597', style: 'toes' },
    behind: (ctx, p) => {
      ell(ctx, 32.8, 62, 3.4, 9, 0.18); fillStroke(ctx, p);
      ell(ctx, 39.2, 62, 3.4, 9, -0.18); fillStroke(ctx, p);
      ell(ctx, 33, 11, 2.6, 5.4, -0.45); fillStroke(ctx, p);
      ell(ctx, 38.5, 10.2, 2.6, 5.8, 0.25); fillStroke(ctx, p);
    },
    under: (ctx) => {
      ell(ctx, 29.5, 24, 5.8, 6.4); paint(ctx, '#ffffff');
      ell(ctx, 42.5, 24, 5.8, 6.4); paint(ctx, '#ffffff');
    },
    over: (ctx, d) => {
      const o = d.mouth === 'open' ? 2 : 0;
      ell(ctx, 36, 33.4 + o, 3.2, 2.6); paint(ctx, '#3a3f4d');
      ctx.beginPath(); ctx.moveTo(31.6, 28.6); ctx.quadraticCurveTo(36, 25.6, 40.4, 28.6);
      ctx.quadraticCurveTo(40.2, 34.4, 36, 37.6); ctx.quadraticCurveTo(31.8, 34.4, 31.6, 28.6);
      paint(ctx, '#f1e2c3');
    },
  },
  toucan: {
    natural: '#2f3446',
    body: [36, 47, 16, 17],
    head: [36, 24, 13.5],
    wing: [21.5, 44, 18, 10],
    eyes: [21.5, 6.4, 2.2],
    legs: { dx: 6, top: 63, color: '#6f8fb8', style: 'toes' },
    behind: (ctx, p) => { ell(ctx, 36, 63, 6.5, 6); fillStroke(ctx, p); },
    under: (ctx) => {
      ell(ctx, 36, 40, 11, 7.5); paint(ctx, '#fff4b8');
      ell(ctx, 29.6, 21.5, 4.4, 4.4); paint(ctx, '#62c6f2');
      ell(ctx, 42.4, 21.5, 4.4, 4.4); paint(ctx, '#62c6f2');
    },
    over: (ctx, d) => {
      const open = d.mouth === 'open';
      if (open) { ell(ctx, 36, 38, 5.2, 4); paint(ctx, '#e8792a'); }
      ell(ctx, 36, open ? 30 : 31, 7.6, 8.6); paint(ctx, '#ffa53b');
      ell(ctx, 36, open ? 25.6 : 26.4, 6.6, 3.4); paint(ctx, '#ffd84d');
      ell(ctx, 36, open ? 41 : 38.2, 3, 2.2); paint(ctx, '#2b2f3a');
    },
  },
  flamingo: {
    natural: '#ff8fb3',
    body: [36, 40, 15, 10.5],
    head: [35, 14.5, 8.5],
    wing: [23.5, 38, 14, 8],
    eyes: [13.5, 3.4, 1.9, 35],
    legs: { dx: 0, top: 0, color: '', style: 'none' },
    behind: (ctx, p, d) => {
      // Legs share the plumage tint; standing on one leg when still.
      if (d.legs === 'stand') {
        capsule(ctx, 33.5, 48, 33.5, 68, 2.4, p);
        capsule(ctx, 38.5, 48, 42, 56.5, 2.4, p);
        capsule(ctx, 42, 56.5, 37.5, 58.5, 2.4, p);
      } else {
        const a = d.legs === 'stepA';
        capsule(ctx, 33.5, 48, a ? 30.5 : 33, a ? 68 : 65.5, 2.4, p);
        capsule(ctx, 38.5, 48, a ? 39 : 41.5, a ? 65.5 : 68, 2.4, p);
      }
      capsule(ctx, 38, 33, 35.5, 18, 5, p);
    },
    over: (ctx, d) => {
      const o = d.mouth === 'open' ? 0.8 : 0;
      ctx.beginPath(); ctx.moveTo(32.4, 17.4); ctx.lineTo(37.6, 17.4);
      ctx.quadraticCurveTo(37.4, 21, 35 + o, 24.6); ctx.quadraticCurveTo(33, 21.4, 32.4, 17.4);
      paint(ctx, '#fbf3ea');
      ell(ctx, 35 + o * 0.6, 23, 1.8, 2); paint(ctx, '#2b2f3a');
    },
  },
  chick: {
    natural: '#ffe066',
    blob: [36, 48, 18, 17.5],
    wing: [19.5, 48, 11, 7.5],
    eyes: [44, 6.2, 2.6],
    legs: { dx: 5, top: 64.5, color: '#ff9f40', style: 'toes' },
    cheeks: [49.5, 11],
    behind: (ctx, p) => {
      ell(ctx, 32.4, 30.5, 2, 4.6, -0.5); fillStroke(ctx, p);
      ell(ctx, 36, 29.4, 2.1, 5.2); fillStroke(ctx, p);
      ell(ctx, 39.6, 30.5, 2, 4.6, 0.5); fillStroke(ctx, p);
    },
    over: (ctx, d) => coneBeak(ctx, d, 47.8, 2.8, 4.2, '#ff9f40', '#f08a2a'),
  },
  robin: {
    natural: '#8b7869',
    body: [36, 47, 16, 16.5],
    head: [36, 25, 13.5],
    wing: [21.5, 45, 17, 9],
    eyes: [24, 5.6, 2.5],
    legs: { dx: 5.5, top: 62.5, color: '#9a8478', style: 'toes' },
    behind: (ctx, p) => { ell(ctx, 36, 62.5, 7, 6.5); fillStroke(ctx, p); },
    under: (ctx) => {
      ell(ctx, 36, 36, 9, 5); paint(ctx, '#ff8a4c');
      ell(ctx, 36, 46.5, 11.5, 12); paint(ctx, '#ff8a4c');
      ell(ctx, 36, 57, 7.5, 4.5); paint(ctx, '#fff2e6');
    },
    over: (ctx, d) => coneBeak(ctx, d, 29, 2.4, 4, '#3d3a44'),
  },
  crow: {
    natural: '#33374a',
    body: [36, 47, 15, 16],
    head: [36, 24.5, 13.5],
    wing: [22, 44, 20, 10],
    eyes: [23.5, 5.8, 2.4],
    legs: { dx: 5.5, top: 62, color: '#4a4f5f', style: 'toes' },
    behind: (ctx, p) => { poly(ctx, [30, 58, 42, 58, 39.5, 71, 32.5, 71]); fillStroke(ctx, p); },
    under: (ctx) => {
      ctx.beginPath(); ctx.arc(36, 24.5, 10.5, -2.6, -1.2);
      ctx.strokeStyle = 'rgba(160,185,255,0.35)'; ctx.lineWidth = 1.6; ctx.lineCap = 'round'; ctx.stroke();
      ell(ctx, 30.2, 23.5, 3.8, 3.9); paint(ctx, '#ffffff');
      ell(ctx, 41.8, 23.5, 3.8, 3.9); paint(ctx, '#ffffff');
    },
    over: (ctx, d) => coneBeak(ctx, d, 27.6, 3.4, 9.2, '#5a6070', '#474c5b'),
  },
  bluejay: {
    natural: '#4f8ef0',
    body: [36, 47, 15.5, 16.5],
    head: [36, 25, 13.5],
    wing: [21.5, 45, 18, 9],
    eyes: [24.5, 5.4, 2.4],
    legs: { dx: 5.5, top: 62.5, color: '#5d6476', style: 'toes' },
    behind: (ctx, p) => {
      ctx.beginPath(); ctx.moveTo(29, 15); ctx.quadraticCurveTo(34, 3, 43, 2.5); ctx.quadraticCurveTo(40, 9, 42, 15); ctx.closePath();
      fillStroke(ctx, p);
      ell(ctx, 36, 62, 6, 8); fillStroke(ctx, p);
    },
    under: (ctx) => {
      ell(ctx, 36, 28, 10, 7.5); paint(ctx, '#ffffff');
      ell(ctx, 36, 51, 10.5, 10.5); paint(ctx, '#eef3fb');
      ctx.beginPath(); ctx.arc(36, 28, 10.5, 0.2 * Math.PI, 0.8 * Math.PI);
      ctx.strokeStyle = '#2b2f3a'; ctx.lineWidth = 1.7; ctx.lineCap = 'round'; ctx.stroke();
    },
    over: (ctx, d) => coneBeak(ctx, d, 29.6, 2.4, 4, '#2f3340'),
  },
  eagle: {
    // Bonelli's eagle: dark brown above, streaked white front, yellow cere and feet, feathered legs.
    natural: '#6e4b34',
    body: [36, 47, 15.5, 16.5],
    head: [36, 24, 13.5],
    wing: [21.5, 44, 21, 10.5],
    eyes: [23.5, 6, 2.3],
    legs: { dx: 5.5, top: 62, color: '#f2c23a', style: 'toes', w: 2.4 },
    behind: (ctx, p) => { poly(ctx, [31, 56, 41, 56, 43.5, 66, 28.5, 66]); fillStroke(ctx, p); },
    under: (ctx) => {
      ell(ctx, 36, 47.5, 11, 12.5); paint(ctx, '#fbf6ee');
      ctx.fillStyle = '#6a4a35';
      for (const [x, y] of [[31, 42], [36, 40.5], [41, 42], [33.5, 47], [38.5, 47], [31, 52], [36, 52.5], [41, 52]]) {
        ell(ctx, x, y, 0.9, 1.9); ctx.fill();
      }
      ell(ctx, 30.5, 59, 4.6, 4.2); paint(ctx, '#f1e8da');
      ell(ctx, 41.5, 59, 4.6, 4.2); paint(ctx, '#f1e8da');
      ell(ctx, 30, 23.5, 3.5, 3.5); paint(ctx, '#f0a73a');
      ell(ctx, 42, 23.5, 3.5, 3.5); paint(ctx, '#f0a73a');
    },
    over: (ctx, d) => {
      // Stern brow ridge, then a hooked bill with a yellow cere.
      ctx.strokeStyle = '#3e2a1e'; ctx.lineWidth = 1.8; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(25.6, 19); ctx.lineTo(33.2, 20.6); ctx.moveTo(46.4, 19); ctx.lineTo(38.8, 20.6); ctx.stroke();
      if (d.mouth === 'open') { ell(ctx, 36, 36.6, 2.8, 2.4); paint(ctx, '#9b3d3d'); }
      const t = d.mouth === 'open' ? -1.2 : 0;
      ctx.beginPath(); ctx.moveTo(32.4, 29.6); ctx.lineTo(39.6, 29.6);
      ctx.quadraticCurveTo(39.8, 34.6, 36, 37.8 + t); ctx.quadraticCurveTo(32.2, 34.6, 32.4, 29.6);
      paint(ctx, '#5d6170');
      ell(ctx, 36, 36.4 + t, 1.3, 1.5); paint(ctx, '#2b2f3a');
      ell(ctx, 36, 29.4, 3.9, 1.9); paint(ctx, '#f2c23a');
    },
  },
  galah: {
    // Galah: grey wings and back, rose face and chest, pale pink crown and crest.
    natural: '#a3a8b6',
    body: [36, 48, 15, 15],
    head: [36, 25, 14],
    wing: [22.5, 44, 19, 10],
    eyes: [25, 6.2, 2.3],
    legs: { dx: 5.5, top: 62, color: '#8b90a0', style: 'toes' },
    behind: (ctx, p) => { ell(ctx, 36, 62, 6, 8); fillStroke(ctx, p); },
    under: (ctx) => {
      ell(ctx, 36, 47.5, 11.5, 13); paint(ctx, '#ec7c9f');
      ell(ctx, 36, 29, 12.6, 10); paint(ctx, '#ec7c9f');
      ell(ctx, 36, 15.6, 10, 5.6); paint(ctx, '#f9d3df');
      ell(ctx, 31.5, 10, 2.4, 4.6, -0.5); paint(ctx, '#f9d3df');
      ell(ctx, 36, 8.6, 2.5, 5); paint(ctx, '#f9d3df');
      ell(ctx, 40.5, 10, 2.4, 4.6, 0.5); paint(ctx, '#f9d3df');
      ell(ctx, 29.8, 25, 3.7, 3.7); paint(ctx, '#f6dde3');
      ell(ctx, 42.2, 25, 3.7, 3.7); paint(ctx, '#f6dde3');
    },
    over: (ctx, d) => {
      const o = d.mouth === 'open' ? 2 : 0;
      ell(ctx, 36, 34.4 + o, 2.8, 2.2); paint(ctx, '#d9ccb6');
      ctx.beginPath(); ctx.moveTo(32.4, 29.6); ctx.quadraticCurveTo(36, 27, 39.6, 29.6);
      ctx.quadraticCurveTo(39.4, 34.4, 36, 37.2); ctx.quadraticCurveTo(32.6, 34.4, 32.4, 29.6);
      paint(ctx, '#f1e8d8');
    },
  },
  woodcock: {
    // American woodcock: plump and buff, big eyes set high and wide, barred crown, long straight bill.
    natural: '#a9825b',
    blob: [36, 43, 18.5, 23],
    wing: [18.5, 45, 17, 9],
    eyes: [29, 8.6, 3],
    legs: { dx: 5, top: 64, color: '#d4a58f', style: 'toes' },
    under: (ctx) => {
      ell(ctx, 36, 55, 11.5, 9.5); paint(ctx, '#e9c497');
      // buff face, with black bars across the crown and a dark stripe from eye to bill
      ell(ctx, 36, 31.5, 12.5, 8.5); paint(ctx, '#d8b48a');
      ctx.fillStyle = '#4b3626';
      ell(ctx, 36, 21.6, 6.4, 1.7); ctx.fill();
      ell(ctx, 36, 25.6, 8.2, 1.7); ctx.fill();
      ctx.strokeStyle = 'rgba(75,54,38,0.75)'; ctx.lineCap = 'round'; ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(30.4, 31.5); ctx.lineTo(34, 33); ctx.moveTo(41.6, 31.5); ctx.lineTo(38, 33);
      ctx.moveTo(26.6, 33.6); ctx.lineTo(25.6, 37.2); ctx.moveTo(45.4, 33.6); ctx.lineTo(46.4, 37.2);
      ctx.stroke();
    },
    over: (ctx, d) => {
      const bill = (pts: number[]) => {
        poly(ctx, pts); ctx.fillStyle = '#c08b70'; ctx.fill();
        ctx.strokeStyle = '#7d5a47'; ctx.lineWidth = 0.9; ctx.stroke();
      };
      if (d.mouth === 'open') {
        bill([33.6, 32, 35.8, 32, 34.2, 48]);
        bill([36.2, 32, 38.4, 32, 37.8, 48]);
      } else {
        bill([33.8, 32, 38.2, 32, 36.9, 48, 35.1, 48]);
        ell(ctx, 36, 47.2, 0.95, 1.4); paint(ctx, '#4b3626');
      }
    },
  },
  'little-penguin': {
    // Little (fairy) penguin: small, slate-blue above, white from the throat down, dark bill, pale eyes, pink feet.
    natural: '#5b7fa6',
    blob: [36, 45, 16.5, 21],
    wing: [20.5, 43, 17, 6],
    eyes: [31.5, 5.6, 2.1],
    legs: { dx: 6, top: 64, color: '#f0bfb6', style: 'flat' },
    under: (ctx) => {
      ctx.beginPath(); ctx.moveTo(25.5, 40);
      ctx.quadraticCurveTo(36, 33, 46.5, 40);
      ctx.quadraticCurveTo(50, 55, 44, 64.5); ctx.quadraticCurveTo(36, 67, 28, 64.5);
      ctx.quadraticCurveTo(22, 55, 25.5, 40);
      paint(ctx, '#ffffff');
      ell(ctx, 30.4, 31.5, 3.2, 3.2); paint(ctx, '#dfe6ee');
      ell(ctx, 41.6, 31.5, 3.2, 3.2); paint(ctx, '#dfe6ee');
    },
    over: (ctx, d) => coneBeak(ctx, d, 34.6, 2.6, 4.8, '#3a3f4d', '#2b2f3a'),
  },
  quail: {
    // Stubble quail: small and plump, brown with pale streaks, cinnamon throat, dark breast patch, pale brows.
    natural: '#9a7550',
    body: [36, 50, 17, 14],
    head: [36, 30, 11],
    wing: [20, 48, 14, 8],
    eyes: [29.5, 5, 2.2],
    legs: { dx: 5, top: 63, color: '#e2b9a0', style: 'toes' },
    under: (ctx) => {
      ell(ctx, 36, 38, 7.5, 4.2); paint(ctx, '#d98a4e');
      ell(ctx, 36, 48, 3.4, 5.4); paint(ctx, '#3d2f25');
      ctx.fillStyle = '#f0dfbf';
      for (const [x, y, r] of [[28, 44, 0.3], [44, 44, -0.3], [26.5, 50, 0.15], [45.5, 50, -0.15], [30.5, 51, 0.1], [41.5, 51, -0.1], [29, 56.5, 0], [43, 56.5, 0], [36, 57, 0]]) {
        ell(ctx, x, y, 0.9, 2.4, r); ctx.fill();
      }
      ctx.strokeStyle = '#f3e6c8'; ctx.lineCap = 'round'; ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(33.6, 26); ctx.quadraticCurveTo(30, 25, 26, 27.2);
      ctx.moveTo(38.4, 26); ctx.quadraticCurveTo(42, 25, 46, 27.2);
      ctx.moveTo(36, 20); ctx.lineTo(36, 24.5);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(61,47,37,0.7)'; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(29, 32.6); ctx.lineTo(27.4, 35.6); ctx.moveTo(43, 32.6); ctx.lineTo(44.6, 35.6); ctx.stroke();
    },
    over: (ctx, d) => coneBeak(ctx, d, 32, 2.2, 3.4, '#4a3f3a'),
  },
  swan: {
    // Mute swan: white, long neck, orange bill with a black knob and black face patch, dark webbed feet.
    natural: '#f4f2ee',
    body: [36, 50, 18.5, 12.5],
    head: [36, 16.5, 9.5],
    wing: [20, 46, 18, 10],
    eyes: [14.5, 5.4, 1.8],
    legs: { dx: 6.5, top: 61, color: '#3a3f4d', style: 'webbed' },
    behind: (ctx, p) => {
      capsule(ctx, 37.5, 42, 36, 20, 8, p);
      poly(ctx, [36, 58, 26, 52, 46, 52]); fillStroke(ctx, p);
    },
    under: (ctx) => {
      ctx.fillStyle = '#2b2f3a';
      poly(ctx, [31.6, 16, 34.4, 18.4, 33.8, 20.4]); ctx.fill();
      poly(ctx, [40.4, 16, 37.6, 18.4, 38.2, 20.4]); ctx.fill();
    },
    over: (ctx, d) => {
      const o = d.mouth === 'open' ? 1.6 : 0;
      if (o) { ell(ctx, 36, 26.6, 2.3, 2.1); paint(ctx, '#2b2f3a'); }
      ctx.beginPath(); ctx.moveTo(33.6, 19.4); ctx.lineTo(38.4, 19.4);
      ctx.quadraticCurveTo(38.6, 24, 36, 27.8 - o); ctx.quadraticCurveTo(33.4, 24, 33.6, 19.4);
      paint(ctx, '#f28a2e');
      ell(ctx, 36, 27 - o, 1.3, 1); paint(ctx, '#2b2f3a');
      ell(ctx, 36, 19, 2.4, 1.8); paint(ctx, '#2b2f3a');
    },
  },
  woodpecker: {
    // Black woodpecker: all black, red crown, pale eyes, long ivory chisel bill, stiff pointed tail.
    natural: '#2b2d36',
    body: [36, 47, 15, 16.5],
    head: [36, 24, 13.5],
    wing: [21.5, 44, 20, 10],
    eyes: [24.5, 6, 2],
    legs: { dx: 5.5, top: 62, color: '#6b7183', style: 'toes' },
    behind: (ctx, p) => { poly(ctx, [31.5, 57, 40.5, 57, 38.4, 69.5, 36, 72.5, 33.6, 69.5]); fillStroke(ctx, p); },
    under: (ctx) => {
      // red crown with a slight crest peak
      ctx.beginPath(); ctx.moveTo(26.4, 17.6);
      ctx.quadraticCurveTo(28, 9.6, 34.4, 4.6); ctx.quadraticCurveTo(37.4, 7, 38.6, 10.6);
      ctx.quadraticCurveTo(44.6, 12.4, 45.6, 17.6); ctx.quadraticCurveTo(36, 13.8, 26.4, 17.6);
      paint(ctx, '#e0343c');
      ell(ctx, 30, 24.5, 3.3, 3.3); paint(ctx, '#f1ead2');
      ell(ctx, 42, 24.5, 3.3, 3.3); paint(ctx, '#f1ead2');
    },
    over: (ctx, d) => {
      coneBeak(ctx, d, 28.8, 2.6, 9, '#e6dcc0', '#cdc2a3');
      if (d.mouth !== 'open') { poly(ctx, [34.9, 34.6, 37.1, 34.6, 36, 37.8]); paint(ctx, '#7d7766'); }
    },
  },
};

function drawBird(ctx: Ctx, sp: BirdSpec, pose: Pose, layer: 'body' | 'detail' | 'all', p: Partial<Palette>) {
  const d = POSES[pose];
  ctx.save();
  ctx.scale(UNIT, UNIT);
  ctx.lineJoin = 'round';
  if (layer !== 'detail') {
    sp.behind?.(ctx, p, d);
    if (sp.blob) { ell(ctx, sp.blob[0], sp.blob[1], sp.blob[2], sp.blob[3]); fillStroke(ctx, p); }
    if (sp.body) { ell(ctx, sp.body[0], sp.body[1], sp.body[2], sp.body[3]); fillStroke(ctx, p); }
    const [sx, sy, len, wid] = sp.wing;
    wing(ctx, sx, sy, d.armL, -1, len, wid, p);
    wing(ctx, mx(sx), sy, d.armR, 1, len, wid, p);
    if (sp.head) { ell(ctx, sp.head[0], sp.head[1], sp.head[2], sp.head[2]); fillStroke(ctx, p); }
  }
  if (layer !== 'body') {
    birdFeet(ctx, d, sp.legs);
    sp.under?.(ctx, d);
    const [ey, edx, er, ecx] = sp.eyes;
    eyePair(ctx, d.eyes, ecx ?? 36, edx, ey, er, sp.eyeColor);
    if (sp.cheeks) cheeks(ctx, sp.cheeks[0], sp.cheeks[1]);
    sp.over(ctx, d);
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Animals: the robot's limbs with a furry head
// ---------------------------------------------------------------------------

interface CritterSpec {
  natural: string;
  tail?: (ctx: Ctx, p: Partial<Palette>) => void;
  /** Body layer behind the head: ears, eye bumps. */
  ears?: (ctx: Ctx, p: Partial<Palette>) => void;
  head: (ctx: Ctx, p: Partial<Palette>) => void;
  /** Detail layer beneath the eyes. */
  face: (ctx: Ctx, d: PoseDef) => void;
  eyes: [number, number, number];
  cheeks?: [number, number];
  /** Detail layer above the eyes: nose, mouth, whiskers. */
  after: (ctx: Ctx, d: PoseDef) => void;
}

const MOUTH_INK = '#5f5257';

const CRITTERS: Partial<Record<SpriteKind, CritterSpec>> = {
  cat: {
    natural: '#f4a259',
    tail: (ctx, p) => curve(ctx, [[47, 56], [61, 57], [59, 41]], 5, p),
    ears: (ctx, p) => {
      poly(ctx, [15.5, 22, 18, 5, 30, 12]); fillStroke(ctx, p);
      poly(ctx, [mx(15.5), 22, mx(18), 5, mx(30), 12]); fillStroke(ctx, p);
    },
    head: (ctx, p) => { rr(ctx, 13, 9, 46, 33, 16); fillStroke(ctx, p); },
    face: (ctx) => {
      poly(ctx, [19.5, 14.5, 19.8, 9, 25, 12]); paint(ctx, '#ffb6c4');
      poly(ctx, [mx(19.5), 14.5, mx(19.8), 9, mx(25), 12]); paint(ctx, '#ffb6c4');
      ctx.strokeStyle = 'rgba(0,0,0,0.14)'; ctx.lineWidth = 2; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(36, 10.5); ctx.lineTo(36, 15); ctx.moveTo(31, 11); ctx.lineTo(31.8, 14.5); ctx.moveTo(41, 11); ctx.lineTo(40.2, 14.5); ctx.stroke();
      ell(ctx, 36, 33, 7.5, 5.2); paint(ctx, '#fff6ec');
      ell(ctx, 36, 50, 6, 5); paint(ctx, '#fff6ec');
    },
    eyes: [25, 8, 3.2],
    cheeks: [31.5, 13],
    after: (ctx, d) => {
      poly(ctx, [34.2, 30.4, 37.8, 30.4, 36, 32.6]); paint(ctx, '#ff8fa3');
      ctx.strokeStyle = MOUTH_INK; ctx.lineWidth = 1.2; ctx.lineCap = 'round';
      if (d.mouth === 'open') { ell(ctx, 36, 35.2, 1.8, 1.6); paint(ctx, MOUTH_INK); }
      else {
        ctx.beginPath();
        if (d.mouth === 'frown') { ctx.moveTo(33.6, 36); ctx.quadraticCurveTo(36, 33.8, 38.4, 36); }
        else { ctx.moveTo(33.4, 33.6); ctx.quadraticCurveTo(34.7, 35.6, 36, 33.4); ctx.quadraticCurveTo(37.3, 35.6, 38.6, 33.6); }
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(80,70,90,0.4)'; ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(27, 32); ctx.lineTo(17, 30.5); ctx.moveTo(27, 34); ctx.lineTo(17.5, 35.5);
      ctx.moveTo(45, 32); ctx.lineTo(55, 30.5); ctx.moveTo(45, 34); ctx.lineTo(54.5, 35.5);
      ctx.stroke();
    },
  },
  fox: {
    natural: '#f2843f',
    tail: (ctx, p) => { ell(ctx, 56, 52, 7.5, 14, 0.6); fillStroke(ctx, p); },
    ears: (ctx, p) => {
      poly(ctx, [13.5, 23, 15, 2.5, 30, 11]); fillStroke(ctx, p);
      poly(ctx, [mx(13.5), 23, mx(15), 2.5, mx(30), 11]); fillStroke(ctx, p);
    },
    head: (ctx, p) => { rr(ctx, 13, 9, 46, 33, 16); fillStroke(ctx, p); },
    face: (ctx) => {
      poly(ctx, [14.6, 9.4, 15, 2.5, 20.4, 5.6]); paint(ctx, '#3b2f30');
      poly(ctx, [mx(14.6), 9.4, mx(15), 2.5, mx(20.4), 5.6]); paint(ctx, '#3b2f30');
      ctx.beginPath(); ctx.moveTo(13.6, 26);
      ctx.quadraticCurveTo(20, 41, 36, 41.4); ctx.quadraticCurveTo(52, 41, 58.4, 26);
      ctx.quadraticCurveTo(48, 33.5, 36, 33); ctx.quadraticCurveTo(24, 33.5, 13.6, 26);
      paint(ctx, '#ffffff');
      ell(ctx, 61.9, 43.3, 4.4, 5.2, 0.6); paint(ctx, '#ffffff');
      ell(ctx, 36, 50, 7, 5.5); paint(ctx, '#ffffff');
    },
    eyes: [25, 8, 3],
    after: (ctx, d) => {
      ell(ctx, 36, 33.4, 2.4, 1.8); paint(ctx, '#2b2f3a');
      ctx.strokeStyle = MOUTH_INK; ctx.lineWidth = 1.2; ctx.lineCap = 'round';
      if (d.mouth === 'open') { ell(ctx, 36, 36.8, 1.7, 1.5); paint(ctx, MOUTH_INK); }
      else {
        ctx.beginPath();
        if (d.mouth === 'frown') { ctx.moveTo(34, 37.4); ctx.quadraticCurveTo(36, 35.8, 38, 37.4); }
        else { ctx.moveTo(34, 36); ctx.quadraticCurveTo(36, 37.6, 38, 36); }
        ctx.stroke();
      }
    },
  },
  frog: {
    natural: '#6cc46b',
    ears: (ctx, p) => {
      ell(ctx, 25, 14.5, 8.5, 8.5); fillStroke(ctx, p);
      ell(ctx, 47, 14.5, 8.5, 8.5); fillStroke(ctx, p);
    },
    head: (ctx, p) => { rr(ctx, 10, 15, 52, 27, 13.5); fillStroke(ctx, p); },
    face: (ctx) => {
      ell(ctx, 25, 14, 5.8, 5.8); paint(ctx, '#ffffff');
      ell(ctx, 47, 14, 5.8, 5.8); paint(ctx, '#ffffff');
      ell(ctx, 36, 51, 9, 6); paint(ctx, '#eaf6dc');
    },
    eyes: [14, 11, 3],
    cheeks: [31, 17],
    after: (ctx, d) => {
      ell(ctx, 33.5, 25.5, 0.8, 0.8); paint(ctx, 'rgba(0,0,0,0.35)');
      ell(ctx, 38.5, 25.5, 0.8, 0.8); paint(ctx, 'rgba(0,0,0,0.35)');
      ctx.strokeStyle = '#2f4a33'; ctx.lineWidth = 1.6; ctx.lineCap = 'round';
      if (d.mouth === 'open') { ell(ctx, 36, 32.5, 4, 2.6); paint(ctx, '#2f4a33'); return; }
      ctx.beginPath();
      if (d.mouth === 'smile') { ctx.moveTo(25, 30); ctx.quadraticCurveTo(36, 37.5, 47, 30); }
      else if (d.mouth === 'frown') { ctx.moveTo(27, 33); ctx.quadraticCurveTo(36, 29, 45, 33); }
      else { ctx.moveTo(28, 32); ctx.lineTo(44, 32); }
      ctx.stroke();
    },
  },
};

function drawCritter(ctx: Ctx, sp: CritterSpec, pose: Pose, layer: 'body' | 'detail' | 'all', p: Partial<Palette>) {
  const d = POSES[pose];
  ctx.save();
  ctx.scale(UNIT, UNIT);
  ctx.lineJoin = 'round';
  if (layer !== 'detail') {
    sp.tail?.(ctx, p);
    const feet = d.legs === 'stand' ? [[29, 68], [43, 68]] : d.legs === 'stepA' ? [[24, 68], [45, 65]] : [[27, 65], [48, 68]];
    capsule(ctx, 30, 55, feet[0][0], feet[0][1], 7, p);
    capsule(ctx, 42, 55, feet[1][0], feet[1][1], 7, p);
    rr(ctx, 23, 42, 26, 17, 8.5); fillStroke(ctx, p);
    const arm = (sx: number, sy: number, deg: number, side: -1 | 1) => {
      const a = (deg * Math.PI) / 180;
      capsule(ctx, sx, sy, sx + side * Math.sin(a) * 12, sy + Math.cos(a) * 12, 6.5, p);
    };
    arm(24, 46, d.armL, -1);
    arm(48, 46, d.armR, 1);
    sp.ears?.(ctx, p);
    sp.head(ctx, p);
  }
  if (layer !== 'body') {
    sp.face(ctx, d);
    eyePair(ctx, d.eyes, 36, sp.eyes[1], sp.eyes[0], sp.eyes[2]);
    if (sp.cheeks) cheeks(ctx, sp.cheeks[0], sp.cheeks[1]);
    sp.after(ctx, d);
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Notepad: the default sprite for to-do list lanes
// ---------------------------------------------------------------------------

const NOTEPAD_NATURAL = '#e9a55b';

/** A clipboard with legs: the board takes the tint; paper, clip, face and checklist are detail. */
function drawNotepad(ctx: Ctx, pose: Pose, layer: 'body' | 'detail' | 'all', p: Partial<Palette>) {
  const d = POSES[pose];
  ctx.save();
  ctx.scale(UNIT, UNIT);
  ctx.lineJoin = 'round';
  if (layer !== 'detail') {
    const feet = d.legs === 'stand' ? [[29, 68], [43, 68]] : d.legs === 'stepA' ? [[24, 68], [45, 65]] : [[27, 65], [48, 68]];
    capsule(ctx, 30, 55, feet[0][0], feet[0][1], 6.5, p);
    capsule(ctx, 42, 55, feet[1][0], feet[1][1], 6.5, p);
    const arm = (sx: number, sy: number, deg: number, side: -1 | 1) => {
      const a = (deg * Math.PI) / 180;
      capsule(ctx, sx, sy, sx + side * Math.sin(a) * 13, sy + Math.cos(a) * 13, 6, p);
    };
    arm(16, 36, d.armL, -1);
    arm(56, 36, d.armR, 1);
    rr(ctx, 14, 7, 44, 50, 9); fillStroke(ctx, p);
  }
  if (layer !== 'body') {
    rr(ctx, 19, 13, 34, 39, 5); paint(ctx, '#ffffff');
    ctx.strokeStyle = '#e3e6ee'; ctx.lineWidth = 1; ctx.stroke();
    rr(ctx, 27, 3.5, 18, 8, 3); paint(ctx, '#9aa1b6');
    rr(ctx, 31.5, 5.5, 9, 3, 1.5); paint(ctx, '#6f778c');
    eyePair(ctx, d.eyes, 36, 6.5, 22.5, 2.6);
    cheeks(ctx, 27, 11);
    ctx.strokeStyle = MOUTH_INK; ctx.lineWidth = 1.3; ctx.lineCap = 'round';
    if (d.mouth === 'open') { ell(ctx, 36, 28.6, 1.9, 1.6); paint(ctx, MOUTH_INK); }
    else {
      ctx.beginPath();
      if (d.mouth === 'smile') { ctx.moveTo(33.4, 27.6); ctx.quadraticCurveTo(36, 30, 38.6, 27.6); }
      else if (d.mouth === 'frown') { ctx.moveTo(33.6, 29.4); ctx.quadraticCurveTo(36, 27.2, 38.4, 29.4); }
      else { ctx.moveTo(34, 28.4); ctx.lineTo(38, 28.4); }
      ctx.stroke();
    }
    // Checklist; every box ticked while celebrating.
    const ticked = d.eyes === 'happy';
    [35.5, 41, 46.5].forEach((y, k) => {
      rr(ctx, 23, y - 2, 4.2, 4.2, 1.1);
      if (ticked) { paint(ctx, '#2fb37a'); } else { ctx.strokeStyle = '#b3b9c9'; ctx.lineWidth = 1; ctx.stroke(); }
      if (ticked) {
        ctx.beginPath(); ctx.moveTo(23.9, y + 0.1); ctx.lineTo(24.9, y + 1.1); ctx.lineTo(26.4, y - 0.9);
        ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 0.9; ctx.stroke();
      }
      ctx.beginPath(); ctx.moveTo(30, y + 0.1); ctx.lineTo(48 - k * 4, y + 0.1);
      ctx.strokeStyle = '#cfd4e0'; ctx.lineWidth = 1.6; ctx.lineCap = 'round'; ctx.stroke();
    });
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------

export type SpriteFamily = 'bird' | 'robot' | 'animal' | 'list';

export const KIND_LABEL: Record<SpriteKind, string> = {
  owl: 'Owl', penguin: 'Penguin', duck: 'Duck', parrot: 'Parrot', toucan: 'Toucan', flamingo: 'Flamingo',
  chick: 'Chick', robin: 'Robin', crow: 'Crow', bluejay: 'Blue jay',
  eagle: 'Bonelli’s eagle', galah: 'Galah', woodcock: 'American woodcock', 'little-penguin': 'Little penguin',
  quail: 'Stubble quail', swan: 'Mute swan', woodpecker: 'Black woodpecker',
  robot: 'Robot', 'robot-crest': 'Robot (crest)', 'robot-ears': 'Robot (ears)',
  cat: 'Cat', fox: 'Fox', frog: 'Frog',
  notepad: 'Notepad',
};

const ROBOT_ACC: Partial<Record<SpriteKind, Accessory>> = { robot: 'antenna', 'robot-crest': 'crest', 'robot-ears': 'ears' };

export function familyOf(kind: SpriteKind): SpriteFamily {
  return kind === 'notepad' ? 'list' : ROBOT_ACC[kind] ? 'robot' : BIRDS[kind] ? 'bird' : 'animal';
}

export const KINDS_BY_FAMILY: Record<SpriteFamily, SpriteKind[]> = {
  bird: SPRITE_KINDS.filter((k) => familyOf(k) === 'bird'),
  robot: SPRITE_KINDS.filter((k) => familyOf(k) === 'robot'),
  animal: SPRITE_KINDS.filter((k) => familyOf(k) === 'animal'),
  list: SPRITE_KINDS.filter((k) => familyOf(k) === 'list'),
};

/** The species' own colouring; null for robots, which take a colour per agent. */
export function naturalColor(kind: SpriteKind): string | null {
  return kind === 'notepad' ? NOTEPAD_NATURAL : BIRDS[kind]?.natural ?? CRITTERS[kind]?.natural ?? null;
}

function drawKind(ctx: Ctx, kind: SpriteKind, pose: Pose, layer: 'body' | 'detail' | 'all', p: Partial<Palette>) {
  if (kind === 'notepad') return drawNotepad(ctx, pose, layer, p);
  const acc = ROBOT_ACC[kind];
  if (acc) return drawRobot(ctx, pose, acc, layer, p);
  const bird = BIRDS[kind];
  if (bird) return drawBird(ctx, bird, pose, layer, p);
  drawCritter(ctx, CRITTERS[kind]!, pose, layer, p);
}

function canvas(size = SPRITE_TEX): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = size; c.height = size;
  return [c, c.getContext('2d')!];
}

const texCache = new Map<string, { body: Texture; detail: Texture }>();

export function poseTextures(pose: Pose, kind: SpriteKind): { body: Texture; detail: Texture } {
  const key = `${kind}:${pose}`;
  let t = texCache.get(key);
  if (!t) {
    const [cb, xb] = canvas();
    drawKind(xb, kind, pose, 'body', LAYER_BODY);
    const [cd, xd] = canvas();
    drawKind(xd, kind, pose, 'detail', DETAIL);
    t = { body: Texture.from(cb), detail: Texture.from(cd) };
    texCache.set(key, t);
  }
  return t;
}

let shadowTex: Texture | null = null;
/** Soft ground shadow, 64×16 px. */
export function shadowTexture(): Texture {
  if (!shadowTex) {
    const c = document.createElement('canvas');
    c.width = 64; c.height = 16;
    const ctx = c.getContext('2d')!;
    const g = ctx.createRadialGradient(32, 8, 2, 32, 8, 30);
    g.addColorStop(0, 'rgba(28,32,48,0.22)');
    g.addColorStop(1, 'rgba(28,32,48,0)');
    ctx.fillStyle = g;
    ctx.save(); ctx.scale(1, 0.27); ctx.beginPath(); ctx.arc(32, 30, 30, 0, Math.PI * 2); ctx.restore();
    ctx.fill();
    shadowTex = Texture.from(c);
  }
  return shadowTex;
}

// ---------------------------------------------------------------------------
// Identity: which sprite and colour an agent gets
// ---------------------------------------------------------------------------

/** Mid-tone pastels that read on white and stay distinct from the status palette. */
const BODY_COLORS = ['#7aa7f7', '#f59a8f', '#6fcfab', '#f6c35b', '#b49af5', '#69c9e0', '#f39cc6', '#a5d66b', '#f7ae6b', '#8f9bf0', '#5fcbbd', '#ee8fb0'];
/** Colours offered in the picker: the pastels plus a few plumage tones. */
export const PICKER_COLORS = [...BODY_COLORS, '#ef6461', '#a47b57', '#3b4561', '#f2efe9'];

/** Default style for agents without their own pick: a family mix or one kind for everyone. */
export type SpriteStyle = 'robots' | 'birds' | 'animals' | 'mixed' | SpriteKind;
export const STYLE_POOLS: Record<'robots' | 'birds' | 'animals' | 'mixed', readonly SpriteKind[]> = {
  robots: KINDS_BY_FAMILY.robot, birds: KINDS_BY_FAMILY.bird, animals: KINDS_BY_FAMILY.animal,
  mixed: SPRITE_KINDS.filter((k) => familyOf(k) !== 'list'),
};

export interface SpriteIdentity { kind: SpriteKind; color: string; colorNum: number; key: string }

/** murmur3 finaliser: spreads similar ids (e.g. UUID sessions) evenly across kinds. */
function mix(h: number): number {
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

const LEGACY_HINT: Record<string, SpriteKind> = { antenna: 'robot', crest: 'robot-crest', ears: 'robot-ears' };

/**
 * Resolve an agent's sprite. Order: the user's pick for this agent, then the
 * default style (a single kind, or a deterministic pick from a family mix that
 * honours a runtime hint when it fits). Species keep their natural colouring in
 * mixes; when everyone shares one kind, colours vary per agent so they stay apart.
 */
export function resolveSprite(agentId: string, hint: string | undefined, choice: SpriteChoice | undefined, style: SpriteStyle): SpriteIdentity {
  const h = hashString(agentId);
  let kind: SpriteKind;
  let natural = true;
  if (choice?.kind) kind = choice.kind;
  // To-do lists keep the notepad whatever the agents' style, so they read as lists.
  else if (hint === 'notepad') kind = 'notepad';
  else if (isSpriteKind(style)) { kind = style; natural = false; }
  else {
    const pool = STYLE_POOLS[style] ?? STYLE_POOLS.robots;
    const hinted = hint ? (LEGACY_HINT[hint] ?? (isSpriteKind(hint) ? hint : undefined)) : undefined;
    kind = hinted && pool.includes(hinted) ? hinted : pool[(style === 'robots' ? h >>> 8 : mix(h)) % pool.length]; // robots keep their original assignment
  }
  const color = choice?.color ?? ((natural && naturalColor(kind)) || BODY_COLORS[h % BODY_COLORS.length]);
  return { kind, color, colorNum: parseInt(color.slice(1), 16), key: `${kind}:${color}` };
}

const urlCache = new Map<string, string>();
/** Flattened, coloured portrait for the DOM (inspector, lane headers, pickers). `size` in CSS px. */
export function spriteDataUrl(id: { kind: SpriteKind; color: string }, pose: Pose = 'stand', size = 24): string {
  const px = Math.round(size * Math.min(2, window.devicePixelRatio || 1));
  const key = `${id.kind}:${id.color}:${pose}:${px}`;
  let u = urlCache.get(key);
  if (!u) {
    const [c, ctx] = canvas(px);
    ctx.scale(px / SPRITE_TEX, px / SPRITE_TEX);
    drawKind(ctx, id.kind, pose, 'all', { ...DETAIL, body: id.color, stroke: shade(id.color, 0.72) });
    u = c.toDataURL();
    urlCache.set(key, u);
  }
  return u;
}

function shade(hex: string, f: number): string {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.round(((n >> 16) & 255) * f), g = Math.round(((n >> 8) & 255) * f), b = Math.round((n & 255) * f);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
}

// ---------------------------------------------------------------------------
// Status badges: coloured disc with a white glyph (48×48 px)
// ---------------------------------------------------------------------------

export type Icon = 'alert' | 'warn' | 'pause' | 'check' | 'cross' | 'gear' | 'dots' | 'zz' | 'stop';

const iconCache = new Map<string, Texture>();
export function iconTexture(icon: Icon, color: string): Texture {
  const key = `${icon}:${color}`;
  let t = iconCache.get(key);
  if (!t) {
    const [c, ctx] = canvas(48);
    ctx.beginPath(); ctx.arc(24, 24, 21, 0, Math.PI * 2);
    ctx.fillStyle = color; ctx.fill();
    ctx.lineWidth = 3; ctx.strokeStyle = '#ffffff'; ctx.stroke();
    ctx.fillStyle = '#ffffff'; ctx.strokeStyle = '#ffffff'; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    switch (icon) {
      case 'alert': case 'warn':
        rr(ctx, 21.5, 11, 5, 16, 2.5); ctx.fill();
        ctx.beginPath(); ctx.arc(24, 34, 3, 0, Math.PI * 2); ctx.fill(); break;
      case 'pause':
        rr(ctx, 16, 14, 6, 20, 2.5); ctx.fill(); rr(ctx, 26, 14, 6, 20, 2.5); ctx.fill(); break;
      case 'check':
        ctx.lineWidth = 5; ctx.beginPath(); ctx.moveTo(15, 25); ctx.lineTo(21.5, 31.5); ctx.lineTo(33, 17); ctx.stroke(); break;
      case 'cross':
        ctx.lineWidth = 5; ctx.beginPath(); ctx.moveTo(17, 17); ctx.lineTo(31, 31); ctx.moveTo(31, 17); ctx.lineTo(17, 31); ctx.stroke(); break;
      case 'gear':
        ctx.lineWidth = 4;
        ctx.beginPath();
        for (let i = 0; i < 6; i++) { const a = (i * Math.PI) / 3; ctx.moveTo(24 + Math.cos(a) * 8, 24 + Math.sin(a) * 8); ctx.lineTo(24 + Math.cos(a) * 13, 24 + Math.sin(a) * 13); }
        ctx.stroke();
        ctx.beginPath(); ctx.arc(24, 24, 7.5, 0, Math.PI * 2); ctx.lineWidth = 4; ctx.stroke(); break;
      case 'dots':
        for (const x of [15, 24, 33]) { ctx.beginPath(); ctx.arc(x, 24, 3.3, 0, Math.PI * 2); ctx.fill(); }
        break;
      case 'zz':
        ctx.lineWidth = 3.6; ctx.beginPath(); ctx.moveTo(15, 16); ctx.lineTo(29, 16); ctx.lineTo(15, 32); ctx.lineTo(29, 32); ctx.stroke();
        ctx.lineWidth = 2.6; ctx.beginPath(); ctx.moveTo(30, 11); ctx.lineTo(36, 11); ctx.lineTo(30, 18); ctx.lineTo(36, 18); ctx.stroke(); break;
      case 'stop':
        rr(ctx, 16, 16, 16, 16, 3.5); ctx.fill(); break;
    }
    t = Texture.from(c);
    iconCache.set(key, t);
  }
  return t;
}
