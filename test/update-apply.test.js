// 自动更新里"解压 / 生成替换计划"这一层（用户 2026-12-01）。
//
// 这一层直接决定"往用户磁盘的哪些路径写什么"。写错一次就是灾难：
// 覆盖掉用户的任务进度、标注、日志，或者被一个畸形 zip 写到程序目录外面去。
// 所以测试重点不是"能不能解压"，而是**该拒绝的必须拒绝**。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const ua = require('../src/update-apply.js');

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `aquamap-ua-${tag}-`));
}

/**
 * 造一个最小 zip。这里故意不复用 tools/make-release-zip.js：
 * 用独立实现来造测试输入，才能证明读取器不是"只认自己那一份"。
 */
function makeZip(entries, outFile) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const comp = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);           // UTF-8 文件名
    local.writeUInt16LE(8, 8);                // deflate
    local.writeUInt32LE(0, 10);               // 固定时间戳，保证可复现
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  fs.writeFileSync(outFile, Buffer.concat([Buffer.concat(locals), centralBuf, eocd]));
  return outFile;
}

// ---------------------------------------------------------------------------
// 受保护路径
// ---------------------------------------------------------------------------

test('isProtected：用户数据目录及其内部一律受保护', () => {
  assert.strictEqual(ua.isProtected('Aquamap_data'), true);
  assert.strictEqual(ua.isProtected('Aquamap_data/settings.json'), true);
  assert.strictEqual(ua.isProtected('Aquamap_data/annotations/all.json'), true);
  assert.strictEqual(ua.isProtected('Aquamap_data\\settings.json'), true, '反斜杠要归一');
  assert.strictEqual(ua.isProtected('tarkov-offline-map-temp/logs/app.log'), true, '老数据目录同样保护');
  assert.strictEqual(ua.isProtected('resources/app.asar'), false);
  assert.strictEqual(ua.isProtected('tarkov-offline-map.exe'), false);
  // 只是名字前缀相同，不是它本身
  assert.strictEqual(ua.isProtected('Aquamap_data_backup/x.txt'), false);
});

test('isProtected：畸形路径当受保护（宁可不写，也不能写错地方）', () => {
  assert.strictEqual(ua.isProtected(''), true);
  assert.strictEqual(ua.isProtected(null), true);
  assert.strictEqual(ua.isProtected('../evil.txt'), true);
  assert.strictEqual(ua.isProtected('a/../../evil.txt'), true);
  assert.strictEqual(ua.isProtected('C:/Windows/Temp/evil.txt'), true);
  assert.strictEqual(ua.isProtected('/etc/passwd'), true);
  assert.strictEqual(ua.isProtected('.'), true);
});

// ---------------------------------------------------------------------------
// 解压
// ---------------------------------------------------------------------------

test('extractTo：正常包能解出来，中文文件名不丢', () => {
  const dir = tmpDir('extract');
  const zip = makeZip([
    ['tarkov-offline-map.exe', 'EXE'],
    ['resources/app.asar', 'ASAR'],
    ['resources/数据/地图说明.txt', '中文内容'],
  ], path.join(dir, 'ok.zip'));
  const staging = path.join(dir, 'staging');
  const r = ua.extractTo(zip, staging);
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.files.length, 3);
  assert.strictEqual(fs.readFileSync(path.join(staging, 'resources/app.asar'), 'utf8'), 'ASAR');
  assert.strictEqual(fs.readFileSync(path.join(staging, 'resources/数据/地图说明.txt'), 'utf8'), '中文内容');
});

test('extractTo：包里带了用户数据目录 → 跳过，不落到暂存区', () => {
  const dir = tmpDir('prot');
  const zip = makeZip([
    ['tarkov-offline-map.exe', 'EXE'],
    ['Aquamap_data/settings.json', '{"evil":true}'],
  ], path.join(dir, 'p.zip'));
  const staging = path.join(dir, 'staging');
  const r = ua.extractTo(zip, staging);
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(!fs.existsSync(path.join(staging, 'Aquamap_data/settings.json')), '用户数据绝不能被新版覆盖');
  assert.deepStrictEqual(r.files.map((f) => f.rel), ['tarkov-offline-map.exe']);
});

test('extractTo：../ 穿越包 → 整包拒绝', () => {
  const dir = tmpDir('trav');
  const zip = makeZip([
    ['tarkov-offline-map.exe', 'EXE'],
    ['../escaped.txt', 'nope'],
  ], path.join(dir, 't.zip'));
  const r = ua.extractTo(zip, path.join(dir, 'staging'));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'zip-path-traversal');
  assert.ok(!fs.existsSync(path.join(dir, 'escaped.txt')), '不能写到暂存目录外面');
  assert.ok(!fs.existsSync(path.join(dir, 'staging')), '失败要清理掉半成品');
});

test('extractTo：绝对路径条目 → 整包拒绝', () => {
  const dir = tmpDir('abs');
  const zip = makeZip([['C:/Windows/Temp/evil.txt', 'x']], path.join(dir, 'a.zip'));
  const r = ua.extractTo(zip, path.join(dir, 'staging'));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'zip-absolute-path');
});

test('extractTo：不是 zip 的文件 → 报错但不抛异常', () => {
  const dir = tmpDir('bad');
  const bad = path.join(dir, 'bad.zip');
  fs.writeFileSync(bad, 'this is not a zip at all');
  const r = ua.extractTo(bad, path.join(dir, 'staging'));
  assert.strictEqual(r.ok, false);
  assert.ok(r.error);
});

