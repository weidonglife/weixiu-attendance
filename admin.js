// 管理後台
import {
  firebaseConfig, auth, db, loginWithEmpId, logout, normEmpId, validEmpId, EMPID_RULE, COMPANY_LIST, makeEmail,
  fmtTime, ymOf, ymdOf, ymdToInput, inputToYmd, summarizeDay, tagsHtml, MODE_LABEL, TYPE_LABEL,
  getPosition, DEFAULT_RADIUS, esc, errMsg, showMsg, hideMsg,
  todayStr, toHolidayMap, isOffDay, offDayLabel, buildLeaveMap, computeBalances, fmtHours,
  LEAVE_LABEL, STATUS_INFO, reqTitle, reqWhen, reqSortKey,
  computeMonthReport, leaveBalanceOverview, fmtTimeSec, OT_COMP_LABEL,
  isPart, EMP_TYPE_LABEL, closureWins, closureOf, closureText, notify, callNotify, NOTIFY_URL, annualEntitlement, workMinutes, FULLTIME_YEAR_HOURS, addMonths, HOURS_PER_DAY,
  normApproval, topRole, TOP_LABEL, PENDING, needsAgent, stageText, reviewNotes, approvedByText, leaveListOf, LL_KEYS, LL_DAYS, addDays, timelineHtml, fmtStamp, finalApprover, annualPeriodInfo, compLots, compPayDeadline, cancelText, otPayBuckets, weekdayOf
} from "./common.js?v=30";
import { reviewCancel } from "./cancel.js?v=3";
import { startCalendar } from "./calendar.js?v=21";
import { resetPassword, resetDevice, rehire } from "./acct.js?v=5";
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, onAuthStateChanged, createUserWithEmailAndPassword, signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  doc, getDoc, setDoc, updateDoc, collection, query, where, getDocs, writeBatch,
  serverTimestamp, Timestamp, onSnapshot
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const $ = id => document.getElementById(id);
const views = ["vLoading", "vLogin", "vDenied", "vMain"];
function show(v) { views.forEach(x => $(x).classList.toggle("hidden", x !== v)); }

// 用第二個連線建立員工帳號，避免管理員自己被登出
const secondaryAuth = getAuth(initializeApp(firebaseConfig, "secondary"));

let me = null;
let staff = [];            // 在職員工
let holidays = new Map();  // 國定假日
let approvedLeaves = [];   // 所有已核准的假單（出勤表用）
let officeCfg = {};        // 公司位置設定（含系統啟用日 goLive）
let approval = normApproval(null); // 主官／副主官

onAuthStateChanged(auth, async user => {
  if (!user) { me = null; stopPendingWatch(); $("who").textContent = ""; show("vLogin"); return; }
  show("vLoading");
  try {
    const snap = await getDoc(doc(db, "users", user.uid));
    if (!snap.exists() || snap.data().active !== true || snap.data().role !== "admin") { show("vDenied"); return; }
    me = { uid: user.uid, ...snap.data() };
    $("who").textContent = `${me.name}（${me.empId}）`;
    show("vMain");
    $("dayPick").value = ymdToInput(ymdOf(new Date()));
    $("recMonth").value = $("rptMonth").value = todayStr().slice(0, 7);
    $("bkYear").value = todayStr().slice(0, 4);
    await loadApproval();
    await Promise.all([loadStaff(), loadHolidays(), loadApprovedLeaves(), loadOffice(), loadNotifyTimes()]);
    loadDay();
    loadReport();
    loadRecords();
    watchPending();
    loadQuota();
  } catch (e) { show("vDenied"); }
});

$("btnLogin").onclick = async () => {
  hideMsg($("loginMsg"));
  $("btnLogin").disabled = true;
  try { await loginWithEmpId($("loginId").value, $("loginPw").value); $("loginPw").value = ""; }
  catch (e) { showMsg($("loginMsg"), errMsg(e), "err"); }
  $("btnLogin").disabled = false;
};
$("loginPw").addEventListener("keydown", e => { if (e.key === "Enter") $("btnLogin").click(); });
document.querySelectorAll(".btnLogout").forEach(b => b.onclick = () => logout());

// ===== 分頁 =====
const TABS = ["tToday", "tCal", "tReport", "tTrip", "tStaff", "tCor", "tReq", "tRec", "tSettle", "tOffice", "tHol"];
let calStop = null;
document.querySelectorAll(".tabs button[data-tab]").forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll(".tabs button[data-tab]").forEach(b => b.classList.toggle("on", b === btn));
    TABS.forEach(id => $(id).classList.toggle("hidden", id !== btn.dataset.tab));
    if (btn.dataset.tab === "tSettle") loadSettle();
    if (btn.dataset.tab === "tTrip" && !$("trFrom").value) setTripRange("month");
    btn.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
    if (btn.dataset.tab === "tCal" && !calStop) { calStop = startCalendar($("calRoot"), { me, full: true, admin: true }); loadCalLinksAdmin(); edInit(); }
  };
});

function staffName(empId) {
  const s = staff.find(x => x.empId === empId);
  return s ? `${s.name}（${s.empId}）` : empId || "";
}

// ===== 共用資料 =====
async function loadHolidays() {
  const snap = await getDoc(doc(db, "settings", "holidays"));
  const list = snap.exists() ? snap.data().list || [] : [];
  holidays = toHolidayMap(list);
  $("holText").value = list.map(holLine).join("\n");
  holYearHint(list);
}
// 今年或明年（10 月起）還沒設定假日時，提醒管理員匯入
function holYearHint(list) {
  const t = todayStr(), y = Number(t.slice(0, 4));
  const want = [y].concat(Number(t.slice(5, 7)) >= 10 ? [y + 1] : []);
  const missing = want.filter(yy => !list.some(h => h.date.startsWith(yy + "-")));
  if (!$("holYear").value) $("holYear").value = missing[0] || y;
  $("holHint").classList.toggle("hidden", !missing.length);
  $("holHint").textContent = missing.length ? `還沒有設定 ${missing.join("、")} 年的國定假日，請選年度後按「從政府行事曆自動匯入」。` : "";
}
async function loadApprovedLeaves() {
  const snap = await getDocs(query(collection(db, "requests"), where("status", "==", "approved")));
  approvedLeaves = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(r => r.kind === "leave");
  syncLeaveBoard().catch(e => console.warn("leaveBoard", e));
  syncLeaveList().catch(e => console.warn("leaveList", e));
}

// 主管看的「全員請假一覽」：每張假單一筆精簡資料（不含事由），跟著假單狀態同步
async function syncLeaveList() {
  const from = addDays(todayStr(), -400); // 月曆可以往回看約一年
  const [rs, ls] = await Promise.all([
    getDocs(query(collection(db, "requests"), where("kind", "==", "leave"))),
    getDocs(collection(db, "leaveList"))
  ]);
  const want = new Map(rs.docs.map(d => ({ id: d.id, ...d.data() })).filter(r => r.endDate >= from).map(r => [r.id, leaveListOf(r)]));
  const have = new Map(ls.docs.map(d => [d.id, d.data()]));
  let batch = writeBatch(db), n = 0;
  const flush = async () => { if (n) { await batch.commit(); batch = writeBatch(db); n = 0; } };
  for (const [id, v] of want) {
    const h = have.get(id);
    if (!h || LL_KEYS.some(k => (h[k] ?? null) !== v[k])) { batch.set(doc(db, "leaveList", id), v); if (++n >= 400) await flush(); }
  }
  for (const id of have.keys()) if (!want.has(id)) { batch.delete(doc(db, "leaveList", id)); if (++n >= 400) await flush(); }
  await flush();
}

// 看板用的請假時段（只有時間，不含假別與事由），跟著已核准假單同步
const LB_KEYS = ["empId", "name", "company", "startDate", "endDate", "startHour", "endHour"];
async function syncLeaveBoard() {
  const today = todayStr();
  const want = new Map(approvedLeaves.filter(r => r.endDate >= addDays(today, -400)) // 行事曆可以往回看約一年；看板只讀今天以後
    .map(r => [r.id, Object.fromEntries(LB_KEYS.map(k => [k, r[k] ?? null]))]));
  const snap = await getDocs(collection(db, "leaveBoard"));
  const have = new Map(snap.docs.map(d => [d.id, d.data()]));
  const batch = writeBatch(db);
  let n = 0;
  for (const [id, v] of want) {
    const h = have.get(id);
    if (!h || LB_KEYS.some(k => (h[k] ?? null) !== v[k])) { batch.set(doc(db, "leaveBoard", id), v); n++; }
  }
  for (const id of have.keys()) if (!want.has(id)) { batch.delete(doc(db, "leaveBoard", id)); n++; }
  if (n) await batch.commit();
}

// 看板用的員工名單（只有編號、姓名、公司）；sup:true 代表此人是某位員工的直屬主管
async function syncDirectory() {
  const sups = new Set(staff.map(s => s.supervisorEmpId).filter(Boolean));
  const list = staff.map(s => ({ empId: s.empId, name: s.name, company: s.company, ...(isPart(s) ? { empType: "part" } : {}),
    ...(sups.has(s.empId) ? { sup: true } : {}) }));
  // 資料庫規則用：哪些人是直屬主管（可以看全員請假一覽）
  const ids = [...sups].sort();
  const sv = await getDoc(doc(db, "settings", "supervisors"));
  if (!sv.exists() || JSON.stringify(sv.data().ids) !== JSON.stringify(ids)) {
    await setDoc(doc(db, "settings", "supervisors"), { ids, updatedAt: serverTimestamp() });
  }
  const cur = await getDoc(doc(db, "settings", "directory"));
  if (cur.exists() && JSON.stringify(cur.data().list) === JSON.stringify(list)) return;
  await setDoc(doc(db, "settings", "directory"), { list, updatedAt: serverTimestamp() });
}

// ===== 每日出勤 =====
$("dayPick").onchange = () => loadDay();
$("btnReloadDay").onclick = async () => { await loadApprovedLeaves(); loadDay(); };

async function loadDay() {
  const body = $("dayBody");
  body.innerHTML = `<tr><td colspan="6" class="muted">載入中…</td></tr>`;
  try {
    const ds = $("dayPick").value;
    const ymd = inputToYmd(ds);
    const [snap, shSnap] = await Promise.all([
      getDocs(query(collection(db, "punches"), where("ymd", "==", ymd))),
      getDocs(query(collection(db, "shifts"), where("date", "==", ds)))
    ]);
    const shiftOf = {};
    shSnap.docs.forEach(d => { const v = d.data(); shiftOf[v.empId] = v; });
    const nowMin = (() => { const [h, m] = fmtTime(new Date()).split(":").map(Number); return h * 60 + m; })();
    const byEmp = {};
    snap.docs.forEach(d => {
      const p = { ...d.data(), ts: d.data().ts.toDate() };
      (byEmp[p.empId] = byEmp[p.empId] || []).push(p);
    });
    const isToday = ymd === ymdOf(new Date());
    const off = offDayLabel(ds, holidays) || (officeCfg.goLive && ds < officeCfg.goLive ? "系統啟用前" : "");
    const leaveByEmp = {};
    for (const r of approvedLeaves) {
      const m = buildLeaveMap([r], holidays);
      if (m[ds]) (leaveByEmp[r.empId] = leaveByEmp[r.empId] || []).push(...m[ds]);
    }
    const rows = staff.map(s => {
      const list = (byEmp[s.empId] || []).sort((a, b) => a.ts - b.ts);
      const wins = leaveByEmp[s.empId] || [];
      const leaveTxt = wins.length ? `<br><span class="muted">${wins.map(w => `${esc(LEAVE_LABEL[w.type] || w.type)} ${w.hours}h`).join("、")}</span>` : "";
      const nameCell = `<td class="c-co">${esc(s.company)}</td><td class="c-name"><span class="empno">${esc(s.empId)}</span>${esc(s.name)}${isPart(s) ? ' <span class="tag gray">兼職</span>' : ""}</td>`;
      if (!list.length) {
        let tags;
        if (isPart(s) && shiftOf[s.empId]) {
          const sh = shiftOf[s.empId];
          const [h, m] = sh.start.split(":").map(Number);
          const late = isToday ? nowMin > h * 60 + m + 10 : ds < todayStr(); // 未來日期不算未打卡
          tags = [[late ? "warn" : "gray", `預計 ${sh.start}–${sh.end}${late ? " 未打卡" : ""}`]];
        }
        else if (off) tags = [["gray", off]];
        else if (isPart(s) && !wins.length) tags = [["gray", "兼職・未上班"]];
        else {
          const sum = summarizeDay([], wins.concat(closureWins(ds, holidays)));
          if (sum.fullLeave || sum.closedAll) tags = sum.tags;
          else tags = [["warn", isToday ? "尚未打卡" : "未打卡"]].concat(wins.length ? [["field", `請假 ${sum.leaveHours}h`]] : []).concat(sum.tags.filter(t => t[0] === "gray"));
        }
        return `<tr class="nopunch">${nameCell}<td class="c-in" data-l="上班">—</td><td class="c-out" data-l="下班">—</td><td class="c-st">${tagsHtml(tags)}</td><td class="c-dt">${leaveTxt}</td></tr>`;
      }
      const sum = summarizeDay(list, wins.concat(closureWins(ds, holidays)), isPart(s));
      let tags = isToday ? sum.tags.filter(t => t[1] !== "未打下班卡" && t[1] !== "早退") : sum.tags;
      if (off) tags = [["gray", off]].concat(tags.filter(t => !["未打上班卡", "未打下班卡", "遲到", "早退", "正常"].includes(t[1])));
      if (isPart(s) && shiftOf[s.empId]) tags = tags.concat([["field", `預告 ${shiftOf[s.empId].start}–${shiftOf[s.empId].end}`]]);
      const detail = list.map(p => {
        const where_ = p.mode === "field" ? `：${esc(p.customer)}` : p.distance != null ? `（${p.distance} m）` : "";
        const map = p.lat != null ? ` <a href="https://www.google.com/maps?q=${p.lat},${p.lng}" target="_blank" rel="noopener">地圖</a>` : "";
        return `${fmtTime(p.ts)} ${TYPE_LABEL[p.type]}・${MODE_LABEL[p.mode]}${where_}${map}`;
      }).join("<br>");
      return `<tr>${nameCell}
        <td class="c-in" data-l="上班">${sum.firstIn ? fmtTime(sum.firstIn.ts) : "—"}</td><td class="c-out" data-l="下班">${sum.lastOut ? fmtTime(sum.lastOut.ts) : "—"}</td>
        <td class="c-st">${tagsHtml(tags.length ? tags : [["ok", "正常"]])}</td><td class="c-dt muted">${detail}${leaveTxt}</td></tr>`;
    });
    body.innerHTML = rows.join("") || `<tr><td colspan="6" class="muted">尚未建立員工</td></tr>`;
  } catch (e) { body.innerHTML = `<tr><td colspan="6">${esc(errMsg(e))}</td></tr>`; }
}

