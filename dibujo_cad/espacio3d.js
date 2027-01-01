/* ════════════════════════════════════════════════════════════════════
   CrokisCAD — Espacio de modelo 3D
   Código propio de PortiCAD. Imita el flujo de trabajo de la pestaña
   "Modelo" de los programas CAD de escritorio (sólidos primitivos con la
   secuencia de clics clásica, extrusión/revolución/barrido de perfiles 2D,
   presionar/tirar, operaciones booleanas, órbita y ViewCube).
   Los sólidos se guardan en el mismo arreglo `entities` del dibujo 2D
   (tipo 'solid3d'), así que deshacer, guardar y abrir funcionan igual.
   Este archivo se carga ANTES del script principal; three.js se carga
   solo la primera vez que el usuario entra al modo 3D.
════════════════════════════════════════════════════════════════════ */
(function () {
'use strict';

const THREE_URLS = [
  'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js',
  'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/controls/OrbitControls.js',
];
// Huella de cada archivo: si el servidor externo entregara otra cosa, el navegador no lo ejecuta
const THREE_SRI = ['sha384-CI3ELBVUz9XQO+97x6nwMDPosPR5XvsxW2ua7N1Xeygeh1IxtgqtCkGfQY9WWdHu', 'sha384-wagZhIFgY4hD+7awjQjR4e2E294y6J2HSnd8eTNc15ZubTeQeVRZwhQJ+W6hnBsf'];

/* ── Vectores pequeños (arreglos [x,y,z]) ── */
const vAdd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const vSub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const vMul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const vDot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const vCross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const vLen = a => Math.hypot(a[0], a[1], a[2]);
const vNorm = a => { const l = vLen(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const vLerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const r6 = v => Math.round(v * 1e6) / 1e6;
const ptKey = p => r6(p[0]) + ',' + r6(p[1]) + ',' + r6(p[2]);

/* ════════════════════════════════════════════════
   POLÍGONOS DE UN SÓLIDO
   Un sólido = lista de caras planas convexas, cada una [x,y,z, x,y,z, ...]
   en sentido antihorario visto desde afuera.
════════════════════════════════════════════════ */
function flatToPts(f) { const out = []; for (let i = 0; i < f.length; i += 3) out.push([f[i], f[i + 1], f[i + 2]]); return out; }
function ptsToFlat(pts) { const out = []; pts.forEach(p => out.push(r6(p[0]), r6(p[1]), r6(p[2]))); return out; }

// Normal de Newell (robusta para polígonos casi degenerados)
function newellNormal(pts) {
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    nx += (a[1] - b[1]) * (a[2] + b[2]);
    ny += (a[2] - b[2]) * (a[0] + b[0]);
    nz += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return [nx, ny, nz];
}
function polyArea3(pts) { return vLen(newellNormal(pts)) / 2; }

// Volumen con signo (teorema de la divergencia). Positivo = caras hacia afuera.
function signedVolume(faces) {
  let v = 0;
  faces.forEach(pts => {
    for (let i = 1; i < pts.length - 1; i++) v += vDot(pts[0], vCross(pts[i], pts[i + 1])) / 6;
  });
  return v;
}
function cleanFace(pts) {
  const out = [];
  pts.forEach(p => { if (!out.length || vLen(vSub(p, out[out.length - 1])) > 1e-9) out.push(p); });
  while (out.length > 1 && vLen(vSub(out[0], out[out.length - 1])) <= 1e-9) out.pop();
  return out.length >= 3 && polyArea3(out) > 1e-12 ? out : null;
}
// Deja todas las caras con la orientación correcta y las pasa al formato guardado
function finishFaces(faces) {
  faces = faces.map(cleanFace).filter(Boolean);
  if (signedVolume(faces) < 0) faces = faces.map(f => f.slice().reverse());
  return faces.map(ptsToFlat);
}
function solidFaces(e) { return e.polys.map(flatToPts); }
// Igual que finishFaces pero sin redondear ni cambiar de formato (para entradas de booleanas)
function orient(faces) { faces = faces.map(cleanFace).filter(Boolean); return signedVolume(faces) < 0 ? faces.map(f => f.slice().reverse()) : faces; }
function solidVolume(e) { return Math.abs(signedVolume(solidFaces(e))); }

/* ── Triangulación por orejas (para tapas cóncavas) ── */
function earClip(pts2) { // pts2: [[x,y],...] → triángulos [i,j,k] en sentido antihorario
  const n = pts2.length;
  let area = 0;
  for (let i = 0; i < n; i++) { const a = pts2[i], b = pts2[(i + 1) % n]; area += a[0] * b[1] - b[0] * a[1]; }
  const idx = []; for (let i = 0; i < n; i++) idx.push(i);
  if (area < 0) idx.reverse();
  const tris = [];
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const inTri = (p, a, b, c) => cross(a, b, p) >= -1e-12 && cross(b, c, p) >= -1e-12 && cross(c, a, p) >= -1e-12;
  let guard = 0;
  while (idx.length > 3 && guard++ < 5000) {
    let cut = false;
    for (let k = 0; k < idx.length; k++) {
      const i0 = idx[(k + idx.length - 1) % idx.length], i1 = idx[k], i2 = idx[(k + 1) % idx.length];
      const a = pts2[i0], b = pts2[i1], c = pts2[i2];
      if (cross(a, b, c) <= 1e-14) continue;
      let ok = true;
      for (const j of idx) { if (j === i0 || j === i1 || j === i2) continue; if (inTri(pts2[j], a, b, c)) { ok = false; break; } }
      if (!ok) continue;
      tris.push(area < 0 ? [i2, i1, i0] : [i0, i1, i2]);
      idx.splice(k, 1); cut = true; break;
    }
    if (!cut) break;
  }
  if (idx.length === 3) tris.push(area < 0 ? [idx[2], idx[1], idx[0]] : [idx[0], idx[1], idx[2]]);
  return tris;
}
function isConvex2(pts2) {
  let sign = 0;
  for (let i = 0; i < pts2.length; i++) {
    const a = pts2[i], b = pts2[(i + 1) % pts2.length], c = pts2[(i + 2) % pts2.length];
    const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cr) < 1e-12) continue;
    if (sign === 0) sign = Math.sign(cr); else if (Math.sign(cr) !== sign) return false;
  }
  return true;
}
// Proyecta un polígono 3D plano a 2D (para triangular) usando su normal
function planarTo2(pts) {
  const n = vNorm(newellNormal(pts));
  const ax = Math.abs(n[0]), ay = Math.abs(n[1]), az = Math.abs(n[2]);
  if (az >= ax && az >= ay) return pts.map(p => [p[0], p[1] * Math.sign(n[2] || 1)]);
  if (ax >= ay) return pts.map(p => [p[1], p[2] * Math.sign(n[0] || 1)]);
  return pts.map(p => [p[2], p[0] * Math.sign(n[1] || 1)]);
}
// Una tapa (polígono plano de cualquier forma) → caras convexas, conservando el sentido de giro
function capFaces(pts) {
  const p2 = planarTo2(pts);
  if (isConvex2(p2)) return [pts];
  return earClip(p2).map(t => [pts[t[0]], pts[t[1]], pts[t[2]]]);
}

/* ════════════════════════════════════════════════
   CONSTRUCTORES DE SÓLIDOS
════════════════════════════════════════════════ */
const SEG = 40; // segmentos para superficies curvas

// Prisma: base plana (puntos 3D) desplazada por el vector v
function prismFaces(base, v) {
  const top = base.map(p => vAdd(p, v));
  const faces = [];
  capFaces(base.slice().reverse()).forEach(f => faces.push(f));
  capFaces(top).forEach(f => faces.push(f));
  for (let i = 0; i < base.length; i++) {
    const j = (i + 1) % base.length;
    faces.push([base[i], base[j], top[j], top[i]]);
  }
  return faces;
}
function boxFaces(x0, y0, z0, x1, y1, z1) {
  return prismFaces([[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]], [0, 0, z1 - z0]);
}
function circlePts(c, r, z, n) {
  const pts = [];
  for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2; pts.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a), z]); }
  return pts;
}
function cylinderFaces(c, r, h) { return prismFaces(circlePts(c, r, c[2], SEG), [0, 0, h]); }
function coneFaces(c, r, h) {
  const base = circlePts(c, r, c[2], SEG), apex = [c[0], c[1], c[2] + h];
  const faces = [base.slice().reverse()];
  for (let i = 0; i < base.length; i++) faces.push([base[i], base[(i + 1) % base.length], apex]);
  return faces;
}
function pyramidFaces(c, r, ang, sides, h) {
  const base = [];
  for (let i = 0; i < sides; i++) { const a = ang + (i / sides) * Math.PI * 2; base.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a), c[2]]); }
  const apex = [c[0], c[1], c[2] + h];
  const faces = [base.slice().reverse()];
  for (let i = 0; i < sides; i++) faces.push([base[i], base[(i + 1) % sides], apex]);
  return faces;
}
function wedgeFaces(x0, y0, x1, y1, z, h) {
  // Cuña: altura completa en el lado x0, baja hasta cero en x1 (rampa a lo largo de X)
  const A = [x0, y0, z], B = [x1, y0, z], C = [x1, y1, z], D = [x0, y1, z];
  const E = [x0, y0, z + h], F = [x0, y1, z + h];
  return [[A, D, C, B], [A, B, E], [D, F, C], [A, E, F, D], [B, C, F, E]];
}
function sphereFaces(c, r) {
  const nu = SEG, nv = Math.round(SEG / 2), faces = [];
  const P = (i, j) => {
    const th = (i / nu) * Math.PI * 2, ph = (j / nv) * Math.PI;
    return [c[0] + r * Math.sin(ph) * Math.cos(th), c[1] + r * Math.sin(ph) * Math.sin(th), c[2] + r * Math.cos(ph)];
  };
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const a = P(i, j), b = P(i, j + 1), cc = P(i + 1, j + 1), d = P(i + 1, j);
    if (j === 0) faces.push([a, b, cc]); else if (j === nv - 1) faces.push([a, b, d]); else faces.push([a, b, cc, d]);
  }
  return faces;
}
function torusFaces(c, R, r) {
  const nu = SEG, nv = 20, faces = [];
  const P = (i, j) => {
    const u = (i / nu) * Math.PI * 2, v = (j / nv) * Math.PI * 2;
    return [c[0] + (R + r * Math.cos(v)) * Math.cos(u), c[1] + (R + r * Math.cos(v)) * Math.sin(u), c[2] + r * Math.sin(v)];
  };
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) faces.push([P(i, j), P(i + 1, j), P(i + 1, j + 1), P(i, j + 1)]);
  return faces;
}
// Revolución de un perfil (en el plano XY) alrededor de un eje A→B del mismo plano
function rotateAbout(p, a, d, ang) {
  const v = vSub(p, a), c = Math.cos(ang), s = Math.sin(ang);
  const r = vAdd(vAdd(vMul(v, c), vMul(vCross(d, v), s)), vMul(d, vDot(d, v) * (1 - c)));
  return vAdd(a, r);
}
function revolveFaces(profile, a, b, angDeg) {
  const d = vNorm(vSub(b, a));
  const total = Math.min(360, Math.abs(angDeg)) * Math.PI / 180 * Math.sign(angDeg || 1);
  const full = Math.abs(Math.abs(angDeg) - 360) < 1e-6;
  const steps = Math.max(3, Math.round(SEG * Math.abs(total) / (Math.PI * 2)));
  const rings = [];
  for (let j = 0; j <= steps; j++) rings.push(profile.map(p => rotateAbout(p, a, d, total * j / steps)));
  if (full) rings[steps] = rings[0];
  const faces = [];
  for (let j = 0; j < steps; j++) for (let i = 0; i < profile.length; i++) {
    const k = (i + 1) % profile.length;
    faces.push([rings[j][i], rings[j][k], rings[j + 1][k], rings[j + 1][i]]);
  }
  if (!full) {
    capFaces(rings[0].slice()).forEach(f => faces.push(f));
    capFaces(rings[steps].slice().reverse()).forEach(f => faces.push(f));
  }
  return faces;
}
// Barrido de un perfil (coordenadas locales u,v) a lo largo de una trayectoria en el plano XY
function sweepFaces(local, path, closedPath) {
  const n = path.length, Z = [0, 0, 1];
  const segDir = i => vNorm(vSub(path[(i + 1) % n], path[i]));
  const rings = [];
  for (let k = 0; k < n; k++) {
    let t, miter = 1;
    const hasPrev = closedPath || k > 0, hasNext = closedPath || k < n - 1;
    if (hasPrev && hasNext) {
      const d0 = segDir((k - 1 + n) % n), d1 = segDir(k);
      t = vNorm(vAdd(d0, d1));
      miter = 1 / Math.max(0.2, vDot(t, d1));
    } else t = hasNext ? segDir(k) : segDir(k - 1);
    const side = vNorm(vCross(t, Z));
    rings.push(local.map(q => vAdd(vAdd(path[k], vMul(side, q[0] * miter)), vMul(Z, q[1]))));
  }
  const faces = [], m = local.length;
  const last = closedPath ? n : n - 1;
  for (let k = 0; k < last; k++) {
    const A = rings[k], B = rings[(k + 1) % n];
    for (let i = 0; i < m; i++) { const j = (i + 1) % m; faces.push([A[i], A[j], B[j], B[i]]); }
  }
  if (!closedPath) {
    capFaces(rings[0].slice().reverse()).forEach(f => faces.push(f));
    capFaces(rings[n - 1].slice()).forEach(f => faces.push(f));
  }
  return faces;
}

