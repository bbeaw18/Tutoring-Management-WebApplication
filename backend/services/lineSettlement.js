const mongoose = require('mongoose');
const Payment = require('../models/Payment');
const Notification = require('../models/Notification');
const Check = require('../models/LineSlipCheck');
const { Family, Order } = require('../models/LineFamily');
const { serialize, linked, fail } = require('./linePilot');
const { getTuition, quoteMatches, total } = require('./tuitionService');
const { notifyStudent, notifyStaff, balance } = require('./lineNotices');

async function inspect(order, job, session) {
  let due = 0, changed = false, full = false;
  const families = [];
  for (const q of order.quotes) {
    const rows = await getTuition(q.student, { month: order.month, ignoreLine: true }, session);
    due += total(rows);
    changed ||= !!q.paymentIds.length || !quoteMatches(q, rows);
    const family = await Family.findById(q.student).session(session);
    families.push(family);
    full ||= !!family && family.payers.length >= 2 && !family.payers.includes(job.payer);
  }
  const conflict = await Check.exists({ _id: { $ne: job._id }, students: { $in: order.students },
    month: order.month, result: { $in: ['pending', 'excess'] } }).session(session);
  const pending = await Payment.exists({ student: { $in: order.students }, status: 'pending',
    $or: [{ paymentMonth: order.month }, { paymentMonth: null }] }).session(session);
  const reason = pending || conflict ? 'มีรายการอื่นรอตรวจสอบ' : changed ? 'ยอดหรือคลาสเปลี่ยนแล้ว'
    : order.recipient !== job.recipient ? 'ผู้ส่งสลิปไม่ได้เปิดบิลเอง'
    : job.amount !== order.amount ? 'ยอดโอนไม่ตรงกับบิล'
    : job.paidAt < new Date(order.createdAt.getTime() - 1000) || job.paidAt > order.until
      ? 'โอนนอกช่วงเปิด QR' : job.receivedAt - job.paidAt > 3600000 ? 'ส่งสลิปเกิน 1 ชั่วโมง'
      : !job.payer ? 'ข้อมูลบัญชีต้นทางไม่เพียงพอ' : full ? 'บัญชีต้นทางเกิน 2 บัญชี' : '';
  return { due, changed, families, reason, conflict: pending || conflict };
}

async function record(job, order, inspection, session, manager) {
  job.result = 'paid';
  for (const [i, q] of order.quotes.entries()) {
    const payments = await Payment.insertMany(q.items.map(item => ({
      student: q.student, schedule: item.schedule, course: item.course, paymentType: 'monthly', paymentMonth: q.month,
      amount: item.amount, tuitionQuote: q._id, transactionRef: job.transaction, method: 'promptpay',
      status: 'confirmed', confirmedBy: manager, lineSlipId: job._id, note: 'LINE / EasySlip'
    })), { session });
    q.paymentIds = payments.map(p => p._id);
    await q.save({ session });
    const family = inspection.families[i];
    const added = job.payer && !family?.payers.includes(job.payer) && (family?.payers.length || 0) < 2;
    if (added) await Family.updateOne({ _id: q.student }, { $addToSet: { payers: job.payer } }, { session, upsert: true });
    const message = '✅ ' + (manager ? 'เจ้าหน้าที่ยืนยันแล้ว ' : '') + 'ชำระเงินสำเร็จ ' +
      total(q.items).toFixed(2) + ' บาท ' + await balance(q.student, q.month, session) +
      (added ? '\nบันทึกบัญชีผู้โอนใหม่ หากไม่รู้จักรายการนี้ กรุณาติดต่อเจ้าหน้าที่' : '');
    await Notification.create([{ recipient: q.student, type: 'payment', title: 'ชำระเงินสำเร็จ',
      message, relatedId: payments[0]._id }], { session });
    await notifyStudent('paid:' + job._id, q.student, q.month, message, session, job.recipient);
  }
}

// LINE delivers an image after the transfer, sometimes after the next child was selected.
// Resolve against the bank timestamp inside the same transaction as the payment.
async function transferOrder(job, verified, session) {
  const original = await Order.findById(job.order).session(session);
  if (original.recipient !== job.recipient) return original;
  // Some banks report whole seconds. Only widen the window for those timestamps.
  const resolution = verified.paidAt.getMilliseconds() === 0 ? 999 : 0;
  const possible = await Order.find({
    recipient: job.recipient, amount: verified.amount, until: { $gte: verified.paidAt },
    createdAt: { $lte: new Date(Math.min(job.receivedAt.getTime(), verified.paidAt.getTime() + resolution)) }
  }).sort({ createdAt: -1 }).limit(2).session(session);
  if (possible.length > 1) {
    const [a, b] = possible;
    if (a.month !== b.month || String(a.students) !== String(b.students)) {
      job.reason = 'มีหลายบิลยอดเท่ากันในช่วงเวลาโอน กรุณาตรวจสอบนักเรียนก่อนยืนยัน';
    }
  }
  const selected = possible[0] || original;
  job.order = selected._id;
  job.student = selected.students[0];
  job.students = selected.students;
  job.month = selected.month;
  return selected;
}

