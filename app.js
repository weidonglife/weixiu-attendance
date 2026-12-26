// 員工打卡頁（含請假／加班／主管審核）
import {
  auth, db, loginWithEmpId, logout, getDeviceId, getPosition, distanceM,
  fmtTime, fmtTimeSec, fmtDateLong, fmtYmd, ymOf, ymdOf, daysInYm, ymdToInput,
  summarizeDay, workMinutes, tagsHtml, MODE_LABEL, TYPE_LABEL, esc, errMsg, showMsg, hideMsg,
  checkNewPassword, WORK,
  todayStr, ymOfStr, toHolidayMap, isOffDay, offDayLabel, buildLeaveMap, calcLeaveHours, calcOtHours,
  computeBalances, compLots, fmtHours, LEAVE_TYPES, leaveLegalWarn, STATUS_INFO, ACTIVE_STATUS, OT_MONTH_LIMIT,
  reqTitle, reqWhen, reqSortKey, leaveOverlaps, fmtDateStr
  , isPart, notify, callNotify, NOTIFY_URL, LINE_OA_ID, addDays, closureWins
  , normApproval, topRole, routeOf, afterSupervisor, canFinal, finalApprover, routeMsg, stageText, reviewNotes,
  approvedByText, TOP_LABEL, PENDING, needsAgent, afterAgent, leaveListOf, LL_DAYS, LEAVE_LABEL, timelineHtml, EVENT_CATS,
  canCancelLeave, cancelText, cancelOrigWhen, CANCEL_DAYS
} from "./common.js?v=30";
import { submitCancel, withdrawCancel, reviewCancel } from "./cancel.js?v=3";
import { onAuthStateChanged, updatePassword, EmailAuthProvider, reauthenticateWithCredential } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { adoptUserLang, setLangSaver } from "./i18n.js?v=17";
import { startBoard } from "./board.js?v=33";
import { startCalendar } from "./calendar.js?v=21";
import { resetPassword, resetDevice, plainEmp } from "./acct.js?v=4";
import {
  doc, getDoc, setDoc, updateDoc, addDoc, deleteDoc, collection, query, where, getDocs, serverTimestamp, onSnapshot,
  writeBatch, Timestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const $ = id => document.getElementById(id);
const views = ["vLoading", "vLogin", "vChangePw", "vBlocked", "vMain"];
function show(v) { views.forEach(x => $(x).classList.toggle("hidden", x !== v)); }

let me = null;        // 目前登入員工的資料
let office = null;    // 公司位置設定
let holidays = new Map(); // 國定假日
let myReqs = [];      // 我的請假／加班申請
let myCancels = {};   // 我的銷假申請（依假單編號）
let mode = "office";  // office | field
let boardStop = null; // 今日出勤看板（點分頁時才啟動）
let calStop = null;   // 出勤月曆＋公司行事曆（點分頁時才啟動；主管看完整版）
let calFull = false;
let approval = normApproval(null); // 主官／副主官設定
let dirList = [];     // 員工名單（顯示姓名用）
const deviceId = getDeviceId();
let viewOnly = false;   // true＝這個瀏覽器不是綁定的手機：只能看、不能打卡
function applyViewOnly() {
  $("viewOnlyWarn").classList.toggle("hidden", !viewOnly);
  $("btnIn").disabled = $("btnOut").disabled = viewOnly;
}

// LINE 內建瀏覽器：提醒改用手機瀏覽器（LINE 看到 openExternalBrowser=1 會改用 Safari／Chrome 開啟）
if (/\bLine\//i.test(navigator.userAgent)) {
  $("lineWarn").classList.remove("hidden");
  $("btnOpenExt").onclick = () => {
    const u = new URL(location.href);
    u.searchParams.set("openExternalBrowser", "1");
    location.href = u.toString();
  };
}

// ===== 時鐘（僅顯示用，實際打卡時間由伺服器決定）=====
function tick() {
  const now = new Date();
  $("clockTime").textContent = fmtTimeSec(now);
  $("clockDate").textContent = fmtDateLong(now);
}
setInterval(tick, 1000); tick();

// ===== 登入狀態 =====
onAuthStateChanged(auth, async user => {
  if (!user) { setLangSaver(null); me = null; stopReviewWatch(); $("who").textContent = ""; show("vLogin"); return; }
  show("vLoading");
  try {
    const snap = await getDoc(doc(db, "users", user.uid));
    if (!snap.exists() || snap.data().active !== true) {
      return blocked("帳號已停用", "這個帳號目前無法使用，請聯絡管理員。");
    }
    me = { uid: user.uid, ...snap.data() };
    const saveLang = l => updateDoc(doc(db, "users", me.uid), { lang: l });
    adoptUserLang(me.lang, saveLang);
    setLangSaver(saveLang);
    $("who").textContent = `${me.name}（${me.empId}）`;

    if (me.mustChangePassword) { show("vChangePw"); return; }

    // 手機綁定
    if (!deviceId) {
      return blocked("無法綁定手機", "請不要使用無痕模式，並允許瀏覽器儲存網站資料後再試一次。");
    }
    if (!me.deviceId) {
      await updateDoc(doc(db, "users", me.uid), { deviceId });
      me.deviceId = deviceId;
    }
    // 不是綁定的手機／瀏覽器（例如從 LINE 點進來開到另一個瀏覽器）：可以看、可以申請，只是不能打卡
    viewOnly = me.deviceId !== deviceId;

    const [oSnap, hSnap, aSnap] = await Promise.all([
      getDoc(doc(db, "settings", "office")),
      getDoc(doc(db, "settings", "holidays")),
      getDoc(doc(db, "settings", "approval")).catch(() => null)
    ]);
    approval = normApproval(aSnap && aSnap.exists() ? aSnap.data() : null);
    office = oSnap.exists() ? oSnap.data() : null;
    holidays = toHolidayMap(hSnap.exists() ? hSnap.data().list : []);

    show("vMain");
    applyViewOnly();
    initMain();
    openStartTab();
  } catch (e) {
    blocked("發生錯誤", errMsg(e));
  }
});

function blocked(title, text) {
  $("blockedTitle").textContent = title;
  $("blockedText").textContent = text;
  show("vBlocked");
}

$("btnLogin").onclick = async () => {
  hideMsg($("loginMsg"));
  $("btnLogin").disabled = true;
  try {
    await loginWithEmpId($("loginId").value, $("loginPw").value);
    $("loginPw").value = "";
  } catch (e) { showMsg($("loginMsg"), errMsg(e), "err"); }
  $("btnLogin").disabled = false;
};
$("loginPw").addEventListener("keydown", e => { if (e.key === "Enter") $("btnLogin").click(); });

$("btnChangePw").onclick = async () => {
  const p1 = $("newPw1").value, p2 = $("newPw2").value;
  const bad = checkNewPassword(p1, p2);
  if (bad) { showMsg($("pwMsg"), bad, "err"); return; }
  $("btnChangePw").disabled = true;
  try {
    await updatePassword(auth.currentUser, p1);
    await updateDoc(doc(db, "users", me.uid), { mustChangePassword: false });
    $("newPw1").value = $("newPw2").value = "";
    location.reload();
  } catch (e) { showMsg($("pwMsg"), errMsg(e), "err"); }
  $("btnChangePw").disabled = false;
};

$("btnLogout").onclick = $("btnBlockedLogout").onclick = () => logout();

// ===== 行事曆 =====
function openCalendar() {
  calFull = isSup || !!myTop();
  calStop = startCalendar($("calRoot"), { me, full: calFull, admin: me && me.role === "admin" });
}

// 手機行事曆訂閱：每人專屬連結（calTokens/{uid}）。所有人都是同一版（請假只寫「請假」，假別只在系統內查看）
let calToken = "";
function newToken() {
  const a = new Uint8Array(20); crypto.getRandomValues(a);
  return [...a].map(x => x.toString(16).padStart(2, "0")).join("");
}
async function loadCalLinks(renew = false) {
  try {
    const ref = doc(db, "calTokens", me.uid);
    const s = renew ? null : await getDoc(ref);
    const t = s && s.exists() ? s.data().token || "" : "";
    if (/^[0-9a-f]{40}$/.test(t)) calToken = t;
    else { calToken = newToken(); await setDoc(ref, { token: calToken, at: serverTimestamp() }); }
  } catch (e) { console.warn("calToken", e); calToken = ""; }
  renderCalLink();
}
function renderCalLink() {
  const box = $("calLinkBody");
  if (!box) return;
  if (!calToken || !NOTIFY_URL) { box.innerHTML = `<p class="muted">暫時無法取得訂閱連結，請稍後再試。</p>`; return; }
  const url = `${NOTIFY_URL}?ics=${calToken}`;
  const webcal = url.replace(/^https?:\/\//, "webcal://");
  const gcal = "https://calendar.google.com/calendar/r?cid=" + encodeURIComponent(webcal);
  box.innerHTML = `<p class="muted" style="margin-top:-6px">把公司行事曆加到手機，公司活動、放假和請假會自動出現，也可以用手機的提醒功能。</p>
    <div class="acts">
      <a class="btnlink" href="${esc(webcal)}">加到 iPhone 行事曆</a>
      <a class="btnlink" href="${esc(gcal)}" target="_blank" rel="noopener">加到 Google 日曆</a>
      <button type="button" class="secondary small" id="btnCopyCal">複製連結</button>
    </div>
    <p class="muted" style="font-size:12px">這是你專屬的連結，請不要分享給別人。Android 手機請按「加到 Google 日曆」，用你的 Google 帳號登入後按「新增」。Google 日曆大約每幾小時更新一次。<br>
      懷疑連結外流？<a href="#" id="btnRenewCal">換一個新連結</a>（舊的會失效，要重新訂閱一次）</p>`;
  $("btnCopyCal").onclick = async () => {
    try { await navigator.clipboard.writeText(url); $("btnCopyCal").textContent = "已複製"; } catch (e) { prompt("請複製這個連結", url); }
  };
  $("btnRenewCal").onclick = async ev => {
    ev.preventDefault();
    const a = ev.target;
    if (a.dataset.sure !== "1") { a.dataset.sure = "1"; a.textContent = "確定要換？再按一次"; return; }
    await loadCalLinks(true);
  };
}

// ===== 我的設定 =====
function renderMe() {
  if (!me) return;
  const rows = [
    ["員工編號", me.empId], ["姓名", me.name], ["公司", me.company],
    ["身分", isPart(me) ? "兼職" : "正職"],
    ["直屬主管", me.supervisorEmpId ? nameOf(me.supervisorEmpId) : "（無）"]
  ];
  if (me.hireDate) rows.push(["到職日", me.hireDate]);
  $("meInfo").innerHTML = rows.map(([k, v]) => `<div><span class="muted">${k}</span><b>${esc(v || "")}</b></div>`).join("");
}
$("btnMyPw").onclick = async () => {
  const cur = $("myPwCur").value, p1 = $("myPw1").value, p2 = $("myPw2").value;
  const msg = $("myPwMsg");
  if (!cur) { showMsg(msg, "請輸入目前的密碼", "err"); return; }
  const bad = checkNewPassword(p1, p2);
  if (bad) { showMsg(msg, bad, "err"); return; }
  if (p1 === cur) { showMsg(msg, "新密碼不能和目前的密碼一樣", "err"); return; }
  $("btnMyPw").disabled = true;
  try {
    const u = auth.currentUser;
    // 先用目前的密碼確認是本人，再改成新密碼
    try {
      await reauthenticateWithCredential(u, EmailAuthProvider.credential(u.email, cur));
    } catch (e) {
      const c = e && e.code;
      throw (c === "auth/invalid-credential" || c === "auth/wrong-password") ? new Error("目前的密碼不正確") : e;
    }
    await updatePassword(u, p1);
    $("myPwCur").value = $("myPw1").value = $("myPw2").value = "";
    showMsg(msg, "密碼已修改，下次登入請用新密碼", "ok");
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
  $("btnMyPw").disabled = false;
};

// ===== 分頁 =====
document.querySelectorAll("#mainTabs button[data-tab]").forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll("#mainTabs button[data-tab]").forEach(b => b.classList.toggle("on", b === btn));
    ["pPunch", "pLeave", "pBoard", "pReview", "pCal", "pEv", "pMe", "pAcct"].forEach(id => $(id).classList.toggle("hidden", id !== btn.dataset.tab));
    if (btn.dataset.tab === "pAcct") loadAcct();
    if (btn.dataset.tab === "pEv") loadUpcomingEvents();
    $("who").classList.toggle("on", btn.dataset.tab === "pMe");
    if (btn.dataset.tab === "pMe") renderMe();
    if (btn.dataset.tab === "pCal" && !calStop) openCalendar();
    if (btn.dataset.tab === "pBoard" && !boardStop) boardStop = startBoard($("boardRoot"));
  };
});

