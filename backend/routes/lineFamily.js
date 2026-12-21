const mongoose = require('mongoose');
const { randomBytes, createHash } = require('crypto');
const QRCode = require('qrcode');
const { Family, Order } = require('../models/LineFamily');
const Check = require('../models/LineSlipCheck');
const LineConnection = require('../models/LineConnection');
const User = require('../models/User');
const { sendResponse } = require('../utils/helpers');
const { verifyIdentity, verifyFriendship, observeFriendship } = require('../services/lineService');
const { familyEnabled, familyStudent, tuitionLink, pilotIds, fail, label } = require('../services/linePilot');
const { checkout, displayOrder, overview } = require('../services/lineBillService');
const { decide } = require('../services/lineSettlement');

const hash = key => createHash('sha256').update(key).digest('hex');
const success = (res, data) => sendResponse(res, 200, true, data, 'สำเร็จ');
const activeStaff = async req => {
  if (!familyEnabled() || !await User.exists({ _id: req.user.id, role: { $in: ['admin','manager'] }, isActive: true })) {
    fail('ไม่มีสิทธิ์ใช้งาน', 403);
  }
};

module.exports = (router, staff, handle) => {
  router.post('/family/invite', staff, handle(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    await activeStaff(req);
    const id = req.body.student || req.user.id;
    const manager = id === req.user.id;
    if (!manager && (!familyStudent(id) || !await User.exists({ _id: id, role: 'student', isActive: true }))) {
      fail('ไม่พบนักเรียนที่เปิดใช้งานหรือไม่มีสิทธิ์เชื่อมต่อ', 403);
    }
    const family = await Family.findById(id);
    const current = manager ? await LineConnection.findOne({ manager: id }) : family?.guardian;
    if (req.body.revoke === true) {
      await mongoose.connection.transaction(async session => {
        if (current && manager) await LineConnection.updateOne({ _id: current._id, manager: id }, { $unset: { manager: 1 } }, { session });
        const old = await Family.findByIdAndUpdate(id, {
          $unset: { guardian: 1, invite: 1, expires: 1 },
          $push: { audit: { action: 'revoke', staff: req.user.id } }
        }, { session });
        if (old?.guardian) await LineConnection.updateOne({ _id: old.guardian }, { $inc: { guardianships: -1 } }, { session });
      });
      return success(res, { linked: false });
    }
    if (req.body.removePayer && !manager) {
      const payer = family?.payers.find(value => value.slice(-12) === req.body.removePayer);
      if (!payer) fail('ไม่พบบัญชีที่ต้องการยกเลิก');
      await Family.updateOne({ _id: id }, {
        $pull: { payers: payer }, $push: { audit: { action: 'removePayer', staff: req.user.id } }
      });
      family.payers.pull(payer);
    }
    if (current || req.body.issue !== true) {
      const payers = [];
      for (const payer of family?.payers || []) {
        const check = await Check.findOne({ students: id, payer }).sort({ paidAt: -1 });
        payers.push({ id: payer.slice(-12), bank: check?.bank, date: check?.paidAt });
      }
      return success(res, { linked: !!current, payers });
    }
    const key = randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 600000);
    await Family.updateOne({ _id: id, guardian: { $exists: false } }, {
      $set: { invite: hash(key), expires }, $push: { audit: { staff: req.user.id, action: manager ? 'staff' : 'issue' } }
    }, { upsert: true });
    const url = new URL(tuitionLink());
    url.searchParams.set('guardianInvite', key);
    success(res, { image: await QRCode.toDataURL(url.href, { width: 400 }), expires });
  }));

  router.post('/family', handle(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!familyEnabled()) fail('ยังไม่เปิดการเชื่อมต่อ LINE ผู้ปกครอง', 404);
    const { idToken, accessToken, invite, action, month, students, amount, orderId } = req.body;
    const recipient = await verifyIdentity(idToken);
    if (!recipient) fail('กรุณาเข้าสู่ระบบ LINE ใหม่', 403);
    if (invite) {
      if (typeof invite !== 'string' || !/^[a-f0-9]{64}$/.test(invite)) fail('QR ไม่ถูกต้อง', 400);
      const filter = { invite: hash(invite), expires: { $gt: new Date() } };
      const family = await Family.findOne(filter);
      const user = family && await User.findOne({ _id: family._id, isActive: true });
      const manager = family?.audit.at(-1)?.action === 'staff';
      if (!user || (manager ? !['admin','manager'].includes(user.role) : user.role !== 'student' || !familyStudent(user._id))) {
        fail('QR หมดอายุหรือถูกใช้แล้ว กรุณาขอ QR ใหม่');
      }
      if (action !== 'accept') return success(res, { name: label(user), manager });
      const now = Date.now();
      if (!await verifyFriendship(recipient, accessToken)) fail('กรุณาเพิ่มเพื่อน LINE OA ของสถาบันก่อนยืนยัน', 403);
      await observeFriendship(recipient, true, now);
      await mongoose.connection.transaction(async session => {
        const link = await LineConnection.updateOne({ _id: recipient, friend: true,
          student: { $exists: false }, manager: { $exists: false }, ...(manager && { guardianships: { $not: { $gt: 0 } } })
        }, manager ? { $set: { manager: user._id } } : { $inc: { guardianships: 1 } }, { session });
        if (!link.matchedCount) fail('LINE นี้ถูกผูกกับอีกบทบาทแล้ว');
        const updated = await Family.updateOne({ ...filter, expires: { $gt: new Date() }, _id: user._id }, {
          ...(!manager && { $set: { guardian: recipient } }), $unset: { invite: 1, expires: 1 },
          $push: { audit: { action: 'accept', line: hash(recipient) } }
        }, { session });
        if (!updated.matchedCount) fail('QR ถูกใช้หรือยกเลิกแล้ว');
      });
      return success(res, { accepted: true, manager });
    }
    const slips = pilotIds().length > 0;
    if (!slips && (action === 'pay' || action === 'cancel')) fail('ยังไม่เปิดชำระผ่านสลิปใน LINE', 403);
    if (action === 'pay') {
      const order = await checkout(recipient, month, students, amount);
      if (!order) fail('สถานะบิลเปลี่ยน กรุณาตรวจสอบอีกครั้ง');
      return success(res, { order });
    }
    if (action === 'cancel') {
      if (!mongoose.isObjectIdOrHexString(orderId)) fail('บิลไม่ถูกต้อง', 400);
      await Order.updateOne({ _id: orderId, recipient, until: { $gt: new Date() } },
        { $set: { until: new Date(), cancelledAt: new Date() } });
    }
    const link = await LineConnection.findById(recipient);
    const guardian = !!link?.guardianships;
    if (guardian && !link.friend) fail('กรุณาเพิ่มเพื่อนหรือปลดบล็อก LINE ของสถาบันก่อนดูยอดค่าเรียน', 403);
    const children = guardian || slips ? await overview(recipient, month) : [];
    const active = slips && await Order.findOne({ recipient, until: { $gt: new Date() } });
    success(res, { children, guardian, order: await displayOrder(active) });
  }));

  router.get('/family/checks/:id/image', staff, handle(async (req, res) => {
    await activeStaff(req);
    const check = await Check.exists({ _id: req.params.id, result: { $in: ['pending', 'excess'] },
      student: { $in: pilotIds() } });
    if (!check) fail('ไม่พบรายการ', 404);
    res.set('Cache-Control', 'no-store');
    const image = await require('../services/easySlipService').previewSlip(req.params.id);
    success(res, 'data:image/jpeg;base64,' + image.toString('base64'));
  }));
  router.get('/family/checks', staff, handle(async (req, res) => {
    await activeStaff(req);
    const jobs = await Check.find({ student: { $in: pilotIds() }, result: { $in: ['pending','excess'] } })
      .select('students month paidAt receivedAt amount result reason bank excess transaction order')
      .populate({ path: 'students', model: User, select: 'nickname firstName' })
      .populate({ path: 'order', select: 'quotes', populate: { path: 'quotes', select: 'student items.amount' } })
      .sort({ receivedAt: 1 }).lean();
    success(res, jobs);
  }));
  router.post('/family/checks/:id', staff, handle(async (req, res) => {
    await activeStaff(req);
    if (!pilotIds().length) fail('ยังไม่เปิดตรวจสลิป', 403);
    await decide(req.params.id, req.user.id, req.body.action, req.body.note);
    success(res, null);
  }));
};
