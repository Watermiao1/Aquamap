'use strict';

/**
 * 打包路径换算（纯函数，便于单测）。
 *
 * 为什么要它：`npm run dist` 打出来的包里源码都在 app.asar 这个归档文件里。
 * 主进程有 Electron 的 fs 补丁，读写 app.asar 里的文件感觉跟普通目录一样；
 * 但**子进程**是纯 node，读不到 asar —— `node app.asar/tools/fetch-economy.js`
 * 直接报找不到文件，跳蚤价格就永远刷不成。
 *
 * 所以 build.files 里的 tools/** 要同时进 asarUnpack（解到 app.asar.unpacked/），
 * 派发子进程前把路径换过去。开发态（未打包）原样返回。
 */

/**
 * @param {string} filePath app.asar 内的绝对路径
 * @param {boolean} packaged 是否运行在打包后的应用里
 * @returns {string}
 */
function unpackedPath(filePath, packaged) {
  const p = String(filePath == null ? '' : filePath);
  if (!packaged) return p;
  // 只替换第一处 app.asar 段：目标路径里不会再有第二处，
  // 而已经带 .unpacked 的路径不应该被二次替换。
  return p.replace(/([\\/])app\.asar([\\/]|$)/, '$1app.asar.unpacked$2');
}

module.exports = { unpackedPath };