/* ════════════════════════════════════════════════
   OPERACIONES BOOLEANAS (CSG con árbol BSP — implementación propia)
════════════════════════════════════════════════ */
const CSG_EPS = 1e-6;
const COPLANAR = 0, FRONT = 1, BACK = 2, SPANNING = 3;
function makePlane(pts) { const n = vNorm(newellNormal(pts)); return { n, w: vDot(n, pts[0]) }; }
function cPoly(pts, plane) { return { pts, plane: plane || makePlane(pts) }; }
function flipPoly(p) { return { pts: p.pts.slice().reverse(), plane: { n: vMul(p.plane.n, -1), w: -p.plane.w } }; }

function splitPoly(plane, poly, coF, coB, front, back) {
  let polyType = 0; const types = [];
  for (const p of poly.pts) {
    const t = vDot(plane.n, p) - plane.w;
    const ty = t < -CSG_EPS ? BACK : t > CSG_EPS ? FRONT : COPLANAR;
    polyType |= ty; types.push(ty);
  }
  if (polyType === COPLANAR) { (vDot(plane.n, poly.plane.n) > 0 ? coF : coB).push(poly); return; }
  if (polyType === FRONT) { front.push(poly); return; }
  if (polyType === BACK) { back.push(poly); return; }
  const f = [], b = [], n = poly.pts.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, ti = types[i], tj = types[j], vi = poly.pts[i], vj = poly.pts[j];
    if (ti !== BACK) f.push(vi);
    if (ti !== FRONT) b.push(vi);
    if ((ti | tj) === SPANNING) {
      const t = (plane.w - vDot(plane.n, vi)) / vDot(plane.n, vSub(vj, vi));
      const v = vLerp(vi, vj, t);
      f.push(v); b.push(v);
    }
  }
  if (f.length >= 3) front.push(cPoly(f, poly.plane));
  if (b.length >= 3) back.push(cPoly(b, poly.plane));
}
class BspNode {
  constructor(polys) { this.plane = null; this.front = null; this.back = null; this.polys = []; if (polys) this.build(polys); }
  invert() {
    this.polys = this.polys.map(flipPoly);
    if (this.plane) this.plane = { n: vMul(this.plane.n, -1), w: -this.plane.w };
    if (this.front) this.front.invert();
    if (this.back) this.back.invert();
    const t = this.front; this.front = this.back; this.back = t;
  }
  clipPolys(polys) {
    if (!this.plane) return polys.slice();
    let f = [], b = [];
    for (const p of polys) splitPoly(this.plane, p, f, b, f, b);
    if (this.front) f = this.front.clipPolys(f);
    b = this.back ? this.back.clipPolys(b) : [];
    return f.concat(b);
  }
  clipTo(bsp) {
    this.polys = bsp.clipPolys(this.polys);
    if (this.front) this.front.clipTo(bsp);
    if (this.back) this.back.clipTo(bsp);
  }
  all() {
    let out = this.polys.slice();
    if (this.front) out = out.concat(this.front.all());
    if (this.back) out = out.concat(this.back.all());
    return out;
  }
  build(polys) {
    if (!polys.length) return;
    if (!this.plane) this.plane = { n: polys[0].plane.n.slice(), w: polys[0].plane.w };
    const f = [], b = [];
    for (const p of polys) splitPoly(this.plane, p, this.polys, this.polys, f, b);
    if (f.length) { if (!this.front) this.front = new BspNode(); this.front.build(f); }
    if (b.length) { if (!this.back) this.back = new BspNode(); this.back.build(b); }
  }
}
function toCsg(faces) { return faces.map(f => cPoly(f)); }
function csgUnion(A, B) {
  const a = new BspNode(toCsg(A)), b = new BspNode(toCsg(B));
  a.clipTo(b); b.clipTo(a); b.invert(); b.clipTo(a); b.invert(); a.build(b.all());
  return a.all().map(p => p.pts);
}
function csgSubtract(A, B) {
  const a = new BspNode(toCsg(A)), b = new BspNode(toCsg(B));
  a.invert(); a.clipTo(b); b.clipTo(a); b.invert(); b.clipTo(a); b.invert(); a.build(b.all()); a.invert();
  return a.all().map(p => p.pts);
}
function csgIntersect(A, B) {
  const a = new BspNode(toCsg(A)), b = new BspNode(toCsg(B));
  a.invert(); b.clipTo(a); b.invert(); a.clipTo(b); b.clipTo(a); a.build(b.all()); a.invert();
  return a.all().map(p => p.pts);
}

/* ════════════════════════════════════════════════
   ARISTAS (visibles en 3D y en la vista en planta 2D)
════════════════════════════════════════════════ */
const edgeCache = new WeakMap();
function pointOnSeg(p, a, b, eps) {
  const ab = vSub(b, a), l2 = vDot(ab, ab);
  if (l2 < 1e-18) return false;
  const t = vDot(vSub(p, a), ab) / l2;
  if (t < -1e-9 || t > 1 + 1e-9) return false;
  return vLen(vSub(p, vAdd(a, vMul(ab, t)))) < eps;
}
function solidEdges(e) {
  const hit = edgeCache.get(e.polys);
  if (hit) return hit;
  const faces = solidFaces(e);
  const normals = faces.map(f => vNorm(newellNormal(f)));
  const map = new Map();
  faces.forEach((f, fi) => f.forEach((a, i) => {
    const b = f[(i + 1) % f.length];
    const ka = ptKey(a), kb = ptKey(b), key = ka < kb ? ka + '|' + kb : kb + '|' + ka;
    let rec = map.get(key);
    if (!rec) { rec = { a, b, faces: [] }; map.set(key, rec); }
    rec.faces.push(fi);
  }));
  const hard = [], soft = [], silZ = [], loose = [];
  const COS_HARD = Math.cos(30 * Math.PI / 180);
  map.forEach(rec => {
    if (rec.faces.length >= 2) {
      const n0 = normals[rec.faces[0]], n1 = normals[rec.faces[1]];
      const d = vDot(n0, n1);
      if (d < COS_HARD) hard.push([rec.a, rec.b]);
      else if (d < 0.99999) soft.push([rec.a, rec.b]);
      if ((n0[2] > 1e-6) !== (n1[2] > 1e-6)) silZ.push([rec.a, rec.b]);
    } else loose.push(rec);
  });
  // Aristas sin pareja (uniones en T que deja la operación booleana)
  if (loose.length) {
    const all = [];
    map.forEach(rec => all.push(rec));
    loose.forEach(rec => {
      const n0 = normals[rec.faces[0]];
      const mid = vLerp(rec.a, rec.b, 0.5);
      let internal = false, other = null;
      for (const o of all) {
        if (o === rec) continue;
        if (!pointOnSeg(mid, o.a, o.b, 1e-5) && !pointOnSeg(vLerp(o.a, o.b, 0.5), rec.a, rec.b, 1e-5)) continue;
        for (const fi of o.faces) {
          if (fi === rec.faces[0]) continue;
          const d = vDot(normals[fi], n0);
          if (d > 0.99999) internal = true; else other = normals[fi];
        }
        if (internal) break;
      }
      if (internal) return;
      if (other && vDot(other, n0) >= COS_HARD) soft.push([rec.a, rec.b]); else hard.push([rec.a, rec.b]);
      if (other && ((other[2] > 1e-6) !== (n0[2] > 1e-6))) silZ.push([rec.a, rec.b]);
    });
  }
  const res = { hard, soft, silZ };
  edgeCache.set(e.polys, res);
  return res;
}
// Segmentos para dibujar el sólido en la vista 2D (vista superior)
function planSegments(e) {
  const ed = solidEdges(e), out = [], seen = new Set();
  ed.hard.concat(ed.silZ).forEach(([a, b]) => {
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-7) return;
    const ka = r6(a[0]) + ',' + r6(a[1]), kb = r6(b[0]) + ',' + r6(b[1]);
    const key = ka < kb ? ka + '|' + kb : kb + '|' + ka;
    if (seen.has(key)) return; seen.add(key);
    out.push([a[0], a[1], b[0], b[1]]);
  });
  return out;
}
function solidBBox3(e) {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  e.polys.forEach(f => { for (let i = 0; i < f.length; i += 3) {
    x0 = Math.min(x0, f[i]); x1 = Math.max(x1, f[i]); y0 = Math.min(y0, f[i + 1]); y1 = Math.max(y1, f[i + 1]); z0 = Math.min(z0, f[i + 2]); z1 = Math.max(z1, f[i + 2]);
  } });
  return { x0, y0, z0, x1, y1, z1 };
}
function translateSolid(e, dx, dy, dz) {
  const c = JSON.parse(JSON.stringify(e));
  c.polys = c.polys.map(f => f.map((v, i) => r6(v + (i % 3 === 0 ? dx : i % 3 === 1 ? dy : dz))));
  return c;
}
const KIND_LABEL = { caja: 'Caja', cilindro: 'Cilindro', cono: 'Cono', esfera: 'Esfera', piramide: 'Pirámide', cuna: 'Cuña', toro: 'Toro',
  extrusion: 'Extrusión', revolucion: 'Revolución', barrido: 'Barrido', compuesto: 'Sólido compuesto' };

/* ════════════════════════════════════════════════
   PERFILES 2D → puntos
════════════════════════════════════════════════ */
function profilePts2(e) {
  if (!e) return null;
  if (e.type === 'rect') {
    const x0 = Math.min(e.p1.x, e.p2.x), x1 = Math.max(e.p1.x, e.p2.x), y0 = Math.min(e.p1.y, e.p2.y), y1 = Math.max(e.p1.y, e.p2.y);
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  }
  if (e.type === 'circle') { const out = []; for (let i = 0; i < SEG; i++) { const a = i / SEG * Math.PI * 2; out.push([e.c.x + e.r * Math.cos(a), e.c.y + e.r * Math.sin(a)]); } return out; }
  if (e.type === 'polyline') {
    let pts = e.pts.map(p => [p.x, p.y]);
    const closedByPoint = pts.length > 3 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1e-6;
    if (!e.closed && !closedByPoint) return null;
    if (closedByPoint) pts = pts.slice(0, -1);
    return pts.length >= 3 ? pts : null;
  }
  return null;
}
function pathPts3(e) {
  if (!e) return null;
  if (e.type === 'line') return { pts: [[e.p1.x, e.p1.y, 0], [e.p2.x, e.p2.y, 0]], closed: false };
  if (e.type === 'polyline') return { pts: e.pts.map(p => [p.x, p.y, 0]), closed: !!e.closed };
  if (e.type === 'arc') {
    let a1 = e.a1; while (a1 <= e.a0) a1 += Math.PI * 2;
    const n = Math.max(4, Math.round(SEG * (a1 - e.a0) / (Math.PI * 2))), pts = [];
    for (let i = 0; i <= n; i++) { const a = e.a0 + (a1 - e.a0) * i / n; pts.push([e.c.x + e.r * Math.cos(a), e.c.y + e.r * Math.sin(a), 0]); }
    return { pts, closed: false };
  }
  if (e.type === 'rect' || e.type === 'circle') { const p = profilePts2(e); return { pts: p.map(q => [q[0], q[1], 0]), closed: true }; }
  return null;
}
// Segmentos (polilíneas) de una entidad 2D para dibujarla en 3D sobre z=0
function entityLines2(e) {
  if (e.type === 'line') return [[[e.p1.x, e.p1.y], [e.p2.x, e.p2.y]]];
  if (e.type === 'rect' || e.type === 'circle') { const p = profilePts2(e); return [p.concat([p[0]])]; }
  if (e.type === 'polyline') { const p = e.pts.map(q => [q.x, q.y]); if (e.closed) p.push(p[0]); return [p]; }
  if (e.type === 'arc') return [pathPts3(e).pts.map(q => [q[0], q[1]])];
  return [];
}

