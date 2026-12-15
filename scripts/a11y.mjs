import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const failures = [];

function fail(message) {
  failures.push(message);
  console.error(message);
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function sliceDarkScheme(css) {
  const re = /@media\s*\([^)]*prefers-color-scheme:\s*dark[^)]*\)\s*\{/gi;
  let light = '';
  let dark = '';
  let cursor = 0;
  for (const match of css.matchAll(re)) {
    light += css.slice(cursor, match.index);
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    dark += css.slice(start, Math.max(start, i - 1));
    cursor = i;
  }
  light += css.slice(cursor);
  return { light, dark };
}

function declarations(css) {
  const vars = new Map();
  for (const match of css.matchAll(/--([a-z0-9-]+)\s*:\s*([^;}{]+)/gi)) {
    vars.set(match[1], match[2].trim());
  }
  return vars;
}

function parseCssColor(input) {
  if (input == null) return null;
  const value = String(input).trim();
  if (!value || value === 'transparent') return null;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const raw = hex[1].length === 3 ? [...hex[1]].map((channel) => channel + channel).join('') : hex[1];
    const n = Number.parseInt(raw, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  const match = value.match(/rgba?\(([^)]+)\)/i);
  if (!match) return null;
  const parts = match[1].replace(/\//g, ' ').split(/[\s,]+/).filter(Boolean);
  if (parts.length < 3 || parts.slice(0, 3).some((part) => Number.isNaN(Number(part)))) return null;
  const alphaRaw = parts.length > 3 ? parts[3] : '1';
  const alpha = alphaRaw.endsWith('%') ? Number(alphaRaw.slice(0, -1)) / 100 : Number(alphaRaw);
  if (Number.isNaN(alpha)) return null;
  return { r: Number(parts[0]), g: Number(parts[1]), b: Number(parts[2]), a: alpha };
}

function sameRgb(a, b) {
  return a.r === b.r && a.g === b.g && a.b === b.b;
}

function rgbText(color) {
  return `rgb(${color.r}, ${color.g}, ${color.b})`;
}

function colorHex(color) {
  const channel = (n) => Math.round(n).toString(16).padStart(2, '0');
  return `#${channel(color.r)}${channel(color.g)}${channel(color.b)}`;
}

function compositeColor(source, backdrop) {
  const sourceAlpha = source.a;
  const backdropAlpha = backdrop.a;
  const channel = (cs, cb) => sourceAlpha * (1 - backdropAlpha) * cs + sourceAlpha * backdropAlpha * cs + (1 - sourceAlpha) * backdropAlpha * cb;
  const alpha = sourceAlpha + backdropAlpha * (1 - sourceAlpha);
  if (!alpha) return null;
  return {
    r: Math.round(channel(source.r, backdrop.r) / alpha),
    g: Math.round(channel(source.g, backdrop.g) / alpha),
    b: Math.round(channel(source.b, backdrop.b) / alpha),
    a: alpha,
  };
}

function contrastRatio(fg, bg) {
  const linear = (channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (color) => 0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b);
  const lighter = Math.max(luminance(fg), luminance(bg));
  const darker = Math.min(luminance(fg), luminance(bg));
  return (lighter + 0.05) / (darker + 0.05);
}

function requiredRatio(fontSize, fontWeight) {
  const px = Number.parseFloat(fontSize);
  const weight = Number.parseFloat(fontWeight);
  const pt = (px * 72) / 96;
  const large = (weight >= 700 && pt >= 14) || pt >= 18;
  return large ? 3 : 4.5;
}

function resolveBackdrop(backgrounds) {
  const layers = [];
  for (const input of backgrounds) {
    const color = parseCssColor(input);
    if (!color || color.a === 0) continue;
    layers.push(color);
    if (color.a === 1) break;
  }
  if (!layers.length || layers.at(-1).a < 1) return null;
  let acc = layers.at(-1);
  for (let i = layers.length - 2; i >= 0; i -= 1) {
    acc = compositeColor(layers[i], acc);
    if (!acc) return null;
  }
  return acc;
}

function checkTint({ light, dark }) {
  const schemes = [['light', light]];
  if (dark.includes('--red') || dark.includes('--red-soft')) schemes.push(['dark', dark]);
  for (const [scheme, block] of schemes) {
    const vars = declarations(block);
    const red = vars.get('red');
    const soft = vars.get('red-soft');
    if (!red || !soft) {
      fail(`${scheme}: --red and --red-soft must both be defined (red=${red ?? 'missing'}, red-soft=${soft ?? 'missing'})`);
      continue;
    }
    const redColor = parseCssColor(red);
    const softColor = parseCssColor(soft);
    if (!redColor || !softColor) {
      fail(`${scheme}: could not parse --red (${red}) or --red-soft (${soft})`);
      continue;
    }
    if (!sameRgb(redColor, softColor)) {
      fail(`${scheme}: --red-soft ${soft} is ${rgbText(softColor)} but --red ${red} is ${rgbText(redColor)}`);
    } else {
      console.log(`${scheme}: --red-soft matches --red ${rgbText(redColor)}`);
    }
  }
}

function opaqueBackground(block, scheme) {
  const raw = declarations(block).get('bg');
  const color = raw ? parseCssColor(raw) : null;
  if (!color || color.a !== 1) {
    fail(`${scheme}: could not read an opaque --bg from style.css (${raw ?? 'missing'})`);
    return null;
  }
  return color;
}

function startServer() {
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      let pathname = decodeURIComponent(url.pathname);
      if (pathname.endsWith('/')) pathname += 'index.html';
      const file = normalize(join(root, pathname));
      if (file !== root && !file.startsWith(rootPrefix)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen(server));
  });
}