// 從 LINE 卡片「開啟完整行事曆」進來（網址帶 ?tab=cal）：登入後直接打開那個分頁
const START_TAB = { cal: "pCal", ev: "pEv", review: "pReview", leave: "pLeave", board: "pBoard", me: "pMe" }[new URLSearchParams(location.search).get("tab")] || "";
let startTabDone = false;
function openStartTab() {
  if (startTabDone || !START_TAB) return;
  startTabDone = true;
  const b = document.querySelector(`#mainTabs button[data-tab="${START_TAB}"]`);
  if (b && !b.classList.contains("hidden")) { b.click(); window.scrollTo(0, 0); }
}

// ===== 主畫面 =====
let mainReady = false;
async function initMain() {
  const ym = ymOf(new Date());
  $("monthPick").value = `${String(ym).slice(0, 4)}-${String(ym).slice(4)}`;
  if (!mainReady) {
    $("monthPick").onchange = () => loadMonth();
    initLeaveForm();
    mainReady = true;
  }
  $("tabAcct").classList.toggle("hidden", me.acctMgr !== true);
  loadToday();
  loadCorrections();
  await loadRequests();
  loadMonth();
  watchReview();
  loadLine();
  initShifts();
  loadAgents();
}

// ===== 「帳號管理」分頁（管理員在員工管理勾選的同仁才看得到）=====
let acctList = [];
async function loadAcct() {
  const body = $("acctBody");
  try {
    const snap = await getDocs(query(collection(db, "users"), where("active", "==", true)));
    acctList = snap.docs.map(d => ({ uid: d.id, ...d.data() })).sort((a, b) => a.empId.localeCompare(b.empId));
  } catch (e) { body.innerHTML = `<p class="msg err">${esc(errMsg(e))}</p>`; return; }
  body.innerHTML = `<div class="table-scroll"><table class="acct-tbl"><thead><tr><th>員工</th><th>手機綁定</th><th>操作</th></tr></thead><tbody>` +
    acctList.map(s => `<tr><td><div class="acct-who"><span class="empno">${esc(s.empId)}</span> <b translate="no">${esc(s.name)}</b></div><div class="muted small">${esc(s.company || "")}</div></td>
      <td>${s.deviceId ? '<span class="tag ok">已綁定</span>' : '<span class="tag gray">未綁定</span>'}</td>
      <td>${s.uid === me.uid ? '<span class="muted">（自己）</span>' : !plainEmp(s) ? '<span class="muted">請找管理員</span>'
        : `${s.deviceId ? `<button class="small secondary" data-a="dev" data-uid="${s.uid}">重設手機</button>` : ""}
           <button class="small" data-a="pw" data-uid="${s.uid}">重設密碼</button>
           <span class="acct-pw hidden" data-pwbox="${s.uid}"><input type="text" placeholder="臨時密碼（至少 8 字元）" data-pw="${s.uid}">
             <button class="small" data-a="pwgo" data-uid="${s.uid}">確定重設</button></span>`}</td></tr>`).join("") + `</tbody></table></div>`;
}
$("acctBody").addEventListener("click", async e => {
  const b = e.target.closest("button[data-a]");
  if (!b) return;
  const s = acctList.find(x => x.uid === b.dataset.uid);
  const msg = $("acctMsg");
  if (!s || !plainEmp(s)) return;
  if (b.dataset.a === "pw") { document.querySelector(`[data-pwbox="${s.uid}"]`).classList.remove("hidden"); b.classList.add("hidden"); document.querySelector(`[data-pw="${s.uid}"]`).focus(); return; }
  b.disabled = true;
  try {
    if (b.dataset.a === "dev") {
      await resetDevice(s);
      showMsg(msg, `已重設 ${s.name} 的手機綁定，他下次用新手機登入時會自動綁定。`, "ok");
    } else if (b.dataset.a === "pwgo") {
      const pw = document.querySelector(`[data-pw="${s.uid}"]`).value;
      if (pw.length < 8) { showMsg(msg, "臨時密碼至少 8 個字元", "err"); b.disabled = false; return; }
      await resetPassword(s, pw);
      showMsg(msg, `已重設 ${s.name} 的密碼。請把臨時密碼告訴他，他登入時會被要求改成自己的密碼。`, "ok");
    }
    await loadAcct();
  } catch (err) { showMsg(msg, errMsg(err), "err"); b.disabled = false; }
});

// ===== 「公司活動」分頁：今天、明天、接下來一週 =====
const EV_CAT = EVENT_CATS;
async function loadUpcomingEvents() {
  try {
    const t = todayStr(), t1 = addDays(t, 1), last = addDays(t, 8);
    const snap = await getDocs(query(collection(db, "events"), where("endDate", ">=", t)));
    const evs = snap.docs.map(d => d.data()).filter(e => e.startDate <= last);
    const day = d => evs.filter(e => e.startDate <= d && e.endDate >= d)
      .sort((a, b) => (a.allDay ? "" : a.startTime).localeCompare(b.allDay ? "" : b.startTime));
    const list = (d, label) => {
      const a = day(d);
      return `<div class="ev-day"><div class="ev-h">${label} <span class="muted">${esc(fmtDateStr(d))}</span></div>${a.length
        ? a.map(e => {
            const c = EV_CAT[e.category || ""] || EV_CAT[""];
            const when = e.allDay || e.startDate !== d && e.endDate !== d ? "整天" : `${e.startDate === d ? esc(e.startTime) : ""}–${e.endDate === d ? esc(e.endTime) : ""}`;
            const pp = (e.people || []).map(p => p.n).filter(Boolean), mine = (e.people || []).some(p => p.e === me.empId);
            return `<div class="ev-it${mine ? " mine" : ""}"><span class="cc ${c[1]}">${c[0]}</span><span class="ev-w">${when}</span><span>${mine ? "⭐ " : ""}${e.company ? `［${esc(e.company)}］` : ""}<span translate="no">${esc(e.title)}</span>${e.location ? `<span class="muted">＠<span translate="no">${esc(e.location)}</span></span>` : ""}${pp.length ? `<span class="ev-pp">👥 <span translate="no">${esc(pp.join("、"))}</span></span>` : ""}</span></div>`;
          }).join("")
        : '<div class="muted small">沒有活動</div>'}</div>`;
    };
    let h = list(t, "今天") + list(t1, "明天");
    const later = [];
    for (let d = addDays(t, 2); d <= last; d = addDays(d, 1)) if (day(d).length) later.push(d);
    h += later.length ? `<h3 class="ev-sub">接下來一週</h3>` + later.map(d => list(d, "")).join("") : "";
    $("evBody").innerHTML = h;
  } catch (e) { console.warn("events", e); $("evBody").innerHTML = `<p class="muted">${esc(errMsg(e))}</p>`; }
}

