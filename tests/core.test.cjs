'use strict';

const assert = require('node:assert/strict');
const core = require('../mtinbox/src/core.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ok  ' + name);
  } catch (err) {
    console.error('FAIL  ' + name);
    throw err;
  }
}

test('parse: name | url | note', () => {
  const c = core.parseCustomerLine('Nguyễn Văn A | https://business.facebook.com/latest/inbox/messenger/123 | khách quen');
  assert.equal(c.name, 'Nguyễn Văn A');
  assert.equal(c.url, 'https://business.facebook.com/latest/inbox/messenger/123');
  assert.equal(c.note, 'khách quen');
});

test('parse: name | note (no url)', () => {
  const c = core.parseCustomerLine('Trần Thị B | khách cũ');
  assert.deepEqual(c, { name: 'Trần Thị B', url: '', note: 'khách cũ' });
});

test('parse: url | name', () => {
  const c = core.parseCustomerLine('https://www.facebook.com/messages/t/456 | Lê Văn C');
  assert.equal(c.url, 'https://www.facebook.com/messages/t/456');
  assert.equal(c.name, 'Lê Văn C');
});

test('parse: name + embedded url', () => {
  const c = core.parseCustomerLine('Phạm D https://fb.com/x');
  assert.equal(c.name, 'Phạm D');
  assert.equal(c.url, 'https://fb.com/x');
});

test('parse: tab separated and bare name', () => {
  assert.deepEqual(core.parseCustomerLine('Hoàng E\thttps://www.facebook.com/messages/t/9'), {
    name: 'Hoàng E', url: 'https://www.facebook.com/messages/t/9', note: ''
  });
  assert.deepEqual(core.parseCustomerLine('Chỉ Có Tên'), { name: 'Chỉ Có Tên', url: '', note: '' });
  assert.deepEqual(core.parseCustomerLine('Tên | www.facebook.com/messages/t/7'), {
    name: 'Tên', url: 'https://www.facebook.com/messages/t/7', note: ''
  });
});

test('parse: blank and garbage lines skipped', () => {
  assert.equal(core.parseCustomerLine('   '), null);
  assert.equal(core.parseCustomerLine(''), null);
  assert.equal(core.parseCustomerLine(' | '), null);
  const list = core.parseCustomerList('A\n\nB | ghi chú\n  \nhttps://facebook.com/x | C\n');
  assert.equal(list.length, 3);
  assert.equal(list[0].name, 'A');
  assert.equal(list[2].name, 'C');
});

test('renderTemplate replaces {full_name} only, keeps unknown placeholders', () => {
  assert.equal(core.renderTemplate('Chào {full_name}, {khac} ơi', { fullName: 'Nguyễn A' }), 'Chào Nguyễn A, {khac} ơi');
  assert.equal(core.renderTemplate('Chào { full_name }!', { fullName: 'B' }), 'Chào B!');
  assert.equal(core.renderTemplate('Chào {FULL_NAME}', { fullName: 'C' }), 'Chào C');
  assert.equal(core.hasNameToken('xin chào {full_name}'), true);
  assert.equal(core.hasNameToken('xin chào'), false);
});

test('sameName ignores case and Vietnamese diacritics', () => {
  assert.equal(core.sameName('Nguyễn Văn A', 'nguyen   van a'), true);
  assert.equal(core.sameName('Đỗ Thị B', 'do thi b'), true);
  assert.equal(core.sameName('Nguyễn A', 'Nguyễn B'), false);
  assert.equal(core.sameName('', ''), false);
});

test('nextPending walks forward and wraps, skips non-pending', () => {
  const cs = [
    { id: 'a', status: 'sent' },
    { id: 'b', status: 'pending' },
    { id: 'c', status: 'skipped' },
    { id: 'd', status: 'pending' }
  ];
  assert.equal(core.nextPending(cs, 'a').id, 'b');
  assert.equal(core.nextPending(cs, 'b').id, 'd');
  assert.equal(core.nextPending(cs, 'd').id, 'b');
  assert.equal(core.nextPending(cs, null).id, 'b');
  assert.equal(core.nextPending([cs[0], cs[2]], 'a'), null);
  assert.equal(core.nextPending([], null), null);
});

test('nextStatus cycles pending -> sent -> error -> skipped -> pending', () => {
  assert.equal(core.nextStatus('pending'), 'sent');
  assert.equal(core.nextStatus('sent'), 'error');
  assert.equal(core.nextStatus('error'), 'skipped');
  assert.equal(core.nextStatus('skipped'), 'pending');
});