/* ════════════════════════════════════════════════
   ESTADO DEL VISOR 3D
════════════════════════════════════════════════ */
let active = false, ready = false, loading = false;
let renderer, scene, camPersp, camOrtho, camera, controls, light, rootGroup, previewGroup, gridGroup;
let cubeRenderer, cubeScene, cubeCam, cubeMesh;
let viewEl, cubeEl, tipEl, markEl;
let usePersp = true, visualStyle = 'realista';
let tool3d = 'select', lastPrimitive = 'caja';
let cmd = null;          // comando en curso: { name, step, ... }
let typed = '';          // valor que se está tecleando
let hover = null;        // último punto bajo el cursor { p, snap, ... }
let lastEvt = null;      // último evento de puntero (para recalcular la vista previa)
let meshByIdx = [];
let dirty = true;
const raycaster = () => new THREE.Raycaster();

function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement('script'); s.integrity = THREE_SRI[THREE_URLS.indexOf(src)]; s.crossOrigin = 'anonymous'; s.src = src; s.onload = res; s.onerror = () => rej(new Error('No se pudo cargar ' + src)); document.head.appendChild(s); });
}
async function ensureThree() {
  if (window.THREE && THREE.OrbitControls) return;
  for (const u of THREE_URLS) { if (u.indexOf('OrbitControls') >= 0 && window.THREE && THREE.OrbitControls) continue; if (u.indexOf('three.min') >= 0 && window.THREE) continue; await loadScript(u); }
}

function themeColors() {
  const t = (typeof CANVAS_THEMES !== 'undefined' && CANVAS_THEMES[canvasTheme]) || { bg: '#0d1117', gridMinor: '#171c23', gridMajor: '#21262d', lineColor: '#e6edf3' };
  return t;
}
function hint(txt) { const h = document.getElementById('hint'); if (h) h.textContent = txt; }
function fmt(v) { return (typeof fmtLen === 'function') ? fmtLen(v) : v.toFixed(2); }

function initViewer() {
  viewEl = document.getElementById('view3d');
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(window.devicePixelRatio || 1);
  viewEl.appendChild(renderer.domElement);
  renderer.domElement.style.touchAction = 'none';
  scene = new THREE.Scene();
  camPersp = new THREE.PerspectiveCamera(45, 1, 0.01, 20000);
  camOrtho = new THREE.OrthographicCamera(-1, 1, 1, -1, -20000, 20000);
  [camPersp, camOrtho].forEach(c => c.up.set(0, 0, 1));
  camera = camPersp;
  camera.position.set(-12, -16, 12);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x404850, 0.75));
  light = new THREE.DirectionalLight(0xffffff, 0.65);
  scene.add(light); scene.add(light.target);
  rootGroup = new THREE.Group(); previewGroup = new THREE.Group(); gridGroup = new THREE.Group();
  scene.add(gridGroup, rootGroup, previewGroup);
  const axes = new THREE.AxesHelper(1); axes.renderOrder = 2; scene.add(axes);

  // La rueda la manejamos nosotros (zoom hacia el cursor); se registra antes que OrbitControls.
  renderer.domElement.addEventListener('wheel', onWheel, { passive: false });
  makeControls(new THREE.Vector3(0, 0, 0));

  renderer.domElement.addEventListener('pointerdown', onPointerDown);
  renderer.domElement.addEventListener('pointermove', onPointerMove);
  renderer.domElement.addEventListener('pointerup', onPointerUp);
  renderer.domElement.addEventListener('pointerleave', () => { if (markEl) markEl.style.display = 'none'; });
  renderer.domElement.addEventListener('contextmenu', e => e.preventDefault());

  tipEl = document.getElementById('tip3d');
  markEl = document.getElementById('snap3d');
  initViewCube();
  new ResizeObserver(resize).observe(viewEl);
  resize();
  ready = true;
  setView([-1, -1, 1], true);
  requestAnimationFrame(loop);
}
function makeControls(target) {
  if (controls) controls.dispose();
  controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.target.copy(target);
  controls.enableDamping = false;
  controls.screenSpacePanning = true;
  controls.rotateSpeed = 0.8;
  applyMouseMapping();
  controls.update();
}
function applyMouseMapping() {
  if (!controls) return;
  // Rueda presionada = desplazar; Shift + rueda presionada = órbita (OrbitControls invierte PAN↔ROTATE con Shift).
  controls.mouseButtons = {
    LEFT: tool3d === 'orbit' ? THREE.MOUSE.ROTATE : tool3d === 'pan' ? THREE.MOUSE.PAN : -1,
    MIDDLE: THREE.MOUSE.PAN,
    RIGHT: -1,
  };
  controls.touches = { ONE: tool3d === 'orbit' ? THREE.TOUCH.ROTATE : tool3d === 'pan' ? THREE.TOUCH.PAN : -1, TWO: THREE.TOUCH.DOLLY_PAN };
}
function resize() {
  if (!viewEl) return;
  const w = viewEl.clientWidth || 1, h = viewEl.clientHeight || 1;
  renderer.setSize(w, h, false);
  renderer.domElement.style.width = w + 'px'; renderer.domElement.style.height = h + 'px';
  camPersp.aspect = w / h; camPersp.updateProjectionMatrix();
  const a = w / h; camOrtho.left = -a; camOrtho.right = a; camOrtho.top = 1; camOrtho.bottom = -1; camOrtho.updateProjectionMatrix();
}
function loop() {
  if (active && ready) {
    if (dirty) { rebuildScene(); dirty = false; }
    light.position.copy(camera.position); light.target.position.copy(controls.target);
    renderer.setClearColor(themeColors().bg);
    renderer.render(scene, camera);
    renderCube();
  }
  requestAnimationFrame(loop);
}

/* ── Rejilla del plano XY ── */
let gridSig = '';
function rebuildGrid() {
  const ext = sceneExtent();
  const span = Math.max(20, (ext ? Math.max(ext.x1 - ext.x0, ext.y1 - ext.y0) : 0) * 2);
  let step = SNAP_STEP; while (span / step > 160) step *= 2;
  const cx = ext ? Math.round(((ext.x0 + ext.x1) / 2) / (step * 5)) * step * 5 : 0;
  const cy = ext ? Math.round(((ext.y0 + ext.y1) / 2) / (step * 5)) * step * 5 : 0;
  const half = Math.ceil(span / 2 / (step * 5)) * step * 5;
  const sig = [gridOn, step, half, cx, cy, canvasTheme].join('|');
  if (sig === gridSig) return; gridSig = sig;
  while (gridGroup.children.length) { const c = gridGroup.children.pop(); c.geometry.dispose(); c.material.dispose(); }
  if (!gridOn) return;
  const th = themeColors(), minor = [], major = [];
  const n = Math.round(half / step);
  for (let i = -n; i <= n; i++) {
    const arr = (i % 5 === 0) ? major : minor, v = i * step;
    arr.push(cx - half, cy + v, 0, cx + half, cy + v, 0, cx + v, cy - half, 0, cx + v, cy + half, 0);
  }
  [[minor, th.gridMinor], [major, th.gridMajor]].forEach(([arr, col]) => {
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    const m = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: col, depthWrite: false }));
    m.renderOrder = -1; gridGroup.add(m);
  });
}

/* ── Escena: sólidos y entidades 2D ── */
const geomCache = new WeakMap();
function solidGeometry(e) {
  let g = geomCache.get(e.polys);
  if (g) return g;
  const faces = solidFaces(e), fn = faces.map(f => vNorm(newellNormal(f)));
  const byPos = new Map();
  faces.forEach((f, fi) => f.forEach(p => { const k = ptKey(p); let l = byPos.get(k); if (!l) byPos.set(k, l = []); l.push(fi); }));
  const pos = [], nor = [], COS = Math.cos(32 * Math.PI / 180);
  const vnormal = (p, fi) => {
    const own = fn[fi]; let s = [0, 0, 0];
    (byPos.get(ptKey(p)) || []).forEach(o => { if (vDot(fn[o], own) >= COS) s = vAdd(s, fn[o]); });
    return vLen(s) > 0 ? vNorm(s) : own;
  };
  faces.forEach((f, fi) => {
    const ns = f.map(p => vnormal(p, fi));
    for (let i = 1; i < f.length - 1; i++) [0, i, i + 1].forEach(k => { pos.push(f[k][0], f[k][1], f[k][2]); nor.push(ns[k][0], ns[k][1], ns[k][2]); });
  });
  g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.computeBoundingSphere();
  geomCache.set(e.polys, g);
  return g;
}
function edgesGeometry(list) {
  const arr = []; list.forEach(([a, b]) => arr.push(a[0], a[1], a[2], b[0], b[1], b[2]));
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3)); return g;
}
function clearGroup(gr) {
  while (gr.children.length) {
    const c = gr.children.pop();
    c.traverse(o => { if (o.geometry && !o.userData.cachedGeom) o.geometry.dispose(); if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m.dispose()); });
  }
}
function solidMaterial(color, sel, ghost) {
  const xray = visualStyle === 'rayosx' || ghost;
  return new THREE.MeshLambertMaterial({
    color: sel ? 0x58a6ff : color, transparent: xray, opacity: ghost ? 0.45 : xray ? 0.35 : 1, depthWrite: !xray,
    side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
}
function addSolidObject(group, e, color, sel, ghost) {
  const obj = new THREE.Group();
  if (visualStyle !== 'alambrico') {
    const mesh = new THREE.Mesh(solidGeometry(e), solidMaterial(color, sel, ghost));
    mesh.userData.cachedGeom = true; obj.add(mesh); obj.userData.mesh = mesh;
  }
  const ed = solidEdges(e);
  const edgeCol = sel ? 0x58a6ff : (visualStyle === 'alambrico' || visualStyle === 'rayosx') ? color : 0x10151c;
  if (visualStyle !== 'sombreado' || sel) {
    obj.add(new THREE.LineSegments(edgesGeometry(ed.hard), new THREE.LineBasicMaterial({ color: edgeCol })));
  }
  if (visualStyle === 'alambrico') obj.add(new THREE.LineSegments(edgesGeometry(ed.soft), new THREE.LineBasicMaterial({ color: edgeCol, transparent: true, opacity: 0.25 })));
  group.add(obj);
  return obj;
}
function rebuildScene() {
  clearGroup(rootGroup);
  meshByIdx = [];
  rebuildGrid();
  const hidden = new Set(cmd && cmd.hideIdx ? cmd.hideIdx : []);
  entities.forEach((e, i) => {
    if (!isEntityVisible(e) || hidden.has(i)) return;
    const sel = selected.has(i) || (cmd && cmd.pickSet && cmd.pickSet.has(i)) || (cmd && cmd.pickSet2 && cmd.pickSet2.has(i));
    const col = new THREE.Color(entityColor(e));
    if (e.type === 'solid3d') {
      const obj = addSolidObject(rootGroup, e, col, sel, false);
      if (obj.userData.mesh) { obj.userData.mesh.userData.idx = i; meshByIdx.push(obj.userData.mesh); }
    } else {
      const lines = entityLines2(e);
      if (!lines.length) return;
      const arr = [];
      lines.forEach(pl => { for (let k = 0; k < pl.length - 1; k++) arr.push(pl[k][0], pl[k][1], 0, pl[k + 1][0], pl[k + 1][1], 0); });
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      rootGroup.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: sel ? 0x58a6ff : col })));
    }
  });
}
function markDirty() { dirty = true; }

/* ── Vista previa de un sólido en construcción ── */
function showPreview(faces, extraLines) {
  clearGroup(previewGroup);
  if (faces && faces.length) {
    const e = { polys: finishFaces(faces) };
    if (e.polys.length) {
      const obj = addSolidObject(previewGroup, e, new THREE.Color(0x22d3ee), false, true);
      obj.traverse(o => { if (o.geometry && o.userData.cachedGeom) { o.userData.cachedGeom = false; geomCache.delete(e.polys); } });
    }
  }
  if (extraLines && extraLines.length) {
    const arr = []; extraLines.forEach(([a, b]) => arr.push(a[0], a[1], a[2], b[0], b[1], b[2]));
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    const m = new THREE.LineSegments(g, new THREE.LineDashedMaterial({ color: 0x22d3ee, dashSize: 0.15, gapSize: 0.1, depthTest: false }));
    m.computeLineDistances(); m.renderOrder = 5; previewGroup.add(m);
  }
}

