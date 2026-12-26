// An invented paystub, as positioned text and as a small PDF. No real figures.
'use strict';

// [text, x, y] on a 612 × 792 page, y measured down from the top. 10pt Courier:
// every character is 6 points wide, so a right-aligned number ends at x2.
const W = 6;
const right = (t, x2, y) => [t, x2 - t.length * W, y];
const row = (label, y, cur, ytd) => [[label, 40, y], right(cur, 300, y), right(ytd, 400, y)];

const STUB = [
  ['Example Widgets LLC', 40, 40],
  ['Pay Date:', 330, 60], ['08/14/26', 420, 60],
  ['Pay Frequency', 330, 80], ['Bi-Weekly', 330, 94],
  ['Earnings', 40, 120], ['Amount', 264, 120], ['Year-to-Date', 328, 120],
  ...row('Regular', 134, '4,000.00', '66,000.00'),
  ...row('Bonus', 148, '0.00', '2,000.00'),
  ['Deduction', 40, 180], ['Amount', 264, 180], ['Year-to-Date', 328, 180],
  ...row('401(K) Deferral', 194, '400.00', '6,800.00'),
  ...row('401K Participant', 208, '50.00', '850.00'), ['Loan', 40, 219],
  ...row('ROTH 401(K)', 233, '100.00', '1,700.00'),
  ...row('Dental Insurance', 247, '20.00', '340.00'),
  ...row('HSA', 261, '50.00', '850.00'),
  ...row('Opt Out Medical', 275, '-40.00', '-680.00'),
  ...row('Union dues', 289, '10.00', '170.00'),
  ['Contribution', 40, 320], ['Amount', 264, 320], ['Year-to-Date', 328, 320],
  ...row('Match 401K', 334, '160.00', '2,720.00'),
  ['Gross', 130, 380], ['Fed Tax', 200, 380], ['Soc Sec', 280, 380], ['Medicare', 360, 380], ['State Tax', 440, 380],
  ['Current', 40, 394], right('4,000.00', 172, 394), right('400.00', 250, 394), right('246.14', 330, 394), right('57.57', 410, 394), right('150.00', 500, 394),
  ['Year-to-Date', 40, 408], right('68,000.00', 172, 408), right('7,000.00', 250, 408), right('4,184.38', 330, 408), right('978.61', 410, 408), right('2,600.00', 500, 408),
];
const items = (list) => list.map(([str, x, y]) => ({ str, x, y, w: str.length * W }));

const pdf = (list) => {
  const esc = (t) => t.replace(/([\\()])/g, '\\$1');
  const stream = `BT /F1 10 Tf ${list.map(([t, x, y]) => `1 0 0 1 ${x} ${792 - y} Tm (${esc(t)}) Tj`).join('\n')} ET`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 4 0 R >> >> >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let out = '%PDF-1.4\n';
  const at = objects.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return p; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map(p => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}`
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
};

// An invented W-2: the IRS wording in each box, the amount beneath it.
const box = (label, value, x, y) => [[label, x, y], [value, x + 20, y + 13]];
const W2 = [
  ['Form W-2 Wage and Tax Statement 2025', 40, 30],
  ["c Employer's name, address, and ZIP code", 40, 60], ['Example Widgets LLC', 44, 73], ['12 Sample Road, Anytown AL 35000', 44, 86],
  ...box('1 Wages, tips, other comp.', '120,000.00', 300, 60), ...box('2 Federal income tax withheld', '14,000.00', 430, 60),
  ...box('3 Social security wages', '125,000.00', 300, 90), ...box('4 Social security tax withheld', '7,750.00', 430, 90),
  ...box('5 Medicare wages and tips', '125,000.00', 300, 120), ...box('6 Medicare tax withheld', '1,812.50', 430, 120),
  ...box('12a See instructions for box 12', '5,000.00', 430, 150), ['D', 432, 163],
  ...box('16 State wages', '119,000.00', 200, 200), ...box('17 State income tax', '4,400.00', 300, 200), ...box('19 Local income tax', '600.00', 430, 200),
];

module.exports = { STUB, W2, items, pdf, right };
