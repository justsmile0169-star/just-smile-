import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  DocumentReference
} from 'firebase/firestore';
import { db } from '../firebase';
import { cleanFirestoreData } from './firestoreHelpers';

export interface DoctorProfileUpdatePayload {
  name: string;
  email?: string;
  phone: string;
  clinicName: string;
  location: string;
  wilayaCode?: string;
  wilayaName?: string;
  communeName?: string;
  communeNameAscii?: string;
}

export interface SyncDoctorProfileParams {
  primaryDoctorId: string;
  oldName?: string;
  oldEmail?: string;
  oldPhone?: string;
  updates: DoctorProfileUpdatePayload;
  fallbackCreatedAt?: string;
}

export interface SyncDoctorProfileResult {
  primaryUserDocId: string;
  matchedDoctorIds: string[];
  updatedUsersCount: number;
  updatedOrdersCount: number;
  updatedReturnsCount: number;
  updatedMessagesCount: number;
  updatedRequestsCount: number;
}

function normalizeText(value?: string | null): string {
  return (value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizePhone(value?: string | null): string {
  const digits = (value || '').replace(/\D/g, '');
  // Compare last 9 digits so +213550123456, 00213550123456, and 0550123456 all match identically
  return digits.length >= 9 ? digits.slice(-9) : digits;
}

/**
 * Helper to commit updates in safe Firestore batch chunks (max 450 per batch).
 */
async function commitBatchedUpdates(
  ops: Array<{ ref: DocumentReference; data: Record<string, any> }>
): Promise<number> {
  if (ops.length === 0) return 0;
  const CHUNK_SIZE = 450;
  let total = 0;

  for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
    const chunk = ops.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    for (const op of chunk) {
      batch.update(op.ref, op.data);
    }
    await batch.commit();
    total += chunk.length;
  }

  return total;
}

/**
 * Updates a doctor's profile across ALL matching doctor records in `users`
 * (matching by doc ID, `uid` field, case-insensitive email, normalized phone digits,
 * or normalized old name) and cascades the updated name, email, phone, clinic, and
 * location to all related collections: `orders`, `returns`, `admin_messages`,
 * and `profile_update_requests`.
 */
export async function syncDoctorProfileEverywhere(
  params: SyncDoctorProfileParams
): Promise<SyncDoctorProfileResult> {
  const { primaryDoctorId, oldName, oldEmail, oldPhone, updates, fallbackCreatedAt } = params;

  const cleanEmail = updates.email?.trim() || undefined;
  const profileUpdates = cleanFirestoreData({
    name: updates.name.trim(),
    ...(cleanEmail ? { email: cleanEmail } : {}),
    phone: updates.phone.trim(),
    clinicName: updates.clinicName.trim(),
    location: updates.location.trim(),
    wilayaCode: updates.wilayaCode,
    wilayaName: updates.wilayaName,
    communeName: updates.communeName,
    communeNameAscii: updates.communeNameAscii
  });

  const targetEmails = new Set<string>();
  if (normalizeText(oldEmail)) targetEmails.add(normalizeText(oldEmail));
  if (normalizeText(cleanEmail)) targetEmails.add(normalizeText(cleanEmail));

  const targetPhones = new Set<string>();
  if (normalizePhone(oldPhone).length >= 8) targetPhones.add(normalizePhone(oldPhone));
  if (normalizePhone(updates.phone).length >= 8) targetPhones.add(normalizePhone(updates.phone));

  const targetOldName = normalizeText(oldName);

  const usersCol = collection(db, 'users');
  const matchedUserDocs = new Map<string, { ref: DocumentReference; uid?: string }>();

  // Scan all documents in `users` once so case differences, phone formatting,
  // or migrated/duplicate UIDs are NEVER missed.
  const allUsersSnap = await getDocs(usersCol);
  allUsersSnap.forEach((d) => {
    const data = d.data() || {};
    const isDirectIdMatch = Boolean(
      primaryDoctorId && (d.id === primaryDoctorId || data.uid === primaryDoctorId)
    );

    if (isDirectIdMatch) {
      matchedUserDocs.set(d.id, { ref: d.ref, uid: data.uid });
      return;
    }

    // For heuristic matches (email / phone / old name), strictly only match doctor profiles
    if (data.role !== 'doctor' || data.clinicName === 'Staff') return;

    const docEmail = normalizeText(data.email);
    const docPhone = normalizePhone(data.phone);
    const docName = normalizeText(data.name);

    const emailMatched = Boolean(docEmail && targetEmails.has(docEmail));
    const phoneMatched = Boolean(docPhone.length >= 8 && targetPhones.has(docPhone));
    const oldNameMatched = Boolean(
      targetOldName.length >= 3 && docName && docName === targetOldName
    );

    if (emailMatched || phoneMatched || oldNameMatched) {
      matchedUserDocs.set(d.id, { ref: d.ref, uid: data.uid });
    }
  });

  let updatedUsersCount = 0;
  let primaryUserDocId = primaryDoctorId;

  if (matchedUserDocs.size > 0) {
    const entries = Array.from(matchedUserDocs.entries());
    primaryUserDocId = matchedUserDocs.has(primaryDoctorId) ? primaryDoctorId : entries[0][0];

    for (const [, entry] of entries) {
      await updateDoc(entry.ref, profileUpdates);
      updatedUsersCount++;
    }
  } else {
    // Recreate missing doctor document
    const newDocRef = doc(db, 'users', primaryDoctorId);
    await setDoc(
      newDocRef,
      cleanFirestoreData({
        uid: primaryDoctorId,
        email: cleanEmail || oldEmail?.trim() || '',
        role: 'doctor',
        status: 'active',
        isProfileComplete: true,
        allowCreditPayment: true,
        createdAt: fallbackCreatedAt || new Date().toISOString(),
        ...profileUpdates
      }),
      { merge: true }
    );
    primaryUserDocId = primaryDoctorId;
    updatedUsersCount = 1;
  }

  // Collect all unique identifiers associated with this doctor for cascading updates
  const idSet = new Set<string>();
  if (primaryDoctorId) idSet.add(primaryDoctorId);
  matchedUserDocs.forEach((entry, docId) => {
    idSet.add(docId);
    if (entry.uid) idSet.add(entry.uid);
  });
  const matchedDoctorIds = Array.from(idSet).filter(Boolean);

  // 5. Cascade update to `orders`
  let updatedOrdersCount = 0;
  try {
    const orderUpdates = cleanFirestoreData({
      doctorName: updates.name.trim(),
      doctorClinic: updates.clinicName.trim(),
      doctorPhone: updates.phone.trim(),
      ...(updates.wilayaCode !== undefined ? { doctorWilayaCode: updates.wilayaCode } : {}),
      ...(updates.wilayaName !== undefined ? { doctorWilayaName: updates.wilayaName } : {}),
      ...(updates.communeName !== undefined ? { doctorCommuneName: updates.communeName } : {})
    });

    const seenOrderIds = new Set<string>();
    const orderOps: Array<{ ref: DocumentReference; data: Record<string, any> }> = [];

    for (const uidVal of matchedDoctorIds) {
      const snap = await getDocs(query(collection(db, 'orders'), where('userId', '==', uidVal)));
      snap.forEach((d) => {
        if (!seenOrderIds.has(d.id)) {
          seenOrderIds.add(d.id);
          orderOps.push({ ref: d.ref, data: orderUpdates });
        }
      });
    }

    updatedOrdersCount = await commitBatchedUpdates(orderOps);
  } catch (err) {
    console.warn('Could not cascade doctor profile update to orders:', err);
  }

  // 6. Cascade update to `returns`
  let updatedReturnsCount = 0;
  try {
    const seenReturnIds = new Set<string>();
    const returnOps: Array<{ ref: DocumentReference; data: Record<string, any> }> = [];
    const returnUpdates = cleanFirestoreData({ doctorName: updates.name.trim() });

    for (const uidVal of matchedDoctorIds) {
      const snap = await getDocs(query(collection(db, 'returns'), where('userId', '==', uidVal)));
      snap.forEach((d) => {
        if (!seenReturnIds.has(d.id)) {
          seenReturnIds.add(d.id);
          returnOps.push({ ref: d.ref, data: returnUpdates });
        }
      });
    }

    updatedReturnsCount = await commitBatchedUpdates(returnOps);
  } catch (err) {
    console.warn('Could not cascade doctor profile update to returns:', err);
  }

  // 7. Cascade update to `admin_messages`
  let updatedMessagesCount = 0;
  try {
    const seenMsgIds = new Set<string>();
    const msgOps: Array<{ ref: DocumentReference; data: Record<string, any> }> = [];
    const msgUpdates = cleanFirestoreData({
      doctorName: updates.name.trim(),
      doctorClinic: updates.clinicName.trim(),
      doctorPhone: updates.phone.trim(),
      ...(cleanEmail ? { doctorEmail: cleanEmail } : {})
    });

    for (const uidVal of matchedDoctorIds) {
      const snap = await getDocs(query(collection(db, 'admin_messages'), where('doctorId', '==', uidVal)));
      snap.forEach((d) => {
        if (!seenMsgIds.has(d.id)) {
          seenMsgIds.add(d.id);
          msgOps.push({ ref: d.ref, data: msgUpdates });
        }
      });
    }

    updatedMessagesCount = await commitBatchedUpdates(msgOps);
  } catch (err) {
    console.warn('Could not cascade doctor profile update to admin_messages:', err);
  }

  // 8. Cascade header fields on `profile_update_requests`
  let updatedRequestsCount = 0;
  try {
    const seenReqIds = new Set<string>();
    const reqOps: Array<{ ref: DocumentReference; data: Record<string, any> }> = [];
    const reqUpdates = cleanFirestoreData({
      doctorName: updates.name.trim(),
      doctorPhone: updates.phone.trim(),
      ...(cleanEmail ? { doctorEmail: cleanEmail } : {})
    });

    for (const uidVal of matchedDoctorIds) {
      const snap = await getDocs(query(collection(db, 'profile_update_requests'), where('doctorId', '==', uidVal)));
      snap.forEach((d) => {
        if (!seenReqIds.has(d.id)) {
          seenReqIds.add(d.id);
          reqOps.push({ ref: d.ref, data: reqUpdates });
        }
      });
    }

    updatedRequestsCount = await commitBatchedUpdates(reqOps);
  } catch (err) {
    console.warn('Could not cascade doctor profile update to profile_update_requests:', err);
  }

  return {
    primaryUserDocId,
    matchedDoctorIds,
    updatedUsersCount,
    updatedOrdersCount,
    updatedReturnsCount,
    updatedMessagesCount,
    updatedRequestsCount
  };
}

export interface MergeDuplicateDoctorResult {
  merged: boolean;
  reason?: string;
  movedOrders: number;
  movedPayments: number;
  movedReturns: number;
  movedRequests: number;
  movedMessages: number;
  deletedUserDocId?: string;
}

/**
 * Safely merges a duplicate doctor document (`removeUid`) into the primary doctor document
 * (`keepUid` — the account that holds the transactions) and deletes the duplicate from `users`.
 *
 * When `requireEmptyRemoveAccount` is true (default for automatic background deduplication),
 * this function verifies directly against Firestore that `removeUid` has 0 orders, 0 payments,
 * and 0 returns while `keepUid` has at least 1 transaction before deleting `removeUid`.
 */
export async function mergeDuplicateDoctorAccount(
  keepUid: string,
  removeUid: string,
  options: { requireEmptyRemoveAccount?: boolean } = {}
): Promise<MergeDuplicateDoctorResult> {
  const { requireEmptyRemoveAccount = true } = options;

  if (!keepUid || !removeUid || keepUid === removeUid) {
    return {
      merged: false,
      reason: 'invalid_uids',
      movedOrders: 0,
      movedPayments: 0,
      movedReturns: 0,
      movedRequests: 0,
      movedMessages: 0
    };
  }

  // Verify live Firestore transactions for both accounts
  const [
    removeOrdersSnap,
    removePaymentsSnap,
    removeReturnsSnap,
    keepOrdersSnap,
    keepPaymentsSnap,
    keepReturnsSnap
  ] = await Promise.all([
    getDocs(query(collection(db, 'orders'), where('userId', '==', removeUid))),
    getDocs(query(collection(db, 'payments'), where('userId', '==', removeUid))),
    getDocs(query(collection(db, 'returns'), where('userId', '==', removeUid))),
    getDocs(query(collection(db, 'orders'), where('userId', '==', keepUid))),
    getDocs(query(collection(db, 'payments'), where('userId', '==', keepUid))),
    getDocs(query(collection(db, 'returns'), where('userId', '==', keepUid)))
  ]);

  const removeTxCount = removeOrdersSnap.size + removePaymentsSnap.size + removeReturnsSnap.size;
  const keepTxCount = keepOrdersSnap.size + keepPaymentsSnap.size + keepReturnsSnap.size;

  if (requireEmptyRemoveAccount && (removeTxCount > 0 || keepTxCount === 0)) {
    return {
      merged: false,
      reason: removeTxCount > 0 ? 'remove_account_has_transactions' : 'keep_account_empty',
      movedOrders: 0,
      movedPayments: 0,
      movedReturns: 0,
      movedRequests: 0,
      movedMessages: 0
    };
  }

  // Move any orders / payments / returns from removeUid -> keepUid (safety net if manual merge)
  const movedOrders = await commitBatchedUpdates(
    removeOrdersSnap.docs.map((d) => ({ ref: d.ref, data: { userId: keepUid } }))
  );
  const movedPayments = await commitBatchedUpdates(
    removePaymentsSnap.docs.map((d) => ({ ref: d.ref, data: { userId: keepUid } }))
  );
  const movedReturns = await commitBatchedUpdates(
    removeReturnsSnap.docs.map((d) => ({ ref: d.ref, data: { userId: keepUid } }))
  );

  // Move any profile_update_requests, admin_messages, notifications to keepUid
  let movedRequests = 0;
  try {
    const reqSnap = await getDocs(
      query(collection(db, 'profile_update_requests'), where('doctorId', '==', removeUid))
    );
    movedRequests = await commitBatchedUpdates(
      reqSnap.docs.map((d) => ({ ref: d.ref, data: { doctorId: keepUid } }))
    );
  } catch (err) {
    console.warn('Could not migrate profile_update_requests during merge:', err);
  }

  let movedMessages = 0;
  try {
    const msgSnap = await getDocs(
      query(collection(db, 'admin_messages'), where('doctorId', '==', removeUid))
    );
    movedMessages = await commitBatchedUpdates(
      msgSnap.docs.map((d) => ({ ref: d.ref, data: { doctorId: keepUid } }))
    );
  } catch (err) {
    console.warn('Could not migrate admin_messages during merge:', err);
  }

  try {
    const notifSnap = await getDocs(
      query(collection(db, 'notifications'), where('userId', '==', removeUid))
    );
    await commitBatchedUpdates(
      notifSnap.docs.map((d) => ({ ref: d.ref, data: { userId: keepUid } }))
    );
  } catch (err) {
    console.warn('Could not migrate notifications during merge:', err);
  }

  // Delete the duplicate user document(s) in `users` matching removeUid
  const allUsersSnap = await getDocs(collection(db, 'users'));
  let deletedUserDocId: string | undefined;
  for (const d of allUsersSnap.docs) {
    const data = d.data() || {};
    if ((d.id === removeUid || data.uid === removeUid) && d.id !== keepUid && data.uid !== keepUid) {
      await deleteDoc(d.ref);
      deletedUserDocId = d.id;
    }
  }

  return {
    merged: true,
    movedOrders,
    movedPayments,
    movedReturns,
    movedRequests,
    movedMessages,
    deletedUserDocId
  };
}
