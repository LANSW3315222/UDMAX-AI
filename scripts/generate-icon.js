'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const W = 512, H = 512;
const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function sdRoundBox(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function uDist(x, y) {
  // U made from left/right stems and bottom half-ring
  const dl = sdRoundBox(x, y, 168, 244, 28, 120, 14);
  const dr = sdRoundBox(x, y, 344, 244, 28, 120, 14);
  const ringOuter = Math.hypot(x - 256, y - 322) - 116;
  const ringInner = 60 - Math.hypot(x - 256, y - 322);
  const halfCut = 322 - y;
  const dRing = Math.max(ringOuter, ringInner, halfCut);
  return Math.min(dl, dr, dRing);
}

const raw = Buffer.alloc((W * 4 + 1) * H);
const ss = 3;
for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0;
  for (let x = 0; x < W; x++) {
    let rAcc = 0, gAcc = 0, bAcc = 0, aAcc = 0;
    for (let sy = 0; sy < ss; sy++) {
      for (let sx = 0; sx < ss; sx++) {
        const px = x + (sx + 0.5) / ss, py = y + (sy + 0.5) / ss;
        const dBg = sdRoundBox(px, py, 256, 256, 236, 236, 108);
        const bgA = Math.max(0, Math.min(1, 0.5 - dBg));
        const t = (px * 0.35 + py * 0.65) / H;
        let r = 15 + (20 - 15) * t, g = 28 + (52 - 28) * t, b = 52 + (92 - 52) * t;
        // border glow ring
        const border = Math.max(0, 1 - Math.abs(dBg + 3) / 3);
        r += border * 20; g += border * 150; b += border * 170;
        // inner soft radial glow
        const glow = Math.max(0, 1 - Math.hypot(px - 256, py - 290) / 250) * 0.18;
        r += 34 * glow; g += 211 * glow; b += 238 * glow;
        const du = uDist(px, py);
        const uA = Math.max(0, Math.min(1, 0.5 - du));
        if (uA > 0) {
          const ut = Math.max(0, Math.min(1, (py - 124) / 314));
          const ur = 103 + (34 - 103) * ut, ug = 232 + (211 - 232) * ut, ub = 249 + (238 - 249) * ut;
          r = r * (1 - uA) + ur * uA; g = g * (1 - uA) + ug * uA; b = b * (1 - uA) + ub * uA;
        }
        // top-right accent pill
        const dPill = sdRoundBox(px, py, 362, 106, 34, 10, 10);
        const pA = Math.max(0, Math.min(1, 0.5 - dPill));
        if (pA > 0) { r = r * (1 - pA) + 250 * pA; g = g * (1 - pA) + 204 * pA; b = b * (1 - pA) + 21 * pA; }
        rAcc += r; gAcc += g; bAcc += b; aAcc += bgA;
      }
    }
    const n = ss * ss;
    const off = y * (W * 4 + 1) + 1 + x * 4;
    raw[off] = Math.round(rAcc / n);
    raw[off + 1] = Math.round(gAcc / n);
    raw[off + 2] = Math.round(bAcc / n);
    raw[off + 3] = Math.round((aAcc / n) * 255);
  }
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0))
]);
const out = path.join(__dirname, '..', 'src', 'assets', 'icon.png');
fs.writeFileSync(out, png);
console.log('Wrote icon:', out, png.length, 'bytes');