/* ════════════════════════════════════════════════
   CÁMARA: vistas, encuadre, zoom
════════════════════════════════════════════════ */
function sceneExtent() {
  let b = null;
  const grow = (x, y, z) => { if (!b) b = { x0: x, x1: x, y0: y, y1: y, z0: z, z1: z }; else { b.x0 = Math.min(b.x0, x); b.x1 = Math.max(b.x1, x); b.y0 = Math.min(b.y0, y); b.y1 = Math.max(b.y1, y); b.z0 = Math.min(b.z0, z); b.z1 = Math.max(b.z1, z); } };
  entities.forEach(e => {
    if (!isEntityVisible(e)) return;
    if (e.type === 'solid3d') { const s = solidBBox3(e); grow(s.x0, s.y0, s.z0); grow(s.x1, s.y1, s.z1); }
    else entityLines2(e).forEach(pl => pl.forEach(p => grow(p[0], p[1], 0)));
  });
  return b;
}
function viewDistance() { return camera.position.distanceTo(controls.target); }
function setView(dir, instant) {
  if (!ready) return;
  const d = vNorm(dir);
  let off = d.slice();
  // Vistas exactamente superior/inferior: inclinación mínima para que +Y quede arriba en pantalla
  if (Math.abs(d[2]) > 0.9999) off = vNorm([0, d[2] > 0 ? -1e-4 : 1e-4, d[2]]);
  const dist = usePersp ? viewDistance() : 1000;
  const t = controls.target.clone();
  const to = new THREE.Vector3(t.x + off[0] * dist, t.y + off[1] * dist, t.z + off[2] * dist);
  animateCamera(to, t, instant);
}
let anim = null;
function animateCamera(toPos, toTarget, instant) {
  const fromPos = camera.position.clone(), fromTarget = controls.target.clone();
  if (instant) { camera.position.copy(toPos); controls.target.copy(toTarget); controls.update(); return; }
  const t0 = performance.now(), dur = 320;
  // Interpolamos la dirección (no la posición) para que la cámara gire alrededor del objetivo
  const r0 = fromPos.clone().sub(fromTarget), r1 = toPos.clone().sub(toTarget);
  const l0 = r0.length(), l1 = r1.length();
  r0.normalize(); r1.normalize();
  anim = { cancel: false };
  const my = anim;
  const step = now => {
    if (my.cancel) return;
    let k = Math.min(1, (now - t0) / dur); k = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    const dir = r0.clone().lerp(r1, k);
    if (dir.length() < 1e-3) dir.set(0, -0.01, 1);
    dir.normalize().multiplyScalar(l0 + (l1 - l0) * k);
    const tgt = fromTarget.clone().lerp(toTarget, k);
    controls.target.copy(tgt); camera.position.copy(tgt).add(dir); controls.update();
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
function fit3d() {
  if (!ready) return;
  const b = sceneExtent();
  const c = b ? new THREE.Vector3((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2, (b.z0 + b.z1) / 2) : new THREE.Vector3(0, 0, 0);
  const R = b ? Math.max(0.5, Math.hypot(b.x1 - b.x0, b.y1 - b.y0, b.z1 - b.z0) / 2) : 8;
  const dir = camera.position.clone().sub(controls.target).normalize();
  if (usePersp) {
    const fov = camPersp.fov * Math.PI / 180, aspect = camPersp.aspect;
    const fit = Math.min(fov, 2 * Math.atan(Math.tan(fov / 2) * aspect));
    const dist = R / Math.sin(fit / 2) * 1.08;
    animateCamera(c.clone().add(dir.multiplyScalar(dist)), c, false);
  } else {
    const a = camOrtho.right; camOrtho.zoom = Math.min(1, a) / (R * 1.1); camOrtho.updateProjectionMatrix();
    animateCamera(c.clone().add(dir.multiplyScalar(1000)), c, false);
  }
  gridSig = ''; markDirty();
}
function zoom3d(factor) { // factor > 1 acerca
  if (!ready) return;
  if (usePersp) {
    const off = camera.position.clone().sub(controls.target).multiplyScalar(1 / factor);
    camera.position.copy(controls.target).add(off);
  } else { camOrtho.zoom *= factor; camOrtho.updateProjectionMatrix(); }
  controls.update();
}
function onWheel(ev) {
  ev.preventDefault(); ev.stopImmediatePropagation();
  if (anim) anim.cancel = true;
  const s = ev.deltaY > 0 ? 1 / 0.87 : 0.87; // < 1 acerca
  const rc = raycastFrom(ev);
  // Punto bajo el cursor: un sólido, el plano XY o, si no, un punto a la distancia del objetivo
  let P = null;
  const hits = rc.intersectObjects(meshByIdx, false);
  if (hits.length) P = hits[0].point.clone();
  if (!P) { const g = rayPlane(rc.ray, 0); if (g && (!usePersp || g.distanceTo(camera.position) < viewDistance() * 20)) P = g; }
  if (!P) P = rc.ray.at(viewDistance(), new THREE.Vector3());
  if (usePersp) {
    camera.position.copy(P.clone().add(camera.position.clone().sub(P).multiplyScalar(s)));
    controls.target.copy(P.clone().add(controls.target.clone().sub(P).multiplyScalar(s)));
  } else {
    const before = P.clone();
    camOrtho.zoom /= s; camOrtho.updateProjectionMatrix();
    const after = raycastFrom(ev).ray.origin.clone();
    const shift = before.clone().sub(projectOnto(after, before));
    camera.position.add(shift); controls.target.add(shift);
  }
  controls.update();
  if (lastEvt) onPointerMove(lastEvt);
}
function projectOnto(origin, p) { // punto del rayo ortográfico (que pasa por origin) más cercano a p
  const d = new THREE.Vector3(); camera.getWorldDirection(d);
  return origin.clone().add(d.multiplyScalar(p.clone().sub(origin).dot(d)));
}
function setPerspective(on) {
  if (!ready) return;
  const target = controls.target.clone(), dir = camera.position.clone().sub(target), dist = dir.length();
  dir.normalize();
  if (on) {
    camPersp.position.copy(target).add(dir.multiplyScalar(dist > 900 ? (1 / camOrtho.zoom) / Math.tan(camPersp.fov * Math.PI / 360) : dist));
    camera = camPersp;
  } else {
    const h = Math.tan(camPersp.fov * Math.PI / 360) * dist;
    camOrtho.zoom = 1 / Math.max(h, 1e-3); camOrtho.updateProjectionMatrix();
    camOrtho.position.copy(target).add(dir.multiplyScalar(1000));
    camera = camOrtho;
  }
  usePersp = on;
  makeControls(target);
  const b = document.getElementById('t3-persp'); if (b) { b.classList.toggle('active', on); b.querySelector('span').textContent = on ? 'Perspectiva' : 'Paralela'; }
}

/* ── ViewCube (propio) ── */
function faceTexture(label) {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#d0d7de'; g.fillRect(0, 0, 128, 128);
  g.strokeStyle = '#6e7781'; g.lineWidth = 6; g.strokeRect(3, 3, 122, 122);
  g.fillStyle = '#24292f'; g.font = 'bold ' + (label.length > 8 ? 17 : 20) + 'px Inter, Arial, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(label, 64, 64);
  const t = new THREE.CanvasTexture(c); t.anisotropy = 4; return t;
}
function initViewCube() {
  cubeEl = document.getElementById('viewcube');
  cubeRenderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  cubeRenderer.setPixelRatio(window.devicePixelRatio || 1);
  cubeRenderer.setSize(110, 110);
  cubeEl.appendChild(cubeRenderer.domElement);
  cubeScene = new THREE.Scene();
  cubeCam = new THREE.OrthographicCamera(-1.05, 1.05, 1.05, -1.05, 0.1, 10);
  cubeCam.up.set(0, 0, 1);
  // Orden de caras de BoxGeometry: +X, -X, +Y, -Y, +Z, -Z
  const labels = ['DERECHA', 'IZQUIERDA', 'POSTERIOR', 'FRONTAL', 'SUPERIOR', 'INFERIOR'];
  const mats = labels.map(l => new THREE.MeshBasicMaterial({ map: faceTexture(l) }));
  cubeMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mats);
  cubeScene.add(cubeMesh);
  cubeScene.add(new THREE.LineSegments(new THREE.EdgesGeometry(cubeMesh.geometry), new THREE.LineBasicMaterial({ color: 0x57606a })));
  // Brújula: anillo en el plano XY con N/S/E/O
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.78, 0.86, 48), new THREE.MeshBasicMaterial({ color: 0x8b949e, side: THREE.DoubleSide, transparent: true, opacity: 0.6 }));
  ring.position.z = -0.5; cubeScene.add(ring);
  [['N', 0, 0.98], ['S', 0, -0.98], ['E', 0.98, 0], ['O', -0.98, 0]].forEach(([t, x, y]) => {
    const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
    g.fillStyle = '#8b949e'; g.font = 'bold 40px Inter, Arial'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(t, 32, 34);
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false }));
    sp.scale.set(0.24, 0.24, 1); sp.position.set(x, y, -0.5); cubeScene.add(sp);
  });
  const el = cubeRenderer.domElement;
  let drag = null;
  el.addEventListener('pointerdown', ev => { drag = { x: ev.clientX, y: ev.clientY, moved: false }; el.setPointerCapture(ev.pointerId); });
  el.addEventListener('pointermove', ev => {
    if (!drag) { el.style.cursor = cubeHit(ev) ? 'pointer' : 'grab'; return; }
    const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true; drag.x = ev.clientX; drag.y = ev.clientY;
    orbitBy(-dx * 0.012, -dy * 0.012);
  });
  el.addEventListener('pointerup', ev => {
    if (drag && !drag.moved) { const v = cubeHit(ev); if (v) setView(v); }
    drag = null;
  });
}
function cubeHit(ev) {
  const r = cubeRenderer.domElement.getBoundingClientRect();
  const m = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  const rc = new THREE.Raycaster(); rc.setFromCamera(m, cubeCam);
  const h = rc.intersectObject(cubeMesh, false)[0];
  if (!h) return null;
  // Cara, arista o esquina según dónde cae el clic
  const p = h.point, v = [p.x, p.y, p.z].map(c => c > 0.3 ? 1 : c < -0.3 ? -1 : 0);
  return v.some(c => c) ? v : null;
}
function orbitBy(dAz, dEl) {
  if (anim) anim.cancel = true;
  const t = controls.target, off = camera.position.clone().sub(t);
  const r = off.length(); let az = Math.atan2(off.y, off.x), el = Math.acos(Math.max(-1, Math.min(1, off.z / r)));
  az += dAz; el = Math.max(0.001, Math.min(Math.PI - 0.001, el + dEl));
  camera.position.set(t.x + r * Math.sin(el) * Math.cos(az), t.y + r * Math.sin(el) * Math.sin(az), t.z + r * Math.cos(el));
  controls.update();
}
function renderCube() {
  const d = camera.position.clone().sub(controls.target).normalize().multiplyScalar(3);
  cubeCam.position.copy(d); cubeCam.quaternion.copy(camera.quaternion);
  cubeRenderer.render(cubeScene, cubeCam);
}