// ===== 個人總工時（跨月加總，每月用 computeMonthReport 算）=====
let hrData = null;
const ymAdd = (ym, n) => { const t = Math.floor(ym / 100) * 12 + (ym % 100 - 1) + n; return Math.floor(t / 12) * 100 + t % 12 + 1; };
const ymStr = ym => `${Math.floor(ym / 100)}-${String(ym % 100).padStart(2, "0")}`;
const ymLabel = ym => `${ym % 100} 月`;
function setHrRange(kind) {
  const now = Number(todayStr().slice(0, 7).replace("-", ""));
  const from = kind === "year" ? Math.floor(now / 100) * 100 + 1 : ymAdd(now, -(Number(kind) - 1));
  $("hrFrom").value = ymStr(from); $("hrTo").value = ymStr(now);
  document.querySelectorAll("[data-hr]").forEach(b => b.classList.toggle("on", b.dataset.hr === kind));
  loadHours();
}
document.querySelectorAll("[data-hr]").forEach(b => b.onclick = () => setHrRange(b.dataset.hr));
{ const now = Number(todayStr().slice(0, 7).replace("-", "")); $("hrFrom").value = ymStr(Math.floor(now / 100) * 100 + 1); $("hrTo").value = ymStr(now); }
$("hrGo").onclick = () => { document.querySelectorAll("[data-hr]").forEach(b => b.classList.remove("on")); loadHours(); };
async function loadHours() {
  const body = $("hrBody"); hideMsg($("hrMsg"));
  let from = Number(($("hrFrom").value || "").replace("-", "")), to = Number(($("hrTo").value || "").replace("-", ""));
  if (!from || !to) return showMsg($("hrMsg"), "請選開始和結束月份", "err");
  if (to < from) return showMsg($("hrMsg"), "結束月份不能早於開始月份", "err");
  const live = officeCfg.goLive ? Number(officeCfg.goLive.slice(0, 7).replace("-", "")) : 0;
  if (live && from < live) { from = live; $("hrFrom").value = ymStr(from); }
  const months = []; for (let m = from; m <= to && months.length < 24; m = ymAdd(m, 1)) months.push(m);
  body.innerHTML = `<tr><td colspan="5" class="muted">計算中…（${months.length} 個月）</td></tr>`; $("hrSum").innerHTML = "";
  try {
    const today = todayStr();
    const per = new Map();
    for (const ym of months) {
      const [pSnap, rSnap] = await Promise.all([
        getDocs(query(collection(db, "punches"), where("ym", "==", ym))),
        getDocs(query(collection(db, "requests"), where("ym", "==", ym)))
      ]);
      const punches = pSnap.docs.map(d => ({ ...d.data(), ts: d.data().ts.toDate() }));
      const monthReqs = rSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      const R = computeMonthReport({ ym, staff, punches, leaves: approvedLeaves, monthReqs, holidays, today, goLive: officeCfg.goLive || null });
      R.summary.forEach(s => {
        if (!per.has(s.empId)) per.set(s.empId, { empId: s.empId, name: s.name, company: s.company, part: s.part, days: 0, hours: 0, months: [] });
        const p = per.get(s.empId);
        p.days += s.attended || 0; p.hours += Number(s.workHours) || 0;
        p.months.push([ym, Number(s.workHours) || 0]);
      });
    }
    const rows = [...per.values()].filter(p => p.days > 0 || staff.some(s => s.empId === p.empId))
      .map(p => ({ ...p, hours: Math.round(p.hours * 100) / 100 }))
      .sort((a, b) => b.hours - a.hours || a.empId.localeCompare(b.empId));
    hrData = { from, to, months, rows };
    const total = rows.reduce((n, r) => n + r.hours, 0);
    $("hrSum").innerHTML = `<span class="ct-pill ok"><b>${ymStr(from)}</b> ～ <b>${ymStr(to)}</b></span><span class="ct-pill"><b>${rows.length}</b> 人</span><span class="ct-pill">全員合計 <b>${Math.round(total * 10) / 10}</b> 小時</span>`;
    body.innerHTML = rows.map(r => `<tr>
      <td><span class="empno">${esc(r.empId)}</span> <b translate="no">${esc(r.name)}</b>${r.part ? ' <span class="tag gray">兼職</span>' : ""}<div class="muted small">${esc(r.company || "")}</div></td>
      <td>${r.days ? `${r.days} 天` : num(0)}</td>
      <td>${r.hours ? `<b class="hr-big">${r.hours}</b> h` : num(0)}</td>
      <td>${r.days ? `${Math.round(r.hours / r.days * 100) / 100} h` : '<span class="muted">—</span>'}</td>
      <td class="hr-mcol"><div class="hr-months">${r.months.map(([m, h]) => `<span class="tr-pl">${ymLabel(m)} <b>${Math.round(h * 10) / 10}</b></span>`).join("")}</div></td>
    </tr>`).join("") || `<tr><td colspan="5" class="muted">這段期間沒有資料</td></tr>`;
  } catch (e) { body.innerHTML = ""; showMsg($("hrMsg"), errMsg(e), "err"); }
}
$("hrXlsx").onclick = async () => {
  if (!hrData) return showMsg($("hrMsg"), "請先計算", "err");
  try {
    await loadXlsx();
    const { from, to, months, rows } = hrData, wb = XLSX.utils.book_new();
    addSheet(wb, "個人總工時", ["員工編號 Emp ID", "姓名 Name", "公司 Company", "身分 Type", "出勤天數 Days", "總工時 Total Hours", "平均每天 Avg/Day",
      ...months.map(m => `${ymStr(m)} 工時 Hours`)],
      rows.map(r => [r.empId, r.name, r.company || "", r.part ? "兼職" : "正職", r.days, r.hours, r.days ? Math.round(r.hours / r.days * 100) / 100 : 0,
        ...months.map(m => { const x = r.months.find(v => v[0] === m); return x ? Math.round(x[1] * 100) / 100 : 0; })]));
    XLSX.writeFile(wb, `個人總工時_${ymStr(from)}_${ymStr(to)}.xlsx`);
  } catch (err) { showMsg($("hrMsg"), errMsg(err), "err"); }
};

// ===== 月報表 =====
let lastReport = null;
$("rptMonth").onchange = () => loadReport();
$("btnRpt").onclick = async () => { await loadApprovedLeaves(); loadReport(); };

const num = v => v ? v : '<span class="muted">0</span>';
async function loadReport() {
  const body = $("rptSum");
  body.innerHTML = `<tr><td colspan="14" class="muted">計算中…</td></tr>`;
  hideMsg($("rptMsg"));
  try {
    const ym = Number($("rptMonth").value.replace("-", ""));
    const [pSnap, rSnap, allSnap] = await Promise.all([
      getDocs(query(collection(db, "punches"), where("ym", "==", ym))),
      getDocs(query(collection(db, "requests"), where("ym", "==", ym))),
      getDocs(collection(db, "requests"))
    ]);
    const punches = pSnap.docs.map(d => ({ ...d.data(), ts: d.data().ts.toDate() }));
    const monthReqs = rSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const allReqs = allSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const today = todayStr();
    const R = computeMonthReport({ ym, staff, punches, leaves: approvedLeaves, monthReqs, holidays, today, goLive: officeCfg.goLive || null });
    const bal = leaveBalanceOverview(staff, allReqs, today);
    lastReport = { ym, R, punches, monthReqs, bal };

    $("rptNote").textContent = (R.lastDate ? `統計期間：${String(ym).slice(0, 4)}-${String(ym).slice(4)}-01 ～ ${R.lastDate}（今天的資料還不完整，不列入）。` : "這個月還沒有可以統計的日子。")
      + "遲到以 08:10 後打卡計，遲到分鐘數從 08:00 起算；請假時段不算遲到或早退。工時＝上班到下班，扣掉 12:00–13:00 午休。兼職不算遲到早退，只統計有來的日子。";
    body.innerHTML = R.summary.map(s => {
      const other = s.leave.comp + s.leave.family + s.leave.menstrual + s.leave.other;
      const bad = s.lateCount + s.earlyCount + s.missIn + s.missOut + s.absent > 0;
      return `<tr class="${bad ? "hl" : ""}"><td><span class="empno">${esc(s.empId)}</span>${esc(s.name)}${s.part ? ' <span class="tag gray">兼職</span>' : ""}</td>
        <td>${s.part ? '<span class="muted">—</span>' : s.workdays}</td><td>${s.attended}</td><td>${s.workHours ? `<b>${s.workHours}</b> h` : num(0)}</td><td>${num(s.fullLeaveDays)}</td><td>${num(s.absent)}</td>
        <td>${s.lateCount ? `${s.lateCount} 次<br><span class="muted">${s.lateMin} 分</span>` : num(0)}</td>
        <td>${s.earlyCount ? `${s.earlyCount} 次<br><span class="muted">${s.earlyMin} 分</span>` : num(0)}</td>
        <td>${num(s.missIn + s.missOut)}</td>
        <td>${num(s.leave.annual)}</td><td>${num(s.leave.sick)}</td><td>${num(s.leave.personal)}</td><td>${num(other)}</td>
        <td>${num(s.otPay + s.otComp)}</td></tr>`;
    }).join("") || `<tr><td colspan="14" class="muted">沒有資料</td></tr>`;

    $("anoCount").textContent = R.anomalies.length ? `（${R.anomalies.length} 筆）` : "";
    $("anoBody").innerHTML = anomalyHtml(R.anomalies) || `<tr><td colspan="4" class="muted">本月沒有異常 👍</td></tr>`;

    $("balBody").innerHTML = bal.map(b => {
      const warn = b.daysLeft != null && b.daysLeft <= 60 && b.annualLeft > 0;
      const period = !b.hireDate ? '<span class="tag warn">未設定到職日</span>'
        : !b.ent.start ? `${esc(b.ent.end)} 起可休` : `${esc(b.ent.start)} ～ ${esc(b.ent.end)}${b.daysLeft != null ? `<br><span class="muted">剩 ${b.daysLeft} 天結束</span>` : ""}`;
      return `<tr class="${warn ? "hl" : ""}"><td class="c-who"><span class="empno">${esc(b.empId)}</span>${esc(b.name)}</td>
        <td class="c-hire" data-l="到職日">${esc(b.hireDate || "—")}</td><td class="c-per" data-l="本年度期間">${period}</td><td class="c-n" data-l="年度天數">${!b.ent ? "—" : b.part ? (b.ent.start ? `${b.annualTotal} 小時<br><span class="muted">兼職按比例</span>` : "—") : b.ent.days + " 天"}</td>
        <td class="c-n" data-l="已用">${fmtHours(b.annualUsed)}</td><td class="c-n" data-l="特休剩餘"><b>${fmtHours(b.annualLeft)}</b></td><td class="c-n" data-l="補休剩餘">${fmtHours(b.compLeft)}</td></tr>`;
    }).join("") || `<tr><td colspan="7" class="muted">沒有員工</td></tr>`;
  } catch (e) {
    body.innerHTML = `<tr><td colspan="14">${esc(errMsg(e))}</td></tr>`;
  }
}

// 異常清單：依員工分組；整天未打卡的日子合併成一列（列出每一天）
const issueKind = i => i.startsWith("遲到") || i.startsWith("早退") ? "late" : "warn";
function anomalyHtml(list) {
  const groups = [];
  list.forEach(a => {
    let g = groups[groups.length - 1];
    if (!g || g.empId !== a.empId) groups.push(g = { empId: a.empId, name: a.name, rows: [] });
    g.rows.push(a);
  });
  return groups.map((g, gi) => {
    const absent = g.rows.filter(a => a.issues.length === 1 && a.issues[0] === "整天未打卡");
    const cnt = { 遲到: 0, 早退: 0, 漏打卡: 0, 未打卡: 0 };
    g.rows.forEach(a => a.issues.forEach(i => {
      if (i.startsWith("遲到")) cnt.遲到++; else if (i.startsWith("早退")) cnt.早退++;
      else if (i === "整天未打卡") cnt.未打卡++; else cnt.漏打卡++;
    }));
    const chips = [["遲到", "late"], ["早退", "late"], ["漏打卡", "warn"], ["未打卡", "warn"]]
      .filter(([k]) => cnt[k]).map(([k, c]) => `<span class="tag ${c}">${k === "未打卡" ? "整天未打卡" : k} ${cnt[k]}${k === "未打卡" ? " 天" : " 次"}</span>`).join(" ");
    const one = a => `<tr class="ano-row" data-g="${gi}"><td class="c-date">${esc(a.date.slice(5))}（${a.weekday}）</td>
        <td class="c-t">${a.firstIn || "—"}</td><td class="c-t">${a.lastOut || "—"}</td><td>${tagsHtml(a.issues.map(i => [issueKind(i), i]))}</td></tr>`;
    let body = "", absentDone = false;
    g.rows.forEach(a => {
      if (absent.length >= 2 && absent.includes(a)) {
        if (absentDone) return;
        absentDone = true;
        body += `<tr class="ano-row" data-g="${gi}"><td class="c-date">共 ${absent.length} 天</td><td colspan="3"><span class="tag warn">整天未打卡</span>
          <div class="small muted ano-days">${absent.map(x => `<span class="nw">${esc(x.date.slice(5))}（${x.weekday}）</span>`).join("、")}</div></td></tr>`;
      } else body += one(a);
    });
    return `<tr class="ano-grp" data-g="${gi}"><td colspan="4"><span class="ano-arrow">▾</span><span class="empno">${esc(g.empId)}</span><b>${esc(g.name)}</b>
        <span class="ano-chips">${chips}</span></td></tr>${body}`;
  }).join("");
}
$("anoBody").addEventListener("click", e => {
  const h = e.target.closest("tr.ano-grp");
  if (!h) return;
  const shut = h.classList.toggle("shut");
  $("anoBody").querySelectorAll(`tr.ano-row[data-g="${h.dataset.g}"]`).forEach(r => r.classList.toggle("hidden", shut));
});

// ----- Excel 匯出（使用 SheetJS，需要時才載入）-----
let xlsxLoading = null;
function loadXlsx() {
  if (window.XLSX) return Promise.resolve();
  if (!xlsxLoading) {
    xlsxLoading = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js";
      s.onload = resolve;
      s.onerror = () => { xlsxLoading = null; reject(new Error("無法載入 Excel 元件，請檢查網路後再試")); };
      document.head.appendChild(s);
    });
  }
  return xlsxLoading;
}
function addSheet(wb, name, headers, rows) {
  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  ws["!cols"] = headers.map((h, i) => {
    const len = Math.max(String(h).length, ...rows.map(r => String(r[i] ?? "").length));
    return { wch: Math.min(50, Math.max(8, len + 2)) };
  });
  ws["!freeze"] = { xSplit: 0, ySplit: 1 };
  XLSX.utils.book_append_sheet(wb, ws, name);
}
const hh = n => `${String(n).padStart(2, "0")}:00`;
const STATUS_TEXT = s => (STATUS_INFO[s] || ["", s])[1];
function reqRow(r) {
  const leave = r.kind === "leave";
  return [
    r.empId, r.name, r.company, leave ? "請假" : "加班",
    leave ? (LEAVE_LABEL[r.leaveType] || r.leaveType) : (OT_COMP_LABEL[r.comp] || r.comp),
    leave ? `${r.startDate} ${hh(r.startHour)}` : `${r.date} ${r.startTime}`,
    leave ? `${r.endDate} ${hh(r.endHour)}` : `${r.date} ${r.endTime}`,
    r.hours, r.reason, STATUS_TEXT(r.status),
    r.supBy || "", r.supNote || "", r.adminBy || "", r.adminNote || ""
  ];
}
const REQ_HEAD = ["員工編號 Emp ID", "姓名 Name", "公司 Company", "類別 Kind", "假別／補償 Type", "開始 Start", "結束 End",
  "時數 Hours", "事由 Reason", "狀態 Status", "主管 Supervisor", "主管意見 Sup. Note", "核准人 Approved By", "管理員意見 Admin Note"];
function punchRow(p) {
  return [
    ymdToInput(p.ymd), fmtTimeSec(p.ts), p.empId, p.name, p.company, TYPE_LABEL[p.type], MODE_LABEL[p.mode],
    p.customer || "", p.distance ?? "", p.lat ?? "", p.lng ?? "", p.accuracy ?? "",
    p.mode === "correction" ? `補打卡：${p.note || ""}（核准：${p.approvedBy || ""}）` : ""
  ];
}
const PUNCH_HEAD = ["日期 Date", "時間 Time", "員工編號 Emp ID", "姓名 Name", "公司 Company", "上下班 In/Out", "方式 Mode",
  "客戶／地點 Customer", "距公司(m) Distance", "緯度 Lat", "經度 Lng", "定位誤差(m) Accuracy", "備註 Note"];

