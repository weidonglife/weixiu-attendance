// ===== 銷假（leaveCancels/{假單編號}）：員工端送出、主管／主官／管理員核准共用 =====
import { db, afterSupervisor, leaveListOf, ymOfStr, reqWhen } from "./common.js?v=28";
import {
  doc, writeBatch, serverTimestamp, Timestamp, arrayUnion
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const LB_KEYS = ["empId", "name", "company", "startDate", "endDate", "startHour", "endHour"];
const lbOf = r => Object.fromEntries(LB_KEYS.map(k => [k, r[k] ?? null]));

// 員工送出銷假（同一張假單之前的銷假已結束時，直接覆蓋成新的一張）
export async function submitCancel(me, r, route, { mode, reason, newPart }) {
  const data = {
    uid: me.uid, empId: me.empId, name: me.name, company: me.company,
    rid: r.id, mode, leaveType: r.leaveType,
    origHours: r.hours, origStartDate: r.startDate, origEndDate: r.endDate, origStartHour: r.startHour, origEndHour: r.endHour,
    newHours: mode === "full" ? 0 : newPart.hours,
    newStartDate: mode === "full" ? null : newPart.startDate, newEndDate: mode === "full" ? null : newPart.endDate,
    newStartHour: mode === "full" ? null : newPart.startHour, newEndHour: mode === "full" ? null : newPart.endHour,
    reason, ...route, createdAt: serverTimestamp()
  };
  const batch = writeBatch(db);
  batch.set(doc(db, "leaveCancels", r.id), data);
  await batch.commit();
}

// 員工撤回審核中的銷假
export async function withdrawCancel(c) {
  const batch = writeBatch(db);
  batch.update(doc(db, "leaveCancels", c.id || c.rid), { status: "cancelled", cancelledAt: serverTimestamp() });
  await batch.commit();
}

// 核准／駁回。step："sup"（直屬主管）、"final"（主官／副主官）、"admin"（管理員代核）
// 最後一關核准時，同一批把假單、請假一覽、看板改成銷假後的內容
export async function reviewCancel(c, { ok, step, me, role, note, approval }) {
  let status, upd;
  if (step === "sup") {
    status = !ok ? "rejected" : afterSupervisor(approval, me.empId, c.origHours);
    upd = { status, supBy: me.empId, supAt: serverTimestamp(), supNote: note };
  } else {
    status = ok ? "approved" : "rejected";
    upd = { status, finalBy: me.empId, finalAt: serverTimestamp(), finalNote: note, finalRole: step === "admin" ? "admin" : role };
  }
  const rid = c.id || c.rid;
  const batch = writeBatch(db);
  batch.update(doc(db, "leaveCancels", rid), upd);
  if (status === "approved") {
    const log = {
      at: Timestamp.now(), mode: c.mode, from: c.origHours, to: c.mode === "full" ? 0 : c.newHours,
      fromWhen: reqWhen({ kind: "leave", startDate: c.origStartDate, endDate: c.origEndDate, startHour: c.origStartHour, endHour: c.origEndHour }),
      by: me.empId, role: step === "sup" ? "sup" : step === "admin" ? "admin" : role, reason: c.reason || ""
    };
    const base = { empId: c.empId, name: c.name, company: c.company, kind: "leave", leaveType: c.leaveType };
    if (c.mode === "full") {
      batch.update(doc(db, "requests", rid), { status: "cancelled", cancelledAt: serverTimestamp(), cancelLog: arrayUnion(log) });
      batch.set(doc(db, "leaveList", rid), leaveListOf({
        ...base, hours: c.origHours, startDate: c.origStartDate, endDate: c.origEndDate,
        startHour: c.origStartHour, endHour: c.origEndHour, status: "cancelled"
      }));
      batch.delete(doc(db, "leaveBoard", rid));
    } else {
      const nr = { startDate: c.newStartDate, endDate: c.newEndDate, startHour: c.newStartHour, endHour: c.newEndHour };
      batch.update(doc(db, "requests", rid), { ...nr, hours: c.newHours, ym: ymOfStr(c.newStartDate), cancelLog: arrayUnion(log) });
      batch.set(doc(db, "leaveList", rid), leaveListOf({ ...base, ...nr, hours: c.newHours, status: "approved" }));
      batch.set(doc(db, "leaveBoard", rid), lbOf({ ...base, ...nr }));
    }
  }
  await batch.commit();
  return status;
}
