// Only use an isolated replica set. All third-party calls are intercepted.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const QRCode = require('qrcode');
const jsQR = require('jsqr');
const { PNG } = require('pngjs');

test('LINE slip pilot with simulated LINE and EasySlip v2', {
  skip: !process.env.TEST_MONGODB_URI
}, async t => {
  assert.match(process.env.TEST_MONGODB_URI, /^mongodb:\/\/(127\.0\.0\.1|localhost):/);
  const student = new mongoose.Types.ObjectId();
  const recipient = 'U' + 'c'.repeat(32);
  Object.assign(process.env, {
    NODE_ENV: 'test', LINE_LIFF_ID: 'demo', JWT_SECRET: randomUUID(), LINE_REMINDERS_ENABLED: 'true',
    LINE_SLIP_TEST_ENABLED: 'true', LINE_SLIP_TEST_STUDENT_ID: student.toString(),
    LINE_SLIP_PUBLIC_ORIGIN: 'https://kms.example.test', LINE_TUITION_URL: 'https://miniapp.line.me/test',
    LINE_MESSAGING_CHANNEL_SECRET: 'webhook-test', LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: 'line-test',
    EASYSLIP_API_KEY: 'test-only', EASYSLIP_BANK_CODE: '004', BANK_ACCOUNT_NUMBER: '000-0-00000-0',
    PROMPTPAY_ID: '0800000000', BANK_ACCOUNT_NAME: 'บัญชีทดสอบ KMS'
  });
  const line = require('../routes/line');
  const User = require('../models/User');
  const Course = require('../models/Course');
  const Schedule = require('../models/Schedule');
  const Attendance = require('../models/Attendance');
  const Payment = require('../models/Payment');
  const Notification = require('../models/Notification');
  const LineConnection = require('../models/LineConnection');
  const Check = require('../models/LineSlipCheck');
  const { Family, Notice, Order } = require('../models/LineFamily');
  const { checkout, displayOrder } = require('../services/lineBillService');
  const { LineReminderDelivery } = require('../models/LineReminder');
  const { runLineReminders } = require('../services/lineReminderService');
  const { runSlipChecks } = require('../services/lineSlipService');
  const { pilotStudent } = require('../services/lineBillService');
  const { getTuition } = require('../services/tuitionService');
  const dbName = 'kms_line_test_' + randomUUID().replaceAll('-', '');
  await mongoose.connect(process.env.TEST_MONGODB_URI, { dbName });
  t.after(async () => {
    try {
      assert.equal(mongoose.connection.name, dbName);
      await mongoose.connection.dropDatabase();
    } finally { await mongoose.disconnect(); }
  });
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  const app = express();
  app.post('/api/line/webhook', line.rawWebhook, line.webhook);
  app.use(express.json());
  app.use('/api/line', line.router);
  app.use('/payments', require('../routes/payments'));
  if (process.env.LINE_TEST_CHROME) {
    const assets = require('path').resolve(__dirname, '../../frontend/dist/kms-webapp-frontend');
    app.use(express.static(assets));
    app.get('/line/tuition', (req, res) => res.sendFile(assets + '/index.html'));
  }
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const token = jwt.sign({ id: String(student), role: 'student' }, process.env.JWT_SECRET);
  const get = async path => (await (await fetch(base + path, {
    headers: { authorization: 'Bearer ' + token }
  })).json()).data;
  const teacher = new mongoose.Types.ObjectId();
  await User.create({ _id: student, firstName: 'Test', lastName: 'Line', email: 'slip@example.test',
    password: randomUUID(), role: 'student', isActive: true });
  await LineConnection.create({ _id: recipient, student, friend: true, optedIn: true });
  const course = await Course.create({ teacher, createdBy: teacher, name: 'Pilot', subject: 'Test' });
  const lesson = async (date, price) => {
    const row = await Schedule.create({ teacher, students: [student], course: course._id, date,
      startTime: '10:00', endTime: '11:00', status: 'completed', coursePrice: price });
    await Attendance.create({ student, schedule: row._id });
    return row;
  };
  const schedule = await lesson('2026-12-15', 1);
  const payload = '0041000600000101030040220TESTBANK01TESTBANK025102TH9104ABCD';
  const image = await sharp(await QRCode.toBuffer(payload, { width: 360 })).jpeg().toBuffer();
  let input = image;
  const messages = [], calls = [];
  let verify = () => ({}), failPush = false, paidAt;
  const bank = () => ({
    success: true, data: { isDuplicate: false, matchedAccount: { bank: { code: '004' }, bankNumber: '0000000000' },
      isAmountMatched: true, amountInSlip: 1, rawSlip: { amount: { amount: 1 }, countryCode: 'TH',
        sender: { bank: { id: '004' }, account: { bank: { account: 'xxx-x-x1234-x' }, name: { th: 'ทดสอบ' } } },
        transRef: 'TESTBANK01TESTBANK02', payload, date: paidAt, receiver: { bank: { id: '004' } } } }
  });
  const original = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = original; });
  axios.defaults.adapter = async config => {
    if (config.url.startsWith('https://api-data.line.me/v2/bot/message/')) {
      assert.equal(config.headers.Authorization, 'Bearer line-test');
      return { status: 200, data: input };
    }
    if (config.url.endsWith('/verify') && config.method === 'post') {
      const sub = new URLSearchParams(config.data).get('id_token');
      return { status: 200, data: { sub, aud: 'test', iss: 'https://access.line.me', exp: Date.now() / 1000 + 3600 } };
    }
    if (config.url.endsWith('/verify')) return { status: 200, data: { client_id: 'test', expires_in: 100 } };
    if (config.url.endsWith('/profile')) return { status: 200, data: { userId: config.headers.Authorization.slice(7) } };
    if (config.url.endsWith('/status')) return { status: 200, data: { friendFlag: true } };
    const data = JSON.parse(config.data);
    if (config.url === 'https://api.easyslip.com/v2/verify/bank') {
      assert.equal(config.headers.Authorization, 'Bearer test-only');
      calls.push(data);
      return { status: 200, data: await verify() };
    }
    assert.equal(config.url, 'https://api.line.me/v2/bot/message/push');
    assert.match(data.to, /^U[a-f0-9]{32}$/);
    messages.push({ ...data, key: config.headers['X-Line-Retry-Key'] });
    return { status: failPush ? 503 : 200 };
  };
  let sequence = 1000;
  const times = new Map();
  const send = async (extra = {}, badSignature = false, id = String(++sequence)) => {
    if (!times.has(id)) {
      const now = Date.now();
      // Normal fixtures carry millisecond precision. Test second-only bank slips separately.
      times.set(id, now % 1000 ? now : now + 1);
    }
    paidAt = new Date(times.get(id)).toISOString();
    const body = JSON.stringify({ events: [{ type: 'message', source: { type: 'user', userId: recipient },
      timestamp: times.get(id), message: { type: 'image', id, contentProvider: { type: 'line' } }, ...extra }] });
    const signature = createHmac('sha256', 'webhook-test').update(body).digest('base64');
    const response = await fetch(base + '/api/line/webhook', { method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-line-signature': badSignature ? 'bad' : signature } });
    assert.equal(response.status, badSignature ? 401 : 200);
    return id;
  };
  await t.test('disabled, production, unsigned, group, unrelated user and external image are ignored', async () => {
    process.env.NODE_ENV = 'production';
    assert.equal(pilotStudent(), null);
    await send();
    process.env.NODE_ENV = 'test';
    process.env.LINE_SLIP_TEST_ENABLED = 'false';
    await send();
    process.env.LINE_SLIP_TEST_ENABLED = 'true';
    await send({}, true);
    await send({ source: { type: 'group', userId: recipient } });
    await send({ source: { type: 'user', userId: 'U' + 'a'.repeat(32) } });
    await send({ message: { type: 'image', id: '10', contentProvider: { type: 'external' } } });
    assert.equal(await Check.countDocuments(), 0);
  });
  let firstOrder;
  const openBill = (month, amount) => checkout(recipient, month, [String(student)], amount);
  const resetRate = () => Check.updateMany({}, { $set: { receivedAt: new Date(0) } });
  await t.test('reminder opens a live 1.00 THB QR after explicit checkout', async () => {
    await runLineReminders(new Date('2027-01-04T02:00:00Z'));
    assert.equal(messages.length, 1);
    const [bill] = messages[0].messages;
    assert.equal(messages[0].messages.length, 1);
    assert.equal(bill.type, 'flex');
    assert.match(JSON.stringify(bill.contents.body), /฿1\.00/);
    assert.match(JSON.stringify(bill.contents.body), /ส่งรูปสลิป/);
    assert.doesNotMatch(bill.altText, /฿|0800000000/);
    const button = bill.contents.footer.contents[0].action;
    assert.equal(button.label, 'ชำระเงิน');
    assert.equal(button.type, 'uri');
    assert.equal(new URL(button.uri).searchParams.get('tuitionMonth'), '2026-12');
    firstOrder = await openBill('2026-12', 1);
    const png = PNG.sync.read(Buffer.from(firstOrder.image.split(',')[1], 'base64'));
    const qr = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
    assert.ok(qr.data.includes('54041.00'));
    assert.equal((await fetch(base + '/api/line/bill/no.png')).status, 404);
    input = PNG.sync.write(png);
    const id = await send();
    await runSlipChecks();
    assert.equal((await Check.findById(id)).result, 'unreadable');
    assert.equal(calls.length, 0);
    input = image;
  });
  await t.test('malformed images and a missing bank record leave the balance unchanged', async () => {
    input = Buffer.from('not an image');
    const invalid = await send();
    await runSlipChecks();
    assert.equal((await Check.findById(invalid)).result, 'unreadable');
    assert.equal(calls.length, 0);
    input = image;
    verify = () => ({ success: false, error: { code: 'SLIP_NOT_FOUND' } });
    const unknown = await send();
    await runSlipChecks();
    assert.equal((await Check.findById(unknown)).result, 'unverified');
    assert.equal(await Payment.countDocuments(), 0);
    assert.equal((await get('/payments/unpaid')).totalAmount, 0);
  });
  await t.test('PromptPay mobile requires provider match, registered number and consistent masked proxy', async () => {
    const { verifySlip } = require('../services/easySlipService');
    const fixture = bank();
    const d = fixture.data;
    d.rawSlip.receiver = { account: { proxy: { type: 'MSISDN', account: 'xxx-xxx-0000' } } };
    d.matchedAccount = null;
    verify = () => fixture;
    const run = () => verifySlip(payload, 1, Date.now());
    assert.equal((await run()).result, 'receiver');
    d.matchedAccount = { bankNumber: '0891110000', nameTh: 'ทดสอบ' };
    assert.equal((await run()).result, 'receiver');
    d.matchedAccount.bankNumber = '080-000-0000';
    const result = await run();
    assert.equal(result.result, 'verified');
    assert.ok(result.payer);
    d.rawSlip.receiver.account.proxy.account = 'xxx-xxx-9999';
    assert.equal((await run()).result, 'receiver');
    d.rawSlip.receiver.account.proxy.type = 'NATID';
    assert.equal((await run()).result, 'receiver');
    assert.equal(await Payment.countDocuments(), 0);
  });
  await t.test('four visible digits require sender name and bank, and do not identify a payer alone', async () => {
    const { verifySlip } = require('../services/easySlipService');
    const fixture = bank();
    const sender = fixture.data.rawSlip.sender;
    verify = () => fixture;
    const payer = async () => (await verifySlip(payload, 1, Date.now())).payer;
    const first = await payer();
    assert.ok(first);
    sender.account.bank.account = 'XXXXX1234X';
    assert.equal(await payer(), first);
    sender.account.name.th = '';
    assert.equal(await payer(), undefined);
    sender.account.name.th = 'ผู้โอนอีกคน';
    assert.notEqual(await payer(), first);
    sender.account.name.th = 'ทดสอบ';
    sender.bank.id = '';
    assert.equal(await payer(), undefined);
    sender.bank.id = '014';
    assert.notEqual(await payer(), first);
  });
  const reject = async (reason, change) => {
    verify = async () => { const response = bank(); await change(response.data); return response; };
    const id = await send();
    await runSlipChecks();
    assert.equal((await Check.findById(id)).result, reason);
    assert.equal(await Payment.countDocuments(), 0);
    assert.equal((await get('/payments/unpaid')).totalAmount, 0);
    assert.doesNotMatch(messages.at(-1).messages[0].text, /ชำระเงินสำเร็จ/);
  };
  for (const [title, reason, change] of [
    ['wrong bank', 'receiver', d => { d.rawSlip.receiver.bank.id = '014'; }],
    ['wrong account', 'receiver', d => { d.matchedAccount.bankNumber = '9999999999'; }],
    ['wrong amount', 'amount', d => { d.amountInSlip = 2; }],
    ['duplicate slip', 'duplicate', d => { d.isDuplicate = true; }],
    ['future slip', 'time', d => { d.rawSlip.date = '2099-01-01T00:00:00Z'; }],
    ['wrong payload', 'unverified', d => { d.rawSlip.payload = 'another'; }],
    ['provider unavailable', 'unavailable', () => { throw new Error('timeout'); }],
    ['class changed during verification', 'review', async () => {
      await Schedule.updateOne({ _id: schedule._id }, { $set: { coursePrice: 2 } });
    }]
  ]) {
    await t.test(title + ' cannot mark the bill paid', async () => {
      await resetRate();
      if (reason !== 'review') return reject(reason, change);
      verify = async () => { const response = bank(); response.data.rawSlip.transRef = 'CHANGED'; await change(); return response; };
      const id = await send();
      await runSlipChecks();
      assert.equal((await Check.findById(id)).result, 'pending');
      await require('../services/lineSettlement').decide(id, teacher, 'reject', 'ทดสอบ');
      await runSlipChecks();
      assert.equal(await Payment.countDocuments(), 0);
      await Schedule.updateOne({ _id: schedule._id }, { $set: { coursePrice: 1 } });
    });
  }
  await t.test('stale pricing fails safely before checkout', async () => {
    await assert.rejects(openBill('2026-12', 2), /ยอดค่าเรียนเปลี่ยน/);
    await openBill('2026-12', 1);
    await resetRate();
  });
  await t.test('unlink during verification prevents settlement and reply', async () => {
    const before = messages.length;
    verify = async () => {
      await LineConnection.updateOne({ _id: recipient }, { $unset: { student: 1 } });
      return bank();
    };
    const id = await send();
    await runSlipChecks();
    assert.equal((await Check.findById(id)).state, 'stopped');
    assert.equal(await Payment.countDocuments(), 0);
    assert.equal(messages.length, before);
    await LineConnection.updateOne({ _id: recipient }, { $set: { student } });
  });
  await t.test('four-digit sender pays 1 THB by mobile PromptPay once, even on LINE redelivery and push failure', async () => {
    verify = () => {
      const fixture = bank();
      fixture.data.matchedAccount = { bank: { code: 'PROMPTPAY' }, bankNumber: '0800000000' };
      fixture.data.rawSlip.receiver = { account: { proxy: { type: 'MSISDN', account: 'xxx-xxx-0000' } } };
      return fixture;
    };
    failPush = true;
    const id = await send();
    await send({}, false, id);
    await runSlipChecks();
    assert.deepEqual(calls.at(-1), { payload, matchAmount: 1, matchAccount: true, checkDuplicate: true });
    const check = await Check.findById(id);
    assert.equal(check.result, 'paid');
    assert.equal((await Family.findById(student)).payers.length, 1);
    assert.equal(await Notice.countDocuments({ sent: { $ne: true } }), 1);
    assert.equal(await Notification.countDocuments({ recipient: student }), 1);
    const payments = await get('/payments/my-status');
    assert.equal(payments.length, 1);
    assert.equal(payments[0].status, 'confirmed');
    assert.equal(payments[0].amount, 1);
    assert.equal((await get('/payments/unpaid')).totalAmount, 0);
    assert.equal(await displayOrder(await Order.findById(firstOrder.id)), null);
    const key = messages.at(-1).key;
    const before = calls.length;
    failPush = false;
    await Notice.updateMany({}, { $set: { due: new Date() } });
    await runSlipChecks();
    assert.equal(messages.at(-1).key, key);
    assert.match(messages.at(-1).messages[0].text, /ชำระเงินสำเร็จ.*1\.00/);
    assert.equal((await Check.findById(id)).state, 'sent');
    await send({}, false, id);
    await runSlipChecks();
    assert.equal(calls.length, before);
    assert.equal(await Payment.countDocuments(), 1);
  });
  await t.test('same bank reference cannot pay another month even if provider reports a new slip', async () => {
    await lesson('2027-01-03', 1);
    await LineReminderDelivery.updateMany({}, { $set: { firstAttemptAt: new Date(0) } });
    await runLineReminders(new Date('2027-02-05T02:00:00Z'));
    await resetRate();
    await openBill('2027-01', 1);
    const id = await send();
    await runSlipChecks();
    assert.equal((await Check.findById(id)).result, 'duplicate');
    assert.equal(await Payment.countDocuments(), 1);
    assert.equal((await getTuition(student, { ignoreLine: true })).length, 1);
  });
  await t.test('two images processed at the same time settle a new bill once', async () => {
    verify = () => {
      const response = bank();
      response.data.rawSlip.transRef = 'SECONDMONTH';
      return response;
    };
    const ids = [await send(), await send()];
    await Promise.all([runSlipChecks(), runSlipChecks()]);
    const jobs = await Check.find({ _id: { $in: ids } }).lean();
    assert.equal(jobs.filter(job => job.result === 'paid').length, 1);
    assert.equal(await Payment.countDocuments({ transactionRef: 'SECONDMONTH' }), 1);
    assert.equal(await Notification.countDocuments({ recipient: student }), 2);
    assert.equal((await getTuition(student)).length, 0);
  });
  await t.test('one slip covers two classes without duplicating the total', async () => {
    await lesson('2027-02-01', 300);
    await lesson('2027-02-02', 300);
    await LineReminderDelivery.updateMany({}, { $set: { firstAttemptAt: new Date(0) } });
    await runLineReminders(new Date('2027-03-05T02:00:00Z'));
    await resetRate();
    await openBill('2027-02', 600);
    verify = () => {
      const response = bank();
      response.data.amountInSlip = response.data.rawSlip.amount.amount = 600;
      response.data.rawSlip.transRef = 'TWOCLASSES';
      return response;
    };
    const id = await send();
    await runSlipChecks();
    const check = await Check.findById(id);
    assert.equal(check.result, 'paid');
    const paid = await Payment.find({ tuitionQuote: check.quote, status: 'confirmed' });
    assert.equal(paid.length, 2);
    assert.equal(paid.reduce((sum, row) => sum + row.amount, 0), 600);
    assert.equal((await get('/payments/unpaid')).totalAmount, 0);
    assert.match(messages.at(-1).messages[0].text, /ชำระเงินสำเร็จ.*600\.00/);
  });

  const guardian = 'U' + 'b'.repeat(32), staffLine = 'U' + 'd'.repeat(32);
  const sibling = new mongoose.Types.ObjectId();
  process.env.LINE_LOGIN_CHANNEL_ID = 'test';
  process.env.LINE_SLIP_TEST_STUDENT_ID += ',' + sibling;
  await User.create({ _id: sibling, firstName: 'Sibling', lastName: 'Line', email: 'sibling@example.test',
    password: randomUUID(), role: 'student', isActive: true });
  await User.create({ _id: teacher, firstName: 'Manager', lastName: 'Line', email: 'staff@example.test',
    password: randomUUID(), role: 'manager', isActive: true });
  const staffJwt = jwt.sign({ id: String(teacher), role: 'manager' }, process.env.JWT_SECRET);
  async function api(path, data, auth = staffJwt, status = 200) {
    const r = await fetch(base + '/api/line/family' + path, { method: data ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth },
      body: JSON.stringify(data) });
    const result = await r.json();
    assert.equal(r.status, status, path + ' ' + JSON.stringify(result).slice(0, 160));
    return result.data;
  }
  async function issue(student) {
    const { image } = await api('/invite', { student, issue: true });
    const png = PNG.sync.read(Buffer.from(image.split(',')[1], 'base64'));
    const url = new URL(jsQR(new Uint8ClampedArray(png.data), png.width, png.height).data);
    return url.searchParams.get('guardianInvite');
  }
  const accept = (invite, idToken = guardian, status) => api('', { invite, action: 'accept', idToken, accessToken: idToken }, token, status);
  const ids = [String(student), String(sibling)];
  await t.test('production guardian QR works without the slip pilot or EasySlip credentials', async () => {
    const saved = { ...process.env };
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.LINE_SLIP_TEST_ENABLED;
      delete process.env.LINE_SLIP_TEST_STUDENT_ID;
      delete process.env.EASYSLIP_API_KEY;
      delete process.env.LINE_TUITION_URL;
      const config = await get('/api/line/config');
      assert.equal(config.family, true);
      assert.equal(config.slips, false);
      await api('/invite', { student, issue: true }, token, 403);
      await api('/invite', { student: new mongoose.Types.ObjectId(), issue: true }, staffJwt, 403);
      const key = await issue(student);
      assert.equal((await api('', { invite: key, idToken: guardian })).name, 'Test');
      await accept(key);
      await accept(key, guardian, 409);
      const view = await api('', { idToken: guardian });
      assert.equal(view.guardian, true);
      assert.deepEqual(view.children.map(c => String(c.id)), [String(student)]);
      assert.equal(view.order, null);
      await api('', { action: 'pay', students: [String(student)], idToken: guardian,
        month: '2027-03', amount: 100 }, token, 403);
      const before = calls.length;
      await send({ source: { type: 'user', userId: guardian } });
      await runSlipChecks();
      assert.equal(calls.length, before);
      await api('/invite', { student, revoke: true });
      assert.deepEqual((await api('', { idToken: guardian })).children, []);
      process.env.LINE_FAMILY_ENABLED = 'false';
      assert.equal((await get('/api/line/config')).family, false);
      await api('/invite', { student, issue: true }, staffJwt, 403);
    } finally {
      delete process.env.LINE_FAMILY_ENABLED;
      Object.assign(process.env, saved);
    }
  });
  await t.test('staff-only invites, expired and rotated URLs, student cannot act as guardian, one use only', async () => {
    await api('/invite', { student }, token, 403);
    const expired = await issue(student);
    await Family.updateOne({ _id: student }, { $set: { expires: new Date(0) } });
    await accept(expired, guardian, 409);
    const old = await issue(student);
    const fresh = await issue(student);
    await accept(old, guardian, 409);
    await accept(fresh, recipient, 409);
    assert.equal((await api('', { invite: fresh, idToken: guardian })).name, 'Test');
    await accept(fresh);
    await accept(fresh, guardian, 409);
    assert.equal((await api('/invite', { student, issue: true })).linked, true);
    await accept(await issue(sibling));
    await accept(await issue(), staffLine);
    assert.equal((await api('', { idToken: guardian })).children.length, 2);
    assert.equal((await api('', { idToken: recipient })).children.length, 1);
    await api('', { action: 'pay', students: ids, idToken: recipient, month: '2027-03', amount: 600 }, token, 403);
  });
  const another = async (date, price) => {
    const row = await Schedule.create({ teacher, students: [sibling], course: course._id, date,
      startTime: '10:00', endTime: '11:00', status: 'completed', coursePrice: price });
    await Attendance.create({ student: sibling, schedule: row._id });
  };
  const pay = (month, amount, students = ids, idToken = guardian, status = 200) =>
    api('', { idToken, month, action: 'pay', students, amount }, token, status);
  async function submit(ref, amount, account, userId = guardian, age = 0) {
    verify = () => {
      const r = bank();
      r.data.amountInSlip = r.data.rawSlip.amount.amount = amount;
      r.data.rawSlip.transRef = ref;
      r.data.rawSlip.sender.account.bank.account = account;
      r.data.rawSlip.date = new Date(Date.parse(paidAt) - age).toISOString();
      return r;
    };
    const id = await send({ source: { type: 'user', userId } });
    await runSlipChecks();
    return Check.findById(id);
  }
  await t.test('two children, one guardian reminder, 390px bill selector and one atomic family lock', async () => {
    await lesson('2027-03-02', 300);
    await another('2027-03-03', 300);
    await runLineReminders(new Date('2027-04-05T02:00:00Z'));
    await runSlipChecks();
    const familyBills = messages.filter(m => m.to === guardian && m.messages[0].type === 'flex');
    assert.equal(familyBills.length, 1);
    const bill = familyBills[0].messages[0];
    assert.match(JSON.stringify(bill.contents.body), /฿600\.00/);
    assert.match(JSON.stringify(bill.contents.body), /Sibling/);
    assert.doesNotMatch(bill.altText, /Sibling|฿/);
    assert.equal(new URL(bill.contents.footer.contents[0].action.uri).searchParams.get('tuitionMonth'), '2027-03');
    if (process.env.LINE_TEST_CHROME) {
      const { chromium } = require(process.env.LINE_TEST_PLAYWRIGHT);
      const browser = await chromium.launch({ executablePath: process.env.LINE_TEST_CHROME, headless: true });
      try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        page.setDefaultTimeout(8000);
        await page.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.origin === base) return route.continue();
          if (url.hostname === 'static.line-scdn.net') return route.fulfill({ contentType: 'application/javascript',
            body: `window.liff={init:async()=>{},isLoggedIn:()=>true,getIDToken:()=>"${guardian}",
              getAccessToken:()=>"${guardian}",isInClient:()=>true,closeWindow:()=>{window.lineClosed=true}}` });
          if (!url.pathname.startsWith('/api/')) return route.abort();
          if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: {
            'access-control-allow-origin': base, 'access-control-allow-headers': 'content-type, authorization',
            'access-control-allow-methods': 'GET, POST, OPTIONS'
          } });
          const r = await page.request.fetch(base + url.pathname, { method: route.request().method(), data: route.request().postData() || undefined,
            headers: { 'content-type': 'application/json' } });
          return route.fulfill({ response: r, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' } });
        });
        await api('/invite', { student: sibling, revoke: true });
        const inviteUrl = base + '/line/tuition?guardianInvite=' + await issue(sibling);
        await page.goto(inviteUrl);
        await page.getByRole('heading', { name: 'เชื่อม LINE ผู้ปกครอง' }).waitFor();
        await page.getByText('Sibling', { exact: true }).waitFor();
        assert.equal(await page.locator('#password, app-family-bill').count(), 0);
        await page.getByRole('button', { name: 'ยกเลิกและกลับไปที่ LINE' }).click();
        assert.equal(await page.evaluate(() => window.lineClosed), true);
        assert.equal((await Family.findById(sibling)).guardian, undefined);
        await page.reload();
        await page.setViewportSize({ width: 320, height: 640 });
        await page.getByRole('button', { name: 'ยืนยันการเป็นผู้ปกครอง' }).click();
        await page.getByRole('heading', { name: 'เชื่อมต่อบัญชีสำเร็จแล้ว' }).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.equal(new URL(page.url()).search, '');
        assert.equal(await page.locator('#password, app-family-bill').count(), 0);
        assert.equal((await Family.findById(sibling)).guardian, guardian);
        await page.getByRole('button', { name: 'ปิดและกลับไปที่ LINE' }).click();
        assert.equal(await page.evaluate(() => window.lineClosed), true);
        await page.goto(inviteUrl);
        await page.getByText(/QR หมดอายุหรือถูกใช้แล้ว/).waitFor();
        assert.equal(await page.locator('#password, app-family-bill').count(), 0);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(base + '/line/tuition');
        await page.getByText(/ชำระรวม 2 คน/).click().catch(async e => { throw new Error(await page.locator('body').innerText() + e.message); });
        const image = page.locator('app-family-bill img');
        await image.waitFor();
        await page.getByText('บัญชีทดสอบ KMS').waitFor();
        assert.equal(await page.locator('.kms-total').innerText(), '฿600.00');
        assert.match(await page.getByRole('timer').innerText(), /\d+:\d\d/);
        const save = page.getByRole('link', { name: 'บันทึก QR' });
        assert.equal(await save.getAttribute('href'), await image.getAttribute('src'));
        for (const width of [320, 360, 390, 768]) {
          await page.setViewportSize({ width, height: 780 });
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          assert.ok((await image.boundingBox()).width >= 200);
          assert.ok((await save.boundingBox()).height >= 44);
        }
      } finally { await browser.close(); }
    }
    const { order } = await pay('2027-03', 600);
    assert.equal(order.amount, 600);
    await pay('2027-03', 300, [ids[0]], recipient, 409);
    await api('', { idToken: recipient, action: 'cancel', orderId: order.id });
    assert.equal((await getTuition(student)).length, 0);
    await api('', { idToken: guardian, action: 'cancel', orderId: order.id });
    assert.equal((await getTuition(student)).length, 1);
    const results = await Promise.allSettled([openBill('2027-03', 300), checkout(guardian, '2027-03', ids, 600)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    await Order.updateMany({}, { $set: { until: new Date() } });
    await pay('2027-03', 600);
  });
  await t.test('one transfer covers siblings, second account auto-enrolled, both notified without sibling data leak', async () => {
    await resetRate();
    const job = await submit('SIBLINGS', 600, '222-2-xxxxx-2');
    assert.equal(job.result, 'paid');
    const paid = await Payment.find({ transactionRef: 'SIBLINGS' });
    assert.equal(paid.length, 2);
    assert.equal(paid.reduce((n, x) => n + x.amount, 0), 600);
    assert.equal((await Family.findById(student)).payers.length, 2);
    assert.equal((await Family.findById(sibling)).payers.length, 1);
    assert.ok(messages.some(m => m.to === guardian && m.messages[0].text?.includes('Sibling')));
    assert.ok(!messages.some(m => m.to === recipient && m.messages[0].text?.includes('Sibling')));
  });
  await t.test('third account held on website, staff notified, only one concurrent approval succeeds', async () => {
    await lesson('2027-04-01', 100);
    await openBill('2027-04', 100);
    const job = await submit('THIRD', 100, 'xxx-x-x3333-x', recipient);
    assert.equal(job.result, 'pending');
    assert.equal((await get('/payments/unpaid')).lineHolds[0].status, 'pending');
    assert.equal((await getTuition(student)).length, 0);
    await api('/checks', undefined, token, 403);
    assert.equal((await api('/checks'))[0].order.quotes[0].items[0].amount, 100);
    await api('/checks/' + job._id + '/image', undefined, token, 403);
    assert.match(await api('/checks/' + job._id + '/image'), /^data:image\/jpeg/);
    assert.ok(messages.some(m => m.to === staffLine && m.messages[0].text?.includes('เกิน 2')));
    const decisions = await Promise.all([1,2].map(() => fetch(base + '/api/line/family/checks/' + job._id, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + staffJwt },
      body: JSON.stringify({ action: 'approve' }) })));
    assert.deepEqual(decisions.map(d => d.status).sort(), [200,409]);
    await runSlipChecks();
    assert.equal((await Family.findById(student)).payers.length, 2);
    assert.equal(await Payment.countDocuments({ transactionRef: 'THIRD' }), 1);
    for (const to of [guardian,recipient]) assert.ok(messages.some(m => m.to === to && m.messages[0].text?.includes('เจ้าหน้าที่ยืนยันแล้ว')));
  });
  await t.test('60 minutes passes, 60 minutes plus one second waits for review and rejection notifies', async () => {
    for (const [month, age, result] of [['2027-05',3600000,'paid'],['2027-06',3601000,'pending']]) {
      await lesson(month + '-01', 100);
      await Order.updateMany({}, { $set: { createdAt: new Date(0), until: new Date(600000) } });
      const order = await openBill(month, 100);
      await Order.updateOne({ _id: order.id }, { $set: { createdAt: new Date(Date.now()-age-2000), until: new Date(Date.now()-age+300000) } });
      const job = await submit('TIME' + age, 100, '222-2-xxxxx-2', recipient, age);
      assert.equal(job.result, result);
      if (result === 'pending') {
        assert.match(job.reason, /1 ชั่วโมง/);
        await api('/checks/' + job._id, { action: 'reject', note: 'ขอตรวจหลักฐานเพิ่มเติม' });
        await runSlipChecks();
        assert.ok(messages.some(m => m.to === guardian && m.messages[0].text?.includes('ขอตรวจหลักฐาน')));
      }
    }
  });
  await t.test('second real transfer is excess, not income, same reference is a duplicate', async () => {
    await resetRate();
    await openBill('2027-06', 100);
    assert.equal((await submit('FIRST', 100, '222-2-xxxxx-2', recipient)).result, 'paid');
    assert.equal((await submit('FIRST', 100, '222-2-xxxxx-2', recipient)).result, 'duplicate');
    const over = await submit('SECOND', 100, '222-2-xxxxx-2', recipient);
    assert.equal(over.result, 'excess');
    assert.equal(over.excess, 100);
    await api('/checks/' + over._id, { action: 'approve' }, staffJwt, 409);
    await api('/checks/' + over._id, { action: 'refunded', note: 'TX_REFUND' });
    assert.equal(await Payment.countDocuments({ paymentMonth: '2027-06' }), 1);
    await runSlipChecks();
  });
  await t.test('partial excess on a stale family bill settles only the remaining child after reconciliation', async () => {
    await resetRate();
    const paidClass = await lesson('2027-07-01', 300);
    await another('2027-07-01', 200);
    await pay('2027-07', 500);
    await Payment.create({ student, course: course._id, schedule: paidClass._id, amount: 300,
      paymentType: 'monthly', paymentMonth: '2027-07', method: 'transfer', status: 'confirmed' });
    const check = await submit('PARTIAL', 500, '222-2-xxxxx-2');
    assert.equal(check.result, 'excess');
    assert.equal(check.excess, 300);
    assert.equal(await Payment.countDocuments({ transactionRef: 'PARTIAL' }), 0);
    await api('/checks/' + check._id, { action: 'refunded', note: 'returned 300' });
    const allocations = await Payment.find({ transactionRef: 'PARTIAL' });
    assert.equal(allocations.length, 1);
    assert.equal(allocations[0].amount, 200);
    assert.equal(String(allocations[0].student), String(sibling));
    await runSlipChecks();
    for (const to of [recipient, guardian]) assert.ok(messages.some(m => m.to === to &&
      m.messages[0].text?.includes('2027-07') && m.messages[0].text?.includes('300 บาท')));
  });
  await t.test('same-priced siblings: delayed image belongs to the bill open at transfer time', async () => {
    await resetRate();
    await lesson('2027-10-01', 120);
    await another('2027-10-01', 120);
    const first = await pay('2027-10', 120, [ids[0]]);
    await Order.updateOne({ _id: first.order.id }, { $set: {
      createdAt: new Date(Date.now() - 720000), until: new Date(Date.now() - 120000)
    } });
    const second = await pay('2027-10', 120, [ids[1]]);
    const delayed = await submit('DELAYEDCHILD', 120, '222-2-xxxxx-2', guardian, 300000);
    assert.equal(String(delayed.student), ids[0]);
    assert.equal(delayed.result, 'paid');
    assert.equal((await Payment.findOne({ transactionRef: 'DELAYEDCHILD' })).student.toString(), ids[0]);
    assert.ok(await displayOrder(await Order.findById(second.order.id)));
    const later = await submit('LATERCHILD', 120, '222-2-xxxxx-2');
    assert.equal(later.result, 'paid');
    assert.equal(String(later.student), ids[1]);
  });
  await t.test('a bank reporting whole seconds cannot disambiguate sibling checkouts within one second', async () => {
    await resetRate();
    // Keep prior fixture orders outside the simulated time window.
    await Order.updateMany({ recipient: guardian }, { $set: { createdAt: new Date(0), until: new Date(600000) } });
    await lesson('2027-12-01', 170);
    await another('2027-12-01', 170);
    const first = await pay('2027-12', 170, [ids[0]]);
    await api('', { action: 'cancel', orderId: first.order.id, idToken: guardian });
    const second = await pay('2027-12', 170, [ids[1]]);
    const bankTime = Math.floor(Date.now()/1000)*1000 - 3000;
    await Order.updateOne({ _id: first.order.id }, { $set: {
      createdAt: new Date(bankTime + 50), until: new Date(bankTime + 380)
    } });
    await Order.updateOne({ _id: second.order.id }, { $set: { createdAt: new Date(bankTime + 500) } });
    verify = () => {
      const r = bank();
      r.data.amountInSlip = r.data.rawSlip.amount.amount = 170;
      r.data.rawSlip.date = new Date(bankTime).toISOString();
      r.data.rawSlip.transRef = 'UNCERTAINCHILD';
      return r;
    };
    const id = await send({ source: { type: 'user', userId: guardian } });
    await runSlipChecks();
    const held = await Check.findById(id);
    assert.equal(held.result, 'pending');
    assert.match(held.reason, /หลายบิล/);
    assert.equal(await Payment.countDocuments({ transactionRef: 'UNCERTAINCHILD' }), 0);
  });
  await t.test('two real transfers arriving together give one payment and one excess', async () => {
    await resetRate();
    await lesson('2027-11-01', 100);
    await openBill('2027-11', 100);
    let counter = 0;
    verify = () => {
      const r = bank();
      r.data.amountInSlip = r.data.rawSlip.amount.amount = 100;
      r.data.rawSlip.transRef = 'RACE' + (++counter);
      return r;
    };
    const batch = [await send(), await send()];
    await Promise.all([runSlipChecks(), runSlipChecks()]);
    assert.deepEqual((await Check.find({ _id: { $in: batch } })).map(c => c.result).sort(), ['excess','paid']);
    assert.equal(await Payment.countDocuments({ paymentMonth: '2027-11' }), 1);
  });
  await t.test('manager removes one enrolled bank and revokes guardian without affecting the sibling', async () => {
    const current = await api('/invite', { student });
    assert.equal(current.payers.length, 2);
    const changed = await api('/invite', { student, removePayer: current.payers[0].id });
    assert.equal(changed.payers.length, 1);
    await api('/invite', { student, revoke: true });
    assert.equal((await api('', { idToken: guardian })).children.length, 1);
    await pay('2027-07', 300, [ids[0]], guardian, 403);
  });
  await t.test('a different linked LINE forwards a slip for a single child and must wait for staff', async () => {
    const parent = 'U' + 'e'.repeat(32);
    await accept(await issue(student), parent);
    await lesson('2027-08-01', 150);
    await openBill('2027-08', 150);
    const job = await submit('FORWARDED', 150, '222-2-xxxxx-2', parent);
    assert.equal(job.result, 'pending');
    assert.match(job.reason, /ไม่ได้เปิดบิลเอง/);
    await api('/checks/' + job._id, { action: 'approve' });
    assert.equal(await Payment.countDocuments({ transactionRef: 'FORWARDED' }), 1);
  });
  await t.test('masked sender with insufficient digits and daily limit cannot auto-approve', async () => {
    await resetRate();
    await lesson('2027-09-01', 180);
    await openBill('2027-09', 180);
    const job = await submit('MASKED', 180, 'xxx-x-xx234-x', recipient);
    assert.equal(job.result, 'pending');
    assert.match(job.reason, /ไม่เพียงพอ/);
    assert.equal(await Payment.countDocuments({ transactionRef: 'MASKED' }), 0);
    const batch = [];
    for (let i = 0; i < 6; i++) batch.push(await send());
    const before = calls.length;
    await runSlipChecks();
    assert.equal((await Check.findById(batch.at(-1))).result, 'limited');
    assert.ok(calls.length - before <= 4);
  });
});
