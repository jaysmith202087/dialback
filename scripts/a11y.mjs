import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  const match = /@media\s*\(\s*prefers-color-scheme:\s*dark\s*\)\s*\{/i.exec(css);
  if (!match) return { light: css, dark: '' };
  let depth = 1;
  let i = match.index + match[0].length;
  const start = i;
  while (i < css.length && depth > 0) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') depth -= 1;
    i += 1;
  }
  return {
    light: css.slice(0, match.index) + css.slice(i),
    dark: css.slice(start, i - 1),
  };
}

function declarations(css) {
  const vars = new Map();
  for (const match of css.matchAll(/--([a-z0-9-]+)\s*:\s*([^;}{]+)/gi)) {
    vars.set(match[1], match[2].trim());
  }
  return vars;
}

function channels(value) {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = Number.parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const rgb = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(value);
  if (!rgb) return null;
  return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
}

function sameChannels(a, b) {
  return a.length === b.length && a.every((channel, i) => channel === b[i]);
}

function checkTint(css) {
  const { light, dark } = sliceDarkScheme(stripComments(css));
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
    const redChannels = channels(red);
    const softChannels = channels(soft);
    if (!redChannels || !softChannels) {
      fail(`${scheme}: could not parse --red (${red}) or --red-soft (${soft})`);
      continue;
    }
    if (!sameChannels(redChannels, softChannels)) {
      fail(`${scheme}: --red-soft ${soft} is rgb(${softChannels.join(', ')}) but --red ${red} is rgb(${redChannels.join(', ')})`);
    } else {
      console.log(`${scheme}: --red-soft matches --red rgb(${redChannels.join(', ')})`);
    }
  }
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
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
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

async function main() {
  const css = await readFile(join(root, 'style.css'), 'utf8');
  checkTint(css);

  const pages = (await readdir(root)).filter((name) => name.endsWith('.html')).sort();
  if (pages.length === 0) fail('No HTML pages found');
  if (failures.length) return;

  const server = await startServer();
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-sandbox'],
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
        const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor.replace(/\s+/g, ''));
        const expected = scheme === 'dark' ? 'rgb(18,24,33)' : 'rgb(250,247,242)';
        if (bg !== expected) {
          fail(`[${scheme}] ${file} expected body background ${expected} but got ${bg}`);
          continue;
        }
        const results = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze();
        reportResults(scheme, file, results);
        const help = await page.evaluate(helpCardContrast);
        for (const row of help) {
          console.log(`[${scheme}] ${file} help ${row.kind} ${row.ratio.toFixed(3)}:1 ${row.fg} on ${row.bg} (${row.size})`);
          if (!(row.ratio > row.required)) {
            fail(`[${scheme}] ${file} help ${row.kind} is ${row.ratio.toFixed(3)}:1, needs > ${row.required}:1`);
          }
        }
        await checkPaintedHelp(page, scheme, file);
      }
      await context.close();
    }
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

function pngPixel(buf) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 2;
  const idat = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    offset += 4;
    const type = buf.toString('ascii', offset, offset + 4);
    offset += 4;
    const data = buf.subarray(offset, offset + length);
    offset += length + 4;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  let input = 0;
  let pixel = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[input];
    input += 1;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[input];
      input += 1;
      const left = x >= bpp ? out[pixel - bpp] : 0;
      const up = y > 0 ? out[pixel - stride] : 0;
      const upLeft = x >= bpp && y > 0 ? out[pixel - stride - bpp] : 0;
      let decoded = value;
      if (filter === 1) decoded = (value + left) & 255;
      else if (filter === 2) decoded = (value + up) & 255;
      else if (filter === 3) decoded = (value + Math.floor((left + up) / 2)) & 255;
      else if (filter === 4) {
        const pa = Math.abs(left - upLeft);
        const pb = Math.abs(up - upLeft);
        const pc = Math.abs(left + up - 2 * upLeft);
        const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        decoded = (value + pred) & 255;
      }
      out[pixel] = decoded;
      pixel += 1;
    }
  }
  return { r: out[0], g: out[1], b: out[2], a: 1 };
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

function compositeColor(source, backdrop) {
  const sourceAlpha = source.a;
  const backdropAlpha = backdrop.a;
  const channel = (cs, cb) => sourceAlpha * (1 - backdropAlpha) * cs + sourceAlpha * backdropAlpha * cs + (1 - sourceAlpha) * backdropAlpha * cb;
  const alpha = sourceAlpha + backdropAlpha * (1 - sourceAlpha);
  return {
    r: Math.round(channel(source.r, backdrop.r) / alpha),
    g: Math.round(channel(source.g, backdrop.g) / alpha),
    b: Math.round(channel(source.b, backdrop.b) / alpha),
    a: alpha,
  };
}

