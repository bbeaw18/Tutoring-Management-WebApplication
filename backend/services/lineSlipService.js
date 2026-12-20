const { randomUUID } = require('crypto');
const LineSlipCheck = require('../models/LineSlipCheck');
const { Order } = require('../models/LineFamily');
const { lineUserId } = require('./lineService');
const { pilotIds, linked, members } = require('./linePilot');
const { lifetime } = require('./lineBillService');
const { readSlip, verifySlip } = require('./easySlipService');
const { settle } = require('./lineSettlement');
const { send, flushNotices } = require('./lineNotices');

const responses = {
  unreadable: 'อ่าน QR บนสลิปไม่ได้ กรุณาส่งรูปสลิปจากธนาคารที่เห็น QR ชัดเจนค่ะ',
  unverified: 'ยังยืนยันสลิปนี้ไม่ได้ กรุณาติดต่อสถาบันก่อนโอนอีกครั้งค่ะ',
  unavailable: 'ระบบตรวจสลิปไม่พร้อมให้บริการ กรุณาลองส่งสลิปเดิมอีกครั้งภายหลัง ไม่ต้องโอนซ้ำค่ะ',
  duplicate: 'สลิปนี้เคยผ่านการตรวจแล้ว กรุณาตรวจสถานะใน “ค่าเรียนของฉัน” หรือติดต่อสถาบันค่ะ',
  amount: 'ยอดโอนไม่ตรงกับบิล กรุณาติดต่อสถาบันเพื่อตรวจสอบ ไม่ต้องโอนซ้ำค่ะ',
  receiver: 'ยังยืนยันบัญชีผู้รับผ่าน EasySlip ไม่ได้ กรุณาติดต่อสถาบันพร้อมสลิปเดิม อย่าเพิ่งโอนซ้ำค่ะ',
  time: 'เวลาโอนไม่ตรงกับช่วงของบิล กรุณาติดต่อสถาบันเพื่อตรวจสอบค่ะ',
  review: 'ไม่พบบิลที่ตรงกันเพียงรายการเดียว หรือบิลเปลี่ยนแล้ว กรุณาตรวจสอบกับสถาบันก่อนโอนเพิ่มค่ะ'
};

async function enqueueSlip(event) {
  if (!pilotIds().length) return;
  const { source, message, timestamp } = event;
  if (source?.type !== 'user' || !lineUserId.test(source.userId)
      || message?.type !== 'image' || message.contentProvider?.type !== 'line'
      || typeof message.id !== 'string' || !/^\d{1,32}$/.test(message.id) || !Number.isSafeInteger(timestamp)
      || timestamp < Date.now() - lifetime || timestamp > Date.now() + 60000) return;
  const family = await members(source.userId);
  if (!family.length) return;
  const range = { createdAt: { $lte: new Date(timestamp) } };
  let order = await Order.findOne({ recipient: source.userId, ...range }).sort({ createdAt: -1 }).lean();
  // Another linked adult may have paid from a forwarded QR. Never choose between children by amount.
  if (!order && family.length === 1) order = await Order.findOne({
    students: [family[0]._id], ...range
  }).sort({ createdAt: -1 }).lean();
  if (!order) {
    await LineSlipCheck.updateOne({ _id: message.id }, { $setOnInsert: {
      student: family[0]._id, recipient: source.userId, receivedAt: new Date(timestamp), retryKey: randomUUID(),
      state: 'reply', result: 'review'
    } }, { upsert: true });
    return;
  }
  for (const student of order.students) if (!await linked(student, source.userId)) return;
  try {
    await LineSlipCheck.updateOne({ _id: message.id }, { $setOnInsert: {
      student: order.students[0], students: order.students, order: order._id, month: order.month, recipient: source.userId, receivedAt: new Date(timestamp), retryKey: randomUUID()
    } }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000 || !error.keyPattern?._id) throw error;
  }
}

async function queueReply(job, result, session = null) {
  await LineSlipCheck.updateOne({ _id: job._id, state: 'queued' },
    { $set: { state: 'reply', result, availableAt: new Date() } }, { session });
}

async function processImage(job) {
  const quote = await Order.findById(job.order);
  if (!quote) return queueReply(job, 'review');
  const count = ms => LineSlipCheck.countDocuments({ recipient: job.recipient,
    receivedAt: { $gt: new Date(job.receivedAt - ms), $lte: job.receivedAt } });
  if (await count(600000) > 5 || await count(lifetime) > 15) return queueReply(job, 'limited');
  let outcome;
  try {
    const payload = await readSlip(job._id);
    if (!payload) return queueReply(job, 'unreadable');
    outcome = await verifySlip(payload, quote.amount, job.receivedAt.getTime());
  } catch {
    return queueReply(job, 'unavailable');
  }
  if (outcome.result !== 'verified') return queueReply(job, outcome.result);
  try {
    await settle(job, outcome);
  } catch (error) {
    if (error.code === 11000 && error.keyPattern?.transaction) return queueReply(job, 'duplicate');
    throw error;
  }
}

async function runSlipChecks() {
  if (!pilotIds().length) return;
  for (let count = 0; count < 12; count++) {
    const job = await LineSlipCheck.findOneAndUpdate({
      student: { $in: pilotIds() }, state: { $in: ['queued', 'reply'] }, availableAt: { $lte: new Date() }
    }, { $set: { availableAt: new Date(Date.now() + 60000) }, $inc: { attempts: 1 } },
    { sort: { availableAt: 1 }, new: true }).lean();
    if (!job) break;
    if (job.attempts > 6 || Date.now() - job.receivedAt > 23 * 3600000 || !await linked(job.student, job.recipient)) {
      await LineSlipCheck.updateOne({ _id: job._id }, { $set: { state: 'stopped' } });
    } else if (job.state === 'queued') {
      await processImage(job);
    } else if (await send(job.recipient, job.retryKey, responses[job.result] ||
        'ส่งรูปเกินจำนวนที่กำหนด กรุณาติดต่อเจ้าหน้าที่ ไม่ต้องโอนซ้ำ').catch(() => false)) {
      await LineSlipCheck.updateOne({ _id: job._id }, { $set: { state: 'sent' } });
    }
  }
  await flushNotices();
}

module.exports = { enqueueSlip, runSlipChecks };