/* ════════════════════════════════════════════════
   PUNTOS: rayos, planos, snaps
════════════════════════════════════════════════ */
function raycastFrom(ev) {
  const r = renderer.domElement.getBoundingClientRect();
  const m = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  const rc = new THREE.Raycaster(); rc.setFromCamera(m, camera); rc.params.Line = { threshold: 0.05 };
  return rc;
}
function rayPlane(ray, z) {
  const dz = ray.direction.z;
  if (Math.abs(dz) < 1e-9) return null;
  const t = (z - ray.origin.z) / dz;
  if (t < 0 && usePersp) return null;
  return ray.at(t, new THREE.Vector3());
}
function toScreen3(p) {
  const v = new THREE.Vector3(p[0], p[1], p[2]).project(camera);
  const r = renderer.domElement.getBoundingClientRect();
  return { x: (v.x + 1) / 2 * r.width, y: (1 - v.y) / 2 * r.height, z: v.z };
}
function evScreen(ev) { const r = renderer.domElement.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; }
let snapCandCache = null;
function snapCandidates() {
  if (snapCandCache) return snapCandCache;
  const out = [];
  if (typeof objectSnapCandidates === 'function') objectSnapCandidates().forEach(c => out.push({ p: [c.x, c.y, 0], kind: c.kind }));
  const seen = new Set();
  entities.forEach(e => {
    if (e.type !== 'solid3d' || !isEntityVisible(e)) return;
    solidEdges(e).hard.forEach(([a, b]) => {
      [a, b].forEach(p => { const k = ptKey(p); if (!seen.has(k)) { seen.add(k); out.push({ p, kind: 'Vértice' }); } });
      const m = vLerp(a, b, 0.5), k = ptKey(m);
      if (!seen.has(k)) { seen.add(k); out.push({ p: m, kind: 'Medio' }); }
    });
  });
  return (snapCandCache = out);
}
function nearestSnap(ev, exclude) {
  if (!objectSnapOn) return null;
  const s = evScreen(ev), th = (inputIsTouch ? 18 : 11);
  const near = [];
  snapCandidates().forEach(c => {
    if (exclude && exclude(c)) return;
    const q = toScreen3(c.p); if (q.z > 1) return;
    const d = Math.hypot(q.x - s.x, q.y - s.y);
    if (d < th) near.push({ c, d });
  });
  near.sort((a, b) => a.d - b.d);
  // Descarta puntos tapados por un sólido (no se puede "enganchar" algo que no se ve)
  for (const { c } of near) { if (!occluded(c.p)) return c; }
  return null;
}
function occluded(p) {
  if (!meshByIdx.length || visualStyle === 'alambrico' || visualStyle === 'rayosx') return false;
  const P = new THREE.Vector3(p[0], p[1], p[2]);
  const rc = new THREE.Raycaster();
  let origin, dir, dist;
  if (usePersp) { origin = camera.position.clone(); dir = P.clone().sub(origin); dist = dir.length(); dir.normalize(); }
  else { dir = new THREE.Vector3(); camera.getWorldDirection(dir); origin = P.clone().sub(dir.clone().multiplyScalar(5000)); dist = 5000; }
  rc.set(origin, dir);
  const h = rc.intersectObjects(meshByIdx, false)[0];
  return !!h && h.distance < dist - Math.max(1e-3, dist * 1e-4);
}
// Punto en un plano horizontal (z = planeZ) con snaps de rejilla, objeto y ortogonal
function pickPoint(ev, planeZ, from) {
  const sn = nearestSnap(ev);
  if (sn) return { p: sn.p.slice(), snap: sn.kind };
  const rc = raycastFrom(ev);
  const g = rayPlane(rc.ray, planeZ);
  if (!g) return null;
  let p = [g.x, g.y, planeZ];
  if (snapOn) { p[0] = Math.round(p[0] / SNAP_STEP) * SNAP_STEP; p[1] = Math.round(p[1] / SNAP_STEP) * SNAP_STEP; }
  if (from && orthoOn) { if (Math.abs(p[0] - from[0]) >= Math.abs(p[1] - from[1])) p[1] = from[1]; else p[0] = from[0]; }
  return { p, snap: null };
}
// Primer punto de una forma: sobre la cara superior de un sólido si el cursor está encima, si no el plano XY
function pickBasePoint(ev) {
  const sn = nearestSnap(ev);
  if (sn) return { p: sn.p.slice(), snap: sn.kind, planeZ: sn.p[2] };
  const rc = raycastFrom(ev);
  const h = rc.intersectObjects(meshByIdx, false)[0];
  if (h && h.face && Math.abs(h.face.normal.z) > 0.999) {
    const z = h.point.z, r = pickPoint(ev, z);
    return r ? Object.assign(r, { planeZ: z, onFace: true }) : null;
  }
  const r = pickPoint(ev, 0);
  return r ? Object.assign(r, { planeZ: 0 }) : null;
}
// Distancia a lo largo de una recta (base + t·dir) más cercana al rayo del cursor
function pickAlong(ev, base, dir) {
  const sn = nearestSnap(ev);
  if (sn) return { t: vDot(vSub(sn.p, base), dir), snap: sn.kind };
  const ray = raycastFrom(ev).ray;
  const o = [ray.origin.x, ray.origin.y, ray.origin.z], d = [ray.direction.x, ray.direction.y, ray.direction.z];
  const w = vSub(base, o), a = vDot(dir, dir), b = vDot(dir, d), c = vDot(d, d), dd = vDot(dir, w), e = vDot(d, w);
  const den = a * c - b * b;
  let t = Math.abs(den) < 1e-12 ? 0 : (b * e - c * dd) / den;
  if (snapOn) { const st = SNAP_STEP / 5; t = Math.round(t / st) * st; }
  return { t, snap: null };
}

