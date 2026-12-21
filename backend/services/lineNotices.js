const axios = require('axios');
const { billMessage } = require('./lineBillMessage');
const { randomUUID } = require('crypto');
const { Family, Notice } = require('../models/LineFamily');
const Connection = require('../models/LineConnection');
const User = require('../models/User');
const Payment = require('../models/Payment');
const { pilotIds, liveFamilies, tuitionLink, linked, members, label } = require('./linePilot');
const { getTuition, getOverdueTuition, thaiMonth, total } = require('./tuitionService');

async function queue(key, recipient, data, session = null) {
  await Notice.updateOne({ _id: key + ':' + recipient },
    { $setOnInsert: { recipient, ...data, retryKey: randomUUID() } }, { upsert: true, session });
}
async function notifyStudent(key, student, month, message, session = null, sender = null) {
  const user = await User.findById(student).session(session);
  if (!user) return;
  const link = await Connection.findOne({ student, friend: true }).session(session);
  const family = await Family.findById(student).session(session);
  const recipients = [link && (link.optedIn || sender === link._id) && link._id, family?.guardian].filter(Boolean);
  const text = label(user) + ' • เดือน ' + month + '\n' + message;
  for (const recipient of recipients) await queue(key + ':' + student, recipient, { student, text }, session);
}
async function balance(student, month, session = null) {
  const left = total(await getTuition(student, { month, ignoreLine: true }, session));
  const pending = await Payment.exists({ student, status: 'pending', paymentMonth: month }).session(session);
  return (left ? 'ยอดค้างชำระ ' + left.toFixed(2) + ' บาท' : pending ? 'มีรายการรอยืนยัน' :
    'ไม่มียอดค้างชำระของเดือนนี้แล้วค่ะ') + (pending && left ? ' และมีรายการรอยืนยัน' : '');
}
async function notifyStaff(job, message, session) {
  const links = await Connection.find({ manager: { $exists: true }, friend: true }).session(session);
  for (const link of links) {
    await queue('staff:' + job._id + ':' + job.result, link._id, {
      manager: link.manager, text: message + ' • ' + job.month + ' • ' + job.amount + ' บาท',
      url: process.env.LINE_SLIP_PUBLIC_ORIGIN + '/dashboard/revenue'
    }, session);
  }
}
async function guardianReminders(round) {
  const scope = liveFamilies() ? {} : { _id: { $in: pilotIds() } };
  const guardians = await Family.distinct('guardian', { ...scope, guardian: { $exists: true } });
  for (const recipient of guardians) {
    const children = await members(recipient);
    if (children.length) await queue('reminder:' + round, recipient, { reminder: round });
  }
}
async function reminderData(recipient, round) {
  const byMonth = {};
  for (const user of await members(recipient)) {
    const rows = await getOverdueTuition(user._id, round);
    for (const month of new Set(rows.map(r => r.month))) {
      (byMonth[month] ||= []).push({ name: label(user), amount: total(rows.filter(r => r.month === month)) });
    }
  }
  const month = Object.keys(byMonth).sort().at(-1);
  if (!month) return null;
  const url = new URL(tuitionLink());
  url.searchParams.set('tuitionRound', round);
  url.searchParams.set('tuitionMonth', month);
  return { bill: billMessage({ month, items: byMonth[month], uri: url.href, viewOnly: !pilotIds().length }) };
}

async function send(recipient, retryKey, text, url, bill) {
  const messages = bill ? [bill] : [{ type: 'text', text }];
  if (url) messages.push({ type: 'template', altText: 'เปิดรายการใน KMS', template: {
    type: 'buttons', text: 'ตรวจสอบสถานะล่าสุด', actions: [{ type: 'uri', label: 'เปิดรายการใน KMS', uri: url }]
  } });
  const response = await axios.post('https://api.line.me/v2/bot/message/push', { to: recipient, messages }, {
    timeout: 8000, maxRedirects: 0, validateStatus: () => true,
    headers: { Authorization: 'Bearer ' + process.env.LINE_MESSAGING_CHANNEL_ACCESS_TOKEN, 'X-Line-Retry-Key': retryKey }
  });
  return response.status === 200 || (response.status === 409 && !!response.headers['x-line-accepted-request-id']);
}