// ===== 兼職：上班預告 =====
let myShifts = [];
let shiftReady = false;
function timeOptions(sel, def) {
  const opts = [];
  for (let m = 6 * 60; m <= 22 * 60; m += 30) {
    const t = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    opts.push(`<option value="${t}"${t === def ? " selected" : ""}>${t}</option>`);
  }
  sel.innerHTML = opts.join("");
}
function initShifts() {
  $("shiftCard").classList.toggle("hidden", !isPart(me));
  if (!isPart(me)) return;
  if (!shiftReady) {
    timeOptions($("shStart"), "08:00");
    timeOptions($("shEnd"), "17:00");
    shiftReady = true;
  }
  const t = todayStr();
  $("shDate").min = t;
  $("shDate").max = addDays(t, 30);
  if (!$("shDate").value || $("shDate").value < t) $("shDate").value = addDays(t, 1);
  loadShifts();
}
async function loadShifts() {
  try {
    const snap = await getDocs(query(collection(db, "shifts"), where("empId", "==", me.empId)));
    const t = todayStr();
    myShifts = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => x.date >= t).sort((a, b) => a.date.localeCompare(b.date));
    $("shiftList").innerHTML = myShifts.length ? myShifts.map(x => `<div class="req"><div class="top">
        <span class="title">${esc(fmtDateStr(x.date))}　${esc(x.start)}–${esc(x.end)}</span>
        <button class="small secondary" type="button" data-unshift="${esc(x.id)}">取消</button></div></div>`).join("")
      : "尚未登記";
  } catch (e) { $("shiftList").textContent = errMsg(e); }
}
$("btnShift").onclick = async () => {
  const msg = $("shiftMsg");
  const date = $("shDate").value, start = $("shStart").value, end = $("shEnd").value;
  const t = todayStr();
  if (!date) { showMsg(msg, "請選擇日期", "err"); return; }
  if (date < t || date > addDays(t, 30)) { showMsg(msg, "只能登記今天到 30 天內的日子", "err"); return; }
  if (end <= start) { showMsg(msg, "結束時間要晚於開始時間", "err"); return; }
  const id = `${date}_${me.empId}`;
  const existed = myShifts.some(x => x.id === id);
  $("btnShift").disabled = true;
  try {
    await setDoc(doc(db, "shifts", id), {
      uid: me.uid, empId: me.empId, name: me.name, company: me.company,
      date, ymd: Number(date.replace(/-/g, "")), start, end, updatedAt: serverTimestamp()
    });
    showMsg(msg, `${existed ? "已更新" : "已登記"}：${fmtDateStr(date)} ${start}–${end}`, "ok");
    $("shDate").value = addDays(date, 1) <= addDays(t, 30) ? addDays(date, 1) : date;
    await loadShifts();
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
  $("btnShift").disabled = false;
};
$("shiftList").onclick = async e => {
  const btn = e.target.closest("button[data-unshift]");
  if (!btn) return;
  if (!btn.dataset.confirm) { btn.dataset.confirm = "1"; btn.textContent = "確定取消？"; return; }
  btn.disabled = true;
  try {
    await deleteDoc(doc(db, "shifts", btn.dataset.unshift));
    showMsg($("shiftMsg"), "已取消這天的預告", "ok");
    await loadShifts();
  } catch (err) { showMsg($("shiftMsg"), errMsg(err), "err"); btn.disabled = false; }
};

// ===== LINE 通知綁定 =====
let lineOkShown = false;
async function loadLine() {
  if (!NOTIFY_URL) return; // 通知服務還沒設定好時不顯示
  $("lineCard").classList.remove("hidden");
  hideMsg($("lineMsg"));
  $("lineBody").innerHTML = `<p class="muted">讀取中…</p>`;
  try {
    const r = await callNotify("status");
    $("lineNudge").classList.toggle("hidden", !!r.bound);
    if (r.bound && new URLSearchParams(location.search).get("line") === "ok" && !lineOkShown) {
      lineOkShown = true;
      showMsg($("lineMsg"), "✅ LINE 綁定完成！之後的審核通知會傳到你的 LINE", "ok");
    }
    $("lineBody").innerHTML = r.bound
      ? `<p>✅ 已綁定 LINE${r.displayName ? `（${esc(r.displayName)}）` : ""}。請假、加班、補打卡的審核通知會傳到你的 LINE。</p>
         <button class="small secondary" type="button" data-line="unbind">解除綁定</button>`
      : `<p class="muted">綁定後，有人送申請給你審核、或你的申請有結果時，會馬上用 LINE 通知你。</p>
         <button type="button" class="line-login" data-line="login">用 LINE 一鍵綁定</button>
         <p class="muted small" style="margin-top:8px">按下去會打開 LINE 的授權畫面，按「許可」後就綁定好了，也會順便加 WeiWork 官方帳號好友。</p>
         <p class="muted small"><a href="#" data-line="bind">LINE 授權畫面打不開？改用綁定碼</a></p>`;
  } catch (e) { $("lineBody").innerHTML = `<p class="muted">暫時無法連線到通知服務（${esc(e.message)}）</p>`; }
}
$("lineBody").onclick = async e => {
  const btn = e.target.closest("[data-line]");
  if (!btn) return;
  const act = btn.dataset.line;
  if (act === "check") { loadLine(); return; }
  if (act === "bind") e.preventDefault();
  if (act === "login") {
    btn.disabled = true;
    try { const { url } = await callNotify("loginStart"); location.href = url; }
    catch (err) { showMsg($("lineMsg"), errMsg(err), "err"); btn.disabled = false; }
    return;
  }
  if (act === "unbind" && !btn.dataset.confirm) { btn.dataset.confirm = "1"; btn.textContent = "確定解除？"; return; }
  btn.disabled = true;
  try {
    if (act === "unbind") { await callNotify("unbind"); showMsg($("lineMsg"), "已解除綁定", "ok"); loadLine(); return; }
    const { code } = await callNotify("bindStart");
    const oa = encodeURIComponent(LINE_OA_ID);
    $("lineBody").innerHTML = `
      <p><b>步驟 1</b>　加入 WeiWork 官方帳號好友（已加過可跳過）</p>
      <a class="btnlink" href="https://line.me/R/ti/p/${oa}" target="_blank" rel="noopener">加入好友</a>
      <p style="margin-top:14px"><b>步驟 2</b>　把綁定碼傳給官方帳號：按下面按鈕會打開 LINE 並帶入文字，<b>記得再按「送出」</b></p>
      <div class="bindcode">${esc(code)}</div>
      <a class="btnlink" href="https://line.me/R/oaMessage/${oa}/?${encodeURIComponent("綁定 " + code)}" target="_blank" rel="noopener">傳送綁定碼</a>
      <p class="muted">綁定碼 10 分鐘內有效。也可以直接在「WeiWork 唯修集團」的對話裡自己打「綁定 ${esc(code)}」送出。</p>
      <p style="margin-top:14px"><b>步驟 3</b>　LINE 回覆「綁定成功」後，按這裡確認</p>
      <button type="button" class="secondary" data-line="check">我已完成，重新檢查</button>`;
  } catch (err) { showMsg($("lineMsg"), errMsg(err), "err"); btn.disabled = false; }
};

function setMode(m) {
  mode = m;
  $("modeOffice").classList.toggle("on", m === "office");
  $("modeField").classList.toggle("on", m === "field");
  $("fieldBox").classList.toggle("hidden", m !== "field");
}
$("modeOffice").onclick = () => setMode("office");
$("modeField").onclick = () => setMode("field");
$("btnIn").onclick = () => punch("in");
$("punchMsg").addEventListener("click", e => {
  const b = e.target.closest("button[data-again]");
  if (!b) return;
  if (b.dataset.again === "yes") punch("in", true); else hideMsg($("punchMsg"));
});
$("btnOut").onclick = () => punch("out");

let todayFirstIn = null; // 今天第一次上班打卡時間（再按「上班」時先確認）
async function punch(type, again = false) {
  const msg = $("punchMsg");
  if (viewOnly) { showMsg(msg, "這個瀏覽器不是你綁定的手機，無法打卡。請用綁定的手機（平常打卡的瀏覽器或桌面捷徑）打卡。", "err"); return; }
  const customer = $("customer").value.trim();
  if (mode === "field" && !customer) { showMsg(msg, "外勤打卡請填寫客戶名稱或地點", "err"); return; }
  if (mode === "office" && !office) { showMsg(msg, "管理員尚未設定公司位置，暫時無法內勤打卡", "err"); return; }
  if (type === "in" && !again && todayFirstIn && ymdOf(todayFirstIn) === ymdOf(new Date())) {
    msg.className = "msg warn punch-again";
    msg.innerHTML = `<span>你今天 ${fmtTime(todayFirstIn)} 已經打過上班卡。確定要再打一次嗎？</span>
      <span class="again-btns"><button class="small" data-again="yes">再打一次</button><button class="small secondary" data-again="no">取消</button></span>`;
    return;
  }

  $("btnIn").disabled = $("btnOut").disabled = true;
  showMsg(msg, "正在取得位置…", "info");
  try {
    const c = await getPosition();
    let distance = null;
    if (mode === "office") {
      distance = distanceM(c.latitude, c.longitude, office.lat, office.lng);
      if (distance > office.radius) {
        showMsg(msg, `你距離公司約 ${distance} 公尺，超出打卡範圍（${office.radius} 公尺）。如果正在外勤，請切換到「外勤打卡」。`, "err");
        return;
      }
    }
    showMsg(msg, "打卡中…", "info");
    const now = new Date();
    const ref = await addDoc(collection(db, "punches"), {
      uid: me.uid, empId: me.empId, name: me.name, company: me.company,
      type, mode,
      ts: serverTimestamp(),
      ym: ymOf(now), ymd: ymdOf(now),
      lat: c.latitude, lng: c.longitude, accuracy: Math.round(c.accuracy), distance,
      customer: mode === "field" ? customer : "",
      deviceId
    });
    const saved = await getDoc(ref);
    const t = saved.data().ts.toDate();
    showMsg(msg, `${TYPE_LABEL[type]}打卡成功：${fmtTime(t)}（${MODE_LABEL[mode]}）`, "ok");
    if (type === "in" && !todayFirstIn) todayFirstIn = t;
    updatePresence(type, customer);
    if (mode === "field") $("customer").value = "";
    loadToday(); loadMonth();
  } catch (e) {
    const text = e.code === "permission-denied"
      ? "打卡失敗：請確認手機時間設定為「自動」，並重新整理頁面後再試。"
      : errMsg(e);
    showMsg(msg, text, "err");
  } finally {
    $("btnIn").disabled = $("btnOut").disabled = viewOnly;
  }
}

// 更新「今日出勤看板」用的精簡資料（失敗不影響打卡紀錄本身）
async function updatePresence(type, customer) {
  try {
    const ymd = ymdOf(new Date());
    const ref = doc(db, "presence", `${ymd}_${me.empId}`);
    const cur = await getDoc(ref);
    const data = {
      ymd, empId: me.empId, name: me.name, company: me.company,
      mode, customer: mode === "field" ? customer : "", lastType: type, lastAt: serverTimestamp()
    };
    if (type === "in" && !(cur.exists() && cur.data().inAt)) data.inAt = serverTimestamp();
    if (type === "out") data.outAt = serverTimestamp();
    await setDoc(ref, data, { merge: true });
  } catch (e) { console.warn("presence", e); }
}

async function fetchPunches(ym) {
  const q = query(collection(db, "punches"), where("empId", "==", me.empId), where("ym", "==", ym));
  const snap = await getDocs(q);
  return snap.docs.map(d => ({ id: d.id, ...d.data(), ts: d.data().ts.toDate() })).sort((a, b) => a.ts - b.ts);
}

async function loadToday() {
  try {
    const now = new Date();
    const list = (await fetchPunches(ymOf(now))).filter(p => p.ymd === ymdOf(now));
    todayFirstIn = (list.find(p => p.type === "in") || {}).ts || null;
    $("todayList").innerHTML = list.length
      ? `<table><tbody>${list.map(p => `<tr>
          <td>${fmtTime(p.ts)}</td><td>${TYPE_LABEL[p.type]}</td>
          <td><span class="tag ${p.mode === "office" ? "ok" : p.mode === "field" ? "field" : "gray"}">${MODE_LABEL[p.mode]}</span></td>
          <td class="muted">${p.mode === "field" ? `<span translate="no">${esc(p.customer)}</span>` : p.distance != null ? `距公司 ${p.distance} m` : ""}</td>
        </tr>`).join("")}</tbody></table>`
      : "尚無紀錄";
  } catch (e) { $("todayList").textContent = errMsg(e); }
}

async function loadMonth() {
  const body = $("monthBody");
  body.innerHTML = `<tr><td colspan="5" class="muted">載入中…</td></tr>`;
  $("monthHours").textContent = "";
  try {
    const ym = Number($("monthPick").value.replace("-", ""));
    let totH = 0, totD = 0;
    const list = await fetchPunches(ym);
    const byDay = {};
    list.forEach(p => (byDay[p.ymd] = byDay[p.ymd] || []).push(p));
    const leaveMap = buildLeaveMap(myReqs.filter(r => r.kind === "leave" && r.status === "approved"), holidays);
    const todayYmd = ymdOf(new Date());
    const rows = [];
    for (let d = 1; d <= daysInYm(ym); d++) {
      const ymd = ym * 100 + d;
      if (ymd > todayYmd) break;
      const ds = ymdToInput(ymd);
      const dayList = byDay[ymd] || [];
      const wins = (leaveMap[ds] || []).concat(closureWins(ds, holidays)); // 含半天停班時段
      const isToday = ymd === todayYmd;
      if (!dayList.length) {
        if (isOffDay(ds, holidays)) continue; // 假日沒打卡就略過
        if (office && office.goLive && ds < office.goLive) continue; // 系統啟用前
        if (me.hireDate && ds < me.hireDate) continue; // 到職前
        if (isPart(me) && !wins.some(w => !w.off)) continue; // 兼職沒來上班的日子不列
        const s = summarizeDay([], wins, isPart(me));
        if (s.closedAll) {
          rows.push(`<tr><td>${fmtYmd(ymd)}</td><td>—</td><td>—</td><td>${tagsHtml(s.tags)}</td><td class="c-h">—</td></tr>`);
        } else if (s.fullLeave || (isPart(me) && s.leaveHours > 0)) {
          if (isPart(me)) s.tags = [["field", `請假 ${s.leaveHours}h`]];
          rows.push(`<tr><td>${fmtYmd(ymd)}</td><td>—</td><td>—</td><td>${tagsHtml(s.tags)}</td><td class="c-h">—</td></tr>`);
        } else if (!isToday) {
          const tags = [["warn", "未打卡"]].concat(s.leaveHours ? [["field", `請假 ${s.leaveHours}h`]] : []).concat(s.tags.filter(t => t[0] === "gray"));
          rows.push(`<tr><td>${fmtYmd(ymd)}</td><td>—</td><td>—</td><td>${tagsHtml(tags)}</td><td class="c-h">—</td></tr>`);
        }
        continue;
      }
      const s = summarizeDay(dayList, wins, isPart(me));
      let tags = isToday ? s.tags.filter(t => t[1] !== "未打下班卡" && t[1] !== "早退") : s.tags;
      const off = offDayLabel(ds, holidays);
      if (off) tags = [["gray", off]].concat(tags.filter(t => t[1] !== "未打上班卡" && t[1] !== "未打下班卡" && t[1] !== "遲到" && t[1] !== "早退"));
      // 當天工時：上班到下班，扣 12:00–13:00 午休（和月報表同一個算法）
      // 顯示成「時:分」（8:51），不用小數小時（8.85 容易看成 8 小時 85 分）
      const mins = s.firstIn && s.lastOut ? Math.round(workMinutes(s.firstIn.ts, s.lastOut.ts)) : 0;
      const h = mins > 0 ? `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, "0")}` : "";
      if (mins > 0) { totH += mins; totD++; }
      rows.push(`<tr><td>${fmtYmd(ymd)}</td>
        <td>${s.firstIn ? fmtTime(s.firstIn.ts) : "—"}</td>
        <td>${s.lastOut ? fmtTime(s.lastOut.ts) : "—"}</td>
        <td>${tagsHtml(tags.length ? tags : [["ok", "正常"]])}</td>
        <td class="c-h">${h ? `<b>${h}</b>` : "—"}</td></tr>`);
    }
    body.innerHTML = rows.reverse().join("") || `<tr><td colspan="5" class="muted">本月尚無紀錄</td></tr>`;
    if (totD) $("monthHours").textContent = `本月工時合計 ${Math.floor(totH / 60)} 小時 ${totH % 60} 分（${totD} 天）`;
  } catch (e) { body.innerHTML = `<tr><td colspan="5">${esc(errMsg(e))}</td></tr>`; }
}

// ===== 補打卡申請 =====
$("btnCor").onclick = async () => {
  const msg = $("corMsg");
  const date = $("corDate").value, time = $("corTime").value, reason = $("corReason").value.trim();
  if (!date || !time) { showMsg(msg, "請選擇日期與時間", "err"); return; }
  if (!reason) { showMsg(msg, "請填寫原因", "err"); return; }
  if (new Date(`${date}T${time}:00+08:00`) > new Date()) { showMsg(msg, "不能申請未來的時間", "err"); return; }
  $("btnCor").disabled = true;
  try {
    const route = routeOf(approval, me);
    const ref = await addDoc(collection(db, "corrections"), {
      uid: me.uid, empId: me.empId, name: me.name, company: me.company,
      date, time, type: $("corType").value, reason,
      ...route, createdAt: serverTimestamp()
    });
    notify("correction", ref.id);
    showMsg(msg, routeMsg(approval, route, me.empId), "ok");
    $("corReason").value = "";
    loadCorrections();
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
  $("btnCor").disabled = false;
};

const COR_STATUS = STATUS_INFO;
async function loadCorrections() {
  try {
    const snap = await getDocs(query(collection(db, "corrections"), where("empId", "==", me.empId)));
    const list = snap.docs.map(d => d.data()).sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time)).slice(0, 10);
    $("corList").innerHTML = list.length
      ? `<table><tbody>${list.map(c => `<tr>
          <td>${esc(c.date.slice(5))} ${esc(c.time)}</td><td>${TYPE_LABEL[c.type]}</td>
          <td>${tagsHtml([COR_STATUS[c.status] || ["gray", c.status]])}</td>
          <td class="muted" translate="no">${esc(c.reason)}</td></tr>`).join("")}</tbody></table>`
      : "尚無申請";
  } catch (e) { $("corList").textContent = errMsg(e); }
}

