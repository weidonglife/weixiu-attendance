// 特休計算（純計算，不連資料庫）
//   網站（common.js）和 LINE 通知服務（每天下載這個檔案來算特休提醒）共用同一份，避免兩套算法不一致
//   注意：這個檔案不能 import 任何東西，也只能用一般 JavaScript 語法（通知服務會直接執行它）
export function parseD(s) { const [y, m, d] = s.split("-").map(Number); return { y, m, d }; }
export function fmtD(y, m, d) { return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`; }
export function addDays(s, n) {
  const { y, m, d } = parseD(s);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return fmtD(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}
export function addMonths(s, n) {
  const { y, m, d } = parseD(s);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12), nm = total % 12 + 1;
  const dim = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return fmtD(ny, nm, Math.min(d, dim));
}
export function isPart(u) { return !!u && u.empType === "part"; }
export const ACTIVE_STATUS = ["pending_agent", "agent_declined", "pending_supervisor", "pending_admin", "approved"];
export const HOURS_PER_DAY = 8;
// 特休：依勞基法第 38 條，以到職日（週年制）計算目前這一年度的天數與期間
export function annualEntitlement(hireDate, onDate) {
  if (!hireDate) return null;
  const sixMonths = addMonths(hireDate, 6);
  if (onDate < sixMonths) return { start: null, end: sixMonths, days: 0 };
  let k = 6;
  while (k < 1200 && addMonths(hireDate, k + 1) <= onDate) k++;
  if (k < 12) return { start: sixMonths, end: addMonths(hireDate, 12), days: 3 };
  const y = Math.floor(k / 12);
  const days = y === 1 ? 7 : y === 2 ? 10 : y <= 4 ? 14 : y <= 9 ? 15 : Math.min(30, 15 + (y - 9));
  return { start: addMonths(hireDate, 12 * y), end: addMonths(hireDate, 12 * (y + 1)), days };
}
// 特休年度結算：users.annualSettle = { 年度起算日: { pay: 發給工資的時數, defer: 遞延到下一年度的時數, at, by } }
// 某年度的特休總額（含上一年度遞延過來的）、已休、未休
export function annualPeriodInfo(emp, reqs, start) {
  if (!emp || !emp.hireDate || !start) return null;
  const ent = annualEntitlement(emp.hireDate, start);
  if (!ent || ent.start !== start) return null;
  const part = isPart(emp);
  const base = part ? Number(emp.partAnnualHours) || 0 : ent.days * HOURS_PER_DAY;
  const prev = annualEntitlement(emp.hireDate, addDays(start, -1));
  const carry = prev && prev.start ? Number(((emp.annualSettle || {})[prev.start] || {}).defer) || 0 : 0;
  const pre = emp.preAnnualFrom === start ? Number(emp.preAnnualHours) || 0 : 0;
  const used = reqs.filter(r => r.kind === "leave" && r.leaveType === "annual" && ACTIVE_STATUS.includes(r.status)
    && r.startDate >= ent.start && r.startDate < ent.end).reduce((a, r) => a + (r.hours || 0), 0) + pre;
  const total = base + carry, unused = Math.max(0, total - used);
  const payOnly = Math.min(unused, Math.max(0, carry - used));   // 遞延過來沒休完的，不能再遞延，一定要發工資
  return { start: ent.start, end: ent.end, days: ent.days, base, carry, pre, used, total, unused, payOnly,
    deferrable: unused - payOnly, settle: (emp.annualSettle || {})[ent.start] || null, prevStart: prev ? prev.start : null };
}

// 補休：加班換得的時數 1 年內要休完（勞基法第 32-1 條，期限由勞資約定）
//   施行細則第 22-2 條：依加班先後順序補休；期限超過特休年度（本系統用到職週年制）末日者，以該年度末日為期限
export const COMP_MONTHS = 12;
export function compExpiry(date, hireDate) {
  const exp = addMonths(date, COMP_MONTHS);
  const ent = hireDate ? annualEntitlement(hireDate, date) : null;
  return ent && ent.end && ent.end < exp ? ent.end : exp;   // exp＝當天起就不能再用
}
// 到期補休的發給期限：補休期限末日（exp 前一天）起 30 日內（或次一工資給付日）
export function compPayDeadline(exp) { return addDays(exp, 29); }
// paid：users.compSettle＝{ 加班申請 id: { hours, payDate, at, by, byName } }，已折發工資的到期補休
export function compLots(reqs, today, hireDate, paid = {}) {
  const active = r => ACTIVE_STATUS.includes(r.status);
  const lots = reqs.filter(r => r.kind === "overtime" && r.comp === "comp" && r.status === "approved")
    .map(r => ({ id: r.id, date: r.date, exp: compExpiry(r.date, hireDate), hours: r.hours || 0, left: r.hours || 0 }))
    .sort((x, y) => x.date.localeCompare(y.date) || x.exp.localeCompare(y.exp));
  const uses = reqs.filter(r => r.kind === "leave" && r.leaveType === "comp" && active(r))
    .sort((x, y) => x.startDate.localeCompare(y.startDate));
  const short = {};
  for (const u of uses) {
    let need = u.hours || 0;
    for (const l of lots) {
      if (need <= 0) break;
      if (l.left <= 0 || l.exp <= u.startDate) continue;   // 請假那天已經到期的不能用
      if (l.date > u.startDate) continue;                    // 請假日之後才加班換得的補休，不能拿來抵這次請假
      const t = Math.min(need, l.left); l.left -= t; need -= t;
    }
    if (need > 0) short[u.id] = need;
  }
  for (const l of lots) {                                   // 已折發工資的到期補休：不再列為未處理
    const p = paid && paid[l.id];
    if (p) { l.paid = p; l.left = Math.max(0, l.left - (Number(p.hours) || 0)); }
  }
  const paidLots = lots.filter(l => l.paid);
  const expiredLots = lots.filter(l => l.left > 0 && l.exp <= today);
  const live = lots.filter(l => l.left > 0 && l.exp > today);
  return {
    lots, short, paidLots,
    expired: expiredLots.reduce((a, l) => a + l.left, 0), expiredLots,
    left: live.reduce((a, l) => a + l.left, 0),
    next: live[0] ? { exp: live[0].exp, hours: live.filter(l => l.exp === live[0].exp).reduce((a, l) => a + l.left, 0) } : null
  };
}

// 補休到期改發加班費：沒休完的時數落在加班的哪一段（勞基法第 24 條）
//   先用掉的時數算加班的前段，沒休完的算後段（費率較高，對員工有利）
//   kind：weekday＝平日、rest＝休息日、off＝例假或國定假日（依第 39、40 條另計）
export function otPayBuckets(kind, total, unused) {
  const used = Math.max(0, (Number(total) || 0) - (Number(unused) || 0));
  const segs = kind === "weekday" ? [[2, "前 2 小時（1⅓ 倍）"], [Infinity, "第 3 小時起（1⅔ 倍）"]]
    : kind === "rest" ? [[2, "前 2 小時（1⅓ 倍）"], [8, "第 3–8 小時（1⅔ 倍）"], [Infinity, "第 9 小時起（2⅔ 倍）"]]
    : [[Infinity, "例假／國定假日（加倍發給）"]];
  const out = []; let from = 0;
  for (const [to, label] of segs) {
    const a = Math.max(from, used), b = Math.min(to, Number(total) || 0);
    if (b > a) out.push([label, Math.round((b - a) * 100) / 100]);
    from = to;
  }
  return out;
}