/* ── Selección de objetos bajo el cursor ── */
function pickSolid(ev) {
  const h = raycastFrom(ev).intersectObjects(meshByIdx, false)[0];
  return h ? { idx: h.object.userData.idx, hit: h } : null;
}
function pick2D(ev, filter) {
  const s = evScreen(ev), th = inputIsTouch ? 14 : 8;
  let best = -1, bd = th;
  entities.forEach((e, i) => {
    if (e.type === 'solid3d' || !isEntityVisible(e) || isEntityLocked(e)) return;
    if (filter && !filter(e)) return;
    entityLines2(e).forEach(pl => {
      for (let k = 0; k < pl.length - 1; k++) {
        const a = toScreen3([pl[k][0], pl[k][1], 0]), b = toScreen3([pl[k + 1][0], pl[k + 1][1], 0]);
        if (a.z > 1 || b.z > 1) continue;
        const d = distSeg2(s, a, b);
        if (d < bd) { bd = d; best = i; }
      }
    });
  });
  if (best >= 0) return best;
  // Clic dentro de un perfil cerrado (sobre el plano XY): el de menor área
  const g = rayPlane(raycastFrom(ev).ray, 0);
  if (!g) return -1;
  let inside = -1, ia = Infinity;
  entities.forEach((e, i) => {
    if (e.type === 'solid3d' || !isEntityVisible(e) || isEntityLocked(e)) return;
    if (filter && !filter(e)) return;
    const pr = profilePts2(e); if (!pr) return;
    const pts = pr.map(q => ({ x: q[0], y: q[1] }));
    if (pointInPolygon({ x: g.x, y: g.y }, pts)) { const a = Math.abs(polygonArea(pts)); if (a < ia) { ia = a; inside = i; } }
  });
  return inside;
}
function distSeg2(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
  let t = l2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0; t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/* ════════════════════════════════════════════════
   COMANDOS
════════════════════════════════════════════════ */
const PRIMS = {
  caja:     { label: 'Caja',     steps: ['Especifica la primera esquina', 'Especifica la esquina opuesta o escribe largo,ancho', 'Especifica la altura'] },
  cilindro: { label: 'Cilindro', steps: ['Especifica el centro de la base', 'Especifica el radio (o escribe d,valor para diámetro)', 'Especifica la altura'] },
  cono:     { label: 'Cono',     steps: ['Especifica el centro de la base', 'Especifica el radio de la base (o d,valor)', 'Especifica la altura'] },
  esfera:   { label: 'Esfera',   steps: ['Especifica el centro', 'Especifica el radio (o d,valor para diámetro)'] },
  piramide: { label: 'Pirámide', steps: ['Especifica el centro de la base (escribe l,N para N lados)', 'Especifica el radio de la base', 'Especifica la altura'] },
  cuna:     { label: 'Cuña',     steps: ['Especifica la primera esquina', 'Especifica la esquina opuesta o escribe largo,ancho', 'Especifica la altura'] },
  toro:     { label: 'Toro',     steps: ['Especifica el centro', 'Especifica el radio del toro', 'Especifica el radio del tubo'] },
};
const OTHER_PROMPTS = {
  extruir: ['Selecciona un perfil cerrado (rectángulo, círculo o polilínea cerrada)', 'Especifica la altura de extrusión (valor negativo = hacia abajo)'],
  revolucion: ['Selecciona un perfil cerrado a revolucionar', 'Especifica el primer punto del eje', 'Especifica el segundo punto del eje', 'Ángulo de revolución: escribe los grados y Enter (Enter solo = 360°)'],
  barrido: ['Selecciona un perfil cerrado a barrer', 'Selecciona la trayectoria (línea, polilínea o arco)'],
  presspull: ['Clic dentro de un perfil cerrado o sobre una cara de un sólido', 'Mueve para definir la distancia y haz clic, o escribe el valor y Enter'],
  union: ['Selecciona los sólidos a unir · Enter (o clic derecho) para terminar'],
  diferencia: ['Selecciona los sólidos de los que se va a restar · Enter para continuar', 'Selecciona los sólidos a restar · Enter para terminar'],
  interseccion: ['Selecciona los sólidos a intersecar · Enter para terminar'],
  mover: ['Selecciona los objetos a mover · Enter para continuar', 'Especifica el punto base', 'Especifica el segundo punto (o escribe dx,dy,dz y Enter)'],
};
const SELECT_HINT = 'Clic en un sólido o línea para seleccionar (Shift suma) · Supr borra · Rueda: zoom · Rueda presionada: desplazar · Shift + rueda presionada: órbita';

function promptText() {
  if (!cmd) return tool3d === 'orbit' ? 'Arrastra para orbitar alrededor del modelo · Esc para salir'
    : tool3d === 'pan' ? 'Arrastra para desplazar la vista · Esc para salir' : SELECT_HINT;
  const list = PRIMS[cmd.name] ? PRIMS[cmd.name].steps : OTHER_PROMPTS[cmd.name];
  let t = (PRIMS[cmd.name] ? PRIMS[cmd.name].label : cmdLabel(cmd.name)) + ' — ' + (list[cmd.step] || '');
  if (typed) t += ' : ' + typed;
  return t + ' · Esc cancela';
}
function cmdLabel(n) { return { extruir: 'Extruir', revolucion: 'Revolución', barrido: 'Barrido', presspull: 'Presionar/Tirar', union: 'Unión', diferencia: 'Diferencia', interseccion: 'Intersección', mover: 'Mover' }[n] || n; }
function refreshHint() { hint(promptText()); updateTip(); }

function startCmd(name) {
  if (!active) return;
  closeMenus3d();
  if (PRIMS[name]) lastPrimitive = name;
  cmd = { name, step: 0, sides: 4 };
  typed = '';
  if (name === 'union' || name === 'interseccion' || name === 'diferencia') {
    cmd.pickSet = new Set([...selected].filter(i => entities[i] && entities[i].type === 'solid3d'));
    selected.clear();
  }
  if (name === 'mover') {
    if (selected.size) { cmd.moveIdx = [...selected]; cmd.step = 1; selected.clear(); cmd.pickSet = new Set(cmd.moveIdx); }
    else cmd.pickSet = new Set();
  }
  if (name === 'extruir' || name === 'revolucion' || name === 'barrido') {
    const pre = [...selected].find(i => entities[i] && profilePts2(entities[i]));
    if (pre != null) { selected.clear(); setProfile(pre); }
  }
  tool3d = 'cmd';
  updateToolButtons(); applyMouseMapping(); clearGroup(previewGroup); markDirty(); refreshHint();
}
function setProfile(i) {
  cmd.profileIdx = i; cmd.profile = profilePts2(entities[i]); cmd.step = 1;
  cmd.pickSet = new Set([i]);
}
function endCmd(msg) {
  cmd = null; typed = ''; tool3d = 'select';
  clearGroup(previewGroup); snapCandCache = null;
  updateToolButtons(); applyMouseMapping(); markDirty();
  hint(msg || SELECT_HINT); updateTip();
}
function setTool3d(t) {
  if (cmd) endCmd();
  tool3d = t; updateToolButtons(); applyMouseMapping(); refreshHint();
}
function addSolid(faces, kind, layerFrom) {
  const polys = finishFaces(faces);
  if (!polys.length) { hint('No se pudo crear el sólido (geometría vacía)'); return null; }
  const e = { type: 'solid3d', kind, polys, layer: layerFrom ? (layerFrom.layer || currentLayer) : currentLayer };
  if (layerFrom && layerFrom.color) e.color = layerFrom.color;
  entities.push(e);
  return e;
}
function commitSolid(faces, kind, removeIdx, layerFrom) {
  const e = addSolid(faces, kind, layerFrom);
  if (!e) return;
  if (removeIdx != null) entities.splice(removeIdx, 1);
  snapCandCache = null;
  pushHistory();
  const msg = (KIND_LABEL[kind] || 'Sólido') + ' creado · Volumen: ' + (typeof fmtVol === 'function' ? fmtVol(solidVolume(e)) : solidVolume(e).toFixed(3));
  const again = PRIMS[kind] ? kind : null;
  endCmd(msg);
  if (again) { startCmd(again); hint(msg + ' · ' + promptText()); }
}

/* Valores tecleados */
function parseTyped() {
  const t = typed.trim().toLowerCase();
  if (!t) return null;
  if (t[0] === 'd' && t.indexOf(',') > 0) { const v = parseFloat(t.split(',')[1]); return isFinite(v) ? { diam: toWorldLen(v) } : null; }
  if (t[0] === 'l' && t.indexOf(',') > 0) { const v = parseInt(t.split(',')[1], 10); return isFinite(v) ? { sides: v } : null; }
  const parts = t.split(',').map(s => parseFloat(s));
  if (parts.some(v => !isFinite(v))) return null;
  return { nums: parts };
}

// Geometría de la vista previa / resultado para la primitiva en curso
function primFaces(c, p3, h) {
  const n = cmd.name, a = cmd.a;
  if (n === 'caja' || n === 'cuna') {
    const b = cmd.b || p3; if (!b) return null;
    const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
    if (x1 - x0 < 1e-6 || y1 - y0 < 1e-6) return null;
    const hh = h == null ? 0.001 : h;
    if (Math.abs(hh) < 1e-6) return null;
    if (n === 'caja') return boxFaces(x0, y0, a[2], x1, y1, a[2] + hh);
    return wedgeFaces(a[0] <= b[0] ? x0 : x1, y0, a[0] <= b[0] ? x1 : x0, y1, a[2], hh);
  }
  if (n === 'cilindro' || n === 'cono' || n === 'piramide') {
    const r = cmd.r != null ? cmd.r : (p3 ? Math.hypot(p3[0] - a[0], p3[1] - a[1]) : 0);
    if (r < 1e-6) return null;
    const hh = h == null ? 0.001 : h;
    if (Math.abs(hh) < 1e-6) return null;
    if (n === 'cilindro') return cylinderFaces(a, r, hh);
    if (n === 'cono') return coneFaces(a, r, hh);
    const ang = cmd.ang != null ? cmd.ang : (p3 ? Math.atan2(p3[1] - a[1], p3[0] - a[0]) : 0);
    return pyramidFaces(a, r, ang, cmd.sides || 4, hh);
  }
  if (n === 'esfera') { const r = c; return r > 1e-6 ? sphereFaces(a, r) : null; }
  if (n === 'toro') { const R = cmd.r, r = c; return R > 1e-6 && r > 1e-6 && r < R ? torusFaces(a, R, r) : null; }
  return null;
}

function onPrimitiveClick(pt, ev) {
  const n = cmd.name;
  if (cmd.step === 0) {
    const b = pt; if (!b) return;
    cmd.a = b.p; cmd.planeZ = b.planeZ != null ? b.planeZ : b.p[2]; cmd.a[2] = cmd.planeZ;
    cmd.step = 1; typed = ''; refreshHint(); return;
  }
  if (cmd.step === 1) {
    if (!pt) return;
    if (n === 'caja' || n === 'cuna') {
      if (Math.abs(pt.p[0] - cmd.a[0]) < 1e-6 || Math.abs(pt.p[1] - cmd.a[1]) < 1e-6) return;
      cmd.b = [pt.p[0], pt.p[1], cmd.a[2]];
    } else if (n === 'esfera') { const r = vLen(vSub(pt.p, cmd.a)); if (r > 1e-6) commitSolid(sphereFaces(cmd.a, r), 'esfera'); return; }
    else {
      const r = Math.hypot(pt.p[0] - cmd.a[0], pt.p[1] - cmd.a[1]); if (r < 1e-6) return;
      cmd.r = r; cmd.ang = Math.atan2(pt.p[1] - cmd.a[1], pt.p[0] - cmd.a[0]);
    }
    cmd.step = 2; typed = ''; refreshHint(); return;
  }
  if (cmd.step === 2) {
    if (n === 'toro') {
      const r = pt ? Math.abs(vLen(vSub(pt.p, cmd.a)) - cmd.r) : 0;
      const f = primFaces(r); if (f) commitSolid(f, 'toro'); return;
    }
    const h = pickAlong(ev, cmd.anchor || cmd.a, [0, 0, 1]).t;
    const f = primFaces(null, null, h); if (f) commitSolid(f, n);
  }
}
function onPrimitiveTyped() {
  const v = parseTyped(); if (!v) return;
  const n = cmd.name;
  if (v.sides && n === 'piramide') { cmd.sides = Math.max(3, Math.min(32, v.sides)); typed = ''; refreshHint(); return; }
  if (cmd.step === 0) {
    if (v.nums && v.nums.length >= 2) { cmd.a = [toWorldLen(v.nums[0]), toWorldLen(v.nums[1]), v.nums.length > 2 ? toWorldLen(v.nums[2]) : 0]; cmd.planeZ = cmd.a[2]; cmd.step = 1; }
    typed = ''; refreshHint(); return;
  }
  if (cmd.step === 1) {
    if (n === 'caja' || n === 'cuna') {
      if (!v.nums) return;
      const L = toWorldLen(v.nums[0]), W = toWorldLen(v.nums.length > 1 ? v.nums[1] : v.nums[0]);
      // El signo lo da el lado hacia donde está el cursor
      const sx = hover && hover.p && hover.p[0] < cmd.a[0] ? -1 : 1, sy = hover && hover.p && hover.p[1] < cmd.a[1] ? -1 : 1;
      cmd.b = [cmd.a[0] + sx * Math.abs(L), cmd.a[1] + sy * Math.abs(W), cmd.a[2]];
      cmd.step = 2;
    } else {
      const r = v.diam ? v.diam / 2 : v.nums ? toWorldLen(Math.abs(v.nums[0])) : 0;
      if (r < 1e-6) return;
      if (n === 'esfera') { typed = ''; commitSolid(sphereFaces(cmd.a, r), 'esfera'); return; }
      cmd.r = r; cmd.ang = hover && hover.p ? Math.atan2(hover.p[1] - cmd.a[1], hover.p[0] - cmd.a[0]) : 0; cmd.step = 2;
    }
    typed = ''; refreshHint(); return;
  }
  if (cmd.step === 2) {
    if (!v.nums) return;
    const val = toWorldLen(v.nums[0]);
    typed = '';
    if (n === 'toro') { const f = primFaces(Math.abs(val)); if (f) commitSolid(f, 'toro'); else hint('El radio del tubo debe ser menor que el radio del toro'); return; }
    const f = primFaces(null, null, val); if (f) commitSolid(f, n);
  }
}
function primitivePreview(ev) {
  const n = cmd.name;
  if (cmd.step === 0) { clearGroup(previewGroup); return; }
  if (cmd.step === 1) {
    const pt = pickPoint(ev, cmd.a[2], cmd.a); hover = pt; if (!pt) return;
    if (n === 'caja' || n === 'cuna') {
      const x0 = cmd.a[0], y0 = cmd.a[1], x1 = pt.p[0], y1 = pt.p[1], z = cmd.a[2];
      showPreview(null, [[[x0, y0, z], [x1, y0, z]], [[x1, y0, z], [x1, y1, z]], [[x1, y1, z], [x0, y1, z]], [[x0, y1, z], [x0, y0, z]]]);
      setTip(ev, fmt(Math.abs(x1 - x0)) + ' × ' + fmt(Math.abs(y1 - y0)));
    } else if (n === 'esfera') {
      const r = vLen(vSub(pt.p, cmd.a)); showPreview(primFaces(r), [[cmd.a, pt.p]]); setTip(ev, 'R = ' + fmt(r));
    } else {
      const r = Math.hypot(pt.p[0] - cmd.a[0], pt.p[1] - cmd.a[1]);
      const ring = circlePts(cmd.a, r, cmd.a[2], SEG), lines = [[cmd.a, pt.p]];
      if (n === 'piramide') { const f = pyramidFaces(cmd.a, r, Math.atan2(pt.p[1] - cmd.a[1], pt.p[0] - cmd.a[0]), cmd.sides || 4, 0.001); const b = f[0]; b.forEach((p, i) => lines.push([p, b[(i + 1) % b.length]])); }
      else ring.forEach((p, i) => lines.push([p, ring[(i + 1) % ring.length]]));
      showPreview(null, lines); setTip(ev, 'R = ' + fmt(r));
    }
    return;
  }
  if (cmd.step === 2) {
    if (n === 'toro') {
      const pt = pickPoint(ev, cmd.a[2]); hover = pt; if (!pt) return;
      const r = Math.abs(vLen(vSub(pt.p, cmd.a)) - cmd.r);
      showPreview(primFaces(r)); setTip(ev, 'r tubo = ' + fmt(r)); return;
    }
    const h = pickAlong(ev, cmd.a, [0, 0, 1]).t;
    showPreview(primFaces(null, null, h)); setTip(ev, 'Altura = ' + fmt(h));
  }
}

/* Extruir / Presionar-tirar */
function extrudeFacesFor(profile, z, h) { return prismFaces(profile.map(q => [q[0], q[1], z]), [0, 0, h]); }
function onExtrude(ev, isPreview) {
  if (cmd.step === 0) {
    if (isPreview) return;
    const i = pick2D(ev, e => !!profilePts2(e));
    if (i < 0) { hint('Extruir — eso no es un perfil cerrado. Elige un rectángulo, círculo o polilínea cerrada · Esc cancela'); return; }
    setProfile(i); markDirty(); refreshHint(); return;
  }
  const h = pickAlong(ev, centroid3(cmd.profile, 0), [0, 0, 1]).t;
  if (isPreview) { showPreview(Math.abs(h) > 1e-6 ? extrudeFacesFor(cmd.profile, 0, h) : null); setTip(ev, 'Altura = ' + fmt(h)); return; }
  if (Math.abs(h) > 1e-6) commitSolid(extrudeFacesFor(cmd.profile, 0, h), 'extrusion', cmd.profileIdx, entities[cmd.profileIdx]);
}
function centroid3(pr, z) { let x = 0, y = 0; pr.forEach(q => { x += q[0]; y += q[1]; }); return [x / pr.length, y / pr.length, z]; }

// Cara plana de un sólido bajo el cursor: todas sus caras coplanares con la tocada
function faceRegion(idx, hit) {
  const e = entities[idx], faces = solidFaces(e);
  const n = [hit.face.normal.x, hit.face.normal.y, hit.face.normal.z];
  const p = [hit.point.x, hit.point.y, hit.point.z];
  const w = vDot(n, p);
  const sel = faces.filter(f => { const fn = vNorm(newellNormal(f)); return vDot(fn, n) > 0.9999 && Math.abs(vDot(n, f[0]) - w) < 1e-5; });
  return { n, faces: sel, base: p };
}
function onPresspull(ev, isPreview) {
  if (cmd.step === 0) {
    if (isPreview) return;
    const s = pickSolid(ev);
    const i2 = pick2D(ev, e => !!profilePts2(e));
    if (s && s.hit.face) {
      const fr = faceRegion(s.idx, s.hit);
      if (!fr.faces.length) return;
      cmd.solidIdx = s.idx; cmd.region = fr; cmd.step = 1; cmd.pickSet = new Set([s.idx]);
    } else if (i2 >= 0) {
      setProfile(i2);
    } else { hint('Presionar/Tirar — haz clic dentro de un perfil cerrado o sobre una cara plana de un sólido · Esc cancela'); return; }
    markDirty(); refreshHint(); return;
  }
  if (cmd.region) {
    const fr = cmd.region, d = pickAlong(ev, fr.base, fr.n).t;
    const prism = () => { let acc = null; fr.faces.forEach(f => { const pf = orient(prismFaces(f, vMul(fr.n, d))); acc = acc ? csgUnion(acc, pf) : pf; }); return acc; };
    if (isPreview) { showPreview(Math.abs(d) > 1e-6 ? fr.faces.reduce((a, f) => a.concat(prismFaces(f, vMul(fr.n, d))), []) : null); setTip(ev, (d >= 0 ? 'Tirar ' : 'Presionar ') + fmt(Math.abs(d))); return; }
    if (Math.abs(d) < 1e-6) return;
    applyPresspullSolid(d, prism());
    return;
  }
  onExtrude(ev, isPreview);
}
function applyPresspullSolid(d, prism) {
  const e = entities[cmd.solidIdx], base = solidFaces(e);
  const res = d > 0 ? csgUnion(base, prism) : csgSubtract(base, prism);
  const polys = finishFaces(res);
  if (!polys.length) { hint('Presionar/Tirar — el resultado quedó vacío'); return; }
  const ne = JSON.parse(JSON.stringify(e)); ne.polys = polys; ne.kind = 'compuesto';
  entities[cmd.solidIdx] = ne;
  snapCandCache = null; pushHistory();
  endCmd('Presionar/Tirar aplicado · Volumen: ' + fmtVol(solidVolume(ne)));
  startCmd('presspull');
}

/* Revolución */
function onRevolve(ev, isPreview) {
  if (cmd.step === 0) {
    if (isPreview) return;
    const i = pick2D(ev, e => !!profilePts2(e));
    if (i < 0) { hint('Revolución — elige un perfil cerrado · Esc cancela'); return; }
    setProfile(i); markDirty(); refreshHint(); return;
  }
  const pt = pickPoint(ev, 0, cmd.step === 2 ? cmd.ax1 : null);
  hover = pt;
  if (cmd.step === 1) { if (!isPreview && pt) { cmd.ax1 = pt.p; cmd.ax1[2] = 0; cmd.step = 2; refreshHint(); } return; }
  if (cmd.step === 2) {
    if (!pt) return;
    const ax2 = [pt.p[0], pt.p[1], 0];
    if (vLen(vSub(ax2, cmd.ax1)) < 1e-6) return;
    if (isPreview) {
      const f = revolveSafe(cmd.ax1, ax2, 360);
      showPreview(f, [[vAdd(cmd.ax1, vMul(vNorm(vSub(ax2, cmd.ax1)), -1)), vAdd(ax2, vMul(vNorm(vSub(ax2, cmd.ax1)), 1))]]);
      return;
    }
    if (!revolveSafe(cmd.ax1, ax2, 360)) { hint('Revolución — el eje atraviesa el perfil; elige un eje a un lado del perfil · Esc cancela'); return; }
    cmd.ax2 = ax2; cmd.step = 3; typed = ''; refreshHint();
  }
}
function revolveSafe(a, b, ang) {
  const d = vNorm(vSub(b, a));
  let pos = false, neg = false;
  cmd.profile.forEach(q => { const s = d[0] * (q[1] - a[1]) - d[1] * (q[0] - a[0]); if (s > 1e-7) pos = true; if (s < -1e-7) neg = true; });
  if (pos && neg) return null;
  return revolveFaces(cmd.profile.map(q => [q[0], q[1], 0]), a, b, ang);
}
function finishRevolve(angle) {
  const f = revolveSafe(cmd.ax1, cmd.ax2, angle);
  if (f) commitSolid(f, 'revolucion', cmd.profileIdx, entities[cmd.profileIdx]);
}

/* Barrido */
function onSweep(ev, isPreview) {
  if (cmd.step === 0) {
    if (isPreview) return;
    const i = pick2D(ev, e => !!profilePts2(e));
    if (i < 0) { hint('Barrido — elige un perfil cerrado · Esc cancela'); return; }
    setProfile(i); markDirty(); refreshHint(); return;
  }
  if (isPreview) return;
  const j = pick2D(ev, e => !!pathPts3(e));
  if (j < 0 || j === cmd.profileIdx) { hint('Barrido — elige una línea, polilínea o arco como trayectoria · Esc cancela'); return; }
  const path = pathPts3(entities[j]);
  const c = centroid3(cmd.profile, 0);
  const local = cmd.profile.map(q => [q[0] - c[0], q[1] - c[1]]);
  const f = sweepFaces(local, path.pts, path.closed);
  commitSolid(f, 'barrido', cmd.profileIdx, entities[cmd.profileIdx]);
}

/* Booleanas */
function onBoolPick(ev) {
  const s = pickSolid(ev);
  if (!s) return;
  const set = (cmd.name === 'diferencia' && cmd.step === 1) ? (cmd.pickSet2 = cmd.pickSet2 || new Set()) : cmd.pickSet;
  if (cmd.name === 'diferencia' && cmd.step === 1 && cmd.pickSet.has(s.idx)) return;
  if (set.has(s.idx)) set.delete(s.idx); else set.add(s.idx);
  markDirty(); refreshHint();
}
function finishBool() {
  const n = cmd.name;
  if (n === 'diferencia' && cmd.step === 0) {
    if (!cmd.pickSet.size) return;
    cmd.step = 1; cmd.pickSet2 = new Set(); refreshHint(); return;
  }
  const A = [...cmd.pickSet];
  if (n === 'union' && A.length < 2) { hint('Unión — selecciona al menos dos sólidos · Esc cancela'); return; }
  if (n === 'interseccion' && A.length < 2) { hint('Intersección — selecciona al menos dos sólidos · Esc cancela'); return; }
  if (n === 'diferencia' && !(cmd.pickSet2 && cmd.pickSet2.size)) { hint('Diferencia — selecciona los sólidos a restar · Esc cancela'); return; }
  hint('Calculando…');
  setTimeout(() => {
    const fold = (idxs, fn) => idxs.slice(1).reduce((acc, i) => fn(acc, solidFaces(entities[i])), solidFaces(entities[idxs[0]]));
    let res;
    try {
      if (n === 'union') res = fold(A, csgUnion);
      else if (n === 'interseccion') res = fold(A, csgIntersect);
      else res = csgSubtract(fold(A, csgUnion), fold([...cmd.pickSet2], csgUnion));
    } catch (err) { endCmd('No se pudo completar la operación (' + err.message + ')'); return; }
    const polys = finishFaces(res);
    if (!polys.length) { endCmd(n === 'interseccion' ? 'Intersección vacía: los sólidos no se tocan. No se cambió nada.' : 'El resultado quedó vacío. No se cambió nada.'); return; }
    const first = entities[A[0]];
    const ne = { type: 'solid3d', kind: 'compuesto', polys, layer: first.layer || currentLayer };
    if (first.color) ne.color = first.color;
    const remove = new Set(A.concat(cmd.pickSet2 ? [...cmd.pickSet2] : []));
    entities = entities.filter((_, i) => !remove.has(i));
    entities.push(ne);
    selected.clear(); snapCandCache = null; pushHistory();
    endCmd(cmdLabel(n) + ' lista · Volumen: ' + fmtVol(solidVolume(ne)));
  }, 20);
}

/* Mover */
function onMove(ev, isPreview) {
  if (cmd.step === 0) {
    if (isPreview) return;
    const s = pickSolid(ev); const i = s ? s.idx : pick2D(ev);
    if (i == null || i < 0) return;
    if (cmd.pickSet.has(i)) cmd.pickSet.delete(i); else cmd.pickSet.add(i);
    markDirty(); refreshHint(); return;
  }
  if (cmd.step === 1) { if (isPreview) return; const b = pickBasePoint(ev); if (!b) return; cmd.base = b.p; cmd.step = 2; refreshHint(); return; }
  const pt = pickPoint(ev, cmd.base[2], cmd.base); hover = pt; if (!pt) return;
  const d = vSub(pt.p, cmd.base);
  if (isPreview) { movePreview(d); setTip(ev, fmt(vLen(d))); return; }
  doMove(d);
}
function movedCopy(e, d) { return e.type === 'solid3d' ? translateSolid(e, d[0], d[1], d[2]) : translateEntity(e, d[0], d[1]); }
function movePreview(d) {
  cmd.hideIdx = cmd.moveIdx; markDirty();
  clearGroup(previewGroup);
  cmd.moveIdx.forEach(i => {
    const e = movedCopy(entities[i], d);
    if (e.type === 'solid3d') { const obj = addSolidObject(previewGroup, e, new THREE.Color(0x22d3ee), false, true); obj.traverse(o => { o.userData.cachedGeom = false; }); geomCache.delete(e.polys); }
    else { const arr = []; entityLines2(e).forEach(pl => { for (let k = 0; k < pl.length - 1; k++) arr.push(pl[k][0], pl[k][1], 0, pl[k + 1][0], pl[k + 1][1], 0); });
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3)); previewGroup.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x22d3ee }))); }
  });
}
function doMove(d) {
  if (vLen(d) < 1e-9) return;
  cmd.moveIdx.forEach(i => { entities[i] = movedCopy(entities[i], d); });
  snapCandCache = null; pushHistory();
  endCmd('Objetos movidos ' + fmt(vLen(d)));
}

