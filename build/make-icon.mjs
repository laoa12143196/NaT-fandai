#!/usr/bin/env node
/**
 * NaT反代 应用图标生成器。
 *
 * 设计：深蓝黑圆角方形底 + 白色「N」字形双向箭头 + 橙色斜杠，寓意
 * 「NaT」首字母与反向代理的双向转发。脚本不依赖任何图形库：手写 SDF
 * 光栅化 + 3×3 超采样抗锯齿 + 手写 PNG / ICO / ICNS 编码。
 *
 * 运行：node build/make-icon.mjs
 * 会同步更新桌面端 tauri/icons、iOS、Android 与 ui/assets 下的全部图标。
 */

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const ICONS = join(ROOT, 'desktop-tauri', 'src-tauri', 'icons');
const UI_ASSETS = join(ROOT, 'desktop-tauri', 'ui', 'assets');

// ─── PNG 编码 ──────────────────────────────────────────────
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ─── SDF 与几何 ─────────────────────────────────────────────
function segmentDistance(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function sdRoundedRect(px, py, halfW, halfH, radius) {
  const dx = Math.abs(px) - (halfW - radius);
  const dy = Math.abs(py) - (halfH - radius);
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  return outside + Math.min(Math.max(dx, dy), 0) - radius;
}

function inTriangle(px, py, a, b, c) {
  const d1 = (px - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (py - b[1]);
  const d2 = (px - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (py - c[1]);
  const d3 = (px - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (py - a[1]);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/** 图标几何：坐标归一化到 [-0.5, 0.5]。 */
const TIANGLE_TOP = [[-0.198, -0.338], [-0.268, -0.232], [-0.128, -0.232]];
const TRIANGLE_BOTTOM = [[0.198, 0.338], [0.268, 0.232], [0.128, 0.232]];
const WHITE_STROKES = [
  [-0.198, -0.232, -0.198, 0.232, 0.033],
  [0.198, -0.232, 0.198, 0.232, 0.033],
];
const ACCENT_STROKE = [-0.198, -0.194, 0.198, 0.194, 0.035];

function shapeAt(nx, ny) {
  return {
    rect: sdRoundedRect(nx, ny, 0.5, 0.5, 0.225),
    white: Math.min(
      segmentDistance(nx, ny, ...WHITE_STROKES[0]) - WHITE_STROKES[0][4],
      segmentDistance(nx, ny, ...WHITE_STROKES[1]) - WHITE_STROKES[1][4],
      inTriangle(nx, ny, ...TIANGLE_TOP) ? -1 : 1,
      inTriangle(nx, ny, ...TRIANGLE_BOTTOM) ? -1 : 1,
    ),
    accent: segmentDistance(nx, ny, ...ACCENT_STROKE) - ACCENT_STROKE[4],
  };
}

// ─── 光栅化 ────────────────────────────────────────────────
const SS = 3;

function lerp(a, b, t) { return a + (b - a) * t; }

function blend(base, color, alpha) {
  return [lerp(base[0], color[0], alpha), lerp(base[1], color[1], alpha), lerp(base[2], color[2], alpha)];
}

/**
 * 生成一张 RGBA 图标。
 * options.squareBg: 满铺不透明方形底（iOS / Android 自适应 / maskable 用）
 * options.contentScale: 图形缩放比例（默认 1）
 * options.withBackground: false 时只输出透明底前景（Android foreground）
 * options.circle: 圆形底（Android round 用）
 */
function rasterize(size, options = {}) {
  const { squareBg = false, contentScale = 1, withBackground = true, circle = false } = options;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rectHits = 0;
      let whiteHits = 0;
      let accentHits = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const nx = (x + (sx + 0.5) / SS) / size - 0.5;
          const ny = (y + (sy + 0.5) / SS) / size - 0.5;
          if (withBackground) {
            const bgShape = squareBg
              ? -1
              : circle
                ? Math.hypot(nx, ny) - 0.5
                : sdRoundedRect(nx, ny, 0.5, 0.5, 0.225);
            if (bgShape <= 0) rectHits++;
          } else {
            rectHits++;
          }
          const { white, accent } = shapeAt(nx / contentScale, ny / contentScale);
          if (white <= 0) whiteHits++;
          if (accent <= 0) accentHits++;
        }
      }
      const total = SS * SS;
      const rectA = rectHits / total;
      const whiteA = whiteHits / total;
      const accentA = accentHits / total;
      if (rectA === 0) continue;

      // 深蓝黑 → 墨绿的柔和斜向渐变底
      const t = Math.max(0, Math.min(1, (x / size) * 0.55 + (y / size) * 0.45));
      let color = [
        Math.round(lerp(12, 12, t)),
        Math.round(lerp(20, 52, t)),
        Math.round(lerp(36, 64, t)),
      ];
      if (withBackground && !squareBg && !circle) {
        const edge = sdRoundedRect((x + 0.5) / size - 0.5, (y + 0.5) / size - 0.5, 0.5, 0.5, 0.225);
        if (edge > -0.006 && edge <= 0) color = blend(color, [255, 255, 255], 0.14);
      }
      if (accentA > 0) color = blend(color, [255, 122, 41], accentA);
      if (whiteA > 0) color = blend(color, [255, 255, 255], whiteA);
      const i = (y * size + x) * 4;
      pixels[i] = Math.round(color[0]);
      pixels[i + 1] = Math.round(color[1]);
      pixels[i + 2] = Math.round(color[2]);
      pixels[i + 3] = Math.round(rectA * 255);
    }
  }
  return pixels;
}

function writePng(path, size, options) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, encodePng(size, size, rasterize(size, options)));
}

