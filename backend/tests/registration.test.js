// Use a disposable local replica set. Fixtures use their own randomly named database.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

test('registration commits only after the final step', { skip: !process.env.TEST_MONGODB_URI }, async t => {
  const uri = process.env.TEST_MONGODB_URI;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):/);
  process.env.JWT_SECRET = 'isolated-registration-test-secret';
  const mongoose = require('mongoose');
  const express = require('express');
  const speakeasy = require('speakeasy');
  const jwt = require('jsonwebtoken');
  const User = require('../models/User');
  const Notification = require('../models/Notification');
  const name = 'registration_test_' + randomUUID().replaceAll('-', '');
  await mongoose.connect(uri, { dbName: name });
  t.after(async () => {
    try { await mongoose.connection.dropDatabase(); } finally { await mongoose.disconnect(); }
  });
  await Promise.all([User.init(), Notification.init()]);
  t.mock.method(require('../utils/emailValidator'), 'verifyEmailDomain', async () => ({ ok: true }));
  const app = express();
  app.use(express.json());
  app.use('/auth', require('../routes/auth'));
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const register = async data => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/auth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
    });
    return { status: response.status, ...await response.json() };
  };
  const student = { role: 'student', firstName: 'Test', lastName: 'Student', email: 'a@example.test',
    phone: '0810000001', nationalId: '1000000000001', password: 'sample-password', age: 16,
    gender: 'other', academicYear: 'ม.4', lineId: 'fixture', guardianName: 'Parent', parentContact: '0810000002',
    addressDetail: '1', subdistrict: 'A', district: 'B', province: 'C', postalCode: '10100', enableTotp: true };

  await t.test('same student and guardian phone leaves no account', async () => {
    const result = await register({ ...student, parentContact: student.phone });
    assert.equal(result.status, 400);
    assert.equal(result.data.field, 'parentContact');
    assert.equal(await User.countDocuments(), 0);
  });
  await t.test('abandon, restart, incorrect OTP and successful retry', async () => {
    assert.equal((await register(student)).status, 200);
    const start = await register(student);
    assert.ok(start.data.qrCode);
    assert.equal(await User.countDocuments(), 0);
    const setupChallenge = start.data.setupChallenge;
    const { secret } = jwt.decode(setupChallenge);
    const otp = speakeasy.totp({ secret, encoding: 'base32' });
    const correctCodes = new Set([-2, -1, 0, 1, 2].map(offset => speakeasy.totp({
      secret, encoding: 'base32', time: Math.floor(Date.now() / 1000) + offset * 30
    })));
    let wrongCode = 0;
    while (correctCodes.has(String(wrongCode).padStart(6, '0'))) wrongCode++;
    assert.equal((await register({ ...student, setupChallenge, otp: String(wrongCode).padStart(6, '0') })).status, 400);
    const key = require('node:crypto').createHmac('sha256', process.env.JWT_SECRET)
      .update('kms:registration-totp').digest();
    const expiredChallenge = jwt.sign({ secret }, key, { subject: student.email, expiresIn: -1 });
    const expired = await register({ ...student, setupChallenge: expiredChallenge, otp });
    assert.equal(expired.status, 400);
    assert.match(expired.message, /หมดอายุ/);
    assert.equal((await register({ ...student, email: 'b@example.test', setupChallenge, otp })).status, 400);
    assert.equal(await User.countDocuments(), 0);
    const result = await register({ ...student, setupChallenge, otp });
    assert.equal(result.status, 201);
    assert.ok(result.data.userId);
    assert.equal(result.data.user.totpEnabled, true);
    assert.equal(result.data.user.totpSecret, undefined);
    assert.equal((await register({ ...student, setupChallenge, otp })).status, 400);
    assert.equal(await User.countDocuments(), 1);
  });
  await t.test('siblings may reuse a guardian contact, and concurrent applicants cannot claim one phone twice', async () => {
    // Simulate a legacy installation where unrelated duplicate phones prevented the full index.
    await User.collection.dropIndex('phone_1');
    const requests = [2, 3].map(i => register({ ...student, enableTotp: false, phone: '0810000003',
      nationalId: '100000000000' + i, email: i + '@example.test' }));
    const results = await Promise.all(requests);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 400]);
    assert.equal(results.find(r => r.status === 400).data.field, 'phone');
    assert.equal(await User.countDocuments({ parentContact: student.parentContact }), 2);
    assert.equal(await User.countDocuments({ phone: '0810000003' }), 1);
  });
  await t.test('notification failure rolls back teacher and notifications, then the same teacher can retry', async () => {
    await User.create({ firstName: 'Test', lastName: 'Manager', email: 'manager@example.test', password: student.password, role: 'manager' });
    const teacher = { ...student, role: 'teacher', enableTotp: false, email: 't@example.test', phone: '0810000004',
      nationalId: '1000000000004', paymentChannel: 'Test', university: 'Test', bankAccountNumber: '1234567890' };
    const insertMany = Notification.insertMany.bind(Notification);
    const failure = t.mock.method(Notification, 'insertMany', async (...args) => {
      await insertMany(...args);
      throw Error('simulated failure');
    });
    assert.equal((await register(teacher)).status, 500);
    assert.equal(await User.countDocuments({ email: teacher.email }), 0);
    assert.equal(await Notification.countDocuments(), 0);
    failure.mock.restore();
    assert.equal((await register(teacher)).status, 201);
    assert.equal(await User.countDocuments({ email: teacher.email }), 1);
    assert.equal(await Notification.countDocuments(), 1);
  });
});
