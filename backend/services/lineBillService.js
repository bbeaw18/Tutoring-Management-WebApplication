const mongoose = require('mongoose');
const { billMessage } = require('./lineBillMessage');
const generatePayload = require('promptpay-qr');
const QRCode = require('qrcode');
const LineConnection = require('../models/LineConnection');
const TuitionQuote = require('../models/TuitionQuote');
const Payment = require('../models/Payment');
const { Order } = require('../models/LineFamily');
const { getTuition, total, quoteItems, quoteMatches } = require('./tuitionService');
const { members, pilotIds, label, serialize, holds, fail } = require('./linePilot');

const lifetime = 24 * 3600_000;
const lockMs = 10 * 60000;
const validMonth = m => typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
const pilotStudent = () => pilotIds()[0] || null;

async function overview(recipient, month) {
  const children = [];
  for (const user of await members(recipient)) {
    const rows = await getTuition(user._id, { ignoreLine: true });
    const blocked = await holds(user._id);
    const pending = await Payment.distinct('paymentMonth', { student: user._id, status: 'pending' });
    for (const m of pending) blocked.push({ month: m, status: 'pending' });
    const months = new Set([...rows, ...blocked].map(r => r.month).filter(validMonth));
    if (validMonth(month)) months.add(month);
    children.push({ id: user._id, name: label(user), bills: [...months].sort().reverse().map(m => {
      const items = rows.filter(r => r.month === m);
      const held = blocked.find(r => !r.month || r.month === m);
      return { month: m, amount: total(items), status: held?.status, until: held?.until,
        items: items.map(r => ({ name: r.courseName, date: r.date, amount: r.amount })) };
    }) });
  }
  return children;
}

async function checkout(recipient, month, students, expected) {
  if (!validMonth(month) || !Array.isArray(students) || !students.length
      || new Set(students).size !== students.length || !students.every(id => pilotIds().includes(id))) {
    fail('กรุณาเลือกนักเรียนและเดือน', 400);
  }
  let order;
  await mongoose.connection.transaction(async session => {
    await LineConnection.updateOne({ _id: recipient }, { $inc: { checkoutRevision: 1 } }, { session });
    const allowed = (await members(recipient, session)).map(u => String(u._id));
    if (!students.every(id => allowed.includes(id))) fail('ไม่มีสิทธิ์เปิดบิลนี้', 403);
    await serialize(students, session);
    const active = await Order.findOne({ recipient, until: { $gt: new Date() } }).session(session);
    if (active) {
      if (active.month !== month || active.students.length !== students.length
          || !active.students.every(id => students.includes(String(id)))) fail('มีบิลที่กำลังชำระอยู่');
      order = active;
      return;
    }
    const quotes = [];
    let amount = 0;
    for (const student of students) {
      const rows = await getTuition(student, { month }, session);
      if (!rows.length || await Payment.exists({ student, status: 'pending',
        $or: [{ paymentMonth: month }, { paymentMonth: null }] }).session(session)) {
        fail('ยอดเปลี่ยนหรือกำลังชำระ กรุณาตรวจสอบสถานะล่าสุด');
      }
      const [quote] = await TuitionQuote.create([{ student, month, items: quoteItems(rows),
        promptpayId: process.env.PROMPTPAY_ID }], { session });
      quotes.push(quote._id);
      amount += total(rows);
    }
    if (expected !== amount) fail('ยอดค่าเรียนเปลี่ยนแล้ว กรุณาตรวจสอบอีกครั้ง');
    [order] = await Order.create([{ recipient, month, students, quotes, amount, until: new Date(Date.now() + lockMs) }], { session });
  });
  return displayOrder(order);
}

async function displayOrder(order) {
  if (!order || order.until <= new Date()) return null;
  const allowed = (await members(order.recipient)).map(u => String(u._id));
  const quotes = await TuitionQuote.find({ _id: { $in: order.quotes } });
  if (!quotes.length || quotes.length !== order.students.length) return null;
  for (const q of quotes) {
    if (!allowed.includes(String(q.student)) || q.paymentIds.length || q.promptpayId !== process.env.PROMPTPAY_ID
        || (await holds(q.student)).some(h => h.month === order.month && h.status !== 'locked')
        || !quoteMatches(q, await getTuition(q.student, { month: order.month, ignoreLine: true }))) return null;
  }
  return { id: order._id, month: order.month, students: order.students, amount: order.amount, until: order.until,
    receiverName: process.env.BANK_ACCOUNT_NAME?.trim() || undefined,
    image: await QRCode.toDataURL(generatePayload(process.env.PROMPTPAY_ID, { amount: order.amount }),
      { width: 480, errorCorrectionLevel: 'M' }) };
}

async function reminderMessages(delivery, pilot, months) {
  const { uri, student } = delivery;
  const month = new URL(uri).searchParams.get('tuitionMonth');
  if (!validMonth(month) || !months.includes(month)) return null;
  const rows = await getTuition(student, { month });
  if (!rows.length) return null;
  const items = [{ name: 'ค่าเรียน ' + rows.length + ' คลาส', amount: total(rows) }];
  return [billMessage({ month, uri, items, slip: pilot })];
}

module.exports = { pilotStudent, overview, checkout, displayOrder, reminderMessages, lifetime };
