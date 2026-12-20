const axios = require('axios');
const { createHmac } = require('crypto');
const sharp = require('sharp');
const jsQR = require('jsqr');

// Decode locally. Never forward chat images or follow a user-supplied URL.
async function downloadSlip(messageId) {
  const response = await axios.get('https://api-data.line.me/v2/bot/message/' + messageId + '/content', {
    headers: { Authorization: 'Bearer ' + process.env.LINE_MESSAGING_CHANNEL_ACCESS_TOKEN },
    timeout: 8000, maxRedirects: 0, responseType: 'arraybuffer', maxContentLength: 8 * 1024 * 1024
  });
  return response.data;
}

async function previewSlip(messageId) {
  const image = await downloadSlip(messageId);
  return sharp(image, { limitInputPixels: 16_000_000 }).rotate()
    .resize({ width: 1000, withoutEnlargement: true }).jpeg().toBuffer();
}

async function readSlip(messageId) {
  const image = await downloadSlip(messageId);
  try {
    const input = sharp(image, { limitInputPixels: 16_000_000 });
    const meta = await input.metadata();
    if (!['jpeg', 'png'].includes(meta.format) || meta.pages > 1) return null;
    const { data, info } = await input.rotate().resize({
      width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true
    }).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const payload = jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data;
    // Thai bank mini QR, Verify Pay Slip API ID 000001. A payment QR isn't a receipt.
    return payload && payload.length <= 128 && /^00\d{2}0006000001[\x20-\x7e]+$/.test(payload) ? payload : null;
  } catch {
    return null;
  }
}

const digits = value => typeof value === 'string' && /^[\d -]+$/.test(value)
  ? value.replace(/[ -]/g, '') : '';

// A mobile PromptPay slip may carry only a masked proxy, without receiver.bank.
// Never accept the mask alone. EasySlip must return the full registered destination.
function matchesReceiver(matched, receiver) {
  const bank = process.env.EASYSLIP_BANK_CODE;
  const number = digits(matched?.bankNumber);
  if (!number || !receiver) return false;
  if (number === digits(process.env.BANK_ACCOUNT_NUMBER) && bank &&
      matched?.bank?.code === bank && receiver.bank?.id === bank) return true;
  const proxy = receiver.account?.proxy;
  if (proxy?.type !== 'MSISDN' || typeof proxy.account !== 'string'
      || number !== digits(process.env.PROMPTPAY_ID) || !/^0[689]\d{8}$/.test(number)) return false;
  const mask = proxy.account.replace(/[ -]/g, '');
  return /^[\dxX*]{10}$/.test(mask) && mask.replace(/\D/g, '').length >= 4 &&
    [...mask].every((c, i) => /[xX*]/.test(c) || c === number[i]);
}

async function verifySlip(payload, amount, until) {
  const response = await axios.post('https://api.easyslip.com/v2/verify/bank', {
    payload, matchAccount: true, matchAmount: amount, checkDuplicate: true
  }, {
    headers: { Authorization: 'Bearer ' + process.env.EASYSLIP_API_KEY },
    maxRedirects: 0, timeout: 12000, maxContentLength: 64 * 1024, validateStatus: () => true
  });
  const body = response.data;
  if (response.status !== 200 || body?.success !== true || !body.data) {
    return { result: body?.error?.code === 'SLIP_NOT_FOUND' ? 'unverified' : 'unavailable' };
  }
  const { matchedAccount, isDuplicate, rawSlip, amountInSlip, isAmountMatched } = body.data;
  if (isDuplicate === true) return { result: 'duplicate' };
  const transRef = rawSlip?.transRef;
  if (isDuplicate !== false || rawSlip?.payload !== payload || rawSlip?.countryCode !== 'TH'
      || typeof transRef !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(transRef)) {
    return { result: 'unverified' };
  }
  if (!matchesReceiver(matchedAccount, rawSlip.receiver)) {
    return { result: 'receiver' };
  }
  if (typeof isAmountMatched !== 'boolean' || isAmountMatched !== (amountInSlip === amount)
      || !Number.isFinite(amountInSlip) || amountInSlip <= 0 || rawSlip.amount?.amount !== amountInSlip) {
    return { result: 'amount' };
  }
  const time = typeof rawSlip.date === 'string' ? Date.parse(rawSlip.date) : NaN;
  if (!Number.isFinite(time) || time > until + 60000) return { result: 'time' };
  const sender = rawSlip.sender;
  const bankCode = sender?.bank?.id;
  const number = sender?.account?.bank?.account?.replace?.(/[ -]/g, '').toLowerCase();
  const name = sender?.account?.name?.th || sender?.account?.name?.en;
  // A mask and name are a matching hint, never proof of account ownership.
  const usable = /^\d{3}$/.test(bankCode) && /^[0-9x]{8,20}$/.test(number)
    && number.replace(/x/g, '').length >= 4 && typeof name === 'string' && name.trim().length > 2;
  const payer = usable ? createHmac('sha256', process.env.LINE_PAYER_SECRET || process.env.JWT_SECRET)
    .update(JSON.stringify(['payer', bankCode, number, name.trim().normalize().toLowerCase()])).digest('hex') : undefined;
  return { result: 'verified', transaction: transRef, paidAt: new Date(time), amount: amountInSlip, payer,
    bank: usable ? bankCode + ' ••' + number.slice(-2) : undefined };
}

module.exports = { readSlip, verifySlip, previewSlip };
