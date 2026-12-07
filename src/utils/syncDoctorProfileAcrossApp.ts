import {
  collection,
  doc,
  getDoc,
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
 * Updates a doctor's profile in `users` (including any duplicate/migrated records)
 * and cascades the updated name, email, phone, clinic, and location to all related
 * collections: `orders`, `returns`, `admin_messages`, and `profile_update_requests`.
 */
export async function syncDoctorProfileEverywhere(
  params: SyncDoctorProfileParams
): Promise<SyncDoctorProfileResult> {
  const { primaryDoctorId, oldEmail, oldPhone, updates, fallbackCreatedAt } = params;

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

  const usersCol = collection(db, 'users');
  const matchedUserDocs = new Map<string, { ref: DocumentReference; uid?: string }>();

  // 1. Direct lookup by document ID
  if (primaryDoctorId) {
    const directRef = doc(db, 'users', primaryDoctorId);
    const directSnap = await getDoc(directRef);
    if (directSnap.exists()) {
      const data = directSnap.data();
      matchedUserDocs.set(directSnap.id, { ref: directRef, uid: data?.uid });
    }

    // 2. Query by `uid` field
    const byUidSnap = await getDocs(query(usersCol, where('uid', '==', primaryDoctorId)));
    byUidSnap.forEach((d) => {
      const data = d.data();
      if (!data?.role || data.role === 'doctor') {
        matchedUserDocs.set(d.id, { ref: d.ref, uid: data?.uid });
      }
    });
  }

  // 3. Query by old email or new email (strictly doctor records only so staff docs are never touched)
  const candidateEmails = new Set<string>();
  if (oldEmail?.trim()) {
    candidateEmails.add(oldEmail.trim());
    candidateEmails.add(oldEmail.trim().toLowerCase());
  }
  if (cleanEmail) {
    candidateEmails.add(cleanEmail);
    candidateEmails.add(cleanEmail.toLowerCase());
  }

  for (const emailVal of candidateEmails) {
    try {
      const byEmailSnap = await getDocs(query(usersCol, where('email', '==', emailVal)));
      byEmailSnap.forEach((d) => {
        const data = d.data();
        if (data?.role === 'doctor') {
          matchedUserDocs.set(d.id, { ref: d.ref, uid: data?.uid });
        }
      });
    } catch {
      // Ignore query failures
    }
  }

  // 4. Query by old phone if still no doc found
  if (matchedUserDocs.size === 0 && oldPhone?.trim()) {
    try {
      const byPhoneSnap = await getDocs(query(usersCol, where('phone', '==', oldPhone.trim())));
      byPhoneSnap.forEach((d) => {
        const data = d.data();
        if (data?.role === 'doctor') {
          matchedUserDocs.set(d.id, { ref: d.ref, uid: data?.uid });
        }
      });
    } catch {
      // Ignore query failures
    }
  }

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
    // Non-admin managers do not have admin_messages permission; safe to ignore
    console.warn('Could not cascade doctor profile update to admin_messages:', err);
  }

  // 8. Cascade header fields on `profile_update_requests` so request history shows current contact details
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