/* ════════════════════════════════════════════════
   EVENTOS DEL PUNTERO
════════════════════════════════════════════════ */
let downInfo = null;
function ensureScene() { if (dirty && ready) { rebuildScene(); dirty = false; } }
function onPointerDown(ev) {
  ensureScene();
  inputIsTouch = ev.pointerType === 'touch';
  if (anim) anim.cancel = true;
  if (ev.button === 1) return; // rueda: desplazar/órbita (OrbitControls)
  if (tool3d === 'orbit' || tool3d === 'pan') return;
  if (ev.button === 2) { onEnter(); return; }
  if (ev.pointerType === 'touch') { downInfo = { x: ev.clientX, y: ev.clientY, id: ev.pointerId }; onPointerMove(ev); return; }
  handleClick(ev);
}
function onPointerUp(ev) {
  if (ev.pointerType === 'touch' && downInfo && downInfo.id === ev.pointerId) {
    const moved = Math.hypot(ev.clientX - downInfo.x, ev.clientY - downInfo.y);
    downInfo = null;
    if (moved < 30) handleClick(ev);
  }
}
function handleClick(ev) {
  lastEvt = ev;
  ensureScene();
  if (!cmd) { selectAt(ev); return; }
  const n = cmd.name;
  if (PRIMS[n]) { onPrimitiveClick(cmd.step === 0 ? pickBasePoint(ev) : (cmd.step === 1 ? pickPoint(ev, cmd.a[2], cmd.a) : pickPoint(ev, cmd.a[2])), ev); }
  else if (n === 'extruir') onExtrude(ev, false);
  else if (n === 'presspull') onPresspull(ev, false);
  else if (n === 'revolucion') onRevolve(ev, false);
  else if (n === 'barrido') onSweep(ev, false);
  else if (n === 'union' || n === 'diferencia' || n === 'interseccion') onBoolPick(ev);
  else if (n === 'mover') onMove(ev, false);
  if (cmd && lastEvt) onPointerMove(lastEvt);
}
function selectAt(ev) {
  const s = pickSolid(ev);
  let i = -1;
  const i2 = pick2D(ev);
  if (s) {
    // Una línea 2D cercana al cursor tiene prioridad si está delante (en planta casi siempre lo está)
    i = s.idx;
    if (i2 >= 0) { const d = distTo2D(ev, entities[i2]); if (d < (inputIsTouch ? 14 : 8)) i = i2; }
  } else i = i2;
  const add = ev.shiftKey || ev.ctrlKey || ev.metaKey;
  if (i < 0) { if (!add) selected.clear(); }
  else if (add) { if (selected.has(i)) selected.delete(i); else selected.add(i); }
  else { selected.clear(); selected.add(i); }
  markDirty();
  const e = i >= 0 ? entities[i] : null;
  if (e && e.type === 'solid3d') hint((KIND_LABEL[e.kind] || 'Sólido') + ' · Volumen: ' + fmtVol(solidVolume(e)) + ' · Supr para borrar');
  else hint(SELECT_HINT);
  if (typeof refreshPropertiesPanelIfOpen === 'function') refreshPropertiesPanelIfOpen();
}
function distTo2D(ev, e) {
  const s = evScreen(ev); let bd = Infinity;
  entityLines2(e).forEach(pl => { for (let k = 0; k < pl.length - 1; k++) bd = Math.min(bd, distSeg2(s, toScreen3([pl[k][0], pl[k][1], 0]), toScreen3([pl[k + 1][0], pl[k + 1][1], 0]))); });
  return bd;
}
function onPointerMove(ev) {
  lastEvt = ev;
  if (!ready) return;
  ensureScene();
  updateCoords(ev);
  showSnapMark(ev);
  if (!cmd) { setTip(null); return; }
  const n = cmd.name;
  if (PRIMS[n]) primitivePreview(ev);
  else if (n === 'extruir' && cmd.step === 1) onExtrude(ev, true);
  else if (n === 'presspull' && cmd.step === 1) onPresspull(ev, true);
  else if (n === 'revolucion' && cmd.step >= 1 && cmd.step <= 2) onRevolve(ev, true);
  else if (n === 'mover' && cmd.step === 2) onMove(ev, true);
}
function updateCoords(ev) {
  const g = rayPlane(raycastFrom(ev).ray, cmd && cmd.a ? cmd.a[2] : 0);
  const sn = nearestSnap(ev);
  const p = sn ? sn.p : g ? [g.x, g.y, g.z] : null;
  if (!p) return;
  const d = unitDef().decimals;
  document.getElementById('coord-x').textContent = toDisplayLen(p[0]).toFixed(d);
  document.getElementById('coord-y').textContent = toDisplayLen(p[1]).toFixed(d);
  const z = document.getElementById('coord-z'); if (z) z.textContent = toDisplayLen(p[2]).toFixed(d);
}
function showSnapMark(ev) {
  if (!markEl) return;
  const wants = cmd && !(cmd.name === 'union' || cmd.name === 'diferencia' || cmd.name === 'interseccion') && !(cmd.name === 'mover' && cmd.step === 0)
    && !((cmd.name === 'extruir' || cmd.name === 'revolucion' || cmd.name === 'barrido' || cmd.name === 'presspull') && cmd.step === 0);
  const sn = wants ? nearestSnap(ev) : null;
  if (!sn) { markEl.style.display = 'none'; return; }
  const q = toScreen3(sn.p);
  markEl.style.display = 'block'; markEl.style.left = q.x + 'px'; markEl.style.top = q.y + 'px';
  markEl.setAttribute('data-k', sn.kind);
  markEl.title = sn.kind;
  markEl.querySelector('span').textContent = sn.kind;
}
let tipText = null;
function setTip(ev, text) { tipText = text; if (ev) { const s = evScreen(ev); tipEl.style.left = (s.x + 16) + 'px'; tipEl.style.top = (s.y + 14) + 'px'; } updateTip(); }
function updateTip() {
  if (!tipEl) return;
  const t = typed ? typed + ' ' + unitSuffix() : tipText;
  tipEl.style.display = cmd && t ? 'block' : 'none';
  if (t) tipEl.textContent = t;
}

