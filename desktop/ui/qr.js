// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level M, Versions 1-10)

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

const RS_GEN_CACHE = new Map();

function getRsGenerator(ecCount) {
  if (RS_GEN_CACHE.has(ecCount)) {
    return RS_GEN_CACHE.get(ecCount);
  }
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  RS_GEN_CACHE.set(ecCount, poly);
  return poly;
}

function computeEcBytes(data, ecCount) {
  const gen = getRsGenerator(ecCount);
  const buf = new Uint8Array(data.length + ecCount);
  buf.set(data);
  for (let i = 0; i < data.length; i += 1) {
    const factor = buf[i];
    if (factor === 0) continue;
    for (let j = 1; j <= ecCount; j += 1) {
      buf[i + j] ^= gfMul(gen[j], factor);
    }
  }
  return buf.slice(data.length);
}

// ECC Level M specifications for QR Versions 1-10 (ISO/IEC 18004)
const VERSION_SPECS = [
  null,
  { version: 1, totalData: 16, ecPerBlock: 10, blocks: [[1, 16]], align: [] },
  { version: 2, totalData: 28, ecPerBlock: 16, blocks: [[1, 28]], align: [6, 18] },
  { version: 3, totalData: 44, ecPerBlock: 26, blocks: [[1, 44]], align: [6, 22] },
  { version: 4, totalData: 64, ecPerBlock: 18, blocks: [[2, 32]], align: [6, 26] },
  { version: 5, totalData: 86, ecPerBlock: 24, blocks: [[2, 43]], align: [6, 30] },
  { version: 6, totalData: 108, ecPerBlock: 16, blocks: [[4, 27]], align: [6, 34] },
  { version: 7, totalData: 124, ecPerBlock: 18, blocks: [[4, 31]], align: [6, 22, 38] },
  {
    version: 8,
    totalData: 154,
    ecPerBlock: 22,
    blocks: [
      [2, 38],
      [2, 39],
    ],
    align: [6, 24, 42],
  },
  {
    version: 9,
    totalData: 182,
    ecPerBlock: 22,
    blocks: [
      [3, 36],
      [2, 37],
    ],
    align: [6, 26, 46],
  },
  {
    version: 10,
    totalData: 216,
    ecPerBlock: 26,
    blocks: [
      [4, 43],
      [1, 44],
    ],
    align: [6, 28, 50],
  },
];

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function computeFormatBits(maskId) {
  // ECC Level M indicator = 0b00
  const data5 = maskId & 0x07;
  let rem = data5 << 10;
  for (let i = 4; i >= 0; i -= 1) {
    if ((rem >> (i + 10)) & 1) {
      rem ^= 0x537 << i;
    }
  }
  return ((data5 << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 5; i >= 0; i -= 1) {
    if ((rem >> (i + 12)) & 1) {
      rem ^= 0x1f25 << i;
    }
  }
  return (version << 12) | rem;
}

function encodeByteCodewords(bytes) {
  let chosen = null;
  for (let v = 1; v < VERSION_SPECS.length; v += 1) {
    const spec = VERSION_SPECS[v];
    const countBits = spec.version <= 9 ? 8 : 16;
    if (4 + countBits + bytes.length * 8 <= spec.totalData * 8) {
      chosen = spec;
      break;
    }
  }
  if (!chosen) {
    throw new Error(
      `QR payload too long (${bytes.length} bytes); max Version 10-M capacity is 213 bytes`,
    );
  }

  const maxBits = chosen.totalData * 8;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >> i) & 1);
    }
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, chosen.version <= 9 ? 8 : 16);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const terminatorLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminatorLen; i += 1) {
    bits.push(0);
  }
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const dataBytes = new Uint8Array(chosen.totalData);
  const byteLen = bits.length / 8;
  for (let i = 0; i < byteLen; i += 1) {
    let val = 0;
    for (let j = 0; j < 8; j += 1) {
      val = (val << 1) | bits[i * 8 + j];
    }
    dataBytes[i] = val;
  }

  const padBytes = [0xec, 0x11];
  for (let i = byteLen, p = 0; i < chosen.totalData; i += 1, p += 1) {
    dataBytes[i] = padBytes[p & 1];
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  let maxBlockDataLen = 0;
  for (const [count, len] of chosen.blocks) {
    maxBlockDataLen = Math.max(maxBlockDataLen, len);
    for (let i = 0; i < count; i += 1) {
      const slice = dataBytes.slice(offset, offset + len);
      offset += len;
      dataBlocks.push(slice);
      ecBlocks.push(computeEcBytes(slice, chosen.ecPerBlock));
    }
  }

  const totalCodewords = chosen.totalData + dataBlocks.length * chosen.ecPerBlock;
  const codewords = new Uint8Array(totalCodewords);
  let out = 0;

  for (let i = 0; i < maxBlockDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        codewords[out] = block[i];
        out += 1;
      }
    }
  }
  for (let i = 0; i < chosen.ecPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      codewords[out] = ec[i];
      out += 1;
    }
  }

  return { spec: chosen, codewords };
}

