const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { prepare, verify, readRGB } = require('./white.cjs');
const { build } = require('./build-gallery.cjs');

async function photo(frame = false) {
  const width = 320,
    height = 240;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const object = x > 95 && x < 225 && y > 70 && y < 165;
      const border = frame && (x < 12 || x >= 308 || y < 12 || y >= 228);
      const shade = Math.round(43 * Math.exp(-(((x - 160) / 52) ** 2 + ((y - 164) / 9) ** 2)));
      data.set(
        border ? [255, 255, 255] : object ? [210, 133, 72] : [244 - shade, 242 - shade, 245 - shade],
        3 * (width * y + x),
      );
    }
  return sharp(data, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

test('normalises paper, keeps colour and tapers the contact shadow', async () => {
  const input = await photo();
  const output = await prepare(input);
  assert.equal((await verify(output)).offWhite, 0);
  const { data, info } = await readRGB(output);
  const pixel = (x, y) =>
    Array.from(data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3));
  assert.deepEqual(pixel(160, 120), [210, 133, 72]);
  assert.deepEqual(pixel(65, 45), [255, 255, 255]);
  assert.ok(pixel(160, 165)[1] < 235);
  assert.ok(pixel(160, 170)[1] > pixel(160, 165)[1]);
  assert.deepEqual(pixel(160, 210), [255, 255, 255]);
});
test('an artificial white frame cannot hide a grey field', async () => {
  const input = await photo(true);
  await assert.rejects(verify(input), /near-white fields/);
  await verify(await prepare(input));
});
test('a dark subject at the image boundary stops the build', async () => {
  const bad = await sharp({ create: { width: 128, height: 128, channels: 3, background: '#362518' } })
    .png()
    .toBuffer();
  await assert.rejects(prepare(bad), /margin/);
});
test('publish PNG and JPEG without changing sources, history, order or hidden items', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const save = (f, b) => fs.writeFile(path.join(root, f), b);
  for (const d of ['models/pictures', 'assets', 'prompts'])
    await fs.mkdir(path.join(root, d), { recursive: true });
  for (const f of ['index.html', 'admin.html']) await save(f, 'ok');
  const input = await photo();
  const names = ['gallery.png', 'phone.jpg', 'brotherhood.jpeg', 'hidden.png', 'clip.mp4'];
  const entries = names.map((name, i) => ({
    id: String(i),
    src: './models/pictures/' + name,
    hidden: i === 3,
  }));
  await save('models/manifest.json', JSON.stringify({ models: entries }));
  await save(entries[0].src, input);
  await save(entries[1].src, await sharp(input).jpeg().toBuffer());
  const legacy = await sharp(input).resize(1024, 768).jpeg().toBuffer();
  await save(entries[2].src, legacy);
  for (const e of entries.slice(3)) await save(e.src, 'untouched');
  assert.equal(await build(root), 2);
  const result = JSON.parse(await fs.readFile(path.join(root, 'dist/models/manifest.json'))).models;
  assert.deepEqual(
    entries.map((e) => e.id),
    result.map((e) => e.id),
  );
  assert.deepEqual(result.slice(3), entries.slice(3));
  assert.deepEqual(await fs.readFile(path.join(root, entries[0].src)), input);
  assert.equal(result[1].src, entries[1].src + '.white.png');
  assert.equal(result[2].src, entries[2].src);
  assert.deepEqual(await fs.readFile(path.join(root, 'dist', result[2].src)), legacy);
  for (const e of result.slice(0, 3)) {
    const full = path.join(root, 'dist', e.src);
    const preview = path.join(root, 'dist', e.processedSrc);
    const meta = await sharp(preview).metadata();
    assert.equal(meta.format, 'webp');
    assert.ok(Math.max(meta.width, meta.height) <= 768);
    assert.ok((await fs.stat(preview)).size < (await fs.stat(full)).size);
    if (e !== result[2]) {
      await verify(full);
      await verify(preview);
    }
  }
  for (const e of result.slice(3))
    assert.equal(await fs.readFile(path.join(root, 'dist', e.src), 'utf8'), 'untouched');
});