// ─── ICNS / ICO 容器 ───────────────────────────────────────
function encodeIcns(entries) {
  const blocks = entries.map(([type, png]) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, 'ascii');
    header.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([header, png]);
  });
  const totalLen = 8 + blocks.reduce((sum, b) => sum + b.length, 0);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write('icns', 0, 4, 'ascii');
  fileHeader.writeUInt32BE(totalLen, 4);
  return Buffer.concat([fileHeader, ...blocks]);
}

function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let offset = 6 + entries.length * 16;
  const dir = [];
  const blobs = [];
  for (const [size, png] of entries) {
    const item = Buffer.alloc(16);
    item[0] = size >= 256 ? 0 : size;
    item[1] = size >= 256 ? 0 : size;
    item[2] = 0;
    item[3] = 0;
    item.writeUInt16LE(1, 4);
    item.writeUInt16LE(32, 6);
    item.writeUInt32LE(png.length, 8);
    item.writeUInt32LE(offset, 12);
    dir.push(item);
    blobs.push(png);
    offset += png.length;
  }
  return Buffer.concat([header, ...dir, ...blobs]);
}

// ─── 输出：主源图 / 各平台图标 / UI 资源 ────────────────────
const SRC = join(ICONS, 'source.png');
writePng(SRC, 1024);
console.log('[icon] source.png');

// Windows / Linux Tauri 需要的 PNG 尺寸
const PNG_TARGETS = [
  ['32x32.png', 32], ['64x64.png', 64], ['128x128.png', 128], ['128x128@2x.png', 256], ['icon.png', 512],
  ['Square30x30Logo.png', 30], ['Square44x44Logo.png', 44], ['Square71x71Logo.png', 71],
  ['Square89x89Logo.png', 89], ['Square107x107Logo.png', 107], ['Square142x142Logo.png', 142],
  ['Square150x150Logo.png', 150], ['Square284x284Logo.png', 284], ['Square310x310Logo.png', 310],
  ['StoreLogo.png', 50],
];
for (const [name, size] of PNG_TARGETS) writePng(join(ICONS, name), size);
console.log('[icon] tauri png', PNG_TARGETS.length);

// Windows ICO：内嵌 PNG 条目
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
writeFileSync(join(ICONS, 'icon.ico'), encodeIco(ICO_SIZES.map(size => [size, encodePng(size, size, rasterize(size))])));
console.log('[icon] icon.ico');

// macOS ICNS：824/1024 安全区
const ICNS_ENTRIES = [
  ['icp4', 16], ['ic11', 32], ['icp5', 32], ['ic12', 64], ['ic07', 128], ['ic13', 256],
  ['ic08', 256], ['ic14', 512], ['ic09', 512], ['ic10', 1024],
];
const ICNS_MAP = new Map();
for (const [, size] of ICNS_ENTRIES) {
  if (!ICNS_MAP.has(size)) ICNS_MAP.set(size, encodePng(size, size, rasterize(size, { contentScale: 824 / 1024 })));
}
writeFileSync(join(ICONS, 'icon.icns'), encodeIcns(ICNS_ENTRIES.map(([type, size]) => [type, ICNS_MAP.get(size)])));
console.log('[icon] icon.icns');

// PWA / 网页资源
writePng(join(UI_ASSETS, 'app-icon-180.png'), 180);
writePng(join(UI_ASSETS, 'app-icon-192.png'), 192);
writePng(join(UI_ASSETS, 'app-icon-512.png'), 512);
writePng(join(UI_ASSETS, 'app-icon-maskable-512.png'), 512, { squareBg: true, contentScale: 0.62 });
console.log('[icon] ui/assets');

// iOS 图标：方形满铺，尺寸与 AppIcon 清单一致（同一文件名保持）
const IOS_TARGETS = [
  ['ios/AppIcon-20x20@1x.png', 20], ['ios/AppIcon-20x20@2x-1.png', 40], ['ios/AppIcon-20x20@2x.png', 40],
  ['ios/AppIcon-20x20@3x.png', 60], ['ios/AppIcon-29x29@1x.png', 29], ['ios/AppIcon-29x29@2x-1.png', 58],
  ['ios/AppIcon-29x29@2x.png', 58], ['ios/AppIcon-29x29@3x.png', 87], ['ios/AppIcon-40x40@1x.png', 40],
  ['ios/AppIcon-40x40@2x-1.png', 80], ['ios/AppIcon-40x40@2x.png', 80], ['ios/AppIcon-40x40@3x.png', 120],
  ['ios/AppIcon-60x60@2x.png', 120], ['ios/AppIcon-60x60@3x.png', 180], ['ios/AppIcon-76x76@1x.png', 76],
  ['ios/AppIcon-76x76@2x.png', 152], ['ios/AppIcon-83.5x83.5@2x.png', 167], ['ios/AppIcon-512@2x.png', 1024],
];
for (const [name, size] of IOS_TARGETS) writePng(join(ICONS, name), size, { squareBg: true, contentScale: 0.86 });
console.log('[icon] ios', IOS_TARGETS.length);

// Android：圆角 launcher / 圆形 round / 透明底自适应前景
const ANDROID = [
  ['mipmap-mdpi', 48, 108], ['mipmap-hdpi', 72, 162], ['mipmap-xhdpi', 96, 216],
  ['mipmap-xxhdpi', 144, 324], ['mipmap-xxxhdpi', 192, 432],
];
for (const [bucket, size, fgSize] of ANDROID) {
  writePng(join(ICONS, 'android', bucket, 'ic_launcher.png'), size);
  writePng(join(ICONS, 'android', bucket, 'ic_launcher_round.png'), size, { circle: true });
  writePng(join(ICONS, 'android', bucket, 'ic_launcher_foreground.png'), fgSize, { withBackground: false, contentScale: 0.62 });
}
console.log('[icon] android');