function drawFinderAndSeparator(modules, funcMask, size, top, left) {
  for (let r = top - 1; r <= top + 7; r += 1) {
    if (r < 0 || r >= size) continue;
    for (let c = left - 1; c <= left + 7; c += 1) {
      if (c < 0 || c >= size) continue;
      const dr = r - top;
      const dc = c - left;
      const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const dark =
        inside &&
        (dr === 0 ||
          dr === 6 ||
          dc === 0 ||
          dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      const idx = r * size + c;
      funcMask[idx] = 1;
      modules[idx] = dark ? 1 : 0;
    }
  }
}

function drawAlignment(modules, funcMask, size, cy, cx) {
  if (funcMask[cy * size + cx]) {
    return;
  }
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const idx = (cy + dr) * size + (cx + dc);
      funcMask[idx] = 1;
      modules[idx] = Math.max(Math.abs(dr), Math.abs(dc)) !== 1 ? 1 : 0;
    }
  }
}

function reserveFormatModules(modules, funcMask, size) {
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      funcMask[8 * size + i] = 1;
      funcMask[i * size + 8] = 1;
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    funcMask[8 * size + i] = 1;
    funcMask[i * size + 8] = 1;
  }
  // Always-dark module at (4*version + 9, 8) === (size - 8, 8)
  const darkIdx = (size - 8) * size + 8;
  funcMask[darkIdx] = 1;
  modules[darkIdx] = 1;
}

function writeFormatBits(modules, size, maskId) {
  const formatBits = computeFormatBits(maskId);
  for (let i = 0; i < 15; i += 1) {
    const bit = (formatBits >> i) & 1;

    // Copy 1 around top-left finder
    if (i < 6) {
      modules[i * size + 8] = bit;
    } else if (i < 8) {
      modules[(i + 1) * size + 8] = bit;
    } else if (i === 8) {
      modules[8 * size + 7] = bit;
    } else {
      modules[8 * size + (14 - i)] = bit;
    }

    // Copy 2 split across top-right and bottom-left
    if (i < 8) {
      modules[8 * size + (size - 1 - i)] = bit;
    } else {
      modules[(size - 15 + i) * size + 8] = bit;
    }
  }
}

function drawVersionInfo(modules, funcMask, size, version) {
  if (version < 7) return;
  const bits = computeVersionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const bit = (bits >> i) & 1;
    const a = Math.floor(i / 3);
    const b = size - 11 + (i % 3);
    const trIdx = a * size + b;
    const blIdx = b * size + a;
    funcMask[trIdx] = 1;
    modules[trIdx] = bit;
    funcMask[blIdx] = 1;
    modules[blIdx] = bit;
  }
}