// 預設補打卡日期為今天、時間為上班時間
$("corDate").value = todayStr();
$("corTime").value = WORK.start;

// ===================================================================
// 請假／加班
// ===================================================================
function hourOptions(sel, def) {
  sel.innerHTML = Array.from({ length: 10 }, (_, i) => i + 8)
    .map(h => `<option value="${h}"${h === def ? " selected" : ""}>${String(h).padStart(2, "0")}:00</option>`).join("");
}

// 代理人：從員工名單（settings/directory）選，不含自己
async function loadAgents() {
  try {
    const snap = await getDoc(doc(db, "settings", "directory"));
    const all = snap.exists() ? snap.data().list || [] : [];
    dirList = all;
    renderMyRequests();
    isSup = all.some(p => p.empId === me.empId && p.sup === true);
    if (calStop && !calFull && (isSup || myTop())) { calStop(); openCalendar(); } // 剛確認是主管 → 換成完整版
    loadCalLinks();
    loadReview();
    const list = all.filter(p => p.empId && p.empId !== me.empId);
    agentOpts = list.map(p => `<option value="${esc(p.empId)}">${esc(p.name)}（${esc(p.empId)}）</option>`).join("");
    $("lvAgent").innerHTML = '<option value="">（請選擇）</option>' + agentOpts;
    updateLeaveCalc();
    renderMyRequests();
  } catch (e) { console.warn("agents", e); }
}
let agentOpts = "";
function agentFields() {
  const sel = $("lvAgent"), v = sel.value;
  if (!v) return {};
  return { agent: v, agentName: sel.options[sel.selectedIndex].text.replace(/（.*）$/, "") };
}
function agentLine(r) { return r.agentName ? `<div class="meta">代理人：${esc(r.agentName)}</div>` : ""; }

function initLeaveForm() {
  $("lvType").innerHTML = LEAVE_TYPES.map(t => `<option value="${t.key}">${esc(t.label)}</option>`).join("");
  hourOptions($("lvStartHour"), 8);
  hourOptions($("lvEndHour"), 17);
  const t = todayStr();
  $("lvStartDate").value = $("lvEndDate").value = t;
  $("otDate").value = t;
  $("otStart").value = "17:00";
  $("otEnd").value = "19:00";
  ["lvType", "lvStartDate", "lvStartHour", "lvEndDate", "lvEndHour"].forEach(id => $(id).addEventListener("change", updateLeaveCalc));
  $("lvStartDate").addEventListener("change", () => {
    if ($("lvEndDate").value < $("lvStartDate").value) $("lvEndDate").value = $("lvStartDate").value;
    updateLeaveCalc();
  });
  ["otDate", "otStart", "otEnd", "otComp"].forEach(id => $(id).addEventListener("change", updateOtCalc));
  ["lvType", "lvStartDate", "lvStartHour", "lvEndDate", "lvEndHour"].forEach(id => $(id).addEventListener("change", () => hideMsg($("lvMsg"))));
  ["otDate", "otStart", "otEnd", "otComp"].forEach(id => $(id).addEventListener("change", () => hideMsg($("otMsg"))));
  updateLeaveCalc(); updateOtCalc();
}

function leaveDraft() {
  return {
    leaveType: $("lvType").value,
    startDate: $("lvStartDate").value, endDate: $("lvEndDate").value,
    startHour: Number($("lvStartHour").value), endHour: Number($("lvEndHour").value)
  };
}
function balances() { return computeBalances(myReqs, me.hireDate, todayStr(), me); }

// 檢查假單，回傳 { hours, error }
function checkLeave(r) {
  if (!r.startDate || !r.endDate) return { hours: 0, error: "請選擇日期" };
  if (r.endDate < r.startDate) return { hours: 0, error: "結束日期不能早於開始日期" };
  if (r.startDate === r.endDate && r.endHour <= r.startHour) return { hours: 0, error: "結束時間要晚於開始時間" };
  const hours = calcLeaveHours(r, holidays);
  if (hours <= 0) return { hours, error: "這段時間都不是上班時間（週末、國定假日或午休），不需要請假" };
  const lt = LEAVE_TYPES.find(x => x.key === r.leaveType);
  if (lt && lt.fullDay && (r.startHour > 8 || r.endHour < 17)) return { hours, error: `${lt.label}要以整天為單位（08:00 到 17:00）` };
  const b = balances();
  if (r.leaveType === "annual") {
    if (!me.hireDate) return { hours, error: "管理員尚未設定你的到職日，暫時無法計算特休，請先聯絡管理員" };
    if (hours > b.annualLeft) return { hours, error: `特休不足：剩餘 ${fmtHours(b.annualLeft)}，這次需要 ${fmtHours(hours)}` };
  }
  if (r.leaveType === "comp") {
    const sim = compLots([...myReqs, { ...r, id: "__draft", kind: "leave", hours, status: "pending_supervisor" }], todayStr(), me.hireDate);
    if (sim.short.__draft) return { hours, error: `補休不足：到 ${r.startDate} 還能用的補休不夠（補休 1 年內、最晚到特休年度結束要休完，到期就不能用），這次需要 ${fmtHours(hours)}` };
  }
  const clash = myReqs.find(x => x.kind === "leave" && ACTIVE_STATUS.includes(x.status) && leaveOverlaps(r, x, holidays));
  if (clash) return { hours, error: `和已申請的假單時間重疊（${reqTitle(clash)}：${reqWhen(clash)}）` };
  return { hours, error: "" };
}

