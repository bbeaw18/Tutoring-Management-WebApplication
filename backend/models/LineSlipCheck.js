const mongoose = require('mongoose');

// One inbox entry per LINE message, one bank transaction across all students.
// No image, raw QR, bank account or EasySlip response is retained.
const schema = new mongoose.Schema({
  _id: String,
  student: { type: mongoose.Schema.Types.ObjectId, required: true },
  recipient: { type: String, required: true },
  receivedAt: { type: Date, required: true },
  state: { type: String, enum: ['queued', 'reply', 'sent', 'stopped'], default: 'queued' },
  availableAt: { type: Date, default: Date.now },
  retryKey: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  result: String,
  students: [mongoose.Schema.Types.ObjectId],
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'LineOrder' },
  month: String,
  reason: String,
  payer: String,
  bank: String,
  excess: Number,
  decision: String,
  resolvedBy: mongoose.Schema.Types.ObjectId,
  resolvedAt: Date,
  note: String,
  transaction: { type: String, unique: true, sparse: true },
  paidAt: Date,
  amount: Number,
  quote: { type: mongoose.Schema.Types.ObjectId, ref: 'TuitionQuote' }
});
schema.index({ state: 1, availableAt: 1 });
schema.index({ students: 1, month: 1, result: 1 });

module.exports = mongoose.model('LineSlipCheck', schema);