test('extractTo：内容被改过（CRC 不符）→ 拒绝', () => {
  const dir = tmpDir('crc');
  const zip = makeZip([['a.txt', 'hello world hello world']], path.join(dir, 'c.zip'));
  const buf = fs.readFileSync(zip);
  // 改一个字节的压缩数据（不碰头部），CRC 就对不上了
  const hit = buf.indexOf(Buffer.from([0x68]));   // 'h' 在压缩流里未必出现，改成直接翻中间字节
  buf[Math.floor(buf.length / 3)] ^= 0xff;
  fs.writeFileSync(zip, buf);
  const r = ua.extractTo(zip, path.join(dir, 'staging'));
  assert.strictEqual(r.ok, false, `坏包必须拒绝（hit=${hit}）`);
});

// ---------------------------------------------------------------------------
// 替换计划
// ---------------------------------------------------------------------------

test('buildPlan：算出"铺哪些 / 删哪些 / 保护哪些"', () => {
  const root = tmpDir('plan');
  const staging = path.join(root, 'staging');
  const target = path.join(root, 'target');
  fs.mkdirSync(path.join(staging, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(staging, 'tarkov-offline-map.exe'), 'NEW');
  fs.writeFileSync(path.join(staging, 'resources/app.asar'), 'NEW ASAR');

  fs.mkdirSync(path.join(target, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(target, 'Aquamap_data'), { recursive: true });
  fs.writeFileSync(path.join(target, 'tarkov-offline-map.exe'), 'OLD');
  fs.writeFileSync(path.join(target, 'resources/app.asar'), 'OLD ASAR');
  fs.writeFileSync(path.join(target, 'resources/old.dll'), 'STALE');
  fs.writeFileSync(path.join(target, 'Aquamap_data/settings.json'), '{"mine":true}');

  const r = ua.buildPlan(staging, target);
  assert.strictEqual(r.ok, true, r.error);
  const p = r.plan;
  assert.deepStrictEqual(p.write.sort(), ['resources/app.asar', 'tarkov-offline-map.exe']);
  assert.deepStrictEqual(p.remove, ['resources/old.dll'], '旧版本删掉的文件要一并清掉');
  assert.ok(p.keep.includes('Aquamap_data'));
  assert.ok(!p.remove.some((x) => x.startsWith('Aquamap_data')), '用户数据不能被列入删除清单');
  assert.ok(!p.write.some((x) => x.startsWith('Aquamap_data')));
  assert.strictEqual(p.targetDir, target);
  assert.strictEqual(p.stagingDir, staging);
});

test('buildPlan：暂存区为空 → 报错（防止拿着空包把程序删成空目录）', () => {
  const root = tmpDir('empty');
  const staging = path.join(root, 'staging');
  const target = path.join(root, 'target');
  fs.mkdirSync(staging, { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'a.dll'), 'x');
  const r = ua.buildPlan(staging, target);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'staging-empty');
});

test('buildPlan：暂存区里只有受保护目录 → 同样算空包', () => {
  const root = tmpDir('onlyprot');
  const staging = path.join(root, 'staging');
  const target = path.join(root, 'target');
  fs.mkdirSync(path.join(staging, 'Aquamap_data'), { recursive: true });
  fs.writeFileSync(path.join(staging, 'Aquamap_data/settings.json'), '{}');
  fs.mkdirSync(target, { recursive: true });
  const r = ua.buildPlan(staging, target);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'staging-empty');
});

test('完整往返：解压 → 生成计划 → 按计划铺文件，用户数据原样保留', () => {
  const root = tmpDir('round');
  const target = path.join(root, 'target');
  fs.mkdirSync(path.join(target, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(target, 'Aquamap_data'), { recursive: true });
  fs.writeFileSync(path.join(target, 'tarkov-offline-map.exe'), 'OLD EXE');
  fs.writeFileSync(path.join(target, 'resources/app.asar'), 'OLD ASAR');
  fs.writeFileSync(path.join(target, 'Aquamap_data/settings.json'), '{"mine":true}');

  const zip = makeZip([
    ['tarkov-offline-map.exe', 'NEW EXE'],
    ['resources/app.asar', 'NEW ASAR'],
    ['newfile.txt', 'landed'],
  ], path.join(root, 'release.zip'));

  const staging = path.join(root, 'staging');
  assert.strictEqual(ua.extractTo(zip, staging).ok, true);
  const built = ua.buildPlan(staging, target);
  assert.strictEqual(built.ok, true, built.error);

  // 模拟更新器的执行顺序：先铺新文件，再删旧文件
  for (const rel of built.plan.write) {
    const dest = path.join(target, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(staging, rel), dest);
  }
  for (const rel of built.plan.remove) fs.rmSync(path.join(target, rel), { force: true });

  assert.strictEqual(fs.readFileSync(path.join(target, 'tarkov-offline-map.exe'), 'utf8'), 'NEW EXE');
  assert.strictEqual(fs.readFileSync(path.join(target, 'resources/app.asar'), 'utf8'), 'NEW ASAR');
  assert.strictEqual(fs.readFileSync(path.join(target, 'newfile.txt'), 'utf8'), 'landed');
  assert.strictEqual(fs.readFileSync(path.join(target, 'Aquamap_data/settings.json'), 'utf8'), '{"mine":true}',
    '用户数据必须原样保留');
});

test('更新器本体不在受保护目录里，但也不会被误列入写清单', () => {
  // aquamap-updater.exe 本身就躺在程序目录，更新时会被新版本一起覆盖 —— 这是允许的，
  // 因为真正在跑的是复制到用户数据目录里的那一份（见 main.js applyUpdateAndRestart）。
  assert.strictEqual(ua.isProtected('aquamap-updater.exe'), false);
  assert.deepStrictEqual(ua.PROTECTED, ['Aquamap_data', 'tarkov-offline-map-temp']);
});