function updateLeaveCalc() {
  const t = LEAVE_TYPES.find(x => x.key === $("lvType").value);
  $("lvTypeNote").textContent = t && t.note ? t.note : "";
  const need = needsAgent({ kind: "leave", leaveType: $("lvType").value });
  $("lvAgentLbl").textContent = need ? "代理人（必填）" : "代理人（選填）";
  $("lvAgent").options[0].textContent = need ? "（請選擇）" : "（不指定）";
  $("lvReasonLbl").textContent = $("lvType").value === "annual" ? "事由（選填）" : "事由（必填）";
  if (!me) return;
  const { hours, error } = checkLeave(leaveDraft());
  const el = $("lvCalc");
  el.classList.toggle("err", !!error);
  const warn = error ? "" : leaveLegalWarn({ ...leaveDraft(), hours }, myReqs);
  el.classList.toggle("err", !!(error || warn));
  el.textContent = error || `共請假 ${fmtHours(hours)}（${hours} 小時，已扣除午休與假日）${warn ? `。注意：${warn}` : ""}`;
  lvConfirm = false; $("btnLeave").textContent = "送出請假申請";
  compHint();
}
let lvConfirm = false;
// 有補休時，請特休、事假、家庭照顧假前提醒「要不要先用補休」（只提醒，不強制：休哪一種假由員工決定）
const COMP_HINT_TYPES = ["annual", "personal", "family"];
function compHint() {
  const box = $("lvCompHint");
  const type = $("lvType").value;
  if (!me || !COMP_HINT_TYPES.includes(type)) { box.classList.add("hidden"); return; }
  const cl = compLots(myReqs, todayStr(), me.hireDate, me.compSettle || {});
  if (!(cl.left > 0) || !cl.next) { box.classList.add("hidden"); return; }
  const days = Math.round((Date.parse(cl.next.exp) - Date.parse(todayStr())) / 86400000);
  box.classList.toggle("soon", days <= 30);
  box.innerHTML = `<span>💡 你還有 ${fmtHours(cl.left)} 補休，最早一筆 ${fmtHours(cl.next.hours)} 最晚 ${esc(addDays(cl.next.exp, -1))} 要休完${days <= 30 ? "（快到期了）" : ""}。要不要先用補休？</span>
    <button type="button" class="small" id="btnUseComp">改用補休</button>`;
  box.classList.remove("hidden");
}
document.addEventListener("click", e => {
  if (e.target.id !== "btnUseComp") return;
  $("lvType").value = "comp";
  $("lvType").dispatchEvent(new Event("change", { bubbles: true }));
});

function otDraft() {
  return { date: $("otDate").value, startTime: $("otStart").value, endTime: $("otEnd").value, comp: $("otComp").value };
}
function checkOt(r) {
  if (!r.date || !r.startTime || !r.endTime) return { hours: 0, error: "請填寫日期與時間" };
  const hours = calcOtHours(r.startTime, r.endTime);
  if (hours <= 0) return { hours, error: "結束時間要晚於開始時間（不能跨過午夜，跨日請分兩張申請）" };
  if (Math.round(hours * 2) !== hours * 2) return { hours, error: "加班時間請以 30 分鐘為單位" };
  const clash = myReqs.find(x => x.kind === "overtime" && ACTIVE_STATUS.includes(x.status) && x.date === r.date
    && r.startTime < x.endTime && x.startTime < r.endTime);
  if (clash) return { hours, error: `和已申請的加班時間重疊（${reqWhen(clash)}）` };
  return { hours, error: "" };
}
function otMonthTotal(dateStr) {
  const ym = ymOfStr(dateStr);
  return myReqs.filter(x => x.kind === "overtime" && ACTIVE_STATUS.includes(x.status) && x.ym === ym)
    .reduce((a, x) => a + x.hours, 0);
}
let otConfirm = false;
function updateOtCalc() {
  otConfirm = false;
  $("btnOT").textContent = "送出加班申請";
  if (!me) return;
  const r = otDraft();
  const { hours, error } = checkOt(r);
  const el = $("otCalc");
  el.classList.toggle("err", !!error);
  if (error) { el.textContent = error; return; }
  const month = otMonthTotal(r.date) + hours;
  const warn = otLegalWarn(r, hours);
  el.classList.toggle("err", !!warn);
  el.textContent = `共加班 ${hours} 小時（本月累計 ${month} 小時）${warn ? `。注意：${warn}` : ""}`;
}
// 勞基法第 32、36 條：一天正常工時＋加班不得超過 12 小時；休息日最多 12 小時；例假日（週日）除天災等不得出勤
function otLegalWarn(r, hours) {
  const day = myReqs.filter(x => x.kind === "overtime" && ACTIVE_STATUS.includes(x.status) && x.date === r.date)
    .reduce((a, x) => a + x.hours, 0) + hours;
  const p = r.date.split("-"), wd = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).getUTCDay();
  const workday = calcLeaveHours({ startDate: r.date, endDate: r.date, startHour: 8, endHour: 17 }, holidays) > 0;
  if (!workday && wd === 0) return "週日是例假日，除天災、事變或突發事件外不得出勤";
  if (workday && day > 4) return `當天加班將達 ${day} 小時，上班日正常工時加上加班不得超過 12 小時（加班最多 4 小時）`;
  if (!workday && day > 12) return `當天加班將達 ${day} 小時，休息日或假日出勤一天最多 12 小時`;
  return "";
}

