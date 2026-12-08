/**
 * A dependency-free QR Code encoder, enough for pairing links: byte mode, versions 1-10 and
 * error correction levels L and M (ISO/IEC 18004). Kept separate from the CLI so the matrix can
 * be unit-tested without a server.
 */

export type QrErrorCorrection = "L" | "M";

export interface QrMatrix {
  readonly version: number;
  readonly errorCorrection: QrErrorCorrection;
  readonly mask: number;
  /** `modules[row][column]`, `true` meaning dark. */
  readonly modules: readonly (readonly boolean[])[];
}

const MIN_VERSION = 1;
const MAX_VERSION = 10;
const BYTE_MODE_INDICATOR = 0b0100;

/** Total codewords (data plus error correction) per version; index 0 is unused. */
const TOTAL_CODEWORDS: readonly number[] = [-1, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346];

const ECC_CODEWORDS_PER_BLOCK: Readonly<Record<QrErrorCorrection, readonly number[]>> = {
  L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  M: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
};

const ECC_BLOCKS: Readonly<Record<QrErrorCorrection, readonly number[]>> = {
  L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  M: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
};

/** Row/column centres of the alignment patterns; index 0 (version 1) has none. */
const ALIGNMENT_POSITIONS: readonly (readonly number[])[] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

/** Byte-mode character count is 8 bits below version 10 and 16 bits from version 10. */
function characterCountBits(version: number): number {
  return version < 10 ? 8 : 16;
}

function dataCodewordCount(version: number, errorCorrection: QrErrorCorrection): number {
  const ecPerBlock = ECC_CODEWORDS_PER_BLOCK[errorCorrection][version]!;
  return TOTAL_CODEWORDS[version]! - ecPerBlock * ECC_BLOCKS[errorCorrection][version]!;
}

function pickVersion(byteLength: number, errorCorrection: QrErrorCorrection): number {
  for (let version = MIN_VERSION; version <= MAX_VERSION; version++) {
    const capacityBits = dataCodewordCount(version, errorCorrection) * 8;
    const requiredBits = 4 + characterCountBits(version) + byteLength * 8;
    if (requiredBits <= capacityBits) return version;
  }
  throw new Error(
    `QR payload is too long: ${byteLength} bytes do not fit version ${MAX_VERSION} at ` +
      `error correction ${errorCorrection}`,
  );
}

function appendBits(bits: number[], value: number, length: number): void {
  for (let shift = length - 1; shift >= 0; shift--) bits.push((value >>> shift) & 1);
}

function buildDataCodewords(
  bytes: Uint8Array,
  version: number,
  errorCorrection: QrErrorCorrection,
): number[] {
  const capacityBits = dataCodewordCount(version, errorCorrection) * 8;
  const bits: number[] = [];
  appendBits(bits, BYTE_MODE_INDICATOR, 4);
  appendBits(bits, bytes.length, characterCountBits(version));
  for (const byte of bytes) appendBits(bits, byte, 8);
  // Terminator, byte padding, then the standard alternating pad codewords.
  appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords: number[] = [];
  for (let offset = 0; offset < bits.length; offset += 8) {
    let value = 0;
    for (let bit = 0; bit < 8; bit++) value = (value << 1) | bits[offset + bit]!;
    codewords.push(value);
  }
  const pads = [0xec, 0x11];
  let nextPad = 0;
  while (codewords.length < capacityBits / 8) {
    codewords.push(pads[nextPad]!);
    nextPad ^= 1;
  }
  return codewords;
}

function addErrorCorrection(
  data: readonly number[],
  version: number,
  errorCorrection: QrErrorCorrection,
): number[] {
  const blockCount = ECC_BLOCKS[errorCorrection][version]!;
  const ecLength = ECC_CODEWORDS_PER_BLOCK[errorCorrection][version]!;
  const total = TOTAL_CODEWORDS[version]!;
  // Short blocks come first; a remainder of the total over the block count makes the last blocks
  // one data codeword longer.
  const shortDataLength = Math.floor(total / blockCount) - ecLength;
  const shortBlockCount = blockCount - (total % blockCount);
  const divisor = reedSolomonDivisor(ecLength);
  const blocks: { data: number[]; ec: number[] }[] = [];
  let offset = 0;
  for (let index = 0; index < blockCount; index++) {
    const length = shortDataLength + (index < shortBlockCount ? 0 : 1);
    const block = data.slice(offset, offset + length);
    offset += length;
    blocks.push({ data: block, ec: reedSolomonRemainder(block, divisor) });
  }

  const codewords: number[] = [];
  for (let index = 0; index <= shortDataLength; index++) {
    for (const block of blocks) {
      if (index < block.data.length) codewords.push(block.data[index]!);
    }
  }
  for (let index = 0; index < ecLength; index++) {
    for (const block of blocks) codewords.push(block.ec[index]!);
  }
  return codewords;
}

function reedSolomonDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let index = 0; index < degree; index++) {
    for (let coefficient = 0; coefficient < degree; coefficient++) {
      result[coefficient] = multiplyGF(result[coefficient]!, root);
      if (coefficient + 1 < degree) {
        result[coefficient] = result[coefficient]! ^ result[coefficient + 1]!;
      }
    }
    root = multiplyGF(root, 0x02);
  }
  return result;
}

function reedSolomonRemainder(data: readonly number[], divisor: Uint8Array): number[] {
  const remainder: number[] = Array.from({ length: divisor.length }, () => 0);
  for (const byte of data) {
    const factor = byte ^ remainder[0]!;
    remainder.copyWithin(0, 1);
    remainder[remainder.length - 1] = 0;
    for (let index = 0; index < divisor.length; index++) {
      remainder[index] = remainder[index]! ^ multiplyGF(divisor[index]!, factor);
    }
  }
  return remainder;
}

function multiplyGF(left: number, right: number): number {
  let product = 0;
  for (let bit = 7; bit >= 0; bit--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((right >>> bit) & 1) * left;
  }
  return product & 0xff;
}

function maskCondition(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      throw new RangeError(`unknown QR mask ${mask}`);
  }
}

function formatBits(errorCorrection: QrErrorCorrection, mask: number): number {
  // The two-bit format value: L=01, M=00, Q=11, H=10.
  const level = errorCorrection === "L" ? 1 : 0;
  const data = (level << 3) | mask;
  let remainder = data;
  for (let bit = 0; bit < 10; bit++) {
    remainder = (remainder << 1) ^ (((remainder >>> 9) & 1) * 0x537);
  }
  return ((data << 10) | remainder) ^ 0x5412;
}

function versionBits(version: number): number {
  let remainder = version;
  for (let bit = 0; bit < 12; bit++) {
    remainder = (remainder << 1) ^ (((remainder >>> 11) & 1) * 0x1f25);
  }
  return (version << 12) | remainder;
}

function bitAt(value: number, index: number): boolean {
  return ((value >>> index) & 1) !== 0;
}

function runPenalty(length: number): number {
  return length >= 5 ? 3 + (length - 5) : 0;
}

// Finder-like runs: 1011101 with four light modules on either side.
const FINDER_A = [true, false, true, true, true, false, true, false, false, false, false];
const FINDER_B = [false, false, false, false, true, false, true, true, true, false, true];

function lineMatches(
  line: readonly boolean[],
  start: number,
  pattern: readonly boolean[],
): boolean {
  return pattern.every((expected, offset) => line[start + offset] === expected);
}

