const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

test('manager corrects the time after check-in and confirms the corrected hours once', {
  skip: !process.env.TEST_MONGODB_URI
}, async t => {
  const uri = process.env.TEST_MONGODB_URI;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):/);
  process.env.JWT_SECRET = 'local-only-class-correction-test';
  const m = require('mongoose');
  await m.connect(uri, { autoIndex: false, autoCreate: false, dbName: 'class_time_test_' + randomUUID().replaceAll('-', '') });
  t.after(async () => { try { await m.connection.dropDatabase(); } finally { await m.disconnect(); } });
  const express = require('express');
  const Email = require('../services/emailService');
  for (const name of ['sendScheduleEditedTeacherEmail', 'sendScheduleEditedStudentEmail']) {
    t.mock.method(Email, name, async () => {});
  }
  const User = require('../models/User');
  const Course = require('../models/Course');
  const Schedule = require('../models/Schedule');
  const Attendance = require('../models/Attendance');
  const Review = require('../models/Review');
  const { generateToken, computeEffectivePrice } = require('../utils/helpers');
  const app = express();
  app.use(express.json());
  app.use('/courses', require('../routes/courses'));
  app.use('/schedules', require('../routes/schedules'));
  for (const model of Object.values(m.models)) {
    await model.createCollection();
    await model.createIndexes();
  }
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const [teacher, student, manager] = await User.create(['teacher', 'student', 'manager'].map(role => ({
    role, email: role + '@example.test', password: 'test-only-password', firstName: role, lastName: 'Test'
  })));
  const patch = async (route, body) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + route, {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + generateToken(manager.id, 'manager'), 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: res.status, ...await res.json() };
  };
  const date = '2026-11-29';
  const shared = { teacher: teacher._id, students: [student._id], startTime: '19:30', endTime: '21:30',
    teacherIncomeIndividual: 250, coursePrice: 300 };
  const course = await Course.create({ ...shared, name: 'Test', subject: 'Physics', status: 'approved',
    teacherAccepted: true, scheduledDate: date, createdBy: manager._id });
  const lesson = await Schedule.create({ ...shared, course: course._id, date, status: 'awaiting_confirmation',
    teacherConfirmed: true, teacherConfirmedAt: new Date(), actualTeacherIncome: 500 });
  const att = await Attendance.create({ student: student._id, schedule: lesson._id });
  const review = await Review.create({ teacher: teacher._id, student: student._id, schedule: lesson._id, rating: 5 });
  const edit = data => patch('/courses/' + course.id + '/edit-booking', data);
  const payload = { ...shared, teacher: teacher.id, scheduledDate: date, endTime: '21:00', scope: 'this' };
  assert.equal((await edit(payload)).status, 200);
  const s = await Schedule.findById(lesson.id);
  assert.equal(s.endTime, '21:00');
  assert.equal(s.totalDurationMinutes, 90);
  assert.equal(s.actualTeacherIncome, 375);
  assert.equal(computeEffectivePrice(s), 450);
  assert.equal(s.teacherConfirmed, true);
  assert.equal(s.status, 'awaiting_confirmation');
  assert.equal((await Course.findById(course.id)).teacherAccepted, true);
  assert.deepEqual(await Attendance.findById(att.id).lean(), att.toObject());
  assert.deepEqual(await Review.findById(review.id).lean(), review.toObject());
  assert.equal((await edit(payload)).status, 200);
  const failure = t.mock.method(Schedule.prototype, 'save', async () => { throw Error('simulated save failure'); });
  try {
    assert.equal((await edit({ ...payload, endTime: '21:15' })).status, 500);
    assert.equal((await Course.findById(course.id)).endTime, '21:00');
    assert.equal((await Schedule.findById(lesson.id)).totalDurationMinutes, 90);
  } finally {
    failure.mock.restore();
  }
  assert.equal((await edit({ ...payload, scheduledDate: '2026-11-30' })).status, 409);
  assert.equal((await Course.findById(course.id)).scheduledDate.toISOString().slice(0,10), date);
  assert.equal((await User.findById(student.id)).learningHours, 0);

  await Course.updateOne({ _id: course._id }, { $set: { seriesId: 'test-series' } });
  for (const [day, status] of [['2026-11-22', 'awaiting_confirmation'], ['2026-12-06', 'confirmed']]) {
    const sibling = await Course.create({ ...shared, subject: 'Physics', name: 'Sibling', createdBy: manager._id,
      scheduledDate: day, status: 'approved', teacherAccepted: true, seriesId: 'test-series' });
    await Schedule.create({ ...shared, course: sibling._id, date: day, teacherConfirmed: true, status });
  }
  assert.equal((await edit({ ...payload, scope: 'all' })).status, 200);
  const siblings = await Course.find({ seriesId: 'test-series', _id: { $ne: course._id } }).sort({ scheduledDate: 1 });
  const past = await Schedule.findOne({ course: siblings[0]._id });
  const upcoming = await Schedule.findOne({ course: siblings[1]._id });
  assert.equal(past.endTime, '21:30');
  assert.equal(siblings[0].endTime, '21:30');
  assert.equal(past.status, 'awaiting_confirmation');
  assert.equal(upcoming.endTime, '21:00');
  assert.equal(siblings[1].endTime, '21:00');
  assert.equal(upcoming.status, 'pending');
  const confirm = () => patch('/schedules/' + lesson.id + '/manager-confirm', {});
  const results = await Promise.all([confirm(), confirm()]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  assert.equal((await User.findById(student.id)).learningHours, 1.5);
  assert.equal((await User.findById(teacher.id)).teachingHours, 1.5);
  assert.equal((await edit({ ...payload, endTime: '20:30' })).status, 409);
  assert.equal((await Course.findById(course.id)).endTime, '21:00');
});