$("btnRptXlsx").onclick = async () => {
  const msg = $("rptMsg");
  if (!lastReport) { showMsg(msg, "報表還在計算中，請稍候", "err"); return; }
  $("btnRptXlsx").disabled = true;
  try {
    await loadXlsx();
    const { ym, R, punches, monthReqs, bal } = lastReport;
    const label = `${String(ym).slice(0, 4)}-${String(ym).slice(4)}`;
    const wb = XLSX.utils.book_new();
    addSheet(wb, "月總表", ["員工編號 Emp ID", "姓名 Name", "公司 Company", "身分 Type", "應出勤日 Workdays", "出勤日 Attended",
      "全天請假日 Leave Days", "未打卡日 Absent", "遲到次數 Late", "遲到分鐘 Late Min", "早退次數 Early", "早退分鐘 Early Min",
      "未打上班卡 Missed In", "未打下班卡 Missed Out", "假日出勤 Off-day Work", "外勤日 Field Days", "補打卡 Corrections",
      "在勤時數 Hours", "特休(h) Annual", "補休(h) Comp", "事假(h) Personal", "家庭照顧假(h) Family", "病假(h) Sick",
      "生理假(h) Menstrual", "其他假(h) Other", "加班-加班費(h) OT Pay", "加班-補休(h) OT Comp"],
      R.summary.map(s => [s.empId, s.name, s.company, s.part ? "兼職" : "正職", s.part ? "" : s.workdays, s.attended, s.fullLeaveDays, s.absent, s.lateCount, s.lateMin,
        s.earlyCount, s.earlyMin, s.missIn, s.missOut, s.offDayWork, s.field, s.correction, s.workHours,
        s.leave.annual, s.leave.comp, s.leave.personal, s.leave.family, s.leave.sick, s.leave.menstrual, s.leave.other, s.otPay, s.otComp]));
    addSheet(wb, "每日明細", ["日期 Date", "星期 Day", "員工編號 Emp ID", "姓名 Name", "公司 Company", "上班 In", "下班 Out",
      "在勤時數 Hours", "遲到分鐘 Late Min", "早退分鐘 Early Min", "請假 Leave", "加班(h) OT", "狀態 Status"],
      R.days.map(d => [d.date, d.weekday, d.empId, d.name, d.company, d.firstIn, d.lastOut, d.workHours, d.lateMin, d.earlyMin, d.leave, d.overtime, d.status]));
    addSheet(wb, "異常清單", ["日期 Date", "星期 Day", "員工編號 Emp ID", "姓名 Name", "上班 In", "下班 Out", "異常 Issue"],
      R.anomalies.map(a => [a.date, a.weekday, a.empId, a.name, a.firstIn, a.lastOut, a.issues.join("、")]));
    addSheet(wb, "請假加班", REQ_HEAD, [...monthReqs].sort((a, b) => reqSortKey(a).localeCompare(reqSortKey(b))).map(reqRow));
    addSheet(wb, "打卡原始紀錄", PUNCH_HEAD, [...punches].sort((a, b) => a.ts - b.ts).map(punchRow));
    addSheet(wb, "特休補休餘額", ["員工編號 Emp ID", "姓名 Name", "到職日 Hire Date", "年度開始 Period Start", "年度結束 Period End",
      "年度天數 Days", "已用(h) Used", "特休剩餘(h) Annual Left", "補休剩餘(h) Comp Left"],
      bal.map(b => [b.empId, b.name, b.hireDate, b.ent && b.ent.start || "", b.ent ? b.ent.end : "", b.ent ? b.ent.days : "",
        b.annualUsed, b.annualLeft, b.compLeft]));
    XLSX.writeFile(wb, `出勤月報_${label}.xlsx`);
    showMsg(msg, `已匯出「出勤月報_${label}.xlsx」，請到瀏覽器的下載資料夾查看`, "ok");
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
  $("btnRptXlsx").disabled = false;
};

$("btnBackup").onclick = async () => {
  const msg = $("bkMsg");
  const y = Number($("bkYear").value);
  if (!(y >= 2020 && y <= 2100)) { showMsg(msg, "請輸入正確的年度", "err"); return; }
  $("btnBackup").disabled = true;
  showMsg(msg, "正在讀取全年資料…", "info");
  try {
    await loadXlsx();
    const yms = Array.from({ length: 12 }, (_, i) => y * 100 + i + 1);
    const [pSnap, rSnap, cSnap, uSnap] = await Promise.all([
      getDocs(query(collection(db, "punches"), where("ym", "in", yms))),
      getDocs(query(collection(db, "requests"), where("ym", "in", yms))),
      getDocs(collection(db, "corrections")),
      getDocs(collection(db, "users"))
    ]);
    const punches = pSnap.docs.map(d => ({ ...d.data(), ts: d.data().ts.toDate() })).sort((a, b) => a.ts - b.ts);
    const reqs = rSnap.docs.map(d => d.data()).sort((a, b) => reqSortKey(a).localeCompare(reqSortKey(b)));
    const cors = cSnap.docs.map(d => d.data()).filter(c => String(c.date).startsWith(String(y))).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    const users = uSnap.docs.map(d => d.data()).sort((a, b) => a.empId.localeCompare(b.empId) || (b.active ? 1 : 0) - (a.active ? 1 : 0));
    const wb = XLSX.utils.book_new();
    addSheet(wb, "打卡紀錄", PUNCH_HEAD, punches.map(punchRow));
    addSheet(wb, "請假加班", REQ_HEAD, reqs.map(reqRow));
    addSheet(wb, "補打卡申請", ["員工編號 Emp ID", "姓名 Name", "日期 Date", "時間 Time", "上下班 In/Out", "原因 Reason", "狀態 Status", "審核人 Reviewer"],
      cors.map(c => [c.empId, c.name, c.date, c.time, TYPE_LABEL[c.type], c.reason,
        { pending: "審核中", approved: "已核准", rejected: "已駁回" }[c.status] || c.status, c.reviewedBy || ""]));
    addSheet(wb, "員工名單", ["員工編號 Emp ID", "姓名 Name", "公司 Company", "身分 Type", "權限 Role", "到職日 Hire Date", "直屬主管 Supervisor", "帳號狀態 Status"],
      users.map(u => [u.empId, u.name, u.company, isPart(u) ? "兼職" : "正職", u.role === "admin" ? "管理員" : "員工", u.hireDate || "", u.supervisorEmpId || "",
        u.active ? "使用中" : (u.replacedBy ? "已重設密碼（舊帳號）" : "已停用")]));
    XLSX.writeFile(wb, `打卡系統備份_${y}.xlsx`);
    showMsg(msg, `已匯出「打卡系統備份_${y}.xlsx」：打卡 ${punches.length} 筆、請假加班 ${reqs.length} 筆、補打卡 ${cors.length} 筆。請存到公司的雲端硬碟或 NAS。`, "ok");
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
  $("btnBackup").disabled = false;
};

// ===== 員工管理 =====
// 公司名稱下拉選單
const companyOpts = (withBlank) => (withBlank ? `<option value="">請選擇公司</option>` : "")
  + COMPANY_LIST.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
$("nCompany").innerHTML = companyOpts(true);
$("eCompany").innerHTML = companyOpts(false);

function supOptions(excludeEmpId) {
  return `<option value="">（無，直接送副主官核定）</option>` + staff.filter(s => s.empId !== excludeEmpId)
    .map(s => `<option value="${esc(s.empId)}">${esc(s.empId)} ${esc(s.name)}</option>`).join("");
}

async function loadStaff() {
  const snap = await getDocs(query(collection(db, "users"), where("active", "==", true)));
  staff = snap.docs.map(d => ({ uid: d.id, ...d.data() })).sort((a, b) => a.empId.localeCompare(b.empId));
  $("staffBody").innerHTML = staff.map(s => `<tr>
      <td>${esc(s.empId)}</td><td>${esc(s.name)}</td><td>${esc(s.company)}</td>
      <td>${s.role === "admin" ? '<span class="tag field">管理員</span>' : "員工"}${topRole(approval, s.empId) ? ` <span class="tag ok">${TOP_LABEL[topRole(approval, s.empId)]}</span>` : ""}</td>
      <td>${isPart(s) ? '<span class="tag gray">兼職</span>' : "正職"}${s.lang === "en" ? ' <span class="tag field">EN</span>' : ""}${s.calEditor === true ? ' <span class="tag ok">行事曆</span>' : ""}${s.acctMgr === true ? ' <span class="tag ok">帳號管理</span>' : ""}</td>
      <td>${s.hireDate ? esc(s.hireDate) : '<span class="tag warn">未設定</span>'}</td>
      <td>${s.supervisorEmpId ? esc(staffName(s.supervisorEmpId)) : '<span class="muted">—</span>'}</td>
      <td>${s.deviceId ? '<span class="tag ok">已綁定</span>' : '<span class="tag gray">未綁定</span>'}</td>
      <td data-linecell="${esc(s.empId)}"><span class="muted">—</span></td>
      <td>
        <button class="small" data-act="edit" data-uid="${s.uid}">修改</button>
        ${s.deviceId ? `<button class="small secondary" data-act="unbind" data-uid="${s.uid}">重設手機</button>` : ""}
        ${s.uid !== me.uid ? `<button class="small danger" data-act="disable" data-uid="${s.uid}">停用</button>` : ""}
      </td></tr>`).join("") || `<tr><td colspan="10" class="muted">尚無員工</td></tr>`;
  $("rEmp").innerHTML = staff.filter(s => s.uid !== me.uid)
    .map(s => `<option value="${s.uid}">${esc(s.empId)} ${esc(s.name)}</option>`).join("");
  $("nSup").innerHTML = supOptions(null);
  const keep = $("eEmp").value;
  $("eEmp").innerHTML = staff.map(s => `<option value="${s.uid}">${esc(s.empId)} ${esc(s.name)}</option>`).join("");
  if (keep && staff.some(s => s.uid === keep)) $("eEmp").value = keep;
  fillEdit();
  fillApprovalCard();
  syncDirectory().catch(e => console.warn("directory", e));
  fillLineCol();
  loadInactive().catch(e => console.warn("inactive", e));
}

// ===== 已停用的員工／復職 =====
let inactive = [], reCur = null;
const dayDiff = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
const stopDateOf = u => u.disabledAt || (u.resignSettle && u.resignSettle.date) || "";
async function loadInactive() {
  const snap = await getDocs(query(collection(db, "users"), where("active", "==", false)));
  const activeIds = new Set(staff.map(s => s.empId));
  inactive = snap.docs.map(d => ({ uid: d.id, ...d.data() }))
    .filter(u => !u.replacedBy && u.empId && !activeIds.has(u.empId))
    .sort((a, b) => a.empId.localeCompare(b.empId));
  $("inCount").textContent = inactive.length ? `（${inactive.length} 位）` : "";
  $("inBody").innerHTML = inactive.map(u => {
    const rs = u.resignSettle;
    return `<tr><td>${esc(u.empId)}</td><td>${esc(u.name)}</td><td>${esc(u.company || "")}</td>
      <td>${isPart(u) ? '<span class="tag gray">兼職</span>' : "正職"}</td>
      <td>${u.hireDate ? esc(u.hireDate) : '<span class="muted">—</span>'}</td>
      <td>${stopDateOf(u) ? esc(stopDateOf(u)) : '<span class="muted">不明</span>'}</td>
      <td>${rs ? (rs.total > 0 ? `特休 ${fmtHours(rs.annual)}、補休 ${fmtHours(rs.comp)}` : "無") : '<span class="muted">—</span>'}</td>
      <td><button class="small" data-act="rehire" data-uid="${u.uid}">復職</button></td></tr>`;
  }).join("") || `<tr><td colspan="8" class="muted">沒有停用的員工</td></tr>`;
}
// 離職時已折發的「本年度」特休時數（離職結算的 annual 扣掉上一年度的部分）
const paidCurAnnual = u => u.resignSettle ? Math.max(0, (u.resignSettle.annual || 0) - (u.resignSettle.prevAnnual || 0)) : 0;
function reCalc(changedSen) {
  const u = reCur; if (!u) return;
  const day = $("reDate").value || todayStr(), stop = stopDateOf(u), gap = stop ? Math.max(0, dayDiff(stop, day)) : null;
  if (changedSen === "auto") $("reSen").value = !u.resignSettle ? "keep" : gap !== null && addMonths(stop, 3) > day ? "merge" : "new";
  const sen = $("reSen").value;
  if (changedSen) {
    $("reHire").value = sen === "new" || !u.hireDate ? day : sen === "merge" && gap ? addDays(u.hireDate, gap) : u.hireDate;
    $("rePre").value = sen === "new" ? 0 : paidCurAnnual(u);
  }
  const lines = [];
  lines.push(stop ? `停用日 ${stop}，到復職日相隔 ${gap} 天${addMonths(stop, 3) > day ? "（未滿 3 個月）" : "（已滿 3 個月）"}。` : "這位員工的停用日期沒有紀錄，請依實際情況選擇年資算法。");
  if (sen === "keep") lines.push("留職停薪期滿復職：還是同一份勞動契約，到職日不變，年資接著算。");
  if (sen === "merge") lines.push("勞基法第 10 條：契約停止後未滿 3 個月又重新僱用，前後工作年資要合併計算。到職日已往後順延中間沒上班的天數。");
  if (sen === "new") lines.push("離職滿 3 個月後再僱用，原則上是新的勞動契約，年資重新起算，到職日改成復職日（到職滿 6 個月才有特休）。");
  if (u.resignSettle && u.resignSettle.total > 0) lines.push(`離職時已結算：特休 ${fmtHours(u.resignSettle.annual)}、補休 ${fmtHours(u.resignSettle.comp)}。復職後補休會記為已發給，不會再出現；已折發的本年度特休請填在「已休或已折發的特休」。`);
  if (isPart(u)) lines.push(`兼職人員的特休時數是手動設定的（目前${u.partAnnualHours != null ? ` ${fmtHours(u.partAnnualHours)}` : "未設定"}），復職後請到「編輯員工資料」確認。`);
  lines.push("復職後員工要用新的臨時密碼登入，第一次登入會綁定手機並要求改密碼；LINE 綁定會保留。");
  $("reHint").innerHTML = lines.map(esc).join("<br>");
}
$("inBody").onclick = e => {
  const btn = e.target.closest("button[data-act=rehire]"); if (!btn) return;
  reCur = inactive.find(u => u.uid === btn.dataset.uid); if (!reCur) return;
  $("reTitle").textContent = `復職：${reCur.empId} ${reCur.name}`;
  $("reDate").value = todayStr(); $("rePw").value = "";
  $("reSup").innerHTML = supOptions(reCur.empId);
  $("reSup").value = staff.some(s => s.empId === reCur.supervisorEmpId) ? reCur.supervisorEmpId : "";
  reCalc("auto");
  $("reForm").classList.remove("hidden"); hideMsg($("inMsg"));
  $("reForm").scrollIntoView({ behavior: "smooth", block: "start" });
};
$("reDate").onchange = () => reCalc("auto");
$("reSen").onchange = () => reCalc(true);
$("btnReCancel").onclick = () => { $("reForm").classList.add("hidden"); reCur = null; };
$("btnRehire").onclick = async () => {
  const msg = $("inMsg"), u = reCur; if (!u) return;
  const day = $("reDate").value, hire = $("reHire").value, pw = $("rePw").value, sen = $("reSen").value;
  if (!day) { showMsg(msg, "請填復職日", "err"); return; }
  if (!hire) { showMsg(msg, "請填到職日", "err"); return; }
  if (pw.length < 8) { showMsg(msg, "臨時密碼至少 8 個字元", "err"); return; }
  const pre = Math.max(0, Math.round(Number($("rePre").value || 0) * 2) / 2);
  const ent = annualEntitlement(hire, day);
  const patch = {
    hireDate: hire, supervisorEmpId: $("reSup").value || null,
    preAnnualFrom: pre > 0 && ent && ent.start ? ent.start : null, preAnnualHours: pre > 0 && ent && ent.start ? pre : null
  };
  if (sen === "new") patch.annualSettle = {};
  // 離職時已折發的補休，記為已發給，避免復職後又變成可以休
  const cs = { ...(u.compSettle || {}) };
  ((u.resignSettle && u.resignSettle.compLots) || []).forEach(l => {
    if (!cs[l.id]) cs[l.id] = { hours: l.hours, payDate: u.resignSettle.date, at: u.resignSettle.at || "", by: u.resignSettle.by || "", byName: (u.resignSettle.byName || "") + "（離職結算）" };
  });
  patch.compSettle = cs;
  const hist = { stopDate: stopDateOf(u) || null, rejoinDate: day, seniority: sen, hireDateBefore: u.hireDate || null, hireDateAfter: hire,
    resignSettle: u.resignSettle || null, by: me.empId, byName: me.name, at: new Date().toISOString() };
  $("btnRehire").disabled = true;
  try {
    await rehire(u, pw, patch, hist);
    showMsg(msg, `已讓 ${u.name}（${u.empId}）復職，到職日 ${hire}。請告訴員工：編號 ${u.empId}，臨時密碼是你剛設定的密碼。`, "ok");
    $("reForm").classList.add("hidden"); reCur = null;
    await loadStaff();
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
  $("btnRehire").disabled = false;
};
// 員工列表的「LINE」欄：誰已綁定 LINE 通知（同時讓通知服務更新誰是管理員）
async function fillLineCol() {
  if (!NOTIFY_URL) return;
  try {
    const { list } = await callNotify("list");
    const bound = new Map(list.map(x => [x.empId, x.displayName]));
    document.querySelectorAll("#staffBody td[data-linecell]").forEach(td => {
      const name = bound.get(td.dataset.linecell);
      td.innerHTML = bound.has(td.dataset.linecell)
        ? `<span class="tag ok" title="${esc(name || "")}">已綁定</span>` : '<span class="tag gray">未綁定</span>';
    });
  } catch (e) { console.warn("LINE list", e); }
}

function fillEdit() {
  const s = staff.find(x => x.uid === $("eEmp").value);
  if (!s) return;
  $("eTitle").textContent = `${s.empId} ${s.name}`;
  $("eName").value = s.name || "";
  $("eRole").value = s.role || "employee";
  if (s.company && !COMPANY_LIST.includes(s.company)) $("eCompany").insertAdjacentHTML("beforeend", `<option value="${esc(s.company)}">${esc(s.company)}</option>`);
  $("eCompany").value = s.company || COMPANY_LIST[0];
  $("eHire").value = s.hireDate || "";
  $("eSup").innerHTML = supOptions(s.empId);
  $("eSup").value = s.supervisorEmpId || "";
  $("eType").value = isPart(s) ? "part" : "full";
  $("eLang").value = s.lang === "en" ? "en" : "zh";
  $("eCalEditor").checked = s.calEditor === true;
  $("eAcctMgr").checked = s.acctMgr === true;
  $("ePartAnnual").value = s.partAnnualHours ?? "";
  const entP = annualEntitlement(s.hireDate, todayStr());
  $("ePreAnnual").value = entP && entP.start && s.preAnnualFrom === entP.start ? (s.preAnnualHours ?? "") : "";
  $("ePreHint").textContent = entP && entP.start
    ? `舊休假表上、本特休年度（${entP.start} ～ ${entP.end}）已經休過的特休。會一起從「特休剩餘」扣掉；到下一個特休年度就不再扣。`
    : "這位員工目前還沒有特休（未滿 6 個月或沒填到職日），不用填。";
  $("ePartCalc").textContent = "兼職特休＝同年資正職的特休時數 ×（過去一年實際工時 ÷ 2080 小時）。可以先按「試算」，再自行調整。";
  togglePartBox();
}
function togglePartBox() { $("ePartBox").classList.toggle("hidden", $("eType").value !== "part"); }
$("eType").onchange = togglePartBox;
$("eEmp").onchange = fillEdit;

// 兼職特休試算：讀取這位員工本特休年度開始前一年的打卡，算出實際工時，再按比例換算
$("btnPartCalc").onclick = async () => {
  const s = staff.find(x => x.uid === $("eEmp").value);
  const out = $("ePartCalc");
  if (!s) return;
  const hire = $("eHire").value || s.hireDate;
  if (!hire) { out.textContent = "請先設定到職日。"; return; }
  const today = todayStr();
  const ent = annualEntitlement(hire, today);
  if (!ent.start) { out.textContent = `到職未滿半年，${ent.end} 起才有特休。`; return; }
  $("btnPartCalc").disabled = true;
  out.textContent = "計算中…";
  try {
    const from = addMonths(ent.start, -12) < hire ? hire : addMonths(ent.start, -12);
    const snap = await getDocs(query(collection(db, "punches"), where("empId", "==", s.empId)));
    const byDay = {};
    snap.docs.forEach(d => {
      const p = { ...d.data(), ts: d.data().ts.toDate() };
      const ds = ymdToInput(p.ymd);
      if (ds >= from && ds < ent.start) (byDay[ds] = byDay[ds] || []).push(p);
    });
    let mins = 0, days = 0;
    for (const list of Object.values(byDay)) {
      const sum = summarizeDay(list, [], true);
      if (sum.firstIn && sum.lastOut) { mins += workMinutes(sum.firstIn.ts, sum.lastOut.ts); days++; }
    }
    const hours = Math.round(mins / 60 * 10) / 10;
    // 未滿一整年（例如到職第一年）時，正職工時也按同一段期間的週數比例計算
    const spanDays = Math.max(1, Math.round((Date.parse(ent.start) - Date.parse(from)) / 86400000));
    const fullHours = FULLTIME_YEAR_HOURS * Math.min(1, spanDays / 365);
    const suggest = Math.round(ent.days * HOURS_PER_DAY * Math.min(1, hours / fullHours) * 2) / 2;
    $("ePartAnnual").value = suggest;
    out.textContent = `${from} ～ ${ent.start} 共上班 ${days} 天、${hours} 小時；同年資正職特休 ${ent.days} 天（${ent.days * HOURS_PER_DAY} 小時）`
      + ` × ${hours} ÷ ${Math.round(fullHours)} ＝ 建議 ${suggest} 小時（本年度 ${ent.start} ～ ${ent.end}）。確認後請按「儲存變更」。`
      + (snap.empty ? "（系統裡還沒有這段期間的打卡紀錄，請依實際工時自行填寫）" : "");
  } catch (e) { out.textContent = errMsg(e); }
  $("btnPartCalc").disabled = false;
};

// 系統上線前已休特休：記下是哪一個特休年度（到了下一個年度自動不再扣）
function preAnnualFields(hireDate, val) {
  const ent = annualEntitlement(hireDate, todayStr());
  if (val === "" || val == null || !ent || !ent.start) return { preAnnualHours: null, preAnnualFrom: null };
  return { preAnnualHours: Math.max(0, Math.round(Number(val) * 2) / 2), preAnnualFrom: ent.start };
}
$("btnEdit").onclick = async () => {
  const msg = $("eMsg");
  const s = staff.find(x => x.uid === $("eEmp").value);
  if (!s) { showMsg(msg, "請選擇員工", "err"); return; }
  const name = $("eName").value.trim();
  if (!name) { showMsg(msg, "姓名不能空白", "err"); return; }
  if (s.uid === me.uid && $("eRole").value !== "admin") { showMsg(msg, "不能移除自己的管理員權限", "err"); return; }
  $("btnEdit").disabled = true;
  try {
    await updateDoc(doc(db, "users", s.uid), {
      name, company: $("eCompany").value, role: $("eRole").value,
      hireDate: $("eHire").value || null,
      supervisorEmpId: $("eSup").value || null,
      empType: $("eType").value, lang: $("eLang").value, calEditor: $("eCalEditor").checked, acctMgr: $("eAcctMgr").checked,
      partAnnualHours: $("eType").value === "part" && $("ePartAnnual").value !== "" ? Math.max(0, Number($("ePartAnnual").value)) : null,
      ...preAnnualFields($("eHire").value || null, $("ePreAnnual").value)
    });
    showMsg(msg, `已更新 ${name} 的資料` + (s.company !== $("eCompany").value ? `。公司已改為「${$("eCompany").value}」，之後的打卡會記在新公司；改之前的紀錄維持原公司。` : ""), "ok");
    await loadStaff();
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
  $("btnEdit").disabled = false;
};

$("staffBody").onclick = async e => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const s = staff.find(x => x.uid === btn.dataset.uid);
  if (!s) return;
  if (btn.dataset.act === "edit") {   // 選這位員工，捲到下方「編輯員工資料」
    $("eEmp").value = s.uid; fillEdit(); hideMsg($("eMsg"));
    $("editCard").scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  const msg = $("staffMsg");
  btn.disabled = true;
  try {
    if (btn.dataset.act === "unbind") {
      await resetDevice(s);
      showMsg(msg, `已重設 ${s.name} 的手機綁定，員工下次用新手機登入時會自動綁定。`, "ok");
    } else if (btn.dataset.act === "disable") {
      // 離職結算（施行細則第 9 條、第 22-2 條、第 24-1 條）：未休特休、未休補休於終止契約時折發工資
      const rs = resignSettle(s, await reqsOf(s.empId), todayStr());
      if (!btn.dataset.confirm) {
        btn.dataset.confirm = "1";
        btn.textContent = rs.total > 0 ? "確定停用並記錄離職結算" : "確定停用？";
        btn.disabled = false;
        showMsg(msg, `${s.name} 離職結算（以今天 ${rs.date} 計）：` + (rs.total > 0
          ? `未休特休 ${fmtHours(rs.annual)}${rs.prevAnnual ? `（含上一年度未結算 ${fmtHours(rs.prevAnnual)}）` : ""}、未休補休 ${fmtHours(rs.comp)}${rs.compExpired ? `（含已到期未發 ${fmtHours(rs.compExpired)}）` : ""}。
             依法應於終止契約時折發工資：特休以一日工資計、補休依各次加班當日的加班費標準計。停用時會把這份結算記在員工資料，並列入「特休／補休結算」的 Excel。`
          : "沒有未休的特休或補休。") + " 再按一次按鈕確認停用。", rs.total > 0 ? "err" : "ok");
        return;
      }
      await updateDoc(doc(db, "users", s.uid), { active: false, disabledAt: todayStr(), resignSettle: { ...rs, by: me.empId, byName: me.name, at: new Date().toISOString() } });
      const subs = staff.filter(x => x.supervisorEmpId === s.empId).map(x => x.name);
      showMsg(msg, `已停用 ${s.name} 的帳號（出勤紀錄仍會保留）。` + (rs.total > 0 ? `請薪資人員在最後一次薪資發給：未休特休 ${fmtHours(rs.annual)}、未休補休 ${fmtHours(rs.comp)}。` : "")
        + (subs.length ? `提醒：${subs.join("、")} 的直屬主管是 ${s.name}，請到「編輯員工資料」改設新主管。` : ""), "ok");
    }
    await loadStaff();
  } catch (err) { showMsg(msg, errMsg(err), "err"); btn.disabled = false; }
};

$("btnAdd").onclick = async () => {
  const msg = $("addMsg");
  const empId = normEmpId($("nEmpId").value), name = $("nName").value.trim(), pw = $("nPw").value;
  if (!validEmpId(empId)) { showMsg(msg, EMPID_RULE, "err"); return; }
  const company = $("nCompany").value;
  if (!company) { showMsg(msg, "請選擇公司名稱", "err"); return; }
  if (!name) { showMsg(msg, "請填寫姓名", "err"); return; }
  if (pw.length < 8) { showMsg(msg, "初始密碼至少 8 個字元", "err"); return; }
  $("btnAdd").disabled = true;
  try {
    const exist = await getDoc(doc(db, "logins", empId));
    if (exist.exists()) {
      const u = await getDoc(doc(db, "users", exist.data().uid));
      if (u.exists() && u.data().active) throw new Error(`員工編號 ${empId} 已經存在`);
    }
    const email = makeEmail(empId);
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, pw);
    await signOut(secondaryAuth);
    const batch = writeBatch(db);
    batch.set(doc(db, "users", cred.user.uid), {
      empId, name, company, role: $("nRole").value,
      hireDate: $("nHire").value || null, supervisorEmpId: $("nSup").value || null,
      empType: $("nType").value, partAnnualHours: null,
      active: true, deviceId: null, mustChangePassword: true, createdAt: serverTimestamp()
    });
    batch.set(doc(db, "logins", empId), { email, uid: cred.user.uid });
    await batch.commit();
    showMsg(msg, `已新增 ${name}（${empId}）。請告訴員工：編號 ${empId}，初始密碼為你剛設定的密碼。`, "ok");
    $("nEmpId").value = $("nName").value = $("nPw").value = $("nCompany").value = $("nHire").value = "";
    await loadStaff();
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
  $("btnAdd").disabled = false;
};

// 重設密碼：建立新的登入帳號並沿用原本的員工資料（舊帳號隨即失效）
$("btnResetPw").onclick = async () => {
  const msg = $("rMsg");
  const s = staff.find(x => x.uid === $("rEmp").value);
  const pw = $("rPw").value;
  if (!s) { showMsg(msg, "請選擇員工", "err"); return; }
  if (pw.length < 8) { showMsg(msg, "臨時密碼至少 8 個字元", "err"); return; }
  $("btnResetPw").disabled = true;
  try {
    await resetPassword(s, pw);   // 員工資料（含行事曆管理、帳號管理、畫面語言）全部照搬到新帳號
    $("rPw").value = "";
    showMsg(msg, `已重設 ${s.name} 的密碼，請把臨時密碼告訴員工。`, "ok");
    await loadStaff();
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
  $("btnResetPw").disabled = false;
};

// ===== 外勤統計：依行事曆「外勤行程」（events.category == "trip"）=====
const TRIP_START = "2026-11-01";   // 這天以前的行程沒有參與人員
let tripData = null;
function setTripRange(kind) {
  const t = todayStr(), y = t.slice(0, 4), m = Number(t.slice(5, 7));
  let from, to;
  const nm = m === 12 ? `${Number(y) + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
  if (kind === "month") { from = `${t.slice(0, 7)}-01`; to = addDays(nm, -1); }
  else if (kind === "last") { const ly = m === 1 ? Number(y) - 1 : Number(y), lm = m === 1 ? 12 : m - 1; from = `${ly}-${String(lm).padStart(2, "0")}-01`; to = addDays(`${t.slice(0, 7)}-01`, -1); }
  else { from = `${y}-01-01`; to = `${y}-12-31`; }
  if (from < TRIP_START) from = TRIP_START;
  if (to < from) to = from;
  $("trFrom").value = from; $("trTo").value = to;
  document.querySelectorAll("[data-tr]").forEach(b => b.classList.toggle("on", b.dataset.tr === kind));
  loadTrips();
}
document.querySelectorAll("[data-tr]").forEach(b => b.onclick = () => setTripRange(b.dataset.tr));
$("trGo").onclick = () => { document.querySelectorAll("[data-tr]").forEach(b => b.classList.remove("on")); loadTrips(); };
const dayCount = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000) + 1;
async function loadTrips() {
  let from = $("trFrom").value, to = $("trTo").value;
  hideMsg($("trMsg"));
  if (!from || !to) return showMsg($("trMsg"), "請選開始和結束日期", "err");
  if (from < TRIP_START) { from = TRIP_START; $("trFrom").value = from; }
  if (to < from) return showMsg($("trMsg"), "結束日期不能早於開始日期", "err");
  $("trBody").innerHTML = `<p class="muted">讀取中…</p>`; $("trSum").innerHTML = ""; $("trMore").innerHTML = "";
  try {
    // 活動最長 62 天，往前多抓 62 天，才算得到跨進查詢範圍的行程
    const snap = await getDocs(query(collection(db, "events"), where("startDate", ">=", addDays(from, -62)), where("startDate", "<=", to)));
    const evs = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(e => e.category === "trip" && e.endDate >= from && e.startDate <= to)
      .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title));
    const per = new Map();
    const noPeople = [];
    evs.forEach(e => {
      const ppl = e.people || [];
      if (!ppl.length) { noPeople.push(e); return; }
      const s0 = e.startDate < from ? from : e.startDate, e0 = e.endDate > to ? to : e.endDate;
      const days = dayCount(s0, e0), place = (e.location || e.title || "").trim();
      ppl.forEach(p => {
        const key = p.e || p.n;
        if (!per.has(key)) { const s = staff.find(x => x.empId === p.e); per.set(key, { empId: p.e || "", name: s ? s.name : p.n, company: s ? s.company : "", trips: [], days: 0, places: new Map() }); }
        const r = per.get(key);
        r.trips.push({ ...e, days }); r.days += days; r.places.set(place, (r.places.get(place) || 0) + 1);
      });
    });
    const rows = [...per.values()].sort((a, b) => b.trips.length - a.trips.length || b.days - a.days || a.empId.localeCompare(b.empId));
    tripData = { from, to, rows, noPeople, evs };
    const pc = rows.reduce((n, r) => n + r.trips.length, 0), dc = rows.reduce((n, r) => n + r.days, 0);
    $("trSum").innerHTML = `<span class="ct-pill ok"><b>${evs.length - noPeople.length}</b> 筆外勤行程</span><span class="ct-pill"><b>${rows.length}</b> 人參與</span>`
      + `<span class="ct-pill"><b>${pc}</b> 人次・<b>${dc}</b> 人天</span>` + (noPeople.length ? `<span class="ct-pill revoked"><b>${noPeople.length}</b> 筆沒填人員</span>` : "");
    $("trBody").innerHTML = rows.map(r => `<div class="tr-card">
      <div class="rq-head"><span class="rq-av">${esc((r.name || "?").slice(0, 1))}</span>
        <span class="rq-who"><b translate="no">${esc(r.name)}</b><small>${r.empId ? `<span class="empno">${esc(r.empId)}</span>` : ""}${r.company ? `・${esc(r.company)}` : ""}</small></span></div>
      <div class="tr-nums"><span><b>${r.trips.length}</b> 次</span><span><b>${r.days}</b> 天</span></div>
      <div class="tr-places">${[...r.places.entries()].sort((a, b) => b[1] - a[1]).map(([pl, n]) => `<span class="tr-pl">${esc(pl || "未填地點")}${n > 1 ? ` <b>×${n}</b>` : ""}</span>`).join("")}</div>
      <details class="tr-list"><summary>每次行程</summary><ul>${r.trips.map(t => `<li><span class="tr-d">${esc(t.startDate.slice(5).replace("-", "/"))}${t.endDate > t.startDate ? `–${esc(t.endDate.slice(5).replace("-", "/"))}` : ""}</span>${esc(t.title)}${t.days > 1 ? `<small>（${t.days} 天）</small>` : ""}</li>`).join("")}</ul></details>
    </div>`).join("") || `<p class="muted">這段期間沒有外勤行程。</p>`;
    const idle = staff.filter(s => !per.has(s.empId));
    $("trMore").innerHTML = (noPeople.length ? `<div class="tr-warn"><b>這些外勤行程沒有填參與人員，沒有算進統計</b>（到行事曆打開行程、選人員後儲存即可）<ul>${noPeople.map(e => `<li><span class="tr-d">${esc(e.startDate.slice(5).replace("-", "/"))}</span>${esc(e.title)}</li>`).join("")}</ul></div>` : "")
      + (rows.length && idle.length ? `<p class="muted small">這段期間沒有外勤：${idle.map(s => esc(s.name)).join("、")}</p>` : "");
  } catch (e) { $("trBody").innerHTML = ""; showMsg($("trMsg"), errMsg(e), "err"); }
}
$("trXlsx").onclick = async () => {
  if (!tripData) return showMsg($("trMsg"), "請先查詢", "err");
  try {
    await loadXlsx();
    const { from, to, rows, noPeople } = tripData, wb = XLSX.utils.book_new();
    addSheet(wb, "外勤統計", ["員工編號 Emp ID", "姓名 Name", "公司 Company", "外勤次數 Trips", "外勤天數 Days", "地點 Places"],
      rows.map(r => [r.empId, r.name, r.company || "", r.trips.length, r.days, [...r.places.entries()].sort((a, b) => b[1] - a[1]).map(([p, n]) => n > 1 ? `${p}×${n}` : p).join("、")]));
    const det = [];
    rows.forEach(r => r.trips.forEach(t => det.push([r.empId, r.name, t.startDate, t.endDate, t.days, t.title, t.location || ""])));
    addSheet(wb, "外勤明細", ["員工編號 Emp ID", "姓名 Name", "開始 Start", "結束 End", "天數 Days", "行程 Trip", "地點 Location"], det);
    if (noPeople.length) addSheet(wb, "沒填人員", ["開始 Start", "結束 End", "行程 Trip", "地點 Location"], noPeople.map(e => [e.startDate, e.endDate, e.title, e.location || ""]));
    XLSX.writeFile(wb, `外勤統計_${from}_${to}.xlsx`);
  } catch (err) { showMsg($("trMsg"), errMsg(err), "err"); }
};

// ===== 手機行事曆訂閱：每人專屬連結（calTokens/{uid}）=====
async function loadCalLinksAdmin() {
  const body = $("calTokBody");
  body.innerHTML = `<p class="muted">讀取中…</p>`;
  try {
    const snap = await getDocs(collection(db, "calTokens"));
    const has = new Map(snap.docs.map(d => [d.id, d.data()]));
    const stOf = s => { const t = has.get(s.uid); return !t ? "none" : /^[0-9a-f]{40}$/.test(t.token || "") ? "ok" : "revoked"; };
    const n = { ok: 0, revoked: 0, none: 0 };
    staff.forEach(s => n[stOf(s)]++);
    $("calTokSum").innerHTML = `<span class="ct-pill ok"><b>${n.ok}</b> 人已拿到連結</span>`
      + `<span class="ct-pill none"><b>${n.none}</b> 人還沒打開</span>`
      + (n.revoked ? `<span class="ct-pill revoked"><b>${n.revoked}</b> 人已作廢、等重新打開</span>` : "");
    const LABEL = { ok: "已拿到連結", none: "還沒打開「我的設定」", revoked: "已作廢，等他重新打開" };
    body.innerHTML = staff.map(s => {
      const st = stOf(s), t = has.get(s.uid);
      const when = t && t.at ? fmtStamp(t.at) : "";
      return `<div class="ct-card ${st}">
        <span class="rq-av">${esc((s.name || "?").slice(0, 1))}</span>
        <span class="ct-who"><b translate="no">${esc(s.name)}</b><small><span class="empno">${esc(s.empId)}</span>${s.company ? `・${esc(s.company)}` : ""}</small>
          <span class="ct-st"><i></i>${LABEL[st]}${when && st !== "none" ? `<small>${st === "ok" ? "產生於" : "作廢於"} ${esc(when)}</small>` : ""}</span></span>
        ${st === "ok" ? `<button class="small ct-void" data-ct="${s.uid}" title="連結外流時使用">作廢</button>` : ""}
      </div>`;
    }).join("") || `<p class="muted">沒有員工</p>`;
  } catch (e) { body.innerHTML = `<p>${esc(errMsg(e))}</p>`; }
}
$("calTokBody").addEventListener("click", async e => {
  const btn = e.target.closest("button[data-ct]");
  if (!btn) return;
  if (btn.dataset.sure !== "1") { btn.dataset.sure = "1"; btn.textContent = "確定作廢？"; return; }
  btn.disabled = true;
  try {
    await updateDoc(doc(db, "calTokens", btn.dataset.ct), { token: "revoked", at: serverTimestamp() });
    const s = staff.find(x => x.uid === btn.dataset.ct);
    showMsg($("ctMsg"), `${s ? s.name : ""} 的舊連結已作廢`, "ok");
    loadCalLinksAdmin();
  } catch (err) { showMsg($("ctMsg"), errMsg(err), "err"); btn.disabled = false; }
});

// ===== 簽核設定：主官／副主官、審核逾時提醒（remindHours：LINE 通知服務每小時檢查）=====
let remindHours = 24;
async function loadApproval() {
  try {
    const snap = await getDoc(doc(db, "settings", "approval"));
    approval = normApproval(snap.exists() ? snap.data() : null);
    const raw = snap.exists() ? snap.data() : {};
    remindHours = raw.remindHours == null ? 24 : Number(raw.remindHours);
  } catch (e) { console.warn("approval", e); }
}
function fillApprovalCard() {
  const opts = `<option value="">（未設定）</option>` + staff.map(s => `<option value="${esc(s.empId)}">${esc(s.empId)} ${esc(s.name)}</option>`).join("");
  $("apChief").innerHTML = opts; $("apDeputy").innerHTML = opts;
  $("apChief").value = approval.chief || ""; $("apDeputy").value = approval.deputy || "";
  $("apRemind").value = String(remindHours);
  const warn = [];
  if (approval.chief && !staff.some(s => s.empId === approval.chief)) warn.push(`主官 ${approval.chief} 已不在在職名單`);
  if (approval.deputy && !staff.some(s => s.empId === approval.deputy)) warn.push(`副主官 ${approval.deputy} 已不在在職名單`);
  if (!approval.chief && !approval.deputy) warn.push("尚未設定主官與副主官：超過 1 天的申請目前只能由管理員代為核定");
  $("apNow").textContent = warn.join("；");
  $("apNow").classList.toggle("hidden", !warn.length);
}
$("btnSaveApproval").onclick = async () => {
  const chief = $("apChief").value || null, deputy = $("apDeputy").value || null;
  if (chief && chief === deputy) { showMsg($("apMsg"), "主官和副主官不能是同一個人", "err"); return; }
  const rh = $("apRemind").value.trim() === "" ? 24 : Number($("apRemind").value);
  if (!Number.isInteger(rh) || rh < 0 || rh > 168) { showMsg($("apMsg"), "審核逾時提醒請填 0～168 的整數（0＝關閉）", "err"); return; }
  $("btnSaveApproval").disabled = true;
  try {
    await setDoc(doc(db, "settings", "approval"), { chief, deputy, remindHours: rh, remindMax: 3, updatedBy: me.empId, updatedAt: serverTimestamp() });
    approval = normApproval({ chief, deputy }); remindHours = rh;
    showMsg($("apMsg"), `已儲存：主官 ${chief ? staffName(chief) : "未設定"}、副主官 ${deputy ? staffName(deputy) : "未設定"}；審核逾時提醒：${rh ? rh + " 小時" : "關閉"}。員工重新整理打卡頁後生效。`, "ok");
    await loadStaff();
    loadPendingRequests(); loadCorrections();
  } catch (e) { showMsg($("apMsg"), errMsg(e), "err"); }
  $("btnSaveApproval").disabled = false;
};

// ===== 待審核即時提醒 =====
// 有人送出補打卡、請假／加班，或主管核准後，數字和頂端提醒會馬上更新（不用重新整理）
let pendingUnsubs = [];
const counts = { cor: 0, req: 0 };
const baseTitle = document.title;
function watchPending() {
  stopPendingWatch();
  let t1 = null, t2 = null;
  pendingUnsubs.push(onSnapshot(query(collection(db, "corrections"), where("status", "in", PENDING)), () => {
    clearTimeout(t1); t1 = setTimeout(loadCorrections, 300);
  }, () => {}));
  pendingUnsubs.push(onSnapshot(query(collection(db, "requests"), where("status", "in", REQ_OPEN)), () => {
    clearTimeout(t2); t2 = setTimeout(loadPendingRequests, 300);
  }, () => {}));
}
function stopPendingWatch() { pendingUnsubs.splice(0).forEach(u => u()); }
function renderBanner() {
  const parts = [];
  if (counts.req) parts.push(`<a href="#" data-go="tReq">請假／加班 ${counts.req} 張</a>`);
  if (counts.cor) parts.push(`<a href="#" data-go="tCor">補打卡 ${counts.cor} 張</a>`);
  $("admBanner").classList.toggle("hidden", !parts.length);
  $("admBanner").innerHTML = parts.length ? `📋 簽核中：${parts.join("、")}（由主管核定，必要時可代核）` : "";
  const n = counts.req + counts.cor;
  document.title = n ? `(${n}) ${baseTitle}` : baseTitle;
}
$("admBanner").onclick = e => {
  const a = e.target.closest("a[data-go]");
  if (!a) return;
  e.preventDefault();
  document.querySelector(`.tabs button[data-tab="${a.dataset.go}"]`).click();
};

// ===== 補打卡審核 =====
let pending = [];
async function loadCorrections() {
  const body = $("corBody");
  try {
    const snap = await getDocs(query(collection(db, "corrections"), where("status", "in", PENDING)));
    pending = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    $("corCount").textContent = pending.length ? `(${pending.length})` : "";
    counts.cor = pending.length; renderBanner();
    body.innerHTML = pending.map(c => `<tr>
        <td><span class="empno">${esc(c.empId)}</span>${esc(c.name)}</td>
        <td>${esc(c.date)} ${esc(c.time)}</td><td>${TYPE_LABEL[c.type]}</td><td>${esc(c.reason)}</td>
        <td>${esc(stageText(approval, c, staffName))}${timelineHtml(c, staffName)}</td>
        <td>${c.empId === me.empId ? '<span class="muted">本人的申請不能自己核准</span>'
          : `<button class="small" data-act="approve" data-id="${c.id}">代為核准</button>
            <button class="small danger" data-act="reject" data-id="${c.id}">駁回</button>`}</td></tr>`).join("")
      || `<tr><td colspan="6" class="muted">目前沒有簽核中的補打卡</td></tr>`;
  } catch (e) { body.innerHTML = `<tr><td colspan="6">${esc(errMsg(e))}</td></tr>`; }
}

$("corBody").onclick = async e => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const c = pending.find(x => x.id === btn.dataset.id);
  if (!c) return;
  btn.disabled = true;
  try {
    const batch = writeBatch(db);
    const review = { finalBy: me.empId, finalAt: serverTimestamp(), finalNote: "", finalRole: "admin" };
    if (btn.dataset.act === "approve") {
      const when = new Date(`${c.date}T${c.time}:00+08:00`);
      batch.set(doc(collection(db, "punches")), {
        uid: c.uid, empId: c.empId, name: c.name, company: c.company,
        type: c.type, mode: "correction",
        ts: Timestamp.fromDate(when), ym: ymOf(when), ymd: ymdOf(when),
        lat: null, lng: null, accuracy: null, distance: null,
        customer: "", note: c.reason, correctionId: c.id, approvedBy: me.empId, deviceId: null
      });
      batch.update(doc(db, "corrections", c.id), { status: "approved", ...review });
      if (c.date === todayStr()) {
        // 今天的補打卡也更新到看板
        const pref = doc(db, "presence", `${ymdOf(when)}_${c.empId}`);
        const cur = await getDoc(pref);
        const pd = cur.exists() ? cur.data() : {};
        const upd = { ymd: ymdOf(when), empId: c.empId, name: c.name, company: c.company, lastAt: serverTimestamp() };
        if (!cur.exists()) { upd.mode = "office"; upd.customer = ""; upd.lastType = c.type; }
        if (c.type === "in" && (!pd.inAt || pd.inAt.toDate() > when)) upd.inAt = Timestamp.fromDate(when);
        if (c.type === "out") { upd.outAt = Timestamp.fromDate(when); upd.lastType = "out"; }
        batch.set(pref, upd, { merge: true });
      }
    } else {
      batch.update(doc(db, "corrections", c.id), { status: "rejected", ...review });
    }
    await batch.commit();
    notify("correction", c.id);
    showMsg($("corMsg"), `已${btn.dataset.act === "approve" ? "代為核准" : "駁回"} ${c.name} 的申請`, "ok");
    await loadCorrections();
    loadDay();
    loadReport();
  } catch (err) { showMsg($("corMsg"), errMsg(err), "err"); btn.disabled = false; }
};

// ===== 請假／加班審核 =====
// 離職結算：本年度未休特休（含遞延）＋上一年度還沒結算的未休特休；未休補休（含已到期但還沒記錄發給的）
function resignSettle(s, reqs, today) {
  const goLive = officeCfg.goLive || "0000-00-00";
  const ent = s.hireDate ? annualEntitlement(s.hireDate, today) : null;
  const cur = ent && ent.start ? annualPeriodInfo(s, reqs, ent.start) : null;
  const prev = cur && cur.prevStart ? annualPeriodInfo(s, reqs, cur.prevStart) : null;
  const curLeft = cur ? Math.max(0, cur.total - cur.used) : 0;
  const prevAnnual = prev && !prev.settle && prev.end > goLive ? prev.unused : 0;
  const cl = compLots(reqs, today, s.hireDate, s.compSettle || {});
  const compLotsLeft = cl.lots.filter(l => l.left > 0).map(l => ({ id: l.id, otDate: l.date, hours: l.left, expired: l.exp <= today }));
  const annual = curLeft + prevAnnual, comp = cl.left + cl.expired;
  return { date: today, annual, prevAnnual, comp, compExpired: cl.expired, compLots: compLotsLeft, total: annual + comp,
    annualPeriod: cur ? `${cur.start} ~ ${addDays(cur.end, -1)}` : "" };
}

// ===== 特休／補休結算 =====
let settleRows = [];
async function loadSettle() {
  const body = $("stBody"), cbody = $("ctBody");
  body.innerHTML = `<tr><td colspan="9" class="muted">計算中…</td></tr>`;
  cbody.innerHTML = `<tr><td colspan="5" class="muted">計算中…</td></tr>`;
  hideMsg($("stMsg"));
  try {
    const today = todayStr(), goLive = officeCfg.goLive || "0000-00-00";
    const [rq, ns] = await Promise.all([getDocs(collection(db, "requests")), getDocs(collection(db, "annualNotices")).catch(() => null)]);
    const all = rq.docs.map(d => ({ id: d.id, ...d.data() }));
    noticeOf = {};
    if (ns) ns.docs.forEach(d => { const n = d.data(); (noticeOf[n.empId] = noticeOf[n.empId] || []).push(n); });
    Object.values(noticeOf).forEach(a => a.sort((x, y) => tsMs(y.sentAt) - tsMs(x.sentAt)));
    settleRows = staff.map(s => {
      const reqs = all.filter(r => r.empId === s.empId);
      const ent = s.hireDate ? annualEntitlement(s.hireDate, today) : null;
      const cur = ent && ent.start ? annualPeriodInfo(s, reqs, ent.start) : null;
      const prev = cur && cur.prevStart ? annualPeriodInfo(s, reqs, cur.prevStart) : null;
      return { s, ent, cur, prev: prev && prev.end > goLive ? prev : null, comp: compLots(reqs, today, s.hireDate, s.compSettle || {}), today };
    });
    body.innerHTML = settleRows.map(({ s, ent, cur, prev }) => {
      const who = `<td class="c-who"><span class="empno">${esc(s.empId)}</span>${esc(s.name)}</td>`;
      if (!s.hireDate) return `<tr>${who}<td colspan="7" class="c-full"><span class="tag warn">未設定到職日</span></td>${noticeCell(s, null)}</tr>`;
      let p = `<td colspan="5" class="muted c-noprev">—</td>`;
      if (prev) {
        const st = prev.settle;
        const act = st
          ? `${st.pay ? `<span class="tag ok">發給工資 ${fmtHours(st.pay)}</span> ` : ""}${st.defer ? `<span class="tag field">遞延 ${fmtHours(st.defer)}</span> ` : ""}${!st.pay && !st.defer ? '<span class="tag gray">已休完</span> ' : ""}
             <button class="small secondary" data-st="undo" data-uid="${s.uid}" data-start="${prev.start}">撤銷</button>`
          : prev.unused <= 0 ? `<button class="small secondary" data-st="done" data-uid="${s.uid}" data-start="${prev.start}">確認已休完</button>`
          : `<span class="muted small">應於 ${esc(addDays(prev.end, 29))} 前發給（或下次發薪日）</span><br>
             <button class="small" data-st="pay" data-uid="${s.uid}" data-start="${prev.start}">全部發給工資</button>
             ${prev.deferrable > 0 ? `<button class="small secondary" data-st="defer" data-uid="${s.uid}" data-start="${prev.start}">遞延一年${prev.payOnly ? `（另發 ${fmtHours(prev.payOnly)}）` : ""}</button>` : ""}`;
        p = `<td class="c-prev" data-l="已結束年度（待結算）">${esc(prev.start)} ～ ${esc(addDays(prev.end, -1))}</td><td class="c-tot" data-l="應休">${fmtHours(prev.total)}${prev.carry ? `<br><span class="muted">含遞延 ${fmtHours(prev.carry)}</span>` : ""}</td>
          <td class="c-used" data-l="已休">${fmtHours(prev.used)}</td><td class="c-un" data-l="未休"><b>${fmtHours(prev.unused)}</b></td><td class="c-act">${act}</td>`;
      }
      const left = cur ? cur.total - cur.used : 0;
      const daysLeft = cur ? Math.round((Date.parse(cur.end) - Date.parse(todayStr())) / 86400000) : null;
      const c = cur
        ? `<td class="c-cur" data-l="本年度">${esc(cur.start)} ～ ${esc(addDays(cur.end, -1))}<br><span class="muted">剩 ${daysLeft} 天結束</span></td>
           <td class="c-left" data-l="剩餘"><b>${fmtHours(left)}</b>${cur.carry ? `<br><span class="muted">含遞延 ${fmtHours(cur.carry)}</span>` : ""}${daysLeft <= 60 && left > 0 ? '<br><span class="tag warn">請提醒排休</span>' : ""}</td>`
        : `<td colspan="2" class="muted c-full" data-l="本年度">${ent ? esc(ent.end) + " 起可休" : "—"}</td>`;
      return `<tr class="${prev && !prev.settle && prev.unused > 0 ? "hl" : ""}">${who}${p}${c}${noticeCell(s, cur, left)}</tr>`;
    }).join("") || `<tr><td colspan="9" class="muted">沒有員工</td></tr>`;

    const crow = [];
    const recent = addDays(today, -90);
    settleRows.forEach(({ s, comp, today }) => {
      comp.lots.filter(l => l.left > 0 && (l.exp <= today || Date.parse(l.exp) - Date.parse(today) <= 30 * 86400000)).forEach(l => {
        crow.push({ s, l, st: l.exp <= today ? "expired" : "soon" });
      });
      comp.paidLots.filter(l => (l.paid.at || "").slice(0, 10) >= recent).forEach(l => crow.push({ s, l, st: "paid" }));
    });
    crow.sort((a, b) => (a.st === "paid") - (b.st === "paid") || a.l.exp.localeCompare(b.l.exp));
    // 補休期限末日＝到期日（exp）前一天
    const payNote = l => { const bs = otPayBuckets(otDayKind(l.date), l.hours, l.left); return bs.length ? `<div class="ct-pay">${esc(OT_KIND_LABEL[otDayKind(l.date)])}：${bs.map(([t, h]) => `${esc(t)} ${fmtHours(h)}`).join("、")}</div>` : ""; };
    cbody.innerHTML = crow.map(({ s, l, st }) => `<tr class="${st === "expired" ? "hl" : ""}"><td class="c-who"><span class="empno">${esc(s.empId)}</span>${esc(s.name)}</td>
      <td class="c-a" data-l="加班日期">${esc(l.date)}</td><td class="c-b" data-l="補休期限">${esc(addDays(l.exp, -1))}</td><td class="c-c" data-l="未休時數">${fmtHours(st === "paid" ? Number(l.paid.hours) || 0 : l.left)}${st === "expired" ? payNote(l) : ""}</td>
      <td class="c-act">${st === "expired"
        ? `<span class="tag late">已到期，改發加班費</span><br><span class="muted small">應於 ${esc(compPayDeadline(l.exp))} 前發給（或下次發薪日），依加班當日標準計算</span><br>
           <button class="small" data-ct="pay" data-uid="${s.uid}" data-lot="${esc(l.id)}">已發給</button>`
        : st === "paid"
        ? `<span class="tag ok">已發給 ${esc(l.paid.payDate || "")}</span> <span class="muted small">${esc(l.paid.byName || "")}</span>
           <button class="small secondary" data-ct="undo" data-uid="${s.uid}" data-lot="${esc(l.id)}">撤銷</button>`
        : '<span class="tag warn">30 天內到期</span>'}</td></tr>`).join("")
      || `<tr><td colspan="5" class="muted">目前沒有到期或 30 天內到期的補休 👍</td></tr>`;
  } catch (e) {
    body.innerHTML = `<tr><td colspan="9">${esc(errMsg(e))}</td></tr>`;
  }
}
$("stBody").addEventListener("click", async e => {
  const btn = e.target.closest("button[data-st]");
  if (!btn) return;
  const row = settleRows.find(x => x.s.uid === btn.dataset.uid);
  if (!row || !row.prev || row.prev.start !== btn.dataset.start) return;
  const P = row.prev, act = btn.dataset.st;
  const map = { ...(row.s.annualSettle || {}) };
  if (act === "undo") {
    if (btn.dataset.sure !== "1") { btn.dataset.sure = "1"; btn.textContent = "確定撤銷？"; return; }
    delete map[P.start];
  } else {
    const rec = act === "defer" ? { pay: P.payOnly, defer: P.deferrable } : act === "pay" ? { pay: P.unused, defer: 0 } : { pay: 0, defer: 0 };
    map[P.start] = { ...rec, unused: P.unused, end: P.end, by: me.empId, byName: me.name, at: new Date().toISOString() };
  }
  btn.disabled = true;
  try {
    await updateDoc(doc(db, "users", row.s.uid), { annualSettle: map });
    row.s.annualSettle = map;
    const st = staff.find(x => x.uid === row.s.uid); if (st) st.annualSettle = map;
    showMsg($("stMsg"), `${row.s.name}：${act === "undo" ? "已撤銷" : "已記錄"}`, "ok");
    loadSettle();
  } catch (err) { showMsg($("stMsg"), errMsg(err), "err"); btn.disabled = false; }
});
// ===== 特休通知（施行細則第 24 條第 3 項、第 24-2 條）=====
// 通知由 LINE 通知服務每天 09:00 自動發送並記錄在 annualNotices；這裡顯示最近一次，並可手動補發排休提醒
let noticeOf = {};
const NOTICE_TYPE = { grant: "年度告知", r60: "排休提醒（剩 60 天）", r30: "排休提醒（剩 30 天）", manual: "手動提醒排休", comp30: "補休到期提醒" };
function tsMs(t) { return t && typeof t.toMillis === "function" ? t.toMillis() : t ? Date.parse(t) || 0 : 0; }
function fmtTs(t) {
  const ms = tsMs(t); if (!ms) return "";
  const p = new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms));
  const g = k => (p.find(x => x.type === k) || {}).value;
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}`;
}
function noticeCell(s, cur, left = 0) {
  const list = (noticeOf[s.empId] || []).filter(n => n.type !== "comp30"), last = list[0];
  const grant = cur ? list.find(n => n.type === "grant" && n.periodStart === cur.start && n.ok) : null;
  let h = last
    ? `${last.ok ? '<span class="tag ok">已送出</span>' : `<span class="tag late">未送達：${esc(last.error || "失敗")}</span>`}
       <div class="small">${esc(fmtTs(last.sentAt))}・${esc(NOTICE_TYPE[last.type] || last.type)}${last.by && last.by !== "auto" ? `（${esc(last.byName || last.by)}）` : ""}</div>`
    : '<span class="muted small">尚無通知紀錄</span>';
  if (cur) {
    // 特休年度在系統上線前就開始的：當時的告知不在系統裡（請以紙本等紀錄為準），不算漏發
    const before = !grant && cur.start < (officeCfg.goLive || "0000-00-00");
    h += `<div class="small ${grant || before ? "muted" : "warn-t"}">本年度告知：${grant ? esc(fmtTs(grant.sentAt).slice(0, 10)) : before ? "系統上線前（無系統紀錄）" : "尚未送達"}</div>`;
  }
  if (cur && left > 0 && NOTIFY_URL) h += `<button class="small secondary" data-an="${esc(s.empId)}">立即提醒排休</button>`;
  return `<td class="c-nt" data-l="特休通知">${h}</td>`;
}
$("stBody").addEventListener("click", async e => {
  const btn = e.target.closest("button[data-an]");
  if (!btn) return;
  const s = staff.find(x => x.empId === btn.dataset.an);
  if (btn.dataset.sure !== "1") { btn.dataset.sure = "1"; btn.textContent = `確定傳 LINE 給 ${s ? s.name : ""}？`; return; }
  btn.disabled = true; btn.textContent = "傳送中…";
  try {
    const r = await callNotify("annualRemind", { empId: btn.dataset.an });
    showMsg($("stMsg"), `已用 LINE 提醒 ${r.name}：特休年度在 ${r.last} 結束，還有 ${r.left} 沒休。`, "ok");
  } catch (err) { showMsg($("stMsg"), errMsg(err), "err"); }
  loadSettle();
});

// 到期補休：記錄已折發加班費（施行細則第 22-2 條：公司要能舉證）
$("ctBody").addEventListener("click", async e => {
  const btn = e.target.closest("button[data-ct]");
  if (!btn) return;
  const row = settleRows.find(x => x.s.uid === btn.dataset.uid);
  if (!row) return;
  const id = btn.dataset.lot, act = btn.dataset.ct;
  const map = { ...(row.s.compSettle || {}) };
  if (act === "undo") {
    if (btn.dataset.sure !== "1") { btn.dataset.sure = "1"; btn.textContent = "確定撤銷？"; return; }
    delete map[id];
  } else {
    const l = row.comp.expiredLots.find(x => x.id === id);
    if (!l) return;
    if (btn.dataset.sure !== "1") { btn.dataset.sure = "1"; btn.textContent = `確認已發給 ${fmtHours(l.left)} 加班費？`; return; }
    map[id] = { hours: l.left, otDate: l.date, exp: l.exp, payDate: todayStr(), by: me.empId, byName: me.name, at: new Date().toISOString() };
  }
  btn.disabled = true;
  try {
    await updateDoc(doc(db, "users", row.s.uid), { compSettle: map });
    row.s.compSettle = map;
    const st = staff.find(x => x.uid === row.s.uid); if (st) st.compSettle = map;
    showMsg($("stMsg"), `${row.s.name}：${act === "undo" ? "已撤銷" : "已記錄補休折發加班費"}`, "ok");
    loadSettle();
  } catch (err) { showMsg($("stMsg"), errMsg(err), "err"); btn.disabled = false; }
});
// 加班那天是平日、休息日（週六）或例假／國定假日（週日、國定假日）：補休到期改發加班費時依當日標準計算
const OT_KIND_LABEL = { weekday: "平日加班", rest: "休息日加班", off: "例假／國定假日加班" };
function otDayKind(d) {
  if (holidays && holidays.has && holidays.has(d)) return "off";
  const w = weekdayOf(d);
  return w === 0 ? "off" : w === 6 ? "rest" : "weekday";
}
$("stXlsx").onclick = async () => {
  try {
    await loadXlsx();
    const wb = XLSX.utils.book_new();
    addSheet(wb, "特休結算", ["員工編號 Emp ID", "姓名 Name", "已結束年度 Period", "應休(小時)", "已休(小時)", "未休(小時)", "發給工資(小時)", "遞延(小時)", "處理人", "本年度 Current", "本年度剩餘(小時)"],
      settleRows.map(({ s, cur, prev }) => [s.empId, s.name,
        prev ? `${prev.start} ~ ${addDays(prev.end, -1)}` : "", prev ? prev.total : "", prev ? prev.used : "", prev ? prev.unused : "",
        prev && prev.settle ? prev.settle.pay : "", prev && prev.settle ? prev.settle.defer : "", prev && prev.settle ? prev.settle.byName || "" : "",
        cur ? `${cur.start} ~ ${addDays(cur.end, -1)}` : "", cur ? cur.total - cur.used : ""]));
    const crows = [];
    settleRows.forEach(({ s, comp }) => comp.expiredLots.forEach(l => crows.push([s.empId, s.name, l])));
    const B = (l, i) => { const bs = otPayBuckets(otDayKind(l.date), l.hours, l.left); return bs[i] ? `${bs[i][0]}：${bs[i][1]}` : ""; };
    addSheet(wb, "補休到期", ["員工編號 Emp ID", "姓名 Name", "加班日期 OT Date", "當日類別 Day Type", "加班時數 OT Hours", "補休期限 Last Day", "未休時數 Hours", "時段1 Rate band 1", "時段2 Rate band 2", "時段3 Rate band 3", "發給期限 Pay By"],
      crows.map(([id, name, l]) => [id, name, l.date, OT_KIND_LABEL[otDayKind(l.date)], l.hours, addDays(l.exp, -1), l.left, B(l, 0), B(l, 1), B(l, 2), compPayDeadline(l.exp)]));
    const prows = [];
    settleRows.forEach(({ s }) => Object.values(s.compSettle || {}).forEach(p =>
      prows.push([s.empId, s.name, p.otDate || "", p.exp ? addDays(p.exp, -1) : "", p.hours, p.payDate || "", p.byName || ""])));
    const gone = (await getDocs(collection(db, "users"))).docs.map(d => d.data()).filter(u => u.resignSettle)
      .sort((a, b) => (b.resignSettle.date || "").localeCompare(a.resignSettle.date || ""));
    addSheet(wb, "離職結算", ["員工編號 Emp ID", "姓名 Name", "結算日 Date", "未休特休(小時)", "其中上一年度(小時)", "未休補休(小時)", "其中已到期(小時)", "處理人 By"],
      gone.map(u => { const r = u.resignSettle; return [u.empId, u.name, r.date, r.annual, r.prevAnnual, r.comp, r.compExpired, r.byName || ""]; }));
    addSheet(wb, "補休折發紀錄", ["員工編號 Emp ID", "姓名 Name", "加班日期 OT Date", "補休期限 Last Day", "折發時數 Hours", "發給日期 Paid On", "處理人 By"], prows);
    XLSX.writeFile(wb, `特休補休結算_${todayStr()}.xlsx`);
  } catch (err) { showMsg($("stMsg"), errMsg(err), "err"); }
};

let pendingCans = [];
let pendingReqs = [];
const reqCache = {}; // empId → 該員工所有申請（算餘額用）
async function reqsOf(empId) {
  if (!reqCache[empId]) {
    const snap = await getDocs(query(collection(db, "requests"), where("empId", "==", empId)));
    reqCache[empId] = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  }
  return reqCache[empId];
}
function statusTag(r) { return tagsHtml([STATUS_INFO[r.status] || ["gray", r.status]]); }


// ===== 簽核中的單：卡片 =====
const REQ_OPEN = ["pending_agent", "agent_declined", "pending_supervisor", "pending_admin"];
function waitText(ms) {
  if (!ms) return "";
  const h = Math.max(0, Math.floor((Date.now() - ms) / 3600000));
  return h < 1 ? "剛送到" : h < 24 ? `已等 ${h} 小時` : `已等 ${Math.floor(h / 24)} 天${h % 24 ? ` ${h % 24} 小時` : ""}`;
}
function daysAway(r, today) {
  const d = r.kind === "leave" ? r.startDate : r.date;
  if (!d) return "";
  const n = Math.round((Date.parse(d) - Date.parse(today)) / 86400000);
  return n === 0 ? ["今天", "warn"] : n === 1 ? ["明天", "warn"] : n > 1 ? [`${n} 天後`, "gray"] : [`${-n} 天前`, "late"];
}
function reqSteps(r) {
  const steps = [];
  steps.push({ s: "done", role: r._cancel ? "申請銷假" : "送出申請", name: r.name, sub: fmtStamp(r.createdAt) });
  // 代理人
  if (!r._cancel && r.agent && (needsAgent(r) || r.agentBy || r.agentSkipBy)) {
    const cur = r.status === "pending_agent", no = r.status === "agent_declined";
    const since = cur ? tsMs(r.agentAskAt || r.createdAt) : null;
    steps.push({ s: r.agentBy && !no ? "done" : cur ? "cur" : no ? "no" : r.agentSkipBy ? "skip" : "todo", role: "代理人", name: r.agentName || staffName(r.agent),
      sub: no ? "無法代理" : r.agentBy ? `${fmtStamp(r.agentAt)} 同意` : r.agentSkipBy ? `未回覆，${staffName(r.agentSkipBy)} 略過` : cur ? waitText(since) : "",
      late: cur && since && Date.now() - since > (remindHours || 24) * 3600000 });
  }
  if (r.supervisorEmpId || r.supBy) {
    const done = !!r.supBy, cur = r.status === "pending_supervisor";
    const since = cur ? tsMs(r.agentAt || r.createdAt) : null;
    steps.push({ s: done ? "done" : cur ? "cur" : "todo", role: "直屬主管", name: staffName(r.supBy || r.supervisorEmpId),
      sub: done ? `${fmtStamp(r.supAt)} 核准` : cur ? waitText(since) : "", late: cur && since && Date.now() - since > (remindHours || 24) * 3600000 });
  }
  const f = finalApprover(approval, r.empId);
  const curF = r.status === "pending_admin" || r.status === "pending";
  const sinceF = curF ? tsMs(r.supAt || r.createdAt) : null;
  steps.push({ s: curF ? "cur" : "todo", role: f ? TOP_LABEL[topRole(approval, f)] : "管理員", name: f ? staffName(f) : "代為核定",
    sub: curF ? waitText(sinceF) : "最後核定", late: curF && sinceF && Date.now() - sinceF > (remindHours || 24) * 3600000 });
  const alsoChief = curF && f && topRole(approval, f) === "deputy" && approval.chief && r.empId !== approval.chief
    ? `<div class="rq-also">主官 ${esc(staffName(approval.chief))} 也可以核定</div>` : "";
  return `<ol class="rq-steps">${steps.map((x, i) => `<li class="${x.s}${x.late ? " late" : ""}"><span class="dot">${x.s === "done" ? "✓" : x.s === "no" ? "✕" : x.s === "skip" ? "–" : i + 1}</span>
    <span class="txt"><em>${esc(x.role)}</em><b translate="no">${esc(x.name)}</b>${x.sub ? `<small>${esc(x.sub)}</small>` : ""}</span></li>`).join("")}</ol>${alsoChief}`;
}
function reqCardHtml(r, bal, today) {
  const emp = staff.find(s => s.empId === r.empId) || {};
  const away = daysAway(r, today);
  const typeCls = r.kind === "overtime" ? "ot" : r.leaveType === "sick" || r.leaveType === "hospital" ? "sick" : r.leaveType === "annual" || r.leaveType === "comp" ? "annual" : "personal";
  const rows = r._cancel
    ? [["銷假內容", cancelText(r._cancel)], ["銷假原因", r.reason], ...(r.supNote ? [["主管意見", r.supNote]] : [])]
    : [["事由", r.reason || "（未填）"], ...(r.agentName ? [["代理人", r.agentName]] : []), ...(r.supNote ? [["主管意見", r.supNote]] : []), ...(bal ? [["餘額", bal]] : [])];
  return `<div class="req rq-card">
    <div class="rq-head">
      <span class="rq-av">${esc((r.name || "?").slice(0, 1))}</span>
      <span class="rq-who"><b translate="no">${esc(r.name)}</b><small><span class="empno">${esc(r.empId)}</span>${emp.company ? `・${esc(emp.company)}` : ""}</small></span>
      ${statusTag(r)}
    </div>
    <div class="rq-what">
      ${r._cancel ? `<span class="rq-type cx">銷假</span>` : ""}<span class="rq-type ${typeCls}">${esc(reqTitle(r))}</span>
      <span class="rq-hours">${r.hours}<small> 小時</small></span>
      <span class="rq-when">${esc(reqWhen(r))}</span>
      ${away ? `<span class="tag ${away[1]}">${away[0]}</span>` : ""}
    </div>
    <dl class="rq-info">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v || "—")}</dd>`).join("")}</dl>
    ${reqSteps(r)}
    ${r.status === "agent_declined" ? `<div class="meta rq-note">代理人無法代理${r.agentNote ? `（${esc(r.agentNote)}）` : ""}，已退回給 ${esc(r.name)} 換代理人重新送出</div>` : ""}
    ${r.status === "pending_agent" ? `<div class="meta rq-note">代理人還沒同意。你按「代為核准」會略過代理人，紀錄上會註明</div>` : ""}
    ${r.empId === me.empId ? `<div class="meta muted">本人的申請不能自己核准</div>` : r.status === "agent_declined" ? "" : `<div class="acts rq-acts">
      <input placeholder="意見（選填）" data-note="${r.id}">
      <button class="small" data-act="approve" data-id="${r.id}">代為核准</button>
      <button class="small danger" data-act="reject" data-id="${r.id}">駁回</button>
    </div>`}
  </div>`;
}

async function loadPendingRequests() {
  const body = $("reqBody");
  try {
    Object.keys(reqCache).forEach(k => delete reqCache[k]);
    const [snap, csnap] = await Promise.all([
      getDocs(query(collection(db, "requests"), where("status", "in", REQ_OPEN))),
      getDocs(query(collection(db, "leaveCancels"), where("status", "in", ["pending_supervisor", "pending_admin"]))).catch(() => ({ docs: [] }))
    ]);
    pendingCans = csnap.docs.map(d => ({ id: d.id, ...d.data() }));
    // 銷假也排進同一個清單（用原本假單的時段排序）
    const asReq = c => ({ ...c, id: "c:" + c.id, _cancel: c, kind: "leave", hours: c.origHours,
      startDate: c.origStartDate, endDate: c.origEndDate, startHour: c.origStartHour, endHour: c.origEndHour });
    pendingReqs = [...snap.docs.map(d => ({ id: d.id, ...d.data() })), ...pendingCans.map(asReq)]
      .sort((a, b) => reqSortKey(a).localeCompare(reqSortKey(b)));
    $("reqCount").textContent = pendingReqs.length ? `(${pendingReqs.length})` : "";
    counts.req = pendingReqs.length; renderBanner();
    if (!pendingReqs.length) { body.innerHTML = "目前沒有簽核中的申請"; return; }
    const today = todayStr();
    const parts = [];
    for (const r of pendingReqs) {
      let bal = "";
      if (r._cancel) { parts.push(reqCardHtml(r, "", today)); continue; }
      if (r.kind === "leave" && (r.leaveType === "annual" || r.leaveType === "comp")) {
        const emp = staff.find(s => s.empId === r.empId);
        const b = computeBalances(await reqsOf(r.empId), emp ? emp.hireDate : null, today, emp);
        bal = r.leaveType === "annual"
          ? (emp && emp.hireDate ? `特休剩餘 ${fmtHours(b.annualLeft)}（已含本單）` : "⚠ 尚未設定到職日，無法核對特休")
          : `補休剩餘 ${fmtHours(b.compLeft)}（已含本單）`;
      }
      if (r.kind === "overtime") {
        const month = (await reqsOf(r.empId)).filter(x => x.kind === "overtime" && x.ym === r.ym
          && ["pending_agent", "agent_declined", "pending_supervisor", "pending_admin", "approved"].includes(x.status)).reduce((a, x) => a + x.hours, 0);
        bal = `該員工本月加班累計 ${month} 小時` + (month > 46 ? "（⚠ 超過 46 小時）" : "");
      }
      parts.push(reqCardHtml(r, bal, today));
    }
    body.innerHTML = parts.join("");
  } catch (e) { body.textContent = errMsg(e); }
}

$("reqBody").onclick = async e => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const r = pendingReqs.find(x => x.id === btn.dataset.id);
  if (!r) return;
  const note = (document.querySelector(`#reqBody input[data-note="${r.id}"]`)?.value || "").trim();
  btn.disabled = true;
  if (r._cancel) {
    const ok = btn.dataset.act === "approve";
    try {
      await reviewCancel(r._cancel, { ok, step: "admin", me, note, approval });
      notify("cancel", r._cancel.id);
      showMsg($("reqMsg"), ok ? `已代為核准 ${r.name} 的銷假，假單已更新、時數已退回` : `已駁回 ${r.name} 的銷假，原本的假不變`, "ok");
      await loadApprovedLeaves();
      loadPendingRequests(); loadRecords(); loadDay(); loadReport();
    } catch (err) { showMsg($("reqMsg"), errMsg(err), "err"); btn.disabled = false; }
    return;
  }
  try {
    await updateDoc(doc(db, "requests", r.id), {
      status: btn.dataset.act === "approve" ? "approved" : "rejected",
      finalBy: me.empId, finalAt: serverTimestamp(), finalNote: note, finalRole: "admin",
      ...(r.status === "pending_agent" ? { agentSkipBy: me.empId } : {})
    });
    notify("request", r.id);
    showMsg($("reqMsg"), `已${btn.dataset.act === "approve" ? "代為核准" : "駁回"} ${r.name} 的${reqTitle(r)}申請`, "ok");
    await loadApprovedLeaves();
    loadPendingRequests();
    loadRecords();
    loadDay();
    loadReport();
  } catch (err) { showMsg($("reqMsg"), errMsg(err), "err"); btn.disabled = false; }
};

// ===== 請假／加班紀錄 =====
let monthReqs = [];
$("recMonth").onchange = () => loadRecords();

async function loadRecords() {
  try {
    const ym = Number($("recMonth").value.replace("-", ""));
    const snap = await getDocs(query(collection(db, "requests"), where("ym", "==", ym)));
    monthReqs = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => reqSortKey(a).localeCompare(reqSortKey(b)));
    // 統計
    const sums = {};
    for (const r of monthReqs.filter(x => x.status === "approved")) {
      const s = sums[r.empId] = sums[r.empId] || { name: r.name, annual: 0, comp: 0, personal: 0, sick: 0, other: 0, otPay: 0, otComp: 0 };
      if (r.kind === "overtime") { r.comp === "comp" ? s.otComp += r.hours : s.otPay += r.hours; continue; }
      if (r.leaveType === "annual") s.annual += r.hours;
      else if (r.leaveType === "comp") s.comp += r.hours;
      else if (r.leaveType === "personal" || r.leaveType === "family") s.personal += r.hours;
      else if (r.leaveType === "sick") s.sick += r.hours;
      else s.other += r.hours;
    }
    const ids = Object.keys(sums).sort();
    const n = v => v ? v : '<span class="muted">0</span>';
    $("recSum").innerHTML = ids.length ? ids.map(id => {
      const s = sums[id];
      return `<tr><td>${esc(s.name)}<br><span class="muted">${esc(id)}</span></td><td>${n(s.annual)}</td><td>${n(s.comp)}</td>
        <td>${n(s.personal)}</td><td>${n(s.sick)}</td><td>${n(s.other)}</td><td>${n(s.otPay)}</td><td>${n(s.otComp)}</td></tr>`;
    }).join("") : `<tr><td colspan="8" class="muted">本月沒有已核准的請假或加班</td></tr>`;
    // 明細
    $("recList").innerHTML = monthReqs.length ? monthReqs.map(r => `<div class="req">
        <div class="top"><span class="title">${esc(r.name)}（${esc(r.empId)}）・${esc(reqTitle(r))}・${r.hours} 小時</span>${statusTag(r)}</div>
        <div class="meta">${esc(reqWhen(r))}</div>
        <div class="meta">事由：${esc(r.reason || "（未填）")}</div>${r.agentName ? `<div class="meta">代理人：${esc(r.agentName)}</div>` : ""}
        ${timelineHtml(r, staffName)}
        ${[...reviewNotes(r, staffName), PENDING.includes(r.status) ? "⏳ " + stageText(approval, r, staffName) : ""]
          .filter(Boolean).map(x => `<div class="meta">${esc(x)}</div>`).join("")}
        ${r.status === "approved" ? `<div class="acts"><button class="small secondary" data-revoke="${r.id}">撤銷核准</button></div>` : ""}
      </div>`).join("") : "本月沒有申請";
  } catch (e) {
    $("recSum").innerHTML = `<tr><td colspan="8">${esc(errMsg(e))}</td></tr>`;
    $("recList").textContent = errMsg(e);
  }
}

$("recList").onclick = async e => {
  const btn = e.target.closest("button[data-revoke]");
  if (!btn) return;
  const r = monthReqs.find(x => x.id === btn.dataset.revoke);
  if (!r) return;
  if (!btn.dataset.confirm) { btn.dataset.confirm = "1"; btn.textContent = "確定撤銷？"; return; }
  btn.disabled = true;
  try {
    await updateDoc(doc(db, "requests", r.id), { status: "cancelled", cancelledBy: me.empId, cancelledAt: serverTimestamp() });
    showMsg($("recMsg"), `已撤銷 ${r.name} 的${reqTitle(r)}（時數已退回）`, "ok");
    await loadApprovedLeaves();
    loadRecords();
    loadDay();
    loadReport();
  } catch (err) { showMsg($("recMsg"), errMsg(err), "err"); btn.disabled = false; }
};

// ===== 國定假日／公司休假 =====
// 一行一天：「2026-12-25 行憲紀念日」＝整天放假；「2026-10-23 13:00-17:00 颱風停班」＝只有這段時間停班
const hh2 = n => `${String(n).padStart(2, "0")}:00`;
function holLine(h) { return `${h.date}${h.from != null ? ` ${hh2(h.from)}-${hh2(h.to)}` : ""} ${h.name || ""}`.trim(); }
function parseHolLine(l) {
  const m = l.match(/^(\d{4}-\d{2}-\d{2})\s*(?:(\d{1,2}):(\d{2})\s*[-~～–]\s*(\d{1,2}):(\d{2})|(\d{1,2}):(\d{2})\s*起)?\s*(.*)$/);
  if (!m || isNaN(Date.parse(m[1]))) return { error: `這一行格式不對：「${l}」，請用「2026-12-25 行憲紀念日」或「2026-10-23 13:00-17:00 颱風停班」的格式` };
  const h = { date: m[1], name: (m[8] || "").trim() };
  let from = null, to = null;
  if (m[2] != null) { from = +m[2]; to = +m[4]; if (m[3] !== "00" || m[5] !== "00") return { error: `「${l}」：停班時間請用整點（例如 13:00）` }; }
  else if (m[6] != null) { from = +m[6]; to = 17; if (m[7] !== "00") return { error: `「${l}」：停班時間請用整點（例如 13:00）` }; }
  if (from != null) {
    if (!(from >= 8 && to <= 17 && from < to)) return { error: `「${l}」：停班時段要在 08:00–17:00 之間，而且開始要早於結束` };
    if (from <= 8 && to >= 17) { from = to = null; } // 整天停班就當成整天放假
  }
  if (from != null) { h.from = from; h.to = to; h.name = h.name || "停班"; }
  else h.name = h.name || "國定假日";
  return { h };
}
// 資料來源：行政院人事行政總處「政府行政機關辦公日曆表」，由開源專案 ruyut/TaiwanCalendar 整理成 JSON 放在 GitHub
const HOL_SRC = y => `https://raw.githubusercontent.com/ruyut/TaiwanCalendar/master/data/${y}.json`;
$("btnImportHol").onclick = async () => {
  const msg = $("holMsg");
  const y = Number($("holYear").value);
  if (!(y >= 2020 && y <= 2100)) { showMsg(msg, "請輸入正確的年度", "err"); return; }
  $("btnImportHol").disabled = true;
  showMsg(msg, `正在讀取 ${y} 年政府行事曆…`, "info");
  try {
    const res = await fetch(HOL_SRC(y), { cache: "no-store" });
    if (res.status === 404) throw new Error(`政府還沒公告 ${y} 年的行事曆（通常在前一年 6 月左右公告），請晚點再試`);
    if (!res.ok) throw new Error(`讀取失敗（${res.status}），請稍後再試`);
    const days = await res.json();
    if (!Array.isArray(days) || !days.length) throw new Error("資料格式不正確，請改用手動輸入");
    const add = [];
    for (const d of days) {
      if (!/^\d{8}$/.test(d.date || "")) continue;
      const ds = `${d.date.slice(0, 4)}-${d.date.slice(4, 6)}-${d.date.slice(6, 8)}`;
      const weekend = d.week === "六" || d.week === "日";
      if (d.isHoliday && !weekend) add.push({ date: ds, name: d.description || "放假" });
      else if (!d.isHoliday && weekend) add.push({ date: ds, name: d.description ? `補班（${d.description}）` : "補班" });
    }
    // 保留其他年度，以及這個年度自己加的公司假日（例如公司旅遊）；同一天以政府資料為準
    const lines = $("holText").value.split("\n").map(l => l.trim()).filter(Boolean);
    const keep = lines.filter(l => !add.some(a => l.startsWith(a.date)));
    const all = keep.concat(add.map(a => `${a.date} ${a.name}`)).sort();
    $("holText").value = all.join("\n");
    const mk = add.filter(a => a.name.includes("補班")).length;
    showMsg(msg, `已帶入 ${y} 年：平日放假 ${add.length - mk} 天${mk ? `、補班 ${mk} 天` : ""}。請檢查下面的清單，沒問題就按「儲存」。`, "ok");
  } catch (e) {
    showMsg(msg, e instanceof TypeError ? "無法連線到政府行事曆資料，請檢查網路，或改用手動輸入。" : (e.message || String(e)), "err");
  }
  $("btnImportHol").disabled = false;
};
$("btnSaveHol").onclick = async () => {
  const msg = $("holMsg");
  const lines = $("holText").value.split("\n").map(l => l.trim()).filter(Boolean);
  const list = [];
  for (const l of lines) {
    const r = parseHolLine(l);
    if (r.error) { showMsg(msg, r.error, "err"); return; }
    if (list.some(x => x.date === r.h.date)) { showMsg(msg, `${r.h.date} 重複了，同一天只能有一行`, "err"); return; }
    list.push(r.h);
  }
  list.sort((a, b) => a.date.localeCompare(b.date));
  try {
    await setDoc(doc(db, "settings", "holidays"), { list, updatedBy: me.empId, updatedAt: serverTimestamp() });
    holidays = toHolidayMap(list);
    $("holText").value = list.map(holLine).join("\n");
    const half = list.filter(h => h.from != null).length;
    showMsg(msg, `已儲存 ${list.length - half} 個放假日${half ? `、${half} 個半天停班` : ""}`, "ok");
    holYearHint(list);
    loadDay();
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
};

// ===== 公司位置 =====
// ===== LINE 自動通知時間（settings/notifyTimes；LINE 通知服務每 5 分鐘檢查一次）=====
const NT_DEFAULT = { digest: "17:00", event: "17:55" };
async function loadNotifyTimes() {
  try {
    const snap = await getDoc(doc(db, "settings", "notifyTimes"));
    const c = { ...NT_DEFAULT, ...(snap.exists() ? snap.data() : {}) };
    for (const [k, id] of [["digest", "Digest"], ["event", "Event"]]) {
      const on = /^\d\d:\d\d$/.test(c[k]);
      $("nt" + id + "On").checked = on;
      $("nt" + id).value = on ? c[k] : NT_DEFAULT[k];
      $("nt" + id).disabled = !on;
    }
  } catch (e) { showMsg($("ntMsg"), errMsg(e), "err"); }
}
for (const id of ["Digest", "Event"]) $("nt" + id + "On").onchange = () => { $("nt" + id).disabled = !$("nt" + id + "On").checked; };
$("btnSaveNt").onclick = async () => {
  const val = id => $("nt" + id + "On").checked ? $("nt" + id).value : "off";
  const digest = val("Digest"), event = val("Event");
  for (const v of [digest, event]) {
    if (v === "off") continue;
    if (!/^\d\d:\d\d$/.test(v)) return showMsg($("ntMsg"), "請選擇時間", "err");
    if (v < "06:00" || v > "22:00") return showMsg($("ntMsg"), "通知時間請設定在 06:00～22:00 之間", "err");
  }
  try {
    await setDoc(doc(db, "settings", "notifyTimes"), { digest, event, updatedBy: me.empId, updatedAt: serverTimestamp() });
    const t = v => v === "off" ? "關閉" : v;
    showMsg($("ntMsg"), `已儲存：明日出勤預告 ${t(digest)}、明日公司活動 ${t(event)}`, "ok");
  } catch (e) { showMsg($("ntMsg"), errMsg(e), "err"); }
};

async function loadOffice() {
  const snap = await getDoc(doc(db, "settings", "office"));
  const o = snap.exists() ? snap.data() : {};
  officeCfg = o;
  $("oAddr").value = o.address || "新竹市香山區中華路四段518號9樓";
  $("oLat").value = o.lat ?? "";
  $("oLng").value = o.lng ?? "";
  $("oRadius").value = o.radius ?? DEFAULT_RADIUS;
  updateMapLink();
  if (!snap.exists()) showMsg($("oMsg"), "尚未設定公司位置，員工目前無法內勤打卡。請先完成設定。", "err");
}
function updateMapLink() {
  const lat = $("oLat").value, lng = $("oLng").value;
  $("oMap").innerHTML = lat && lng
    ? `<a href="https://www.google.com/maps?q=${encodeURIComponent(lat)},${encodeURIComponent(lng)}" target="_blank" rel="noopener">在 Google 地圖確認位置</a>` : "";
}
$("oLat").oninput = $("oLng").oninput = updateMapLink;

$("btnHere").onclick = async () => {
  showMsg($("oMsg"), "正在取得目前位置…", "info");
  try {
    const c = await getPosition();
    $("oLat").value = c.latitude.toFixed(6);
    $("oLng").value = c.longitude.toFixed(6);
    updateMapLink();
    showMsg($("oMsg"), `已取得位置（誤差約 ${Math.round(c.accuracy)} 公尺），確認無誤後請按「儲存」。`, "info");
  } catch (e) { showMsg($("oMsg"), errMsg(e), "err"); }
};

$("btnSaveOffice").onclick = async () => {
  const lat = Number($("oLat").value), lng = Number($("oLng").value), radius = Number($("oRadius").value);
  if (!(lat > 21 && lat < 26 && lng > 119 && lng < 123)) { showMsg($("oMsg"), "經緯度看起來不在台灣，請確認", "err"); return; }
  if (!(radius >= 50 && radius <= 2000)) { showMsg($("oMsg"), "打卡半徑請設定在 50～2000 公尺之間", "err"); return; }
  try {
    const goLive = officeCfg.goLive || todayStr();
    await setDoc(doc(db, "settings", "office"), {
      address: $("oAddr").value.trim(), lat, lng, radius, goLive, updatedBy: me.empId, updatedAt: serverTimestamp()
    });
    officeCfg = { ...officeCfg, lat, lng, radius, goLive };
    showMsg($("oMsg"), "公司位置已儲存", "ok");
  } catch (e) { showMsg($("oMsg"), errMsg(e), "err"); }
};

// ===== 手動傳送公司活動到 LINE 群組 =====
function edLogText(log) {
  if (!log || !log.length) return "";
  const f = x => { const d = new Date(x.at); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")} ${x.by}（${x.date.slice(5).replace("-", "/")} 的活動）`; };
  return "最近手動傳送：" + log.slice(0, 3).map(f).join("；");
}
// ===== LINE 本月訊息額度（免費方案 200 則；群組推播＝人數則）=====
let lastQuota = null;
async function loadQuota() {
  if (!NOTIFY_URL) return;
  const el = $("lqBar");
  try {
    const q = lastQuota = await callNotify("lineQuota");
    if (q.used == null) return;
    if (q.limit == null) {
      el.className = "lq-bar ok";
      el.innerHTML = `<div class="lq-top"><span>📨 LINE 本月已用</span><span><b>${q.used}</b> 則</span></div>`;
      return;
    }
    const left = Math.max(0, q.limit - q.used), pct = Math.min(100, Math.round(q.used / q.limit * 100));
    const lv = left <= q.reserve ? "bad" : pct >= 60 ? "warn" : "ok";
    el.className = "lq-bar " + lv;
    el.innerHTML = `<div class="lq-top"><span>📨 LINE 本月訊息額度</span><span><b>${q.used}</b>／${q.limit} 則・剩 <b>${left}</b> 則</span></div>
      <div class="lq-meter"><i style="width:${pct}%"></i></div>
      ${lv === "bad" ? `<div class="small lq-note">額度快用完了：明日出勤預告、群組活動公告、審核提醒先暫停，剩下的 ${left} 則留給簽核通知。每月 1 日重新計算。</div>` : ""}
      ${(q.log || []).length ? `<details class="small lq-log"><summary>因額度不足而沒發的通知（${q.log.length}）</summary>${q.log.map(x => `<div>${esc(fmtTs(x.at).slice(5))}　${esc(x.what)}</div>`).join("")}</details>` : ""}`;
  } catch (e) { el.className = "lq-bar hidden"; }
}
function edInit() {
  if (!$("edDate").value) {
    const t = new Date(Date.now() + 8 * 3600000 + 86400000);   // 台灣時間的明天
    $("edDate").value = t.toISOString().slice(0, 10);
  }
  $("edDate").onchange = () => $("edBox").classList.add("hidden");
}
$("btnEdPreview").onclick = async () => {
  hideMsg($("edMsg")); $("edBox").classList.add("hidden");
  const date = $("edDate").value;
  if (!date) return showMsg($("edMsg"), "請選擇日期", "err");
  $("btnEdPreview").disabled = true;
  try {
    const r = await callNotify("eventDigest", { date, dryRun: true });
    $("edLog").textContent = edLogText(r.log);
    if (!r.text) { showMsg($("edMsg"), "這一天沒有公司活動，不用傳送", "err"); return; }
    $("edText").textContent = r.text;
    const q = r.quota || {};
    $("edCost").textContent = `群組目前 ${r.members ?? "?"} 人，傳送一次會用掉約 ${r.members ?? "?"} 則 LINE 訊息額度（LINE 依群組人數計算）。`
      + (q.limit != null && q.used != null ? `本月已用 ${q.used}／${q.limit} 則，傳送後約剩 ${Math.max(0, q.limit - q.used - (r.members || 0))} 則。` : "")
      + `今天已手動傳送 ${r.usedToday} 次，最多 ${r.max} 次。`;
    $("btnEdSend").disabled = r.usedToday >= r.max;
    $("edBox").classList.remove("hidden");
  } catch (e) { showMsg($("edMsg"), e.message, "err"); }
  finally { $("btnEdPreview").disabled = false; }
};
$("btnEdSend").onclick = async () => {
  if (!confirm("確定要把這則公告傳到公司 LINE 群組？")) return;
  hideMsg($("edMsg"));
  $("btnEdSend").disabled = true;
  try {
    const r = await callNotify("eventDigest", { date: $("edDate").value, dryRun: false });
    $("edBox").classList.add("hidden");
    $("edLog").textContent = edLogText(r.log);
    showMsg($("edMsg"), `已傳送到公司群組（今天第 ${r.usedToday} 次）`, "ok");
    loadQuota();
  } catch (e) { showMsg($("edMsg"), e.message, "err"); $("btnEdSend").disabled = false; }
};
