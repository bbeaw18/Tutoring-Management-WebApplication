const mongoose = require('mongoose');
const { Family, Order } = require('../models/LineFamily');
const Check = require('../models/LineSlipCheck');
const LineConnection = require('../models/LineConnection');
const User = require('../models/User');

function pilotIds() {
  const env = process.env;
  const ids = (env.LINE_SLIP_TEST_STUDENT_ID || '').split(',');
  if (env.LINE_SLIP_TEST_ENABLED !== 'true' || !['test', 'staging'].includes(env.NODE_ENV)
      || !/^kms_line_test(?:_|$)/.test(mongoose.connection.name || '')
      || !ids.every(id => /^[0-9a-f]{24}$/.test(id))
      || !env.EASYSLIP_API_KEY || !/^\d{3}$/.test(env.EASYSLIP_BANK_CODE || '')
      || !env.BANK_ACCOUNT_NUMBER || !env.PROMPTPAY_ID || !env.LINE_MESSAGING_CHANNEL_ACCESS_TOKEN
      || !env.LINE_MESSAGING_CHANNEL_SECRET || !env.LINE_TUITION_URL?.startsWith('https://')
      || !/^https:\/\/[a-z0-9.-]+$/i.test(env.LINE_SLIP_PUBLIC_ORIGIN || '')) return [];
  return ids;
}

const inPilot = student => pilotIds().includes(String(student));
// Guardian invitations and balance viewing use the existing LINE channels, not the slip verifier.
function liveFamilies() {
  const env = process.env;
  return env.NODE_ENV === 'production' && env.LINE_FAMILY_ENABLED !== 'false'
    && !!env.LINE_LIFF_ID && !!env.LINE_LOGIN_CHANNEL_ID;
}
const familyEnabled = () => liveFamilies() || pilotIds().length > 0;
const familyStudent = id => mongoose.isObjectIdOrHexString(id) && (liveFamilies() || inPilot(id));
function tuitionLink() {
  return process.env.LINE_TUITION_URL || 'https://liff.line.me/' + encodeURIComponent(process.env.LINE_LIFF_ID);
}
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { httpStatus: status }); };
const label = user => user.nickname || user.firstName;
async function members(recipient, session = null) {
  const link = await LineConnection.findOne({ _id: recipient, friend: true }).session(session).lean();
  if (!link) return [];
  const ids = link.student ? [link.student] : await Family.distinct('_id', { guardian: recipient }).session(session);
  return User.find({ _id: { $in: ids.filter(familyStudent) }, role: 'student', isActive: true })
    .select('firstName nickname').session(session).lean();
}

async function linked(student, recipient, session = null) {
  return (await members(recipient, session)).some(user => String(user._id) === String(student));
}

async function serialize(students, session) {
  for (const student of students.map(String).sort()) {
    const result = await User.updateOne({ _id: student, role: 'student', isActive: true },
      { $inc: { tuitionRevision: 1 } }, { session, timestamps: false });
    if (!result.matchedCount || !inPilot(student)) fail('ไม่พบบัญชีนักเรียน', 403);
  }
}

async function holds(student, session = null) {
  if (!inPilot(student)) return [];
  const locks = await Order.find({ students: student, until: { $gt: new Date() } }).session(session).lean();
  const checks = await Check.find({ students: student, $or: [
    { result: { $in: ['pending', 'excess'] } }, { state: 'queued', order: { $exists: true } }
  ] }).session(session).lean();
  return [...checks.map(c => ({ month: c.month, status: c.result || 'checking', excess: c.students.length === 1 ? c.excess : undefined })),
    ...locks.filter(o => !checks.some(c => c.month === o.month)).map(o => ({ month: o.month, status: 'locked', until: o.until }))];
}
module.exports = { pilotIds, inPilot, liveFamilies, familyEnabled, familyStudent, tuitionLink,
  fail, label, members, linked, serialize, holds };