// Observe ordinary web payments as well as the LINE flow. Stable keys survive worker restarts.
async function webPayments() {
  const ids = liveFamilies()
    ? await Family.distinct('_id', { guardian: { $exists: true } })
    : pilotIds();
  if (!ids.length) return;
  const cursor = await Notice.findOneAndUpdate({ _id: 'web-start' },
    { $setOnInsert: { sent: true, createdAt: new Date() } }, { upsert: true, new: true });
  const started = Date.now();
  const rows = await Payment.find({ student: { $in: ids }, updatedAt: { $gte: cursor.due || cursor.createdAt },
    lineSlipId: { $exists: false } }).populate('schedule', 'date').lean();
  const groups = new Map();
  for (const row of rows) {
    const month = row.paymentMonth || (row.schedule && thaiMonth(row.schedule.date));
    if (!month) continue;
    const event = 'web:' + row._id + ':' + row.status;
    if (await Notice.exists({ _id: event })) continue;
    const key = [row.student, month, row.status].join(':');
    const group = groups.get(key) || { student: row.student, month, status: row.status, events: [], amount: 0 };
    group.events.push(event);
    group.amount += row.amount;
    groups.set(key, group);
  }
  for (const { student, month, status, events, amount } of groups.values()) {
    const message = status === 'confirmed' ? '✅ ชำระเงินสำเร็จ ' + amount + ' บาท ' + await balance(student, month)
      : status === 'pending' ? 'รอ Manager ยืนยัน ไม่ต้องโอนซ้ำ' : 'ไม่อนุมัติ กรุณาติดต่อเจ้าหน้าที่';
    await notifyStudent(events.sort()[0], student, month, message);
    for (const event of events) {
      await Notice.updateOne({ _id: event }, { $setOnInsert: { sent: true } }, { upsert: true });
    }
  }
  // Keep an overlap for slow commits without rescanning the whole pilot every three seconds.
  await Notice.updateOne({ _id: cursor._id }, { $max: { due: new Date(started - 120000) } });
}
async function flushNotices() {
  await webPayments();
  for (let i = 0; i < 30; i++) {
    const item = await Notice.findOneAndUpdate({ sent: { $ne: true }, attempts: { $lt: 10 }, due: { $lte: new Date() },
      createdAt: { $gt: new Date(Date.now() - 23 * 3600000) } },
    { $inc: { attempts: 1 }, $set: { due: new Date(Date.now() + 60000) } }, { new: true, sort: { createdAt: 1 } });
    if (!item) break;
    let data = item;
    const [stage, id] = item._id.split(':');
    if (['pending','excess','staff'].includes(stage) &&
        !await require('../models/LineSlipCheck').exists({ _id: id, result: { $in: ['pending','excess'] } })) {
      data = null;
    } else if (item.reminder) {
      data = process.env.LINE_REMINDERS_ENABLED === 'true' && await reminderData(item.recipient, item.reminder);
    } else if (item.manager) {
      if (!await Connection.exists({ _id: item.recipient, manager: item.manager, friend: true })
          || !await User.exists({ _id: item.manager, isActive: true, role: { $in: ['admin', 'manager'] } })) data = null;
    } else if (!await linked(item.student, item.recipient)) data = null;
    if (!data || await send(item.recipient, item.retryKey, data.text, data.url, data.bill).catch(() => false)) {
      await Notice.updateOne({ _id: item._id }, { $set: { sent: true } });
    }
  }
}
module.exports = { notifyStudent, notifyStaff, guardianReminders, send, flushNotices, balance };
