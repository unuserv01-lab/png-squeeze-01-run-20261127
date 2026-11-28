// png-squeeze: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// One run answers a set of 8 instances: it reads /input/<id>/image.png and
// writes /output/<id>/image.png, the same pixels in as few bytes as it can.
// Every pixel's red, green, blue and alpha decode back exactly, including a
// fully transparent pixel's colour.
//
// Method (fixed work per instance, no clock, no randomness, so two runs of
// the program on the same set write byte-identical files):
//   1. Decode the input PNG with our own decoder (inflate + unfilter).
//   2. Analyse the pixels: opaque? grey (R = G = B)? at most 256 colours?
//      a single fully-transparent value that no opaque pixel uses?
//   3. Try the lossless forms that fit: a palette (colour type 3, entries
//      transparent-first, ordered by count and by luminance), grey (type 0),
//      grey+alpha (type 4), RGB (type 2), RGBA (type 6), and a tRNS key
//      (type 0/2) when one transparent value covers all transparency.
//   4. For each form, try a small fixed set of per-row filter plans: every
//      row unfiltered (0), every row Paeth (4), each row its own filter by
//      the minimum-signed-sum heuristic, and each row its own by the
//      fewest-distinct-byte-pairs heuristic. Palette forms try plans 0 and
//      minimum-sum only. Each plan is compressed once with zlib level 9 and
//      the smallest complete file wins (first on a tie).
//   5. If any step fails for an instance, fall back to copying the input
//      file byte for byte: a valid answer is always better than none.
//
// Output discipline: bit depth 8, no interlace, colour type 0/2/3/4/6, and
// only the chunks IHDR, PLTE, tRNS, IDAT, IEND, each with a correct CRC,
// the IDAT data one zlib stream. Nothing else is ever written.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309), the checksum PNG puts on every chunk.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG filters.
// ---------------------------------------------------------------------------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Write row `cur` filtered by `type` (0..4) into `out`, using `prev` (the row
// above, or null for the first row) and `bpp` bytes per pixel.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// The minimum-sum heuristic's cost: the filtered row's bytes read as signed
// (-128..127), absolute values summed.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// The fewest-distinct-pairs heuristic's cost: how many distinct pairs of
// neighbouring bytes the filtered row holds. `seen`/`stamp` is a scratch
// table so no set is allocated per row.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// PNG decoding (input is a stored colour-type-6 PNG, but the decoder reads
// every colour type the contest accepts, so an odd input still decodes).
// ---------------------------------------------------------------------------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('truncated chunk');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(type + ' chunk fails its CRC');
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(at - len - 4);
      height = view.getUint32(at - len);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
      if (!Object.hasOwn(CHANNELS, colourType)) throw new Error('unsupported colour type');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (width === 0 || height === 0 || idat.length === 0) throw new Error('missing IHDR or IDAT');
  const channels = CHANNELS[colourType];
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const stride = width * channels;
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    if (filter < 0 || filter > 4) throw new Error('bad filter byte');
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v = row[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      cur[i] = v & 0xff;
    }
    prev.set(cur);
    const base = y * width * 4;
    if (colourType === 6) {
      rgba.set(cur, base);
    } else if (colourType === 2) {
      for (let x = 0, s = 0; x < width; x++, s += 3) {
        rgba[base + x * 4] = cur[s];
        rgba[base + x * 4 + 1] = cur[s + 1];
        rgba[base + x * 4 + 2] = cur[s + 2];
        rgba[base + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = cur[x];
        rgba[base + x * 4] = g;
        rgba[base + x * 4 + 1] = g;
        rgba[base + x * 4 + 2] = g;
        rgba[base + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0; x < width; x++, s += 2) {
        const g = cur[s];
        rgba[base + x * 4] = g;
        rgba[base + x * 4 + 1] = g;
        rgba[base + x * 4 + 2] = g;
        rgba[base + x * 4 + 3] = cur[s + 1];
      }
    } else {
      // Colour type 3: indices into the palette, tRNS for transparency.
      for (let x = 0; x < width; x++) {
        const idx = cur[x];
        if (idx * 3 + 2 >= palette.length) throw new Error('palette index out of range');
        rgba[base + x * 4] = palette[idx * 3];
        rgba[base + x * 4 + 1] = palette[idx * 3 + 1];
        rgba[base + x * 4 + 2] = palette[idx * 3 + 2];
        rgba[base + x * 4 + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
      }
    }
    // A tRNS key (types 0 and 2): the one sample value that is transparent.
    // Grey tRNS is 2 bytes [0, grey]; RGB tRNS is 6 bytes [0,R, 0,G, 0,B].
    if (trns !== null && (colourType === 0 || colourType === 2)) {
      const keyR = trns[1];
      const keyG = colourType === 0 ? trns[1] : trns[3];
      const keyB = colourType === 0 ? trns[1] : trns[5];
      for (let x = 0; x < width; x++) {
        const p = base + x * 4;
        if (rgba[p] === keyR && rgba[p + 1] === keyG && rgba[p + 2] === keyB) rgba[p + 3] = 0;
      }
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// PNG writing: only IHDR, PLTE, tRNS, IDAT, IEND, correct CRCs, one zlib
// stream in a single IDAT chunk.
// ---------------------------------------------------------------------------
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = colourType;
  return data;
}

// ---------------------------------------------------------------------------
// Analysis: what the pixels hold, so the encoder can drop channels it never
// needs and palette an image that has few enough colours.
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = words[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  return { opaque, grey, colours: many ? null : [...counts.entries()] };
}

// The one fully transparent value (grey sample, or RGB triple) the image
// may key by tRNS instead of carrying an alpha channel: every pixel is
// opaque or that exact value at alpha 0, and no opaque pixel has that
// value. Null when there is no such value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const channels = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * channels);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += channels) {
    if (colourType === 0) {
      out[s] = rgba[d];
    } else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette form: PLTE, tRNS (when any entry is transparent) and the index
// samples. Transparent entries come first so tRNS stays short; the rest are
// ordered by `order` ('count' or 'luminance').
function paletteForm(rgba, colours, order) {
  const bytesOf = (word) => new Uint8Array(Uint32Array.of(word).buffer);
  const luminance = (word) => {
    const b = bytesOf(word);
    return 299 * b[0] + 587 * b[1] + 114 * b[2];
  };
  const entries = [...colours].sort((a, b) => {
    const ba = bytesOf(a[0]);
    const bb = bytesOf(b[0]);
    const ta = ba[3] === 255 ? 1 : 0;
    const tb = bb[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && ba[3] !== bb[3]) return ba[3] - bb[3];
    if (order === 'luminance') return luminance(a[0]) - luminance(b[0]) || a[0] - b[0];
    return b[1] - a[1] || a[0] - b[0];
  });
  const plte = new Uint8Array(entries.length * 3);
  const index = new Map();
  let transparent = 0;
  entries.forEach(([word], i) => {
    const b = bytesOf(word);
    plte[i * 3] = b[0];
    plte[i * 3 + 1] = b[1];
    plte[i * 3 + 2] = b[2];
    if (b[3] !== 255) transparent = i + 1;
    index.set(word, i);
  });
  const trns =
    transparent === 0
      ? null
      : Uint8Array.from(entries.slice(0, transparent), ([word]) => bytesOf(word)[3]);
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
  const samples = new Uint8Array(words.length);
  for (let i = 0; i < words.length; i++) samples[i] = index.get(words[i]);
  return { colourType: 3, bpp: 1, samples, plte, trns };
}

// The lossless forms an image can take, each with the filter plans to try.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), plans: [0, 'minsum'] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), plans: [0, 'minsum'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  forms.push({
    colourType,
    bpp,
    samples: samplesOf(rgba, colourType),
    plte: null,
    trns,
    plans: [0, 4, 'minsum', 'pairs'],
  });
  return forms;
}