$("btnLeave").onclick = async () => {
  const msg = $("lvMsg");
  const r = leaveDraft();
  const reason = $("lvReason").value.trim();
  const { hours, error } = checkLeave(r);
  if (error) { showMsg(msg, error, "err"); return; }
  if (!reason && r.leaveType !== "annual") { showMsg(msg, "請填寫事由", "err"); return; }
  const ag = agentFields();
  if (needsAgent({ kind: "leave", ...r }) && !ag.agent) { showMsg(msg, "請選擇代理人：代理人同意後，假單才會送給主管", "err"); return; }
  const warn = leaveLegalWarn({ ...r, hours }, myReqs);
  if (warn && !lvConfirm) {
    lvConfirm = true;
    $("btnLeave").textContent = "確定仍要送出";
    showMsg(msg, `注意：${warn}。超過法定天數的部分需要公司同意，確定要送出請再按一次。`, "err");
    return;
  }
  lvConfirm = false; $("btnLeave").textContent = "送出請假申請";
  $("btnLeave").disabled = true;
  try {
    const route = routeOf(approval, me);
    if (needsAgent({ kind: "leave", ...r })) route.status = "pending_agent";
    const ref = doc(collection(db, "requests"));
    const data = {
      uid: me.uid, empId: me.empId, name: me.name, company: me.company,
      kind: "leave", ...r, hours, ym: ymOfStr(r.startDate), reason, ...ag,
      ...route, createdAt: serverTimestamp()
    };
    // 假單和「請假一覽」一起寫入
    const batch = writeBatch(db);
    batch.set(ref, data);
    batch.set(doc(db, "leaveList", ref.id), leaveListOf(data));
    await batch.commit();
    notify("request", ref.id);
    showMsg(msg, routeMsg(approval, { ...route, agentName: ag.agentName }, me.empId), "ok");
    $("lvReason").value = "";
    $("lvAgent").value = "";
    await loadRequests();
    // 送出成功後不再立刻重新檢查（否則會拿剛送出的那張比對，誤顯示「重疊」）；改日期時才會再檢查
    $("lvCalc").textContent = ""; $("lvCalc").classList.remove("err");
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
  $("btnLeave").disabled = false;
};

$("btnOT").onclick = async () => {
  const msg = $("otMsg");
  const r = otDraft();
  const reason = $("otReason").value.trim();
  const { hours, error } = checkOt(r);
  if (error) { showMsg(msg, error, "err"); return; }
  if (!reason) { showMsg(msg, "請填寫加班事由", "err"); return; }
  const month = otMonthTotal(r.date) + hours;
  const warns = [];
  if (month > OT_MONTH_LIMIT) warns.push(`送出後本月加班將達 ${month} 小時，超過勞基法每月 ${OT_MONTH_LIMIT} 小時的上限（經勞資會議同意者最多 54 小時、每 3 個月 138 小時）`);
  const dw = otLegalWarn(r, hours);
  if (dw) warns.push(dw);
  if (warns.length && !otConfirm) {
    otConfirm = true;
    $("btnOT").textContent = "確定仍要送出";
    showMsg(msg, `注意：${warns.join("；")}。確定要送出請再按一次。`, "err");
    return;
  }
  $("btnOT").disabled = true;
  try {
    const route = routeOf(approval, me);
    const ref = await addDoc(collection(db, "requests"), {
      uid: me.uid, empId: me.empId, name: me.name, company: me.company,
      kind: "overtime", ...r, hours, ym: ymOfStr(r.date), reason,
      ...route, createdAt: serverTimestamp()
    });
    notify("request", ref.id);
    showMsg(msg, routeMsg(approval, route, me.empId), "ok");
    $("otReason").value = "";
    $("otComp").value = "comp";
    await loadRequests();
    otConfirm = false; $("btnOT").textContent = "送出加班申請";
    $("otCalc").textContent = ""; $("otCalc").classList.remove("err");
  } catch (e) { showMsg(msg, errMsg(e), "err"); }
  $("btnOT").disabled = false;
};

async function loadRequests() {
  try {
    const [snap, csnap] = await Promise.all([
      getDocs(query(collection(db, "requests"), where("empId", "==", me.empId))),
      getDocs(query(collection(db, "leaveCancels"), where("empId", "==", me.empId))).catch(() => ({ docs: [] }))
    ]);
    myReqs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    myCancels = Object.fromEntries(csnap.docs.map(d => [d.id, { id: d.id, ...d.data() }]));
    renderBalances();
    renderMyRequests();
    compHint();
  } catch (e) {
    $("balBox").textContent = errMsg(e);
    $("reqList").textContent = errMsg(e);
  }
}

function renderBalances() {
  const b = balances();
  let annual;
  if (!me.hireDate) {
    annual = `<div><div class="sub">特休</div><div class="num">—</div><div class="sub">管理員尚未設定到職日</div></div>`;
  } else if (!b.ent.start) {
    annual = `<div><div class="sub">特休</div><div class="num">0</div><div class="sub">${esc(b.ent.end)} 起可休${b.part ? "（兼職按工時比例）" : " 3 天"}</div></div>`;
  } else {
    annual = `<div><div class="sub">特休剩餘</div><div class="num">${fmtHours(b.annualLeft)}</div>
      <div class="sub">本年度 ${b.part ? `${b.annualTotal} 小時（兼職按工時比例）` : `${b.ent.days} 天`}，${b.annualCarry ? `＋上年度遞延 ${fmtHours(b.annualCarry)}，` : ""}已用 ${fmtHours(b.annualUsed)}（含審核中${b.annualPre ? `、系統上線前 ${fmtHours(b.annualPre)}` : ""}）<br>年度期間 ${esc(b.ent.start)} ～ ${esc(b.ent.end)}</div></div>`;
  }
  const comp = `<div><div class="sub">補休剩餘</div><div class="num">${fmtHours(b.compLeft)}</div>
    <div class="sub">加班換得 ${b.compEarned} 小時，已用 ${b.compUsed} 小時${b.compNext ? `<br>最晚 ${esc(addDays(b.compNext.exp, -1))} 要休完 ${fmtHours(b.compNext.hours)}` : ""}${b.compExpired ? `<br>已到期 ${fmtHours(b.compExpired)}（改發加班費）` : ""}<br>補休 1 年內要休完（最晚到特休年度結束），依加班先後順序使用</div></div>`;
  // 今年各假別使用（已核准）
  const year = todayStr().slice(0, 4);
  const used = {};
  myReqs.filter(r => r.kind === "leave" && r.status === "approved" && r.startDate.startsWith(year))
    .forEach(r => { used[r.leaveType] = (used[r.leaveType] || 0) + r.hours; });
  const usedTxt = LEAVE_TYPES.filter(t => used[t.key]).map(t => `${t.label} ${fmtHours(used[t.key])}`).join("、");
  $("balBox").innerHTML = `<div class="bal">${annual}${comp}</div>
    <p class="muted" style="margin:10px 0 0">${year} 年已核准請假：${usedTxt ? esc(usedTxt) : "無"}</p>`;
}

function statusTag(r) { return tagsHtml([STATUS_INFO[r.status] || ["gray", r.status]]); }
function nameOf(empId) {
  if (!empId) return "";
  const p = dirList.find(x => x.empId === empId);
  return p ? p.name : empId;
}
function noteLines(r) {
  const out = reviewNotes(r, nameOf).map(esc);
  if (PENDING.includes(r.status)) { const st = stageText(approval, r, nameOf); if (st) out.push("⏳ " + esc(st)); }
  return timelineHtml(r, nameOf) + (out.length ? `<div class="meta">${out.join("<br>")}</div>` : "");
}

function renderMyRequests() {
  const list = [...myReqs].sort((a, b) => reqSortKey(b).localeCompare(reqSortKey(a))).slice(0, 30);
  $("reqList").innerHTML = list.length ? list.map(r => `<div class="req">
      <div class="top"><span class="title">${esc(reqTitle(r))}・${r.hours} 小時</span>${statusTag(r)}</div>
      <div class="meta">${esc(reqWhen(r))}</div>
      <div class="meta">事由：${esc(r.reason || "（未填）")}</div>${agentLine(r)}
      ${noteLines(r)}
      ${resendBlock(r)}
      ${["pending_agent", "agent_declined", "pending_supervisor", "pending_admin"].includes(r.status)
        ? `<div class="acts"><button class="small secondary" data-cancel="${r.id}">取消申請</button></div>` : ""}
      ${cancelBlock(r)}
    </div>`).join("") : "尚無申請";
}

// ===== 代理人無法代理：換一位代理人重新送出 =====
function resendBlock(r) {
  if (r.status !== "agent_declined") return "";
  const opts = agentOpts.replace(`value="${esc(r.agent)}"`, `value="${esc(r.agent)}" disabled`);
  return `<div class="ag-box"><b>🙅 代理人 ${esc(r.agentName || nameOf(r.agent))} 無法代理</b>
    ${r.agentNote ? `<div class="muted">原因：${esc(r.agentNote)}</div>` : ""}
    <div class="muted">請換一位代理人重新送出，或取消這張申請。</div>
    <div class="ag-row"><select data-ag-sel="${r.id}"><option value="">（選新的代理人）</option>${opts}</select>
    <button class="small" data-ag-resend="${r.id}">換代理人重新送出</button></div>
    <div class="msg hidden" data-ag-msg="${r.id}"></div></div>`;
}
async function resendAgent(r) {
  const sel = document.querySelector(`[data-ag-sel="${r.id}"]`), m = document.querySelector(`[data-ag-msg="${r.id}"]`);
  const v = sel.value;
  if (!v) return showMsg(m, "請選擇新的代理人", "err");
  if (v === r.agent) return showMsg(m, "請選擇另一位代理人", "err");
  const name = sel.options[sel.selectedIndex].text.replace(/（.*）$/, "");
  const btn = document.querySelector(`[data-ag-resend="${r.id}"]`); btn.disabled = true;
  try {
    const log = [...(Array.isArray(r.agentLog) ? r.agentLog : []), { agent: r.agent, agentName: r.agentName || "", note: r.agentNote || "", at: r.agentAt || null }];
    const upd = { status: "pending_agent", agent: v, agentName: name, agentBy: null, agentAt: null, agentNote: null, agentAskAt: serverTimestamp(), agentLog: log };
    const batch = writeBatch(db);
    batch.update(doc(db, "requests", r.id), upd);
    batch.set(doc(db, "leaveList", r.id), leaveListOf({ ...r, status: "pending_agent" }));
    await batch.commit();
    notify("request", r.id);
    showMsg($("reqMsg"), `已改請 ${name} 代理，等他同意後就會送主管審核`, "ok");
    await loadRequests();
  } catch (e) { showMsg(m, errMsg(e), "err"); btn.disabled = false; }
}

// ===== 銷假：已核准、結束不超過 7 天的假，可以全部或部分銷假（要主管核准）=====
function cancelBlock(r) {
  if (r.kind !== "leave") return "";
  const c = myCancels[r.id];
  if (c && PENDING.includes(c.status)) {
    const st = stageText(approval, c, nameOf);
    return `<div class="cx-box pending"><b>🔁 銷假審核中</b><div>${esc(cancelText(c))}</div><div class="muted">原因：${esc(c.reason)}${st ? `<br>⏳ ${esc(st)}` : ""}</div>
      <div class="acts"><button class="small secondary" data-cwd="${r.id}">撤回銷假</button></div></div>`;
  }
  if (!canCancelLeave(r, todayStr())) return "";
  const rej = c && c.status === "rejected"
    ? `<div class="meta">❌ 上次的銷假被駁回${c.finalNote || c.supNote ? `：${esc(c.finalNote || c.supNote)}` : ""}</div>` : "";
  return `${rej}<div class="acts"><button class="small secondary" data-cx="${r.id}">銷假</button></div><div class="cx-form hidden" data-cxf="${r.id}"></div>`;
}
const hourSel = (k, v, lo = 8, hi = 17) => `<select data-cx-f="${k}">${Array.from({ length: hi - lo + 1 }, (_, i) => i + lo)
  .map(h => `<option value="${h}"${h === v ? " selected" : ""}>${String(h).padStart(2, "0")}:00</option>`).join("")}</select>`;
function openCancelForm(r) {
  const box = document.querySelector(`[data-cxf="${r.id}"]`);
  box.innerHTML = `<div class="cx-box">
    <b>銷假</b><div class="muted">原本：${esc(reqWhen(r))}，${r.hours} 小時</div>
    <label class="chk"><input type="radio" name="cxm-${r.id}" value="full" checked> 全部銷假（這次假都沒有休）</label>
    <label class="chk"><input type="radio" name="cxm-${r.id}" value="partial"> 部分銷假（只休了其中一段）</label>
    <div class="cx-part hidden">
      <div class="muted">實際請假的時段：</div>
      <div class="cx-row"><input type="date" data-cx-f="sd" value="${r.startDate}" min="${r.startDate}" max="${r.endDate}">${hourSel("sh", r.startHour)}</div>
      <div class="cx-row"><span>到</span><input type="date" data-cx-f="ed" value="${r.endDate}" min="${r.startDate}" max="${r.endDate}">${hourSel("eh", r.endHour)}</div>
      <div class="cx-calc muted"></div>
    </div>
    <input data-cx-f="reason" maxlength="300" placeholder="銷假原因（必填，例如：行程取消、提早回來上班）">
    <div class="acts"><button class="small" data-cxs="${r.id}">送出銷假</button><button class="small secondary" data-cxc="${r.id}">取消</button></div>
    <div class="msg hidden" data-cxm="${r.id}"></div></div>`;
  box.classList.remove("hidden");
  const upd = () => {
    const part = box.querySelector(`input[name="cxm-${r.id}"]:checked`).value === "partial";
    box.querySelector(".cx-part").classList.toggle("hidden", !part);
    if (part) { const { hours, error } = checkCancelPart(r, cancelDraft(box)); const el = box.querySelector(".cx-calc"); el.classList.toggle("err", !!error); el.textContent = error || `實際請假 ${fmtHours(hours)}（${hours} 小時），退回 ${Math.round((r.hours - hours) * 100) / 100} 小時`; }
  };
  box.querySelectorAll("input, select").forEach(el => el.addEventListener("change", upd));
  upd();
}
function cancelDraft(box) {
  const g = k => box.querySelector(`[data-cx-f="${k}"]`).value;
  return { startDate: g("sd"), endDate: g("ed"), startHour: Number(g("sh")), endHour: Number(g("eh")) };
}
function checkCancelPart(r, d) {
  if (!d.startDate || !d.endDate) return { hours: 0, error: "請選擇日期" };
  const k = (dt, h) => `${dt} ${String(h).padStart(2, "0")}`;
  if (k(d.startDate, d.startHour) < k(r.startDate, r.startHour) || k(d.endDate, d.endHour) > k(r.endDate, r.endHour))
    return { hours: 0, error: "實際請假的時段要在原本的假單範圍內" };
  if (k(d.endDate, d.endHour) <= k(d.startDate, d.startHour)) return { hours: 0, error: "結束要晚於開始" };
  const lt = LEAVE_TYPES.find(x => x.key === r.leaveType);
  if (lt && lt.fullDay && (d.startHour > 8 || d.endHour < 17)) return { hours: 0, error: `${lt.label}要以整天為單位（08:00 到 17:00）` };
  const hours = calcLeaveHours(d, holidays);
  if (hours <= 0) return { hours, error: "這段時間都不是上班時間，如果整段都沒休，請選「全部銷假」" };
  if (hours >= r.hours) return { hours, error: "實際請假的時數要比原本少；沒有變的話不用銷假" };
  return { hours, error: "" };
}
async function sendCancel(r, box) {
  const m = box.querySelector(`[data-cxm="${r.id}"]`);
  const mode = box.querySelector(`input[name="cxm-${r.id}"]:checked`).value;
  const reason = box.querySelector('[data-cx-f="reason"]').value.trim();
  let newPart = null;
  if (mode === "partial") {
    const d = cancelDraft(box), { hours, error } = checkCancelPart(r, d);
    if (error) return showMsg(m, error, "err");
    newPart = { ...d, hours };
  }
  if (!reason) return showMsg(m, "請填寫銷假原因", "err");
  const btn = box.querySelector(`[data-cxs="${r.id}"]`); btn.disabled = true;
  try {
    const route = routeOf(approval, me);
    await submitCancel(me, r, route, { mode, reason, newPart });
    notify("cancel", r.id);
    await loadRequests();
    showMsg($("reqMsg"), `已送出銷假申請，${stageText(approval, { ...route, empId: me.empId }, nameOf).replace(/^等待/, "等待") || "等待審核"}。核准前，原本的假照樣算。`, "ok");
    document.querySelector(`[data-cwd="${r.id}"]`)?.closest(".req")?.scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (e) { showMsg(m, errMsg(e), "err"); btn.disabled = false; }
}

$("reqList").onclick = async e => {
  const cx = e.target.closest("button[data-cx]");
  if (cx) { const r = myReqs.find(x => x.id === cx.dataset.cx); if (r) { cx.closest(".acts").classList.add("hidden"); openCancelForm(r); } return; }
  const cxc = e.target.closest("button[data-cxc]");
  if (cxc) { const box = document.querySelector(`[data-cxf="${cxc.dataset.cxc}"]`); box.classList.add("hidden"); box.innerHTML = ""; document.querySelector(`[data-cx="${cxc.dataset.cxc}"]`)?.closest(".acts").classList.remove("hidden"); return; }
  const cxs = e.target.closest("button[data-cxs]");
  if (cxs) { const r = myReqs.find(x => x.id === cxs.dataset.cxs); if (r) sendCancel(r, document.querySelector(`[data-cxf="${r.id}"]`)); return; }
  const cwd = e.target.closest("button[data-cwd]");
  if (cwd) {
    if (!cwd.dataset.confirm) { cwd.dataset.confirm = "1"; cwd.textContent = "確定撤回？"; return; }
    cwd.disabled = true;
    try { await withdrawCancel(myCancels[cwd.dataset.cwd]); showMsg($("reqMsg"), "已撤回銷假申請，原本的假不變", "ok"); await loadRequests(); }
    catch (err) { showMsg($("reqMsg"), errMsg(err), "err"); cwd.disabled = false; }
    return;
  }
  const rs = e.target.closest("button[data-ag-resend]");
  if (rs) { const r0 = myReqs.find(x => x.id === rs.dataset.agResend); if (r0) resendAgent(r0); return; }
  const btn = e.target.closest("button[data-cancel]");
  if (!btn) return;
  if (!btn.dataset.confirm) { btn.dataset.confirm = "1"; btn.textContent = "確定取消？"; return; }
  btn.disabled = true;
  try {
    const r0 = myReqs.find(x => x.id === btn.dataset.cancel);
    const batch = writeBatch(db);
    batch.update(doc(db, "requests", btn.dataset.cancel), { status: "cancelled", cancelledAt: serverTimestamp() });
    if (r0 && r0.kind === "leave") batch.set(doc(db, "leaveList", r0.id), leaveListOf({ ...r0, status: "cancelled" }));
    await batch.commit();
    showMsg($("reqMsg"), "已取消申請", "ok");
    await loadRequests();
    updateLeaveCalc(); updateOtCalc();
  } catch (err) { showMsg($("reqMsg"), errMsg(err), "err"); btn.disabled = false; }
};

// ===================================================================
// 審核：直屬主管（第一關）＋ 主官／副主官（最終核定）
//   只有被設為直屬主管、或主官／副主官的人才會看到「待我審核」
// ===================================================================
let teamReqs = [];   // 我是直屬主管的請假／加班
let teamCors = [];   // 我是直屬主管的補打卡
let finalReqs = [];  // 等最終核定的請假／加班（主官／副主官才會讀）
let finalCors = [];  // 等最終核定的補打卡
let doneReqs = [];   // 我最終核定過的請假／加班
let doneCors = [];   // 我最終核定過的補打卡
let teamCans = [];   // 我是直屬主管的銷假
let finalCans = [];  // 等最終核定的銷假
let agentReqs = [];  // 請我代理的假單
let skipItems = [];  // 等代理人同意中、主管可以略過的單
let isSup = false;     // 被設定為某位員工的直屬主管（從 settings/directory 判斷）
let reviewUnsubs = [];
let reviewItems = [];
let llUnsub = null, llDocs = [];
const baseTitle = document.title;
function myTop() { return me ? topRole(approval, me.empId) : null; }

// 即時監看：一有人送出或上一關核准，「待我審核」的數字和頂端提醒就會馬上出現
function watchReview() {
  if (reviewUnsubs.length) return;
  const sub = (q, set) => reviewUnsubs.push(onSnapshot(q,
    snap => { set(snap.docs.map(d => ({ id: d.id, ...d.data() }))); loadReview(); },
    () => { set([]); loadReview(); }));
  sub(query(collection(db, "requests"), where("supervisorEmpId", "==", me.empId)), v => { teamReqs = v; });
  sub(query(collection(db, "corrections"), where("supervisorEmpId", "==", me.empId)), v => { teamCors = v; });
  sub(query(collection(db, "leaveCancels"), where("supervisorEmpId", "==", me.empId)), v => { teamCans = v; });
  sub(query(collection(db, "requests"), where("agent", "==", me.empId)), v => { agentReqs = v; });
  if (myTop()) {
    sub(query(collection(db, "leaveCancels"), where("status", "==", "pending_admin")), v => { finalCans = v; });
    sub(query(collection(db, "requests"), where("status", "==", "pending_admin")), v => { finalReqs = v; });
    sub(query(collection(db, "corrections"), where("status", "in", ["pending_admin", "pending"])), v => { finalCors = v; });
    sub(query(collection(db, "requests"), where("finalBy", "==", me.empId)), v => { doneReqs = v; });
    sub(query(collection(db, "corrections"), where("finalBy", "==", me.empId)), v => { doneCors = v; });
  }
}
function stopReviewWatch() {
  reviewUnsubs.splice(0).forEach(u => u());
  if (llUnsub) { llUnsub(); llUnsub = null; } llDocs = [];
  teamReqs = []; teamCors = []; finalReqs = []; finalCors = []; doneReqs = []; doneCors = []; teamCans = []; finalCans = []; agentReqs = []; skipItems = []; isSup = false;
}

const corKey = c => `${c.date} ${c.time}`;
function itemKey(it) { return it.k === "req" ? reqSortKey(it.r) : it.k === "can" ? it.r.origStartDate : corKey(it.r); }
function itemTitle(it, withId = true) {
  const r = it.r, who = withId ? `${esc(r.name)}（${esc(r.empId)}）` : esc(r.name);
  return it.k === "req"
    ? `${who}・${esc(reqTitle(r))}・${r.hours} 小時`
    : it.k === "can" ? `${who}・銷假・${esc(LEAVE_LABEL[r.leaveType] || r.leaveType)} ${r.origHours} 小時`
    : `${who}・補打卡・${TYPE_LABEL[r.type] || ""}`;
}
function itemWhen(it) { return it.k === "req" ? esc(reqWhen(it.r)) : it.k === "can" ? `原本：${esc(cancelOrigWhen(it.r))}<br><b>${esc(cancelText(it.r))}</b>` : `${esc(it.r.date)} ${esc(it.r.time)}`; }
function itemHint(it) {
  const r = it.r;
  if (it.step === "agent") return `${esc(r.name)} 請你在這段時間代理他的工作。你同意後，假單才會送${r.supervisorEmpId ? `給直屬主管 ${esc(nameOf(r.supervisorEmpId))}` : "去核定"}；不方便的話按「無法代理」並寫原因`;
  if (it.step === "skip") return `代理人 ${esc(r.agentName || nameOf(r.agent))} 還沒回覆（${esc(waitSince(r.agentAskAt || r.createdAt))}）。你可以等他同意，或略過代理人直接審核`;
  if (it.step === "sup") {
    if (it.k === "cor") return "你核准後就生效";
    if (it.k === "can") return afterSupervisor(approval, me.empId, r.origHours) === "approved"
      ? "你核准後就生效，時數自動退回" : `原本的假超過 1 天，你核准後會再送 ${esc(stageText(approval, { ...r, status: "pending_admin" }, nameOf).replace(/^等待/, ""))}`;
    return afterSupervisor(approval, me.empId, r.hours) === "approved"
      ? "1 天以內，你核准後就生效"
      : `超過 1 天，你核准後會再送 ${esc(stageText(approval, { ...r, status: "pending_admin" }, nameOf).replace(/^等待/, ""))}`;
  }
  const exp = finalApprover(approval, r.empId);
  if (myTop() === "chief" && exp && exp !== me.empId) return `原本由副主官 ${esc(nameOf(exp))} 核定，你是主官也可以直接核定；核准後就生效`;
  return "你核准後就生效";
}

function waitSince(t) {
  const ms = t && t.toMillis ? t.toMillis() : null;
  if (!ms) return "剛送出";
  const h = Math.floor((Date.now() - ms) / 3600000);
  return h < 1 ? "剛送出" : h < 24 ? `已等 ${h} 小時` : `已等 ${Math.floor(h / 24)} 天`;
}
function loadReview() {
  const items = [];
  agentReqs.filter(r => r.status === "pending_agent").forEach(r => items.push({ k: "req", step: "agent", r }));
  skipItems = teamReqs.filter(r => r.status === "pending_agent" && r.agent !== me.empId).map(r => ({ k: "req", step: "skip", r }));
  teamReqs.filter(r => r.status === "pending_supervisor").forEach(r => items.push({ k: "req", step: "sup", r }));
  teamCors.filter(r => r.status === "pending_supervisor").forEach(r => items.push({ k: "cor", step: "sup", r }));
  teamCans.filter(r => r.status === "pending_supervisor").forEach(r => items.push({ k: "can", step: "sup", r }));
  if (myTop()) {
    finalCans.filter(r => canFinal(approval, me.empId, r)).forEach(r => items.push({ k: "can", step: "final", r }));
    finalReqs.filter(r => canFinal(approval, me.empId, r)).forEach(r => items.push({ k: "req", step: "final", r }));
    finalCors.filter(r => canFinal(approval, me.empId, r)).forEach(r => items.push({ k: "cor", step: "final", r }));
  }
  items.sort((a, b) => itemKey(a).localeCompare(itemKey(b)));
  reviewItems = items;

  const seen = new Set(), hist = [];
  const addHist = (list, k) => list.filter(r => !PENDING.includes(r.status) || r.supBy === me.empId).forEach(r => {
    if (seen.has(k + r.id)) return; seen.add(k + r.id); hist.push({ k, r });
  });
  addHist(teamReqs, "req"); addHist(doneReqs, "req");
  agentReqs.filter(r => r.agentBy === me.empId || (Array.isArray(r.agentLog) && r.agentLog.some(x => x.agent === me.empId)))
    .forEach(r => { if (!seen.has("req" + r.id)) { seen.add("req" + r.id); hist.push({ k: "req", r }); } }); addHist(teamCors, "cor"); addHist(doneCors, "cor"); addHist(teamCans, "can");
  hist.sort((a, b) => itemKey(b).localeCompare(itemKey(a)));

  const show = isSup || !!myTop() || teamReqs.length > 0 || teamCors.length > 0 || teamCans.length > 0 || agentReqs.length > 0;
  $("tabReview").classList.toggle("hidden", !show);
  if ((isSup || myTop()) && !llUnsub) watchLeaveList();
  $("llCard").classList.toggle("hidden", !(isSup || myTop()));
  const n = items.length;
  $("revCount").textContent = n ? `(${n})` : "";
  $("revBanner").classList.toggle("hidden", !n);
  $("revBanner").textContent = n ? `🔔 有 ${n} 張申請等你審核，點這裡處理` : "";
  document.title = n ? `(${n}) ${baseTitle}` : baseTitle;
  $("revRole").textContent = myTop()
    ? `你是${TOP_LABEL[myTop()]}：超過 1 天的請假、加班會送到這裡給你核定。`
    : isSup || teamReqs.length || teamCors.length || teamCans.length
      ? "1 天以內的申請你核准後就生效；超過 1 天會再送副主官核定。同事請你當代理人時，也會出現在這裡。"
      : "同事請假時請你擔任代理人，會出現在這裡。你同意後，假單才會送給主管。";

  const card = it => {
    const r = it.r;
    const acts = it.step === "agent"
      ? `<input placeholder="無法代理時請寫原因" data-note="${it.k}:${r.id}">
        <button class="small" data-act="agree" data-k="${it.k}" data-id="${r.id}">同意代理</button>
        <button class="small danger" data-act="decline" data-k="${it.k}" data-id="${r.id}">無法代理</button>`
      : it.step === "skip"
      ? `<input placeholder="意見（選填）" data-note="skip:${r.id}">
        <button class="small secondary" data-act="approve" data-k="skip" data-id="${r.id}">略過代理人並核准</button>
        <button class="small danger" data-act="reject" data-k="skip" data-id="${r.id}">駁回</button>`
      : `<input placeholder="意見（選填）" data-note="${it.k}:${r.id}">
        <button class="small" data-act="approve" data-k="${it.k}" data-id="${r.id}">核准</button>
        <button class="small danger" data-act="reject" data-k="${it.k}" data-id="${r.id}">駁回</button>`;
    return `<div class="req${it.step === "agent" ? " ag-req" : it.step === "skip" ? " ag-wait" : ""}">
      ${it.step === "agent" ? `<div class="ag-tag">🤝 請你擔任代理人</div>` : ""}
      <div class="top"><span class="title">${itemTitle(it)}</span>${statusTag(r)}</div>
      <div class="meta">${itemWhen(it)}</div>
      <div class="meta">${it.k === "req" ? "事由" : it.k === "can" ? "銷假原因" : "原因"}：${esc(r.reason || "（未填）")}</div>${it.k === "req" && it.step !== "agent" ? agentLine(r) : ""}
      ${timelineHtml(r, nameOf)}
      ${r.supNote ? `<div class="meta">主管意見：${esc(r.supNote)}</div>` : ""}
      <div class="meta hint">👉 ${itemHint(it)}</div>
      <div class="acts">${acts}</div></div>`;
  };
  $("revList").innerHTML = (n ? items.map(card).join("") : "目前沒有待審核的申請")
    + (skipItems.length ? `<h3 class="ll-h">等代理人同意中（${skipItems.length}）</h3>` + skipItems.map(card).join("") : "");
  $("revHist").innerHTML = hist.length ? hist.slice(0, 20).map(it => `<div class="req">
      <div class="top"><span class="title">${itemTitle(it, false)}</span>${statusTag(it.r)}</div>
      <div class="meta">${itemWhen(it)}</div>${noteLines(it.r)}</div>`).join("") : "尚無紀錄";
}

// ===== 全員請假一覽（主管、主官、副主官）=====
function watchLeaveList() {
  const from = addDays(todayStr(), -LL_DAYS);
  llUnsub = onSnapshot(query(collection(db, "leaveList"), where("endDate", ">=", from)),
    snap => { llDocs = snap.docs.map(d => ({ id: d.id, kind: "leave", ...d.data() })); renderLeaveList(); },
    () => { $("llBody").textContent = "請管理員先打開一次管理後台，請假一覽就會開放給主管查看。"; });
}
function renderLeaveList() {
  const today = todayStr(), to = addDays(today, LL_DAYS);
  const list = llDocs.filter(r => r.startDate <= to && ["pending_agent", "agent_declined", "pending_supervisor", "pending_admin", "approved"].includes(r.status));
  const now = list.filter(r => r.endDate >= today).sort((a, b) => reqSortKey(a).localeCompare(reqSortKey(b)));
  const past = list.filter(r => r.endDate < today).sort((a, b) => reqSortKey(b).localeCompare(reqSortKey(a)));
  const row = r => `<div class="req">
      <div class="top"><span class="title"><span class="empno">${esc(r.empId)}</span>${esc(r.name)}・${esc(LEAVE_LABEL[r.leaveType] || r.leaveType || "")}・${r.hours} 小時</span>${tagsHtml([r.status === "approved" ? ["ok", "已核准"] : ["warn", "審核中"]])}</div>
      <div class="meta">${esc(reqWhen(r))}</div></div>`;
  const block = (title, rows, empty) => `<h3 class="ll-h">${title}</h3>` + (rows.length ? rows.map(row).join("") : `<p class="muted">${empty}</p>`);
  $("llBody").innerHTML = block(`請假中與接下來 30 天（${now.length}）`, now, "接下來 30 天沒有人請假")
    + block(`過去 30 天（${past.length}）`, past, "過去 30 天沒有人請假");
}

// 看板用的請假時段
const LB_KEYS = ["empId", "name", "company", "startDate", "endDate", "startHour", "endHour"];
const lbOf = r => Object.fromEntries(LB_KEYS.map(k => [k, r[k] ?? null]));

// 補打卡核准：同時寫入一筆打卡紀錄；如果是今天，也更新出勤看板
async function addCorrectionPunch(batch, c) {
  const when = new Date(`${c.date}T${c.time}:00+08:00`);
  batch.set(doc(collection(db, "punches")), {
    uid: c.uid, empId: c.empId, name: c.name, company: c.company,
    type: c.type, mode: "correction",
    ts: Timestamp.fromDate(when), ym: ymOf(when), ymd: ymdOf(when),
    lat: null, lng: null, accuracy: null, distance: null,
    customer: "", note: c.reason, correctionId: c.id, approvedBy: me.empId, deviceId: null
  });
  if (c.date === todayStr()) {
    const pref = doc(db, "presence", `${ymdOf(when)}_${c.empId}`);
    const cur = await getDoc(pref);
    const pd = cur.exists() ? cur.data() : {};
    const upd = { ymd: ymdOf(when), empId: c.empId, name: c.name, company: c.company, lastAt: serverTimestamp(), corrId: c.id };
    if (!cur.exists()) { upd.mode = "office"; upd.customer = ""; upd.lastType = c.type; }
    if (c.type === "in" && (!pd.inAt || pd.inAt.toDate() > when)) upd.inAt = Timestamp.fromDate(when);
    if (c.type === "out") { upd.outAt = Timestamp.fromDate(when); upd.lastType = "out"; }
    batch.set(pref, upd, { merge: true });
  }
}

$("revBanner").onclick = () => $("tabReview").click();
$("lineNudge").onclick = () => { document.querySelector('#mainTabs [data-tab="pMe"]').click(); $("lineCard").scrollIntoView({ block: "center" }); };
// 右上角的名字＝「我的設定」
$("who").onclick = () => { if (!me) return; document.querySelector('#mainTabs [data-tab="pMe"]').click(); window.scrollTo(0, 0); };
$("revList").onclick = async e => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const it = btn.dataset.k === "skip" ? skipItems.find(x => x.r.id === btn.dataset.id)
    : reviewItems.find(x => x.k === btn.dataset.k && x.r.id === btn.dataset.id);
  if (!it) return;
  const r = it.r, ok = btn.dataset.act === "approve" || btn.dataset.act === "agree";
  const note = (document.querySelector(`#revList input[data-note="${btn.dataset.k}:${r.id}"]`)?.value || "").trim();
  if (it.step === "agent") {
    if (!ok && !note) { showMsg($("revMsg"), "按「無法代理」前，請先在欄位寫原因，讓同事知道", "err"); return; }
    btn.disabled = true;
    try {
      const status = ok ? afterAgent(r) : "agent_declined";
      const batch = writeBatch(db);
      batch.update(doc(db, "requests", r.id), { status, agentBy: me.empId, agentAt: serverTimestamp(), agentNote: note });
      batch.set(doc(db, "leaveList", r.id), leaveListOf({ ...r, status }));
      await batch.commit();
      notify("request", r.id);
      showMsg($("revMsg"), ok ? `已同意代理 ${r.name} 的${reqTitle(r)}，假單已送主管審核` : `已回覆無法代理，${r.name} 會收到通知並換人`, "ok");
      loadReview();
    } catch (err) { showMsg($("revMsg"), errMsg(err), "err"); btn.disabled = false; }
    return;
  }
  btn.disabled = true;
  if (it.k === "can") {
    try {
      const status = await reviewCancel(r, { ok, step: it.step, me, role: myTop(), note, approval });
      notify("cancel", r.id);
      showMsg($("revMsg"), !ok ? `已駁回 ${r.name} 的銷假，原本的假不變`
        : status === "approved" ? `已核准 ${r.name} 的銷假，假單已更新、時數已退回`
        : `已核准 ${r.name} 的銷假，因為原本的假超過 1 天，已送${stageText(approval, { ...r, status }, nameOf).replace(/^等待/, "")}`, "ok");
      loadReview();
    } catch (err) { showMsg($("revMsg"), errMsg(err), "err"); btn.disabled = false; }
    return;
  }
  try {
    let status, upd;
    if (it.step === "sup") {
      status = !ok ? "rejected" : (it.k === "cor" ? "approved" : afterSupervisor(approval, me.empId, r.hours));
      upd = { status, supBy: me.empId, supAt: serverTimestamp(), supNote: note };
    } else if (it.step === "skip") {
      status = !ok ? "rejected" : afterSupervisor(approval, me.empId, r.hours);
      upd = { status, supBy: me.empId, supAt: serverTimestamp(), supNote: note, agentSkipBy: me.empId };
    } else {
      status = ok ? "approved" : "rejected";
      upd = { status, finalBy: me.empId, finalAt: serverTimestamp(), finalNote: note, finalRole: myTop() };
    }
    const batch = writeBatch(db);
    batch.update(doc(db, it.k === "cor" ? "corrections" : "requests", r.id), upd);
    if (it.k === "req" && r.kind === "leave") batch.set(doc(db, "leaveList", r.id), leaveListOf({ ...r, status }));
    if (status === "approved") {
      if (it.k === "req" && r.kind === "leave") batch.set(doc(db, "leaveBoard", r.id), lbOf(r));
      if (it.k === "cor") await addCorrectionPunch(batch, r);
    }
    await batch.commit();
    notify(it.k === "req" ? "request" : "correction", r.id);
    const what = `${r.name} 的${it.k === "req" ? reqTitle(r) : "補打卡"}`;
    showMsg($("revMsg"), !ok ? `已駁回 ${what}`
      : status === "approved" ? `已核准 ${what}，已經生效`
      : `已核准 ${what}，因為超過 1 天，已送${stageText(approval, { ...r, status }, nameOf).replace(/^等待/, "")}`, "ok");
    loadReview();
  } catch (err) { showMsg($("revMsg"), errMsg(err), "err"); btn.disabled = false; }
};
