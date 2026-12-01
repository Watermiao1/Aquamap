'use strict';

/**
 * 任务通知解析：type 10/12/11 + templateId 后缀才是状态；text 恒为 quest started。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  parseQuestEvents,
  mergeQuestProgress,
  questEventFromNotification,
  sessionModeTimeline,
  modeAt,
} = require('../src/quest-events');

const ID1 = '5979f9ba86f7740f6c3fe9f2';
const ID2 = '597a0b2986f77426d66c0633';
const ID3 = '597a0e5786f77426d66c0636';

function notification(type, id, suffix, eventId) {
  return {
    type: 'new_message',
    eventId,
    dialogId: '54cb50c76803fa8b248b4571',
    message: {
      type,
      dt: 1791973092,
      text: 'quest started',
      templateId: `${id} ${suffix}`,
      hasRewards: type === 12,
    },
  };
}

test('三种任务状态按 type + templateId 后缀识别', () => {
  assert.strictEqual(questEventFromNotification(notification(10, ID1, 'description', 'e1')).status, 'started');
  assert.strictEqual(questEventFromNotification(notification(12, ID1, 'successMessageText', 'e2')).status, 'completed');
  assert.strictEqual(questEventFromNotification(notification(11, ID1, 'failMessageText', 'e3')).status, 'failed');
  assert.strictEqual(questEventFromNotification(notification(10, ID1, 'successMessageText', 'e4')), null);
});

test('同一会话里按事件时间切模式，不拿最后一条 Session mode 代表整段', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-mode-'));
  try {
    fs.writeFileSync(path.join(dir, '2026.11.15_18-00-00_1.3.0.2.1 application_000.log'), [
      '2026-11-15 18:00:00.000|1.3.0.2.1|Info|application|Session mode: Regular',
      '2026-11-15 19:00:00.000|1.3.0.2.1|Info|application|Session mode: Pve',
    ].join('\n'));
    const timeline = sessionModeTimeline(dir);
    const regularAt = new Date('2026-11-15T18:30:00').getTime() / 1000;
    const pveAt = new Date('2026-11-15T19:30:00').getTime() / 1000;
    assert.strictEqual(modeAt(timeline, regularAt), 'regular');
    assert.strictEqual(modeAt(timeline, pveAt), 'pve');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('eventId 去重；合并后当前任务 = 接取 - 完成 - 失败', () => {
  const text = JSON.stringify(notification(10, ID1, 'description', 'e1'))
    + '\n' + JSON.stringify(notification(10, ID2, 'description', 'e2'))
    + '\n' + JSON.stringify(notification(12, ID1, 'successMessageText', 'e3'))
    + '\n' + JSON.stringify(notification(11, ID3, 'failMessageText', 'e4'))
    + '\n' + JSON.stringify(notification(10, ID1, 'description', 'e1'));
  const events = parseQuestEvents(text);
  assert.strictEqual(events.length, 4);
  const p = mergeQuestProgress(events);
  assert.deepStrictEqual([...p.checked], [ID2]);
  assert.deepStrictEqual([...p.done], [ID1]);
  assert.deepStrictEqual([...p.failed], [ID3]);
});