// The image's filtered rows under one plan: a fixed filter (0..4) for every
// row, or 'minsum' / 'pairs' (each row its own filter, the lower type on a
// tie). Returns the raw data: height rows of a filter byte + stride samples.
function filtered(samples, width, height, bpp, plan) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof plan === 'number') {
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      raw[at] = plan;
      filterRow(plan, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const cost = plan === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// The smallest lossless PNG of an image: try every form and plan, compress
// each with zlib level 9, keep the smallest file (first on a tie).
function squeeze(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    for (const plan of form.plans) {
      const raw = filtered(form.samples, width, height, form.bpp, plan);
      const zlib = deflateSync(raw, { level: 9, memLevel: 9 });
      const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
      if (form.plte !== null) chunks.push(['PLTE', form.plte]);
      if (form.trns !== null) chunks.push(['tRNS', form.trns]);
      chunks.push(['IDAT', zlib]);
      chunks.push(['IEND', new Uint8Array(0)]);
      const file = pngOf(chunks);
      if (best === null || file.length < best.length) best = file;
    }
  }
  return best;
}

// One instance: squeeze it, or copy the input unchanged when anything
// fails, so the instance is still answered with a valid file.
function answer(id) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  const outDir = join(OUTPUT_DIR, id);
  const outPath = join(outDir, 'image.png');
  mkdirSync(outDir, { recursive: true });
  try {
    const bytes = new Uint8Array(readFileSync(inPath));
    const { rgba, width, height } = decodePng(bytes);
    const file = squeeze(rgba, width, height);
    if (file === null || file.length === 0 || file.length > 4194304) throw new Error('bad output');
    writeFileSync(outPath, file);
  } catch {
    copyFileSync(inPath, outPath);
  }
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  answer(id);
}
