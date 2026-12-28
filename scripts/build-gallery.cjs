'use strict';
const { cp, mkdir, readFile, stat, writeFile, rm } = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { prepare, verify } = require('./white.cjs');

// Only the pre-series archive keeps its original backgrounds. Order, dates
// and titles can all change without accidentally exempting a new upload.
const legacy = new Set(require('./legacy-pictures.json'));

async function makePreview(dist, item, checkWhite) {
  if (item.hidden || (item.type && item.type !== 'image')) return;
  if (item.processedSrc && item.processedSrc !== item.src) return;
  const match = /^(?:\.\/)?models\/pictures\/([^/\\]+\.(?:png|jpe?g|webp))$/i.exec(item.src);
  if (!match) return;

  try {
    const file = path.join(dist, item.src);
    const image = sharp(file);
    if ((await image.metadata()).pages > 1) return;
    const data = await image.rotate()
      .resize(768, 768, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: checkWhite ? 90 : 85 })
      .toBuffer();
    if (data.length >= (await stat(file)).size) return;
    // Lossy encoding can reintroduce off-white pixels even on a verified PNG.
    if (checkWhite) await verify(data);
    const preview = './models/previews/' + match[1] + '.webp';
    await writeFile(path.join(dist, preview), data);
    item.processedSrc = preview;
  } catch (error) {
    console.warn('Using full image instead of preview:', item.src, error.message);
  }
}

async function build(root) {
  const dist = path.join(root, 'dist');
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist);
  for (const asset of ['index.html', 'admin.html', 'assets', 'models', 'prompts']) {
    await cp(path.join(root, asset), path.join(dist, asset), { recursive: true });
  }
  const catalog = path.join(dist, 'models/manifest.json');
  const manifest = JSON.parse(await readFile(catalog, 'utf8'));
  const checked = new Set();
  for (const item of manifest.models) {
    if (item.hidden || item.whiteBackground === false || (item.type && item.type !== 'image')) continue;
    const relative = item.src?.replace(/^\.\//, '');
    if (!relative || !/^models\/pictures\/.+\.(png|jpe?g|webp)$/i.test(relative)) continue;
    if (legacy.has(relative) && item.whiteBackground !== true) continue;
    if (relative.includes('\\') || relative.split('/').includes('..'))
      throw Error('Invalid picture path: ' + relative);
    const file = path.join(dist, relative);
    try {
      const meta = await sharp(file).metadata();
      if (meta.pages > 1) continue;
      let ready = false;
      if (meta.format === 'png' && !meta.hasAlpha && !meta.orientation) {
        try {
          await verify(file);
          ready = true;
        } catch {
          /* Convert near-white drafts before the final check. */
        }
      }
      if (!ready) {
        const result = await prepare(file);
        // Never re-encode as JPEG: even a white edge can pick up compression noise.
        const target = /\.png$/i.test(relative) ? relative : relative + '.white.png';
        const dest = path.join(dist, target);
        await writeFile(dest, result, { flag: dest === file ? 'w' : 'wx' });
        await verify(dest);
        item.src = item.processedSrc = './' + target;
      }
      console.log(ready ? 'Verified' : 'Normalised and verified', item.src);
      checked.add(item);
    } catch (err) {
      throw Error(relative + ': ' + err.message, { cause: err });
    }
  }
  // Use the final published image, including any background correction.
  await mkdir(path.join(dist, 'models/previews'), { recursive: true });
  for (const item of manifest.models) await makePreview(dist, item, checked.has(item));
  await writeFile(catalog, JSON.stringify(manifest, null, 2) + '\n');
  return checked.size;
}

if (require.main === module)
  build(path.resolve(__dirname, '..')).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
module.exports = { build };
