import test from "node:test";
import assert from "node:assert/strict";

import { encodeQrMatrix, generateQrSvg } from "../desktop/ui/qr.js";

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

const VERSION_BLOCKS_M = [
  null,
  { totalData: 16, ecPerBlock: 10, blocks: [[1, 16]], align: [] },
  { totalData: 28, ecPerBlock: 16, blocks: [[1, 28]], align: [6, 18] },
  { totalData: 44, ecPerBlock: 26, blocks: [[1, 44]], align: [6, 22] },
  { totalData: 64, ecPerBlock: 18, blocks: [[2, 32]], align: [6, 26] },
  { totalData: 86, ecPerBlock: 24, blocks: [[2, 43]], align: [6, 30] },
  { totalData: 108, ecPerBlock: 16, blocks: [[4, 27]], align: [6, 34] },
  { totalData: 124, ecPerBlock: 18, blocks: [[4, 31]], align: [6, 22, 38] },
  {
    totalData: 154,
    ecPerBlock: 22,
    blocks: [
      [2, 38],
      [2, 39],
    ],
    align: [6, 24, 42],
  },
  {
    totalData: 182,
    ecPerBlock: 22,
    blocks: [
      [3, 36],
      [2, 37],
    ],
    align: [6, 26, 46],
  },
  {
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

function bchRemainder(val, gen, dataBits, totalBits) {
  let rem = val;
  for (let i = dataBits - 1; i >= 0; i -= 1) {
    if ((rem >> (i + (totalBits - dataBits))) & 1) {
      rem ^= gen << i;
    }
  }
  return rem;
}

function assertFinderAt(modules, size, top, left) {
  for (let dr = 0; dr < 7; dr += 1) {
    for (let dc = 0; dc < 7; dc += 1) {
      const expected =
        dr === 0 ||
        dr === 6 ||
        dc === 0 ||
        dc === 6 ||
        (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
          ? 1
          : 0;
      assert.equal(
        modules[(top + dr) * size + (left + dc)],
        expected,
        `Finder mismatch at (${top + dr}, ${left + dc})`,
      );
    }
  }
}

function decodeAndVerifyQrMatrix(matrix) {
  const { size, version, modules } = matrix;
  assert.equal(size, 17 + 4 * version);
  assert.equal(modules.length, size * size);

  // Check 3 finder patterns
  assertFinderAt(modules, size, 0, 0);
  assertFinderAt(modules, size, 0, size - 7);
  assertFinderAt(modules, size, size - 7, 0);

  // Check always-dark module
  assert.equal(modules[(size - 8) * size + 8], 1);

  // Check timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    assert.equal(modules[6 * size + i], i % 2 === 0 ? 1 : 0);
    assert.equal(modules[i * size + 6], i % 2 === 0 ? 1 : 0);
  }

  // Read & verify both format strings
  let fmt1 = 0;
  let fmt2 = 0;
  for (let i = 0; i < 15; i += 1) {
    const b1 =
      i < 6
        ? modules[i * size + 8]
        : i < 8
          ? modules[(i + 1) * size + 8]
          : i === 8
            ? modules[8 * size + 7]
            : modules[8 * size + (14 - i)];
    const b2 =
      i < 8
        ? modules[8 * size + (size - 1 - i)]
        : modules[(size - 15 + i) * size + 8];
    fmt1 |= b1 << i;
    fmt2 |= b2 << i;
  }
  assert.equal(fmt1, fmt2, "Format info copies must match");
  const unmaskedFmt = fmt1 ^ 0x5412;
  assert.equal(bchRemainder(unmaskedFmt, 0x537, 5, 15), 0, "Format BCH syndrome must be 0");
  const ecLevelBits = (unmaskedFmt >> 13) & 0x03;
  const maskId = (unmaskedFmt >> 10) & 0x07;
  assert.equal(ecLevelBits, 0b00, "ECC level must be M (0b00)");

  // Mark function areas for reading data bits
  const func = new Uint8Array(size * size);
  for (let r = 0; r < 9; r += 1) {
    for (let c = 0; c < 9; c += 1) func[r * size + c] = 1;
  }
  for (let r = 0; r < 9; r += 1) {
    for (let c = size - 8; c < size; c += 1) func[r * size + c] = 1;
  }
  for (let r = size - 8; r < size; r += 1) {
    for (let c = 0; c < 9; c += 1) func[r * size + c] = 1;
  }
  for (let i = 8; i < size - 8; i += 1) {
    func[6 * size + i] = 1;
    func[i * size + 6] = 1;
  }

  const spec = VERSION_BLOCKS_M[version];
  for (const cy of spec.align) {
    for (const cx of spec.align) {
      if ((cy <= 8 && cx <= 8) || (cy <= 8 && cx >= size - 9) || (cy >= size - 9 && cx <= 8)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          func[(cy + dr) * size + (cx + dc)] = 1;
        }
      }
    }
  }

  if (version >= 7) {
    let verTR = 0;
    let verBL = 0;
    for (let i = 0; i < 18; i += 1) {
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      func[a * size + b] = 1;
      func[b * size + a] = 1;
      verTR |= modules[a * size + b] << i;
      verBL |= modules[b * size + a] << i;
    }
    assert.equal(verTR, verBL, "Version info copies must match");
    assert.equal(bchRemainder(verTR, 0x1f25, 6, 18), 0, "Version BCH syndrome must be 0");
    assert.equal(verTR >> 12, version);
  }

  // Extract raw bits
  const bits = [];
  const maskFn = MASK_FNS[maskId];
  let dir = -1;
  let right = size - 1;
  while (right >= 1) {
    if (right === 6) right -= 1;
    for (let step = 0; step < size; step += 1) {
      const row = dir === -1 ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const col = right - dx;
        const idx = row * size + col;
        if (func[idx]) continue;
        bits.push(modules[idx] ^ (maskFn(row, col) ? 1 : 0));
      }
    }
    right -= 2;
    dir = -dir;
  }

  const numBlocks = spec.blocks.reduce((sum, [cnt]) => sum + cnt, 0);
  const totalCodewords = spec.totalData + numBlocks * spec.ecPerBlock;
  const codewords = new Uint8Array(totalCodewords);
  for (let i = 0; i < totalCodewords; i += 1) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | bits[i * 8 + j];
    }
    codewords[i] = b;
  }

  // De-interleave RS blocks and verify RS syndrome == 0
  const blocks = [];
  for (const [count, len] of spec.blocks) {
    for (let i = 0; i < count; i += 1) {
      blocks.push(new Uint8Array(len + spec.ecPerBlock));
    }
  }
  const maxDataLen = Math.max(...spec.blocks.map(([, len]) => len));
  let ptr = 0;
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of blocks) {
      const dataLen = blk.length - spec.ecPerBlock;
      if (i < dataLen) {
        blk[i] = codewords[ptr++];
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const blk of blocks) {
      blk[blk.length - spec.ecPerBlock + i] = codewords[ptr++];
    }
  }

  for (const blk of blocks) {
    // Evaluate codeword polynomial at alpha^0 .. alpha^(ecPerBlock - 1)
    for (let s = 0; s < spec.ecPerBlock; s += 1) {
      const root = GF_EXP[s];
      let val = 0;
      for (let k = 0; k < blk.length; k += 1) {
        val = gfMul(val, root) ^ blk[k];
      }
      assert.equal(val, 0, `RS syndrome S_${s} must be 0`);
    }
  }

  // Reassemble data bytes and decode Byte mode text
  const dataBits = [];
  for (const blk of blocks) {
    const dataLen = blk.length - spec.ecPerBlock;
    for (let i = 0; i < dataLen; i += 1) {
      for (let b = 7; b >= 0; b -= 1) {
        dataBits.push((blk[i] >> b) & 1);
      }
    }
  }
  const readBits = (offset, len) => {
    let v = 0;
    for (let i = 0; i < len; i += 1) v = (v << 1) | dataBits[offset + i];
    return v;
  };
  assert.equal(readBits(0, 4), 0b0100, "Mode indicator must be Byte (0100)");
  const countLen = version <= 9 ? 8 : 16;
  const byteCount = readBits(4, countLen);
  const outBytes = new Uint8Array(byteCount);
  for (let i = 0; i < byteCount; i += 1) {
    outBytes[i] = readBits(4 + countLen + i * 8, 8);
  }
  return new TextDecoder().decode(outBytes);
}

