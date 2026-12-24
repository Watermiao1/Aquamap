'use strict';

/** 目录版 zip 不能把可压缩的 EXE/DLL/ASAR 当成“已压缩”直接 store。 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeZip } = require('../tools/make-release-zip.js');

test('release zip：EXE / DLL / ASAR 用 deflate 最高级压缩，WebP 等已压缩素材直接 store', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aquamap-zip-policy-'));
  try {
    const payload = Buffer.from('Paddle runtime block '.repeat(4000), 'utf8');
    const files = [
      ['program.exe', payload],
      ['resources/library.dll', payload],
      ['resources/app.asar', payload],
      ['resources/icon.webp', payload],
    ].map(([rel, data]) => {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, data);
      return { abs, rel };
    });
    const out = path.join(dir, 'out.zip');
    writeZip(files, out);
    const zip = fs.readFileSync(out);

    const got = {};
    let at = 0;
    while (zip.readUInt32LE(at) === 0x04034b50) {
      const method = zip.readUInt16LE(at + 8);
      const compSize = zip.readUInt32LE(at + 18);
      const rawSize = zip.readUInt32LE(at + 22);
      const nameLen = zip.readUInt16LE(at + 26);
      const extraLen = zip.readUInt16LE(at + 28);
      const name = zip.subarray(at + 30, at + 30 + nameLen).toString('utf8');
      got[name] = { method, compSize, rawSize };
      at += 30 + nameLen + extraLen + compSize;
    }

    for (const name of ['program.exe', 'resources/library.dll', 'resources/app.asar']) {
      assert.strictEqual(got[name].method, 8, `${name} 应该 deflate`);
      assert.ok(got[name].compSize < got[name].rawSize * 0.2,
        `${name} 没压出应有体积：${got[name].compSize}/${got[name].rawSize}`);
    }
    assert.strictEqual(got['resources/icon.webp'].method, 0, 'WebP 不该重复压缩');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
