const mongoose = require('mongoose');
const { Schema } = mongoose;
const { ObjectId } = Schema.Types;

// A single replaceable guardian invitation for each student. Never store the bearer token.
const family = new Schema({
  _id: ObjectId, guardian: { type: String, index: true }, invite: { type: String, unique: true, sparse: true },
  expires: Date, payers: [String],
  audit: [{ _id: false, at: { type: Date, default: Date.now }, action: String, staff: ObjectId, line: String }]
});
const order = new Schema({
  recipient: String, students: [ObjectId], quotes: [{ type: ObjectId, ref: 'TuitionQuote' }],
  month: String, amount: Number, until: Date, cancelledAt: Date, createdAt: { type: Date, default: Date.now }
});
order.index({ students: 1, month: 1, until: 1 });
order.index({ recipient: 1, createdAt: -1 });
const notice = new Schema({
  _id: String, recipient: String, student: ObjectId, manager: ObjectId, text: String,
  url: String, reminder: String, retryKey: String, due: { type: Date, default: Date.now }, attempts: { type: Number, default: 0 },
  sent: Boolean, createdAt: { type: Date, default: Date.now }
});
notice.index({ sent: 1, due: 1 });
module.exports = {
  Family: mongoose.model('LineFamily', family),
  Order: mongoose.model('LineOrder', order),
  Notice: mongoose.model('LineNotice', notice)
};
