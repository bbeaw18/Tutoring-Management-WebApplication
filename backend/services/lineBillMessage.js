const currency = new Intl.NumberFormat('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const monthLabel = new Intl.DateTimeFormat('th-TH', { month: 'long', year: 'numeric', timeZone: 'Asia/Bangkok' });
const navy = '#193573';
const muted = '#536481';
const text = (value, options = {}) => ({ type: 'text', text: value, wrap: true, color: navy, ...options });
const row = (left, right) => ({
  type: 'box', layout: 'horizontal', spacing: 'md',
  contents: [text(left, { color: muted, size: 'sm' }), text(right, { align: 'end', size: 'sm', flex: 0 })]
});

// Keep names and amounts out of notification previews.
function billMessage({ month, uri, items, trial = false, slip = true, viewOnly = false }) {
  const period = monthLabel.format(new Date(month + '-01T00:00:00+07:00'));
  const due = new Date(month + '-01T00:00:00Z');
  due.setUTCMonth(due.getUTCMonth() + 1, 5);
  const amount = currency.format(items.reduce((sum, item) => sum + item.amount, 0));
  const details = items.length > 5
    ? [row('นักเรียน', items.length + ' คน')]
    : items.map(item => row(item.name, '฿' + currency.format(item.amount)));
  const note = trial ? 'ทดสอบโอนเงินจริงเข้าบัญชีผู้พัฒนา กรุณาตรวจชื่อผู้รับก่อนโอน'
    : viewOnly ? 'ชำระและแจ้งโอนผ่านบัญชีนักเรียน KMS'
    : items.length > 1 ? 'เลือกชำระรายคนหรือชำระรวมได้ในหน้าถัดไป'
    : slip ? 'หลังโอน ส่งรูปสลิปกลับในแชทนี้' : 'หลังโอน กดแจ้งว่าโอนแล้วใน KMS';
  return {
    type: 'flex', altText: 'Know More Sci • ' + (trial ? 'บิลทดสอบ' : 'ใบแจ้งค่าเรียน') + ' ' + period,
    contents: {
      type: 'bubble',
      header: {
        type: 'box', layout: 'vertical', backgroundColor: navy, paddingAll: '20px', spacing: 'sm',
        contents: [
          text('Know More Sci', { color: '#F9C6E3', weight: 'bold', size: 'sm' }),
          text(trial ? 'บิลทดสอบค่าเรียน' : 'ใบแจ้งค่าเรียน', { color: '#FBFCFF', weight: 'bold', size: 'xl' })
        ]
      },
      body: {
        type: 'box', layout: 'vertical', spacing: 'md', paddingBottom: '4px',
        contents: [
          row('รอบเดือน', period),
          ...(!trial ? [row('กำหนดชำระ', '5 ' + monthLabel.format(due))] : []),
          ...details,
          { type: 'separator', color: '#D8E1F0', margin: 'lg' },
          text('ยอดชำระรวม', { color: muted, size: 'sm', margin: 'lg' }),
          text('฿' + amount, { size: 'xxl', weight: 'bold', margin: 'xs' }),
          text(note, { size: 'sm', color: muted })
        ]
      },
      footer: {
        type: 'box', layout: 'vertical', paddingAll: '18px',
        contents: [{ type: 'button', style: 'primary', color: '#1E3F80',
          action: { type: 'uri', label: viewOnly ? 'ดูยอดค่าเรียน' : 'ชำระเงิน', uri } }]
      }
    }
  };
}

module.exports = { billMessage };