function checkData(node) {
  const checks = [...(node.any ?? []), ...(node.all ?? []), ...(node.none ?? [])];
  return checks.find((check) => check.data && (check.data.contrastRatio != null || check.data.messageKey))?.data ?? {};
}

function describeNode(node) {
  const data = checkData(node);
  const bits = [
    data.contrastRatio != null ? `${data.contrastRatio}:1` : null,
    data.fgColor && data.bgColor ? `${data.fgColor} on ${data.bgColor}` : null,
    data.fontSize ?? null,
    data.fontWeight ?? null,
    data.messageKey ?? null,
    node.target?.join(' '),
  ].filter(Boolean);
  return `    ${bits.join('  ')}`;
}

function reportResults(scheme, page, results) {
  for (const violation of results.violations) {
    const lines = violation.nodes.map(describeNode).join('\n');
    fail(`[${scheme}] ${page} violation ${violation.id} (${violation.impact}): ${violation.help}\n${lines}`);
  }
  for (const incomplete of results.incomplete) {
    if (incomplete.id !== 'color-contrast') {
      console.log(`[${scheme}] ${page} incomplete ${incomplete.id} (${incomplete.nodes.length} nodes)`);
      continue;
    }
    const lines = incomplete.nodes.map(describeNode).join('\n');
    fail(`[${scheme}] ${page} incomplete color-contrast\n${lines}`);
  }
  const contrast = results.passes.find((rule) => rule.id === 'color-contrast');
  if (!contrast) {
    fail(`[${scheme}] ${page} did not run color-contrast`);
    return;
  }
  const tight = contrast.nodes
    .map((node) => ({ node, data: checkData(node) }))
    .filter(({ data }) => typeof data.contrastRatio === 'number' && data.contrastRatio < 5);
  console.log(`[${scheme}] ${page} color-contrast passed (${contrast.nodes.length} nodes, ${tight.length} under 5:1)`);
  for (const { node } of tight) console.log(describeNode(node));
}