export function encodeQrMatrix(
  text: string,
  options: { readonly errorCorrection?: QrErrorCorrection } = {},
): QrMatrix {
  if (text.length === 0) throw new Error("QR payload is empty");
  const errorCorrection = options.errorCorrection ?? "L";
  const bytes = new TextEncoder().encode(text);
  const version = pickVersion(bytes.length, errorCorrection);
  const size = version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );

  function setFunction(x: number, y: number, dark: boolean): void {
    modules[y]![x] = dark;
    isFunction[y]![x] = true;
  }

  function drawFinder(centerX: number, centerY: number): void {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = centerX + dx;
        const y = centerY + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        setFunction(x, y, distance !== 2 && distance !== 4);
      }
    }
  }

  function drawAlignment(centerX: number, centerY: number): void {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        setFunction(centerX + dx, centerY + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }

  function drawFormat(mask: number): void {
    const bits = formatBits(errorCorrection, mask);
    for (let index = 0; index <= 5; index++) setFunction(8, index, bitAt(bits, index));
    setFunction(8, 7, bitAt(bits, 6));
    setFunction(8, 8, bitAt(bits, 7));
    setFunction(7, 8, bitAt(bits, 8));
    for (let index = 9; index < 15; index++) setFunction(14 - index, 8, bitAt(bits, index));
    for (let index = 0; index < 8; index++) setFunction(size - 1 - index, 8, bitAt(bits, index));
    for (let index = 8; index < 15; index++) {
      setFunction(8, size - 15 + index, bitAt(bits, index));
    }
    // The module beside the dark module is always dark; it is not part of the format bits.
    setFunction(8, size - 8, true);
  }

  function drawVersion(): void {
    if (version < 7) return;
    const bits = versionBits(version);
    for (let index = 0; index < 18; index++) {
      const a = size - 11 + (index % 3);
      const b = Math.floor(index / 3);
      setFunction(a, b, bitAt(bits, index));
      setFunction(b, a, bitAt(bits, index));
    }
  }

  function applyMask(mask: number): void {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!isFunction[y]![x] && maskCondition(mask, x, y)) {
          modules[y]![x] = !modules[y]![x];
        }
      }
    }
  }

  function penalty(): number {
    let score = 0;

    for (let y = 0; y < size; y++) {
      let runColor = modules[y]![0]!;
      let runLength = 1;
      for (let x = 1; x < size; x++) {
        const color = modules[y]![x]!;
        if (color === runColor) {
          runLength++;
        } else {
          score += runPenalty(runLength);
          runColor = color;
          runLength = 1;
        }
      }
      score += runPenalty(runLength);
    }

    for (let x = 0; x < size; x++) {
      let runColor = modules[0]![x]!;
      let runLength = 1;
      for (let y = 1; y < size; y++) {
        const color = modules[y]![x]!;
        if (color === runColor) {
          runLength++;
        } else {
          score += runPenalty(runLength);
          runColor = color;
          runLength = 1;
        }
      }
      score += runPenalty(runLength);
    }

    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const color = modules[y]![x]!;
        if (
          color === modules[y]![x + 1]! &&
          color === modules[y + 1]![x]! &&
          color === modules[y + 1]![x + 1]!
        ) {
          score += 3;
        }
      }
    }

    for (let y = 0; y < size; y++) {
      const row = modules[y]!;
      for (let x = 0; x <= size - 11; x++) {
        if (lineMatches(row, x, FINDER_A) || lineMatches(row, x, FINDER_B)) score += 40;
      }
    }
    for (let x = 0; x < size; x++) {
      const column = modules.map((row) => row[x]!);
      for (let y = 0; y <= size - 11; y++) {
        if (lineMatches(column, y, FINDER_A) || lineMatches(column, y, FINDER_B)) score += 40;
      }
    }

    let dark = 0;
    for (const row of modules) {
      for (const module of row) if (module) dark++;
    }
    const total = size * size;
    score += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
    return score;
  }

  for (let index = 0; index < size; index++) {
    setFunction(6, index, index % 2 === 0);
    setFunction(index, 6, index % 2 === 0);
  }
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  const alignment = ALIGNMENT_POSITIONS[version]!;
  for (let row = 0; row < alignment.length; row++) {
    for (let column = 0; column < alignment.length; column++) {
      const overlapsFinder =
        (row === 0 && column === 0) ||
        (row === 0 && column === alignment.length - 1) ||
        (row === alignment.length - 1 && column === 0);
      if (!overlapsFinder) drawAlignment(alignment[column]!, alignment[row]!);
    }
  }
  drawFormat(0);
  drawVersion();

  const codewords = addErrorCorrection(
    buildDataCodewords(bytes, version, errorCorrection),
    version,
    errorCorrection,
  );
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    // Column 6 is the vertical timing pattern; the data columns skip it.
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical++) {
      for (let offset = 0; offset < 2; offset++) {
        const x = right - offset;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vertical : vertical;
        if (isFunction[y]![x]) continue;
        if (bitIndex < codewords.length * 8) {
          const bit = (codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1;
          modules[y]![x] = bit !== 0;
          bitIndex++;
        }
      }
    }
  }

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask);
    drawFormat(mask);
    const score = penalty();
    if (score < bestPenalty) {
      bestPenalty = score;
      bestMask = mask;
    }
    applyMask(mask);
  }
  applyMask(bestMask);
  drawFormat(bestMask);

  return { version, errorCorrection, mask: bestMask, modules };
}

/**
 * Renders the matrix with the standard four-module quiet zone. Two modules per character row use
 * the half-block glyphs, so the code stays square in a monospaced terminal.
 */
export function renderTerminalQr(matrix: QrMatrix): string {
  const quietZone = 4;
  const width = matrix.modules[0]!.length + quietZone * 2;
  const height = matrix.modules.length + quietZone * 2;
  const darkAt = (x: number, y: number): boolean => {
    const column = x - quietZone;
    const row = y - quietZone;
    if (column < 0 || column >= matrix.modules.length || row < 0 || row >= matrix.modules.length) {
      return false;
    }
    return matrix.modules[row]![column]!;
  };

  const lines: string[] = [];
  for (let y = 0; y < height; y += 2) {
    let line = "";
    for (let x = 0; x < width; x++) {
      const top = darkAt(x, y);
      const bottom = y + 1 < height && darkAt(x, y + 1);
      line += top ? (bottom ? "█" : "▀") : bottom ? "▄" : " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}