function placeDataBits(modules, funcMask, size, codewords) {
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  let dir = -1;
  let right = size - 1;

  while (right >= 1) {
    if (right === 6) {
      right -= 1;
    }
    for (let step = 0; step < size; step += 1) {
      const row = dir === -1 ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const col = right - dx;
        const idx = row * size + col;
        if (funcMask[idx]) continue;
        let bit = 0;
        if (bitIndex < totalBits) {
          bit = (codewords[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1;
          bitIndex += 1;
        }
        modules[idx] = bit;
      }
    }
    right -= 2;
    dir = -dir;
  }
}

function computePenalty(modules, size) {
  let penalty = 0;

  // N1 + N3 on rows and columns
  for (let i = 0; i < size; i += 1) {
    let rowRunColor = modules[i * size];
    let rowRunLen = 1;
    let colRunColor = modules[i];
    let colRunLen = 1;

    for (let j = 1; j < size; j += 1) {
      const rv = modules[i * size + j];
      if (rv === rowRunColor) {
        rowRunLen += 1;
      } else {
        if (rowRunLen >= 5) penalty += 3 + (rowRunLen - 5);
        rowRunColor = rv;
        rowRunLen = 1;
      }

      const cv = modules[j * size + i];
      if (cv === colRunColor) {
        colRunLen += 1;
      } else {
        if (colRunLen >= 5) penalty += 3 + (colRunLen - 5);
        colRunColor = cv;
        colRunLen = 1;
      }
    }
    if (rowRunLen >= 5) penalty += 3 + (rowRunLen - 5);
    if (colRunLen >= 5) penalty += 3 + (colRunLen - 5);

    for (let j = 0; j <= size - 11; j += 1) {
      // Check finder-like pattern 1011101 with 4 light modules on either side
      let rMatch1 = true;
      let rMatch2 = true;
      let cMatch1 = true;
      let cMatch2 = true;
      const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
      const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
      for (let k = 0; k < 11; k += 1) {
        const rv = modules[i * size + (j + k)];
        const cv = modules[(j + k) * size + i];
        if (rv !== p1[k]) rMatch1 = false;
        if (rv !== p2[k]) rMatch2 = false;
        if (cv !== p1[k]) cMatch1 = false;
        if (cv !== p2[k]) cMatch2 = false;
      }
      if (rMatch1 || rMatch2) penalty += 40;
      if (cMatch1 || cMatch2) penalty += 40;
    }
  }

  // N2: 2x2 same-color blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r * size + c];
      if (
        v === modules[r * size + c + 1] &&
        v === modules[(r + 1) * size + c] &&
        v === modules[(r + 1) * size + c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // N4: dark ratio deviation from 50%
  let darkCount = 0;
  const total = size * size;
  for (let i = 0; i < total; i += 1) {
    darkCount += modules[i];
  }
  const percent = (darkCount * 100) / total;
  const steps = Math.floor(Math.abs(percent - 50) / 5);
  penalty += steps * 10;

  return penalty;
}

/**
 * Encodes `text` into a QR Code boolean/0-1 matrix (Byte mode, ECC Level M, Versions 1-10).
 *
 * @param {string} text
 * @returns {{ size: number, version: number, modules: Uint8Array }}
 */
export function encodeQrMatrix(text) {
  const raw = String(text ?? "");
  if (!raw) {
    throw new Error("QR text must not be empty");
  }

  const bytes = new TextEncoder().encode(raw);
  const { spec, codewords } = encodeByteCodewords(bytes);
  const size = 17 + 4 * spec.version;

  const baseModules = new Uint8Array(size * size);
  const funcMask = new Uint8Array(size * size);

  drawFinderAndSeparator(baseModules, funcMask, size, 0, 0);
  drawFinderAndSeparator(baseModules, funcMask, size, 0, size - 7);
  drawFinderAndSeparator(baseModules, funcMask, size, size - 7, 0);

  for (const cy of spec.align) {
    for (const cx of spec.align) {
      drawAlignment(baseModules, funcMask, size, cy, cx);
    }
  }

  for (let i = 8; i < size - 8; i += 1) {
    const bit = i % 2 === 0 ? 1 : 0;
    if (!funcMask[6 * size + i]) {
      funcMask[6 * size + i] = 1;
      baseModules[6 * size + i] = bit;
    }
    if (!funcMask[i * size + 6]) {
      funcMask[i * size + 6] = 1;
      baseModules[i * size + 6] = bit;
    }
  }

  reserveFormatModules(baseModules, funcMask, size);
  drawVersionInfo(baseModules, funcMask, size, spec.version);
  placeDataBits(baseModules, funcMask, size, codewords);

  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestModules = null;

  for (let maskId = 0; maskId < 8; maskId += 1) {
    const candidate = new Uint8Array(baseModules);
    const maskFn = MASK_FNS[maskId];
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        const idx = r * size + c;
        if (!funcMask[idx] && maskFn(r, c)) {
          candidate[idx] ^= 1;
        }
      }
    }
    writeFormatBits(candidate, size, maskId);
    const penalty = computePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = maskId;
      bestModules = candidate;
    }
  }

  void bestMask;
  return {
    size,
    version: spec.version,
    modules: bestModules,
  };
}

/**
 * Generates a crisp offline SVG string for `text` with white quiet zone.
 *
 * @param {string} text
 * @param {{ size?: number, margin?: number, darkColor?: string, lightColor?: string }} [options]
 * @returns {string}
 */
export function generateQrSvg(
  text,
  { size = 240, margin = 4, darkColor = "#1C1B18", lightColor = "#FFFFFF" } = {},
) {
  const { size: moduleCount, modules } = encodeQrMatrix(text);
  const safeMargin = Math.max(0, Number(margin) || 0);
  const viewSize = moduleCount + safeMargin * 2;
  const pxSize = Math.max(64, Number(size) || 240);

  const pathParts = [];
  for (let r = 0; r < moduleCount; r += 1) {
    let c = 0;
    while (c < moduleCount) {
      if (!modules[r * moduleCount + c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < moduleCount && modules[r * moduleCount + c]) {
        c += 1;
      }
      const runLen = c - start;
      pathParts.push(`M${start + safeMargin},${r + safeMargin}h${runLen}v1h-${runLen}z`);
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" width="${pxSize}" height="${pxSize}" role="img" aria-label="扫码连接二维码" shape-rendering="crispEdges">`,
    `<rect width="${viewSize}" height="${viewSize}" fill="${lightColor}"/>`,
    `<path fill="${darkColor}" d="${pathParts.join("")}"/>`,
    "</svg>",
  ].join("");
}