test("qr.js generates spec-compliant matrices and SVG for webUrl, apkUrl, and all V1-V10 versions", () => {
  const webUrl = `https://drop.example.com/?pair=${"a1b2c3d4e5f6".repeat(4)}`; // 78 chars (V5)
  const apkUrl = `desktopdrop://pair?server=${encodeURIComponent("https://drop.example.com")}&code=${"f0e1d2c3b4a5".repeat(4)}`; // 109 chars (V7)

  const seenVersions = new Set();
  for (const payload of [
    "hi", // V1
    "x".repeat(20), // V2
    "x".repeat(35), // V3
    "x".repeat(50), // V4
    webUrl, // V5
    "x".repeat(95), // V6
    apkUrl, // V7
    "x".repeat(135), // V8
    "x".repeat(165), // V9
    `https://drop.example.com/?pair=${"9".repeat(160)}`, // V10 (16-bit count)
    "桌面直传-UTF8-测试",
  ]) {
    const matrix = encodeQrMatrix(payload);
    seenVersions.add(matrix.version);
    assert.equal(decodeAndVerifyQrMatrix(matrix), payload);

    const margin = 4;
    const svg = generateQrSvg(payload, { size: 240, margin });
    assert.match(svg, /^<svg[^>]+viewBox="0 0 (\d+) \1"/);
    assert.match(svg, /<rect width="\d+" height="\d+" fill="#FFFFFF"\/>/);
    assert.match(svg, /<path fill="#1C1B18" d="M[^"]+"\/>/);

    // Verify all path segments stay outside the quiet-zone margin
    const expectedViewSize = matrix.size + margin * 2;
    assert.ok(svg.includes(`viewBox="0 0 ${expectedViewSize} ${expectedViewSize}"`));
    const pathMatch = svg.match(/d="([^"]+)"/);
    assert.ok(pathMatch);
    const coords = Array.from(pathMatch[1].matchAll(/M(\d+),(\d+)h(\d+)v1h-\d+z/g));
    assert.ok(coords.length > 0);
    for (const [, xStr, yStr, wStr] of coords) {
      const x = Number(xStr);
      const y = Number(yStr);
      const w = Number(wStr);
      assert.ok(x >= margin && x + w <= expectedViewSize - margin);
      assert.ok(y >= margin && y + 1 <= expectedViewSize - margin);
    }
  }
  assert.equal(seenVersions.size, 10, "All QR versions 1..10 should be covered");

  assert.throws(() => encodeQrMatrix(""), /empty/i);
  assert.throws(() => encodeQrMatrix("x".repeat(220)), /too long/i);
});