/* ════════════════════════════════════════════════
   TECLADO (en modo 3D captura las teclas antes que el editor 2D)
════════════════════════════════════════════════ */
function onEnter() {
  if (!cmd) return;
  const n = cmd.name;
  if (n === 'union' || n === 'diferencia' || n === 'interseccion') { finishBool(); return; }
  if (n === 'mover' && cmd.step === 0) { if (!cmd.pickSet.size) return; cmd.moveIdx = [...cmd.pickSet]; cmd.step = 1; refreshHint(); return; }
  if (n === 'revolucion' && cmd.step === 3) { const v = parseTyped(); typed = ''; finishRevolve(v && v.nums ? v.nums[0] : 360); return; }
  if (!typed) return;
  if (PRIMS[n]) { onPrimitiveTyped(); if (lastEvt) onPointerMove(lastEvt); return; }
  const v = parseTyped(); typed = '';
  if (!v || !v.nums) { refreshHint(); return; }
  const val = toWorldLen(v.nums[0]);
  if (n === 'extruir' && cmd.step === 1 && Math.abs(val) > 1e-9) { commitSolid(extrudeFacesFor(cmd.profile, 0, val), 'extrusion', cmd.profileIdx, entities[cmd.profileIdx]); return; }
  if (n === 'presspull' && cmd.step === 1 && Math.abs(val) > 1e-9) {
    if (cmd.region) { const fr = cmd.region; let acc = null; fr.faces.forEach(f => { const pf = orient(prismFaces(f, vMul(fr.n, val))); acc = acc ? csgUnion(acc, pf) : pf; }); applyPresspullSolid(val, acc); }
    else commitSolid(extrudeFacesFor(cmd.profile, 0, val), 'extrusion', cmd.profileIdx, entities[cmd.profileIdx]);
    return;
  }
  if (n === 'mover' && cmd.step === 2) { doMove([val, toWorldLen(v.nums[1] || 0), toWorldLen(v.nums[2] || 0)]); return; }
  refreshHint();
}
function onKeyDown(ev) {
  if (!active) return;
  const tg = ev.target;
  if (tg && (tg.tagName === 'INPUT' || tg.tagName === 'TEXTAREA' || tg.tagName === 'SELECT' || tg.isContentEditable)) return;
  if (ev.ctrlKey || ev.metaKey || ev.key === 'F8' || ev.key === 'F9') return; // deshacer/rehacer/ortogonal/snap: los maneja el editor
  const k = ev.key;
  let handled = true;
  if (k === 'Escape') { if (cmd) endCmd(); else if (tool3d !== 'select') setTool3d('select'); else { selected.clear(); markDirty(); } closeMenus3d(); }
  else if (k === 'Enter' || k === ' ') { if (cmd) onEnter(); else handled = k === 'Enter'; }
  else if (k === 'Backspace') { if (typed) { typed = typed.slice(0, -1); refreshHint(); } else if (!cmd && selected.size) deleteSelected(); }
  else if (k === 'Delete') { if (!cmd && selected.size) deleteSelected(); }
  else if (cmd && /^[0-9.,\-]$/.test(k)) { typed += k; refreshHint(); }
  else if (cmd && (k === 'd' || k === 'D' || k === 'l' || k === 'L') && !typed) { typed += k.toLowerCase(); refreshHint(); }
  else if (!cmd && (k === 'f' || k === 'F')) fit3d();
  else if (!cmd && (k === '+' || k === '=')) zoom3d(1.2);
  else if (!cmd && k === '-') zoom3d(1 / 1.2);
  else handled = false;
  ev.stopImmediatePropagation();
  if (handled) ev.preventDefault();
}

/* ════════════════════════════════════════════════
   BARRA DE HERRAMIENTAS 3D Y CAMBIO DE MODO
════════════════════════════════════════════════ */
function updateToolButtons() {
  const on = (id, v) => { const b = document.getElementById(id); if (b) b.classList.toggle('active', !!v); };
  const n = cmd ? cmd.name : null;
  on('t3-select', tool3d === 'select');
  on('t3-orbit', tool3d === 'orbit'); on('t3-pan', tool3d === 'pan');
  on('t3-prims', n && PRIMS[n]);
  ['extruir', 'revolucion', 'barrido', 'presspull', 'union', 'diferencia', 'interseccion', 'mover'].forEach(k => on('t3-' + k, n === k));
  const pb = document.getElementById('t3-prims');
  if (pb) { pb.querySelector('span').textContent = PRIMS[lastPrimitive].label + ' ▾'; pb.querySelector('.ico').innerHTML = PRIM_ICONS[lastPrimitive]; }
  if (viewEl) viewEl.className = 'view3d tool-' + tool3d;
  on('t3-grid', gridOn); on('t3-snap', snapOn); on('t3-ortho', orthoOn); on('t3-osnap', objectSnapOn);
}
const PRIM_ICONS = {
  caja: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l8 4v10l-8 4-8-4V7z"/><path d="M4 7l8 4 8-4M12 11v10"/></svg>',
  cilindro: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/></svg>',
  cono: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3L5 18M12 3l7 15"/><ellipse cx="12" cy="18" rx="7" ry="3"/></svg>',
  esfera: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8.5"/><ellipse cx="12" cy="12" rx="8.5" ry="3.2"/></svg>',
  piramide: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3L3 17l7 4 11-5z"/><path d="M12 3l-2 18"/></svg>',
  cuna: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 18V8l14 10z"/><path d="M3 8l5-4v10M8 4l13 10-4 4M8 14l13 0"/></svg>',
  toro: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><ellipse cx="12" cy="12" rx="9.5" ry="5.5"/><ellipse cx="12" cy="11.5" rx="4" ry="1.8"/></svg>',
};
function buildPrimMenu() {
  const p = document.getElementById('t3-prims-menu'); if (!p || p.dataset.built) return;
  p.innerHTML = '<div class="mt-hd" style="border-bottom:1px solid var(--border2);padding-bottom:8px;margin-bottom:6px;">SÓLIDOS PRIMITIVOS</div>' +
    Object.keys(PRIMS).map(k => '<button class="file-menu-item" onclick="E3D.startCmd(\'' + k + '\')"><span class="ico3">' + PRIM_ICONS[k] + '</span>' + PRIMS[k].label + '</button>').join('');
  p.dataset.built = '1';
}
function openMenu(id, ev) {
  ev.stopPropagation();
  const panel = document.getElementById(id);
  const wasOpen = panel.style.display === 'block';
  closeMenus3d();
  if (wasOpen) return;
  const r = ev.currentTarget.getBoundingClientRect();
  panel.style.top = r.top + 'px'; panel.style.left = (r.right + 6) + 'px'; panel.style.display = 'block';
  const pr = panel.getBoundingClientRect();
  if (pr.bottom > window.innerHeight - 8) panel.style.top = Math.max(8, window.innerHeight - 8 - pr.height) + 'px';
}
function closeMenus3d() { ['t3-prims-menu', 't3-views-menu', 't3-style-menu'].forEach(id => { const p = document.getElementById(id); if (p) p.style.display = 'none'; }); }
function setStyle(s) {
  visualStyle = s; closeMenus3d();
  document.querySelectorAll('#t3-style-menu .file-menu-item').forEach(b => b.classList.toggle('on', b.dataset.s === s));
  const lbl = { realista: 'Realista', sombreado: 'Sombreado', alambrico: 'Alámbrico', rayosx: 'Rayos X' }[s];
  const b = document.getElementById('t3-style'); if (b) b.querySelector('span').textContent = lbl + ' ▾';
  markDirty(); saveMode();
}
const VIEWS = { superior: [0, 0, 1], inferior: [0, 0, -1], frontal: [0, -1, 0], posterior: [0, 1, 0], izquierda: [-1, 0, 0], derecha: [1, 0, 0],
  'iso-so': [-1, -1, 1], 'iso-se': [1, -1, 1], 'iso-ne': [1, 1, 1], 'iso-no': [-1, 1, 1] };
function pickView(k) { closeMenus3d(); setView(VIEWS[k]); }

const MODE_KEY = 'porticad_dibujo_cad_modo3d';
function saveMode() { try { localStorage.setItem(MODE_KEY, JSON.stringify({ on: active, style: visualStyle })); } catch (e) {} }

async function enter() {
  if (active) return;
  if (typeof setTool === 'function') setTool('select');
  document.body.classList.add('mode-3d');
  document.getElementById('mode-2d').classList.remove('on'); document.getElementById('mode-3d').classList.add('on');
  active = true; saveMode();
  if (!ready) {
    if (loading) return;
    loading = true; hint('Cargando el motor 3D…');
    try { await ensureThree(); } catch (err) { loading = false; active = false; document.body.classList.remove('mode-3d'); hint('No se pudo cargar el visor 3D. Revisa tu conexión a internet.'); return; }
    loading = false;
    if (!active) return;
    buildPrimMenu();
    initViewer();
    fit3d();
  }
  snapCandCache = null; gridSig = '';
  resize(); markDirty(); updateToolButtons(); refreshHint();
}
function leave() {
  if (!active) return;
  if (cmd) endCmd();
  active = false; saveMode();
  document.body.classList.remove('mode-3d');
  document.getElementById('mode-2d').classList.add('on'); document.getElementById('mode-3d').classList.remove('on');
  setTip(null); if (markEl) markEl.style.display = 'none';
  closeMenus3d();
  if (typeof resizeCanvas === 'function') resizeCanvas();
  if (typeof setTool === 'function') setTool('select');
  _draw2d();
}
function toggleAid(which) {
  if (which === 'grid') toggleGrid(); else if (which === 'snap') toggleSnap(); else if (which === 'ortho') toggleOrtho(); else if (which === 'osnap') toggleObjectSnap();
  gridSig = ''; updateToolButtons(); markDirty();
}

/* ── Enganche con el editor 2D (se ejecuta cuando el script principal ya existe) ── */
let _draw2d = null;
function install() {
  _draw2d = window.draw;
  window.draw = function () { if (active) { snapCandCache = null; markDirty(); updateToolButtons(); return; } _draw2d(); };
  const _zoomBtn = window.zoomBtn, _fitView = window.fitView;
  window.zoomBtn = function (f) { if (active) zoom3d(f); else _zoomBtn(f); };
  window.fitView = function () { if (active) fit3d(); else _fitView(); };
  window.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('click', closeMenus3d);
  let saved = null; try { saved = JSON.parse(localStorage.getItem(MODE_KEY) || 'null'); } catch (e) {}
  if (saved && saved.style) visualStyle = saved.style;
  setTimeout(() => { setStyleLabelOnly(); if (saved && saved.on) enter(); }, 0);
}
function setStyleLabelOnly() {
  document.querySelectorAll('#t3-style-menu .file-menu-item').forEach(b => b.classList.toggle('on', b.dataset.s === visualStyle));
  const lbl = { realista: 'Realista', sombreado: 'Sombreado', alambrico: 'Alámbrico', rayosx: 'Rayos X' }[visualStyle];
  const b = document.getElementById('t3-style'); if (b) b.querySelector('span').textContent = lbl + ' ▾';
}
window.addEventListener('DOMContentLoaded', install);

/* ── API pública (botones del HTML y editor 2D) ── */
window.E3D = {
  enter, leave, startCmd, setTool: setTool3d, setStyle, pickView, openMenu, toggleAid,
  togglePersp: () => setPerspective(!usePersp), fit: fit3d,
  home: () => setView([-1, -1, 1]),
  isActive: () => active,
  // Para el editor 2D
  planSegments, solidBBox3, translateSolid, solidVolume, KIND_LABEL,
  dxfFaces: e => { const out = []; solidFaces(e).forEach(f => { for (let i = 1; i < f.length - 1; i++) out.push([f[0], f[i], f[i + 1]]); }); return out; },
  // Para pruebas
  _toScreen: p => toScreen3(p),
  _csg: { csgUnion, csgSubtract, csgIntersect, boxFaces, sphereFaces, cylinderFaces, signedVolume, finishFaces, revolveFaces, sweepFaces, earClip },
};
})();