async function settle(input, verified) {
  await Check.init();
  await mongoose.connection.transaction(async session => {
    const job = await Check.findOne({ _id: input._id, state: 'queued' }).session(session);
    if (!job) return;
    const order = await transferOrder(job, verified, session);
    await serialize(job.students, session);
    await order.populate({ path: 'quotes', options: { session } });
    for (const id of job.students) if (!await linked(id, job.recipient, session)) {
      job.state = 'stopped';
      await job.save({ session });
      return;
    }
    if (await Check.exists({ transaction: verified.transaction }).session(session)
        || await Payment.exists({ transactionRef: verified.transaction, status: { $in: ['pending', 'confirmed'] } }).session(session)) {
      job.result = 'duplicate';
      job.state = 'reply';
      job.availableAt = new Date();
      await job.save({ session });
      return;
    }
    Object.assign(job, verified, { quote: order.quotes[0]._id, state: 'sent' });
    const inspection = await inspect(order, job, session);
    if (!inspection.reason && !job.reason) {
      await record(job, order, inspection, session);
    } else {
      job.excess = inspection.conflict || job.reason ? 0 : Math.max(0, job.amount - inspection.due);
      job.reason ||= inspection.reason;
      job.result = job.excess ? 'excess' : 'pending';
      const text = job.excess ? 'พบยอดชำระเกิน ' + (job.students.length === 1 ? job.excess + ' บาท ' : '') + 'กรุณาติดต่อ Manager ไม่ต้องโอนซ้ำ'
        : 'ได้รับสลิปแล้ว รอ Manager ยืนยัน กรุณาอย่าโอนซ้ำ';
      for (const student of job.students) {
        await notifyStudent(job.result + ':' + job._id, student, job.month, text, session, job.recipient);
      }
      await notifyStaff(job, text + ' • ' + job.reason, session);
    }
    await Order.updateMany({ students: { $in: job.students }, month: order.month, until: { $gt: new Date() } },
      { $set: { until: new Date() } }, { session });
    await job.save({ session });
  });
}

async function decide(id, manager, action, note) {
  if (!['approve', 'reject', 'refunded', 'credit'].includes(action) ||
      (action !== 'approve' && (typeof note !== 'string' || !note.trim() || note.length > 300))) fail('กรุณากรอกเหตุผลหรือหลักฐานการดำเนินการ', 400);
  await mongoose.connection.transaction(async session => {
    const job = await Check.findOne({ _id: id, result: { $in: ['pending', 'excess'] } }).session(session);
    if (!job) fail('รายการได้รับการตรวจสอบแล้ว');
    await serialize(job.students, session);
    const order = await Order.findById(job.order).populate('quotes').session(session);
    if (action === 'approve') {
      const inspection = await inspect(order, job, session);
      if (job.excess || inspection.changed || inspection.conflict || inspection.due !== job.amount
          || await Payment.exists({ transactionRef: job.transaction, status: { $ne: 'rejected' } }).session(session)) {
        fail('ยอดเปลี่ยนหรือมีรายการซ้ำ กรุณากระทบยอดก่อน');
      }
      await record(job, order, inspection, session, manager);
    } else {
      if (job.result === 'excess' && action === 'reject') fail('กรุณาบันทึกวิธีจัดการยอดเกิน');
      if (job.result !== 'excess' && action !== 'reject') fail('รายการนี้ไม่ใช่ยอดเกิน');
      if (job.result === 'excess') {
        const inspection = await inspect(order, job, session);
        if (inspection.conflict || inspection.due !== job.amount - job.excess) fail('ยอดเปลี่ยน กรุณาตรวจสอบอีกครั้ง');
        // Credit only the portion still due on the original classes. Never transfer credit to a new class.
        for (const [i, quote] of order.quotes.entries()) {
          const rows = await getTuition(quote.student, { month: job.month, ignoreLine: true }, session);
          if (!rows.length) continue;
          const items = quote.items.filter(item => rows.some(r => r.scheduleId.equals(item.schedule)));
          if (!quoteMatches({ items }, rows)) fail('คลาสหรือราคามีการเปลี่ยนแปลง กรุณากระทบยอดก่อน');
          const [remaining] = await require('../models/TuitionQuote').create([{
            student: quote.student, month: job.month, items, promptpayId: quote.promptpayId
          }], { session });
          await record(job, { quotes: [remaining] }, { families: [inspection.families[i]] }, session, manager);
        }
      }
      job.result = action === 'reject' ? 'rejected' : action;
      const text = action === 'reject' ? 'ไม่อนุมัติการชำระเงิน ' + note :
        action === 'credit' ? 'เจ้าหน้าที่บันทึกยอดเกินเป็นเครดิตแล้ว' : 'เจ้าหน้าที่บันทึกการคืนยอดเกินแล้ว';
      for (const student of job.students) await notifyStudent('decision:' + id, student, job.month,
        text + ' • ' + await balance(student, job.month, session), session, job.recipient);
    }
    Object.assign(job, { decision: action, resolvedBy: manager, resolvedAt: new Date(), note });
    await job.save({ session });
  });
}
module.exports = { settle, decide };