test('customerKey dedupes by url then locator then normalized name', () => {
  assert.equal(core.customerKey({ url: 'https://Facebook.com/x/', name: 'A' }), 'u:https://facebook.com/x');
  assert.equal(core.customerKey({ url: '', name: 'Nguyễn Văn A' }), 'n:nguyen van a');
  assert.equal(core.customerKey({ url: '', locator: { key: 'Nguyễn Văn A|9 Tháng 9', name: 'Nguyễn Văn A' } }), 'loc:nguyễn văn a|9 tháng 9');
  assert.equal(core.customerKey({ url: '', name: '' }), '');
});

test('formatDateTime uses Asia/Ho_Chi_Minh', () => {
  const ts = Date.UTC(2026, 0, 2, 3, 4, 5); // 10:04:05 +07
  const expected = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).format(new Date(ts));
  const expectedClock = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).format(new Date(ts));
  assert.equal(core.formatDateTime(ts), expected);
  assert.equal(core.formatClock(ts), expectedClock);
  assert.equal(core.formatDateTime(null), '');
  assert.equal(core.formatDateTime(''), '');
});

test('buildCsv escapes commas, quotes and newlines', () => {
  const sentAt = Date.UTC(2026, 0, 2, 3, 4, 5);
  const expectedTime = core.formatDateTime(sentAt);
  const csv = core.buildCsv([
    { name: 'Nguyễn "A", Jr', url: 'https://facebook.com/x', status: 'sent', sentAt, note: 'dòng 1\ndòng 2' },
    { name: 'B', url: '', status: 'pending', sentAt: null, note: '' }
  ]);
  const lines = csv.split('\r\n');
  assert.equal(lines[0], 'Tên,Link hội thoại,Trạng thái,Thời gian gửi,Ghi chú');
  assert.equal(lines[1], '"Nguyễn ""A"", Jr",https://facebook.com/x,Đã gửi,' + expectedTime + ',"dòng 1\ndòng 2"');
  assert.equal(lines[2], 'B,,Chờ gửi,,');
});

test('normalizeUrl only accepts http(s) web urls', () => {
  assert.equal(core.normalizeUrl('javascript:alert(1)'), '');
  assert.equal(core.normalizeUrl('facebook.com/messages/t/1'), 'https://facebook.com/messages/t/1');
  assert.equal(core.normalizeUrl('https://business.facebook.com/latest/inbox?x=1'), 'https://business.facebook.com/latest/inbox?x=1');
});

test('backup: build keeps locator, status, avatar and attachments; parse round-trips', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const built = core.buildBackup({
    template: 'Chào {full_name}',
    autoNext: false,
    attachments: [{ id: 'a1', name: 'uu-dai.png', type: 'image/png', size: 68, dataUrl: png }, { dataUrl: 'javascript:alert(1)' }],
    customers: [
      {
        id: 'c1', name: 'Nguyễn Văn A', url: '', note: 'khách quét', avatar: 'https://scontent.example/a.jpg',
        locator: { key: 'Nguyễn Văn A|09:15', name: 'Nguyễn Văn A', date: '09:15', occurrence: 1, y: 1234, contactId: '100066914059571', junk: 'x' },
        status: 'sent', sentAt: Date.UTC(2026, 0, 2, 3, 4, 5), updatedAt: Date.UTC(2026, 0, 2, 3, 4, 5)
      },
      { id: 'c2', name: 'Trần B', url: 'https://facebook.com/messages/t/2', status: 'bogus', avatar: 'javascript:alert(1)' },
      { id: '', name: 'no id' },
      { id: 'c3', name: 'Link xấu', url: 'javascript:alert(1)' },
      null
    ]
  }, Date.UTC(2026, 5, 9, 1, 2, 3));
  assert.equal(built.app, 'mtinbox');
  assert.equal(built.format, 'mtinbox-backup');
  assert.equal(built.version, 1);
  assert.equal(built.customers.length, 3);
  assert.deepEqual(built.customers[0].locator, { key: 'Nguyễn Văn A|09:15', name: 'Nguyễn Văn A', date: '09:15', occurrence: 1, y: 1234, contactId: '100066914059571' });
  assert.equal(built.customers[0].status, 'sent');
  assert.equal(built.customers[1].status, 'pending');
  assert.equal(built.customers[1].sentAt, null);
  assert.equal(built.customers[2].url, '', 'non-http(s) urls are dropped');
  assert.equal(built.attachments.length, 1);
  assert.equal(built.attachments[0].dataUrl, png);
  const text = JSON.stringify(built);
  const parsed = core.parseBackup(text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.customers.length, 3);
  assert.equal(parsed.data.customers[0].locator.contactId, '100066914059571');
  assert.equal(parsed.data.customers[0].locator.y, 1234);
  assert.equal(parsed.data.customers[1].url, 'https://facebook.com/messages/t/2');
  assert.equal(parsed.data.template, 'Chào {full_name}');
  assert.equal(parsed.data.autoNext, false);
  assert.equal(parsed.data.attachments.length, 1);
  assert.equal(parsed.data.attachments[0].name, 'uu-dai.png');
  assert.equal(core.backupFilename(Date.UTC(2026, 5, 9, 1, 2, 3)), 'mtinbox-du-lieu-2026-06-09.json');
});

