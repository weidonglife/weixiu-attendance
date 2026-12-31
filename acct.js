// 帳號重設（管理員、「帳號管理」的同仁共用）
//   重設手機：把 deviceId 清空，員工下次登入時自動綁定新手機
//   重設密碼：建立一個新的登入帳號（新密碼），把員工資料原封不動複製過去，舊帳號停用
//   「帳號管理」的同仁只能處理一般員工（不能處理管理員或其他帳號管理）；資料庫規則也會檢查
import { firebaseConfig, db, makeEmail } from "./common.js?v=30";
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, createUserWithEmailAndPassword, signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { doc, updateDoc, writeBatch, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

let secondaryAuth = null;
const sec = () => secondaryAuth || (secondaryAuth = getAuth(initializeApp(firebaseConfig, "acct")));

// 一般員工＝帳號管理可以處理的對象
export const plainEmp = s => s && s.role !== "admin" && s.acctMgr !== true;

export async function resetDevice(s) {
  await updateDoc(doc(db, "users", s.uid), { deviceId: null });
}

export async function resetPassword(s, pw) {
  const email = makeEmail(s.empId);
  const cred = await createUserWithEmailAndPassword(sec(), email, pw);
  await signOut(sec());
  const { uid, replacedBy, ...rest } = s;   // 員工資料全部照搬（含行事曆管理、畫面語言等）
  const batch = writeBatch(db);
  batch.set(doc(db, "users", cred.user.uid), {
    ...rest, active: true, mustChangePassword: true, replaces: s.uid, createdAt: serverTimestamp()
  });
  batch.update(doc(db, "users", s.uid), { active: false, replacedBy: cred.user.uid });
  batch.set(doc(db, "logins", s.empId), { email, uid: cred.user.uid });
  await batch.commit();
}

// 復職：已停用的員工重新啟用。建立新的登入帳號（臨時密碼），沿用原本的員工資料，
//   舊帳號標記 replacedBy；年資、特休、補休的調整由 patch 帶進來，停用時的結算移到 rehires 歷程
export async function rehire(s, pw, patch, hist) {
  const email = makeEmail(s.empId);
  const cred = await createUserWithEmailAndPassword(sec(), email, pw);
  await signOut(sec());
  const { uid, replacedBy, resignSettle, disabledAt, replaces, ...rest } = s;
  const batch = writeBatch(db);
  batch.set(doc(db, "users", cred.user.uid), {
    ...rest, ...patch, rehires: [...(s.rehires || []), hist],
    active: true, deviceId: null, mustChangePassword: true, replaces: s.uid, createdAt: serverTimestamp()
  });
  batch.update(doc(db, "users", s.uid), { replacedBy: cred.user.uid });
  batch.set(doc(db, "logins", s.empId), { email, uid: cred.user.uid });
  await batch.commit();
}