function readHelpCard(node) {
  const texts = [];
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    if (!walker.currentNode.textContent.trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(walker.currentNode);
    for (const rect of range.getClientRects()) {
      texts.push({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
    }
  }
  const style = getComputedStyle(node);
  const elements = [node, ...node.querySelectorAll('*')]
    .filter((el) => [...el.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent.trim()))
    .map((el) => {
      const elStyle = getComputedStyle(el);
      const backgrounds = [];
      for (let current = el; current; current = current.parentElement) {
        backgrounds.push(getComputedStyle(current).backgroundColor);
      }
      const href = el.tagName === 'A' ? el.getAttribute('href') || '' : '';
      const kind = el.tagName === 'A' ? 'link' : el.tagName === 'STRONG' ? 'strong' : 'text';
      return {
        kind: href ? `${kind} ${href}` : kind,
        color: elStyle.color,
        backgrounds,
        fontSize: elStyle.fontSize,
        fontWeight: elStyle.fontWeight,
      };
    });
  return {
    texts,
    radius: Number.parseFloat(style.borderTopLeftRadius) || 0,
    border: Number.parseFloat(style.borderTopWidth) || 0,
    elements,
  };
}

function scoreHelp(scheme, file, elements) {
  for (const row of elements) {
    const fg = parseCssColor(row.color);
    const bg = resolveBackdrop(row.backgrounds);
    if (!fg || !bg) {
      const why = !fg ? `could not read foreground (${row.color})` : 'could not resolve background';
      fail(`[${scheme}] ${file} help ${row.kind}: ${why}`);
      console.error(`[${scheme}] ${file} help ${row.kind} backgrounds: ${row.backgrounds.join(' | ')}`);
      continue;
    }
    const flat = fg.a < 1 ? compositeColor(fg, bg) : fg;
    if (!flat) {
      fail(`[${scheme}] ${file} help ${row.kind}: could not blend foreground onto its background`);
      continue;
    }
    const ratio = contrastRatio(flat, bg);
    const required = requiredRatio(row.fontSize, row.fontWeight);
    const px = Number.parseFloat(row.fontSize);
    const weight = Number.parseFloat(row.fontWeight);
    console.log(`[${scheme}] ${file} help ${row.kind} ${ratio.toFixed(3)}:1 ${colorHex(flat)} on ${colorHex(bg)} (${px}px ${weight >= 700 ? 'bold' : 'regular'})`);
    if (!(ratio > required)) {
      fail(`[${scheme}] ${file} help ${row.kind} is ${ratio.toFixed(3)}:1, needs > ${required}:1`);
    }
  }
}

function decodePng(buf) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(signature)) {
    throw new Error('Not a PNG');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = null;
  let colorType = null;
  let interlace = null;
  const idat = [];
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    offset += 4;
    const type = buf.toString('ascii', offset, offset + 4);
    offset += 4;
    if (offset + length + 4 > buf.length) throw new Error('Truncated PNG chunk');
    const data = buf.subarray(offset, offset + length);
    offset += length + 4;
    if (type === 'IHDR') {
      if (data.length < 13) throw new Error('Truncated PNG header');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (bitDepth !== 8) throw new Error(`PNG bit depth ${bitDepth} is not 8`);
  if (colorType !== 2 && colorType !== 6) throw new Error(`PNG color type ${colorType} is not 2 or 6`);
  if (interlace !== 0) throw new Error('PNG is interlaced');
  if (!width || !height || !idat.length) throw new Error('PNG is missing image data');
  const raw = inflateSync(Buffer.concat(idat));
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  let input = 0;
  let pixel = 0;
  for (let y = 0; y < height; y += 1) {
    if (input >= raw.length) throw new Error('PNG image data ended early');
    const filter = raw[input];
    input += 1;
    if (filter > 4) throw new Error(`PNG filter ${filter} is not supported`);
    for (let x = 0; x < stride; x += 1) {
      if (input >= raw.length) throw new Error('PNG image data ended early');
      const value = raw[input];
      input += 1;
      const left = x >= channels ? out[pixel - channels] : 0;
      const up = y > 0 ? out[pixel - stride] : 0;
      const upLeft = x >= channels && y > 0 ? out[pixel - stride - channels] : 0;
      let decoded = value;
      if (filter === 1) decoded = (value + left) & 255;
      else if (filter === 2) decoded = (value + up) & 255;
      else if (filter === 3) decoded = (value + Math.floor((left + up) / 2)) & 255;
      else if (filter === 4) {
        const pa = Math.abs(up - upLeft);
        const pb = Math.abs(left - upLeft);
        const pc = Math.abs(left + up - 2 * upLeft);
        const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        decoded = (value + pred) & 255;
      }
      out[pixel] = decoded;
      pixel += 1;
    }
  }
  return { width, height, channels, data: out };
}

function outsideRounded(x, y, width, height, radius) {
  const curve = Math.min(radius, width / 2, height / 2);
  if (curve <= 1) return false;
  const limit = curve - 1;
  let cx = null;
  let cy = null;
  if (x < curve && y < curve) {
    cx = curve;
    cy = curve;
  } else if (x >= width - curve && y < curve) {
    cx = width - curve;
    cy = curve;
  } else if (x < curve && y >= height - curve) {
    cx = curve;
    cy = height - curve;
  } else if (x >= width - curve && y >= height - curve) {
    cx = width - curve;
    cy = height - curve;
  }
  if (cx == null) return false;
  const dx = x + 0.5 - cx;
  const dy = y + 0.5 - cy;
  return dx * dx + dy * dy > limit * limit;
}

function hitsText(x, y, texts) {
  const pad = 2;
  const cx = x + 0.5;
  const cy = y + 0.5;
  return texts.some((rect) => cx >= rect.x - pad && cx <= rect.x + rect.width + pad && cy >= rect.y - pad && cy <= rect.y + rect.height + pad);
}

function dominantBackground(image, geometry) {
  const { width, height, channels, data } = image;
  const inset = Math.ceil(geometry.border) + 1;
  const counts = new Map();
  let valid = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (x < inset || y < inset || x >= width - inset || y >= height - inset) continue;
      if (outsideRounded(x, y, width, height, geometry.radius)) continue;
      if (hitsText(x, y, geometry.texts)) continue;
      const index = (y * width + x) * channels;
      if (channels === 4 && data[index + 3] < 250) continue;
      const key = `${data[index]},${data[index + 1]},${data[index + 2]}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      valid += 1;
    }
  }
  if (!valid) return { error: 'no pixels left after skipping text, border, and rounded corners' };
  let topKey = '';
  let top = 0;
  for (const [key, count] of counts) {
    if (count > top) {
      top = count;
      topKey = key;
    }
  }
  const [r, g, b] = topKey.split(',').map(Number);
  // Translucent fills dither across neighboring 8-bit colors. Keep those, and
  // reject the sample when a distant color (text, border, page behind a corner) is common.
  let cluster = 0;
  const backgrounds = [{ r, g, b, a: 1 }];
  for (const [key, count] of counts) {
    const [cr, cg, cb] = key.split(',').map(Number);
    const delta = Math.max(Math.abs(cr - r), Math.abs(cg - g), Math.abs(cb - b));
    if (delta > 2) continue;
    cluster += count;
    if (key !== topKey && count / valid >= 0.05) backgrounds.push({ r: cr, g: cg, b: cb, a: 1 });
  }
  const share = cluster / valid;
  if (share < 0.8) {
    return { error: `sample is mixed (${cluster}/${valid} pixels within 2 of ${topKey}, ${(share * 100).toFixed(0)}%)` };
  }
  return { r, g, b, a: 1, backgrounds, share, valid };
}

async function checkHelp(page, scheme, file) {
  const cards = page.locator('.help');
  const count = await cards.count();
  for (let i = 0; i < count; i += 1) {
    const card = cards.nth(i);
    await card.scrollIntoViewIfNeeded();
    const box = await card.boundingBox();
    const details = await card.evaluate(readHelpCard);
    scoreHelp(scheme, file, details.elements);
    if (!box) {
      fail(`[${scheme}] ${file} help card is not visible`);
      continue;
    }
    const png = decodePng(await card.screenshot({ type: 'png' }));
    const scaleX = png.width / box.width;
    const scaleY = png.height / box.height;
    const geometry = {
      border: details.border * scaleX,
      radius: details.radius * scaleX,
      texts: details.texts.map((rect) => ({
        x: (rect.x - box.x) * scaleX,
        y: (rect.y - box.y) * scaleY,
        width: rect.width * scaleX,
        height: rect.height * scaleY,
      })),
    };
    const bg = dominantBackground(png, geometry);
    if (bg.error) {
      fail(`[${scheme}] ${file} help card background: ${bg.error}`);
      continue;
    }
    console.log(`[${scheme}] ${file} painted help background ${rgbText(bg)} from ${Math.round(bg.share * bg.valid)}/${bg.valid} px`);
    for (const row of details.elements) {
      const parsed = parseCssColor(row.color);
      if (!parsed) {
        fail(`[${scheme}] ${file} could not read painted help ${row.kind} color (${row.color})`);
        continue;
      }
      const required = requiredRatio(row.fontSize, row.fontWeight);
      for (const surface of bg.backgrounds) {
        const fg = parsed.a < 1 ? compositeColor(parsed, surface) : parsed;
        if (!fg) {
          fail(`[${scheme}] ${file} could not blend painted help ${row.kind}`);
          continue;
        }
        const ratio = contrastRatio(fg, surface);
        console.log(`[${scheme}] ${file} painted help ${row.kind} ${ratio.toFixed(3)}:1 on ${rgbText(surface)}`);
        if (!(ratio > required)) {
          fail(`[${scheme}] ${file} painted help ${row.kind} is ${ratio.toFixed(3)}:1 on the rendered background, needs > ${required}:1`);
        }
      }
    }
  }
}

async function main() {
  const css = await readFile(join(root, 'style.css'), 'utf8');
  const parts = sliceDarkScheme(stripComments(css));
  checkTint(parts);
  const expected = {
    light: opaqueBackground(parts.light, 'light'),
    dark: opaqueBackground(parts.dark, 'dark'),
  };

  const pages = (await readdir(root)).filter((name) => name.endsWith('.html')).sort();
  if (pages.length === 0) fail('No HTML pages found');
  if (failures.length) return;

  const server = await startServer();
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-dev-shm-usage'],
  });
  try {
    for (const scheme of ['light', 'dark']) {
      const context = await browser.newContext({
        colorScheme: scheme,
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      for (const file of pages) {
        await page.goto(`${origin}/${file}`, { waitUntil: 'load' });
        const bg = parseCssColor(await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
        const want = expected[scheme];
        if (!bg || !want || !sameRgb(bg, want)) {
          fail(`[${scheme}] ${file} expected body background ${want ? rgbText(want) : 'unreadable --bg'} but got ${bg ? rgbText(bg) : 'unreadable'}`);
          continue;
        }
        const results = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze();
        reportResults(scheme, file, results);
        await checkHelp(page, scheme, file);
      }
      await context.close();
    }
  } finally {
    await browser.close();
    await new Promise((done) => server.close(done));
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main()
    .then(() => {
      if (failures.length) {
        console.error(`\n${failures.length} accessibility failure(s)`);
        process.exit(1);
      }
      console.log('\nAccessibility check passed');
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
