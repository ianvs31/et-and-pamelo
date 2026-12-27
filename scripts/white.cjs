'use strict';
const sharp = require('sharp');

const smooth = (lo, hi, value) => {
  const t = Math.min(1, Math.max(0, (value - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};
const margin = (w, h) => Math.max(3, Math.round(Math.min(w, h) * 0.009));

async function readRGB(file) {
  const source = sharp(file, { limitInputPixels: 24000000 });
  const meta = await source.metadata();
  if ((meta.pages || 1) > 1) throw Error('Expected a single still photo');
  return source
    .rotate()
    .toColourspace('srgb')
    .flatten({ background: '#fff' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
}

// Sample every pixel of a band on all four edges, not just corner swatches.
function inspect({ data, info: { width: w, height: h } }) {
  if (Math.min(w, h) < 64) throw Error('Image too small for background analysis');
  const band = margin(w, h);
  const levels = [];
  let offWhite = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (Math.min(x, y, w - 1 - x, h - 1 - y) >= band) continue;
      const i = (y * w + x) * 3;
      const r = data[i],
        g = data[i + 1],
        b = data[i + 2];
      if (Math.min(r, g, b) !== 255) offWhite++;
      if (Math.min(r, g, b) < 172 || Math.max(r, g, b) - Math.min(r, g, b) > 35)
        throw Error(
          'Subject or coloured background touches the margin. Check the crop before publishing.',
        );
      levels.push((r + 2 * g + b) / 4);
    }
  levels.sort((a, b) => a - b);
  const paper = levels[Math.floor(levels.length * 0.75)];
  if (paper < 220) throw Error('No near-white studio background detected.');
  return { band, pixels: levels.length, offWhite, paper };
}

async function blur(mask, width, height, sigma) {
  return sharp(mask, { raw: { width, height, channels: 1 } })
    .blur(Math.max(0.4, sigma))
    .greyscale()
    .raw()
    .toBuffer();
}

// A registered white-background edit can supply a shadow reference.
// Preserve the approved subject in dense regions, feathering into the edit.
async function prepare(input, reference) {
  const photo = await readRGB(input);
  const {
    data: rgb,
    info: { width: w, height: h },
  } = photo;
  const { band, paper } = inspect(photo);
  const guide = reference && (await readRGB(reference));
  if (guide && (guide.info.width !== w || guide.info.height !== h))
    throw Error('White-background reference has a different frame');
  const size = w * h,
    scale = Math.min(w, h) / 1086;
  const backdrop = guide ? guide.data : Buffer.from(rgb);
  const luma = Buffer.alloc(size);
  const detail = Buffer.alloc(size);
  for (let p = 0; p < size; p++) {
    const i = p * 3;
    const r = backdrop[i],
      g = backdrop[i + 1],
      b = backdrop[i + 2];
    const y = (luma[p] = Math.round((r + 2 * g + b) / 4));
    const color = Math.max(r, g, b) - Math.min(r, g, b);
    detail[p] = 255 * Math.max(smooth(14, 35, color), 1 - smooth(100, 160, y));
  }
  // Dense local texture protects fur. Reduce the influence of isolated
  // whiskers and grain, which shouldn't bring a patch of grey back with them.
  const local = await blur(luma, w, h, 2.2 * scale);
  for (let p = 0; p < size; p++)
    detail[p] = Math.max(detail[p], 255 * smooth(3, 10, Math.abs(luma[p] - local[p])));
  const coverage = await blur(detail, w, h, 6 * scale);
  const near = await blur(detail, w, h, 42 * scale);
  const level = guide ? 254 : paper;
  for (let p = 0; p < size; p++) {
    const x = p % w,
      y = Math.floor(p / w),
      i = 3 * p;
    const edge = Math.min(x, y, w - 1 - x, h - 1 - y);
    const fade = smooth(band, band * 3, edge);
    const core = Math.max(smooth(33, 129, coverage[p]), smooth(113, 186, near[p]));
    const keep = Math.max(smooth(5, 54, coverage[p]), smooth(75, 180, near[p]));
    const intensity = Math.max(0, level - luma[p]);
    const contact = smooth(0, guide ? 6 : 85, near[p]);
    const shadow = intensity * smooth(guide ? 2 : 4, guide ? 5 : 13, intensity) * contact;
    for (let c = i; c < i + 3; c++) {
      const base = keep * (255 - backdrop[c]) + (1 - keep) * shadow;
      const amount = core * (255 - rgb[c]) + (1 - core) * base;
      rgb[c] = 255 - Math.round(fade * amount);
    }
  }
  const png = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } })
    .png()
    .toBuffer();
  await verify(png);
  return png;
}

// A white frame around a grey photograph is not a pass. Look for broad,
// nearly uniform, tinted fields at multiple positions inside the frame.
// Isolated highlights and the gradual falloff of small shadows can remain.
function checkBlankSpace({ data, info: { width: w, height: h } }) {
  const span = Math.max(12, Math.round(Math.min(w, h) * 0.085));
  const stride = Math.floor(span / 2);
  let tinted = 0;
  for (let y = 0; y <= h - span; y += stride)
    for (let x = 0; x <= w - span; x += stride) {
      let min = 255,
        max = 0,
        off = 0;
      for (let j = y; j < y + span; j += 3)
        for (let i = x; i < x + span; i += 3) {
          const k = 3 * (j * w + i),
            r = data[k],
            g = data[k + 1],
            b = data[k + 2];
          min = Math.min(min, r, g, b);
          max = Math.max(max, r, g, b);
          if (Math.min(r, g, b) !== 255) off++;
        }
      if (min >= 227 && max - min < 10 && off > 0.75 * Math.ceil(span / 3) ** 2) tinted++;
    }
  if (tinted >= 4) throw Error('Large near-white fields remain inside the frame.');
}

async function verify(file) {
  const frame = await readRGB(file);
  const result = inspect(frame);
  checkBlankSpace(frame);
  if (result.offWhite) throw Error('Expected #FFFFFF in the entire outer band');
  return result;
}
module.exports = { prepare, verify, inspect, readRGB };