async function checkPaintedHelp(page, scheme, file) {
  const cards = page.locator('.help');
  const count = await cards.count();
  for (let i = 0; i < count; i += 1) {
    const card = cards.nth(i);
    await card.scrollIntoViewIfNeeded();
    const box = await card.boundingBox();
    if (!box) {
      fail(`[${scheme}] ${file} help card is not visible`);
      continue;
    }
    const bg = pngPixel(await page.screenshot({
      clip: {
        x: Math.round(box.x + box.width / 2),
        y: Math.round(box.y + 12),
        width: 1,
        height: 1,
      },
      type: 'png',
    }));
    const layers = await card.evaluate((node) => {
      function parse(input) {
        const match = input.match(/rgba?\(([^)]+)\)/i);
        if (!match) return null;
        const parts = match[1].replace(/\//g, ' ').split(/[\s,]+/).filter(Boolean).map(Number);
        return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
      }
      function pick(el) {
        const style = getComputedStyle(el);
        const px = Number.parseFloat(style.fontSize);
        const weight = Number.parseFloat(style.fontWeight);
        const pt = (px * 72) / 96;
        const large = (weight >= 700 && pt >= 14) || pt >= 18;
        const kind = el.tagName === 'A' ? 'link' : el.tagName === 'STRONG' ? 'strong' : 'text';
        const href = el.tagName === 'A' ? el.getAttribute('href') : '';
        return {
          kind: href ? `${kind} ${href}` : kind,
          color: parse(style.color),
          required: large ? 3 : 4.5,
        };
      }
      return [node, ...node.querySelectorAll('*')]
        .filter((el) => [...el.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent.trim()))
        .map(pick);
    });
    for (const row of layers) {
      if (!row.color) {
        fail(`[${scheme}] ${file} could not read painted help ${row.kind} color`);
        continue;
      }
      const fg = row.color.a < 1 ? compositeColor(row.color, bg) : row.color;
      const ratio = contrastRatio(fg, bg);
      console.log(`[${scheme}] ${file} painted help ${row.kind} ${ratio.toFixed(3)}:1 on rgb(${bg.r}, ${bg.g}, ${bg.b})`);
      if (!(ratio > row.required)) {
        fail(`[${scheme}] ${file} painted help ${row.kind} is ${ratio.toFixed(3)}:1 on the rendered background, needs > ${row.required}:1`);
      }
    }
  }
}

function helpCardContrast() {
  function parseColor(input) {
    if (!input || input === 'transparent') return null;
    const match = input.match(/rgba?\(([^)]+)\)/i);
    if (!match) return null;
    const parts = match[1].replace(/\//g, ' ').split(/[\s,]+/).filter(Boolean).map(Number);
    if (parts.length < 3) return null;
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  }

  function composite(source, backdrop) {
    const as = source.a;
    const ab = backdrop.a;
    const channel = (cs, cb) => as * (1 - ab) * cs + as * ab * cs + (1 - as) * ab * cb;
    const ao = as + ab * (1 - as);
    return {
      r: Math.round(channel(source.r, backdrop.r) / ao),
      g: Math.round(channel(source.g, backdrop.g) / ao),
      b: Math.round(channel(source.b, backdrop.b) / ao),
      a: ao,
    };
  }

  function backdrop(el) {
    const layers = [];
    for (let node = el; node; node = node.parentElement) {
      const color = parseColor(getComputedStyle(node).backgroundColor);
      if (!color || color.a === 0) continue;
      layers.push(color);
      if (color.a === 1) break;
    }
    if (!layers.length || layers.at(-1).a < 1) return null;
    let acc = layers.at(-1);
    for (let i = layers.length - 2; i >= 0; i -= 1) acc = composite(layers[i], acc);
    return acc;
  }

  function luminance(channel) {
    const s = channel / 255;
    const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    return linear;
  }

  function contrast(fg, bg) {
    const foreground = 0.2126 * luminance(fg.r) + 0.7152 * luminance(fg.g) + 0.0722 * luminance(fg.b);
    const background = 0.2126 * luminance(bg.r) + 0.7152 * luminance(bg.g) + 0.0722 * luminance(bg.b);
    const lighter = Math.max(foreground, background);
    const darker = Math.min(foreground, background);
    return (lighter + 0.05) / (darker + 0.05);
  }

  function hex(color) {
    return '#' + [color.r, color.g, color.b].map((channel) => Math.round(channel).toString(16).padStart(2, '0')).join('');
  }

  const rows = [];
  for (const card of document.querySelectorAll('.help')) {
    const elements = [card, ...card.querySelectorAll('*')].filter((el) =>
      [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim()),
    );
    for (const el of elements) {
      const style = getComputedStyle(el);
      const fg = parseColor(style.color);
      const bg = backdrop(el);
      if (!fg || !bg) continue;
      const flat = fg.a < 1 ? composite(fg, bg) : fg;
      const px = Number.parseFloat(style.fontSize);
      const weight = Number.parseFloat(style.fontWeight);
      const pt = (px * 72) / 96;
      const large = (weight >= 700 && pt >= 14) || pt >= 18;
      const kind = el.tagName === 'A' ? 'link' : el.tagName === 'STRONG' ? 'strong' : 'text';
      rows.push({
        kind,
        ratio: contrast(flat, bg),
        required: large ? 3 : 4.5,
        fg: hex(flat),
        bg: hex(bg),
        size: `${px}px ${weight >= 700 ? 'bold' : 'regular'}`,
      });
    }
  }
  return rows;
}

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