test('backup: parse rejects empty, non-JSON and foreign files; accepts bare arrays and strips BOM', () => {
  assert.equal(core.parseBackup('').ok, false);
  assert.equal(core.parseBackup('not json').ok, false);
  assert.equal(core.parseBackup('{"app":"other","customers":[]}').ok, false);
  assert.equal(core.parseBackup('{"foo":1}').ok, false);
  assert.equal(core.parseBackup('{"customers":[{"name":"no id"}]}').ok, false);
  const bare = core.parseBackup('\uFEFF[{"id":"x1","name":"Khách lẻ","status":"skipped"}]');
  assert.equal(bare.ok, true);
  assert.equal(bare.data.customers.length, 1);
  assert.equal(bare.data.customers[0].status, 'skipped');
  assert.equal(bare.data.template, null);
  assert.equal(bare.data.autoNext, null);
  const partial = core.parseBackup('{"app":"mtinbox","customers":[{"id":"ok1","name":"A"},{"name":"bad"}]}');
  assert.equal(partial.ok, true);
  assert.equal(partial.data.skipped, 1);
});

test('cleanPsid: keeps 5-20 digit psids, trims, rejects others', () => {
  assert.equal(core.cleanPsid('100001'), '100001');
  assert.equal(core.cleanPsid(' 123456789 '), '123456789');
  assert.equal(core.cleanPsid('abc'), '');
  assert.equal(core.cleanPsid(''), '');
  assert.equal(core.cleanPsid('12'), '');
  assert.equal(core.cleanPsid('123456789012345678901'), '');
});

test('tokenMask: masks middle of token', () => {
  assert.equal(core.tokenMask('EAAB1234567890XYZ'), 'EAAB••••0XYZ');
  assert.equal(core.tokenMask('abc'), '••••');
  assert.equal(core.tokenMask(''), '');
});

test('buildTokenMessagePayload: text only, attachment only, both, invalid', () => {
  const p1 = core.buildTokenMessagePayload({ psid: '100001', text: 'A\nB\nC', attachmentId: '' });
  assert.equal(p1.recipient, '{"id":"100001"}');
  assert.equal(p1.messaging_type, 'UPDATE');
  assert.equal(JSON.parse(p1.message).text, 'A\nB\nC');
  assert.equal('attachment' in JSON.parse(p1.message), false);

  const p2 = core.buildTokenMessagePayload({ psid: '100001', text: '', attachmentId: 'att_1' });
  const m2 = JSON.parse(p2.message);
  assert.equal(m2.attachment.payload.attachment_id, 'att_1');
  assert.equal('text' in m2, false);

  const p3 = core.buildTokenMessagePayload({ psid: '100001', text: 'Xin chào', attachmentId: 'att_1' });
  const m3 = JSON.parse(p3.message);
  assert.equal(m3.text, 'Xin chào');
  assert.equal(m3.attachment.payload.attachment_id, 'att_1');

  assert.equal(core.buildTokenMessagePayload({ psid: 'bad', text: 'x' }), null);
  assert.equal(core.buildTokenMessagePayload({ psid: '100001', text: '' }), null);
});

test('tokenErrorInfo: stop for 190/102/613/0, continue for 551', () => {
  assert.equal(core.tokenErrorInfo({ code: 190 }).stop, true);
  assert.equal(core.tokenErrorInfo({ code: 102 }).stop, true);
  assert.equal(core.tokenErrorInfo({ code: 613 }).stop, true);
  assert.equal(core.tokenErrorInfo({ code: 0 }).stop, true);
  const e = core.tokenErrorInfo({ code: 551, message: 'edge case' });
  assert.equal(e.stop, false);
  assert.ok(e.text.indexOf('551') !== -1);
  assert.ok(e.text.indexOf('edge case') !== -1);
});

test('cleanCustomer: keeps valid psid, drops invalid', () => {
  const c1 = core.cleanCustomer({ id: 'c1', name: 'A', psid: '100001' });
  assert.equal(c1.psid, '100001');
  const c2 = core.cleanCustomer({ id: 'c2', name: 'A', psid: 'bad' });
  assert.equal(c2.psid, '');
});

test('buildBackup: keeps psid, does not leak token', () => {
  const backup = core.buildBackup({
    template: 'x',
    attachments: [],
    customers: [{ id: 'c1', name: 'A', psid: '100001', token: 'EAABSECRET' }]
  });
  assert.equal(backup.customers[0].psid, '100001');
  assert.ok(JSON.stringify(backup).indexOf('EAABSECRET') === -1);
});

console.log('\n' + passed + ' tests passed');
