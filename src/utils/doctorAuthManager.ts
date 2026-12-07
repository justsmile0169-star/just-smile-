import { initializeApp, deleteApp } from 'firebase/app';
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  updatePassword,
  signOut
} from 'firebase/auth';
import { doc, getDoc, setDoc, deleteDoc, updateDoc } from 'firebase/firestore';
import { db, auth, firebaseConfig } from '../firebase';
import { UserProfile } from '../types';
import { hashPassword, comparePassword } from './crypto';
import { cleanFirestoreData } from './firestoreHelpers';

export interface DoctorLoginOverride {
  primaryUid: string;
  aliasUid: string;
  authEmail: string;
  passwordHash: string;
  email: string;
  updatedAt: string;
}

/**
 * Produces a deterministic, Firestore-safe document ID from a doctor's email.
 */
export function encodeDoctorEmailKey(email: string): string {
  return encodeURIComponent(email.trim().toLowerCase()).replace(/\./g, '%2E');
}

/**
 * Deterministic Firebase Auth secret derived from a bcrypt password hash.
 */
export function getDoctorAuthSecret(passwordHash: string): string {
  const clean = (passwordHash || '').replace(/[^a-zA-Z0-9]/g, '');
  return `JS_Doc_${clean.slice(-24) || 'DefaultDocSecret2026'}`;
}

/**
 * Provisions an isolated Firebase Auth alias for a doctor without interrupting
 * the currently signed-in Admin session.
 */
async function createDoctorAuthAlias(
  doctorUid: string,
  passwordHash: string
): Promise<{ aliasUid: string; authEmail: string }> {
  const shortId = (doctorUid || 'doc').replace(/[^a-zA-Z0-9]/g, '').slice(0, 10).toLowerCase();
  const appName = `DocAuthHelper_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const secondaryApp = initializeApp(firebaseConfig, appName);
  const secondaryAuth = getAuth(secondaryApp);
  const authEmail = `doc.${shortId}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}@justsmile.local`;
  const authSecret = getDoctorAuthSecret(passwordHash);

  try {
    const cred = await createUserWithEmailAndPassword(secondaryAuth, authEmail, authSecret);
    const aliasUid = cred.user.uid;
    await signOut(secondaryAuth).catch(() => {});
    return { aliasUid, authEmail };
  } finally {
    await deleteApp(secondaryApp).catch(() => {});
  }
}

/**
 * Admin / Manager sets a brand-new password directly for any doctor account.
 * Works without Cloud Functions (Spark plan friendly), keeps a single doctor document in `users`,
 * preserves all doctor orders/payments/returns, and immediately invalidates the old password.
 */
export async function adminSetDoctorPassword(params: {
  doctorUid: string;
  email: string;
  oldEmail?: string;
  newPassword: string;
}): Promise<{ aliasUid: string; passwordHash: string }> {
  const { doctorUid, email, oldEmail, newPassword } = params;
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) {
    throw new Error('Doctor email is required to set a password.');
  }
  if (!newPassword || newPassword.trim().length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }

  const passwordHash = await hashPassword(newPassword.trim());
  const { aliasUid, authEmail } = await createDoctorAuthAlias(doctorUid, passwordHash);

  const now = new Date().toISOString();

  // 1. Link aliasUid -> primaryUid (so Firestore Rules & App.tsx resolve the primary doctor profile & transactions)
  await setDoc(doc(db, 'doctor_auth_links', aliasUid), {
    primaryUid: doctorUid,
    aliasUid,
    updatedAt: now
  });

  // 2. Save bcrypt login override under the doctor's normalized email
  const emailKey = encodeDoctorEmailKey(cleanEmail);
  const overrideDoc: DoctorLoginOverride = {
    primaryUid: doctorUid,
    aliasUid,
    authEmail,
    passwordHash,
    email: cleanEmail,
    updatedAt: now
  };
  await setDoc(doc(db, 'doctor_login_overrides', emailKey), overrideDoc);

  // 3. Remove any stale override under the old email if email changed
  const cleanOldEmail = (oldEmail || '').trim().toLowerCase();
  if (cleanOldEmail && cleanOldEmail !== cleanEmail) {
    const oldKey = encodeDoctorEmailKey(cleanOldEmail);
    await deleteDoc(doc(db, 'doctor_login_overrides', oldKey)).catch(() => {});
  }

  // 4. Update hashed password on the primary doctor profile document
  await updateDoc(
    doc(db, 'users', doctorUid),
    cleanFirestoreData({
      password: passwordHash,
      passwordUpdatedAt: now
    })
  ).catch(() => {});

  return { aliasUid, passwordHash };
}

/**
 * Moves an existing doctor login override if the Admin changed a doctor's email
 * without changing their password.
 */
export async function migrateDoctorLoginOverrideEmail(
  oldEmail?: string,
  newEmail?: string
): Promise<void> {
  const oldClean = (oldEmail || '').trim().toLowerCase();
  const newClean = (newEmail || '').trim().toLowerCase();
  if (!oldClean || !newClean || oldClean === newClean) return;

  try {
    const oldKey = encodeDoctorEmailKey(oldClean);
    const oldSnap = await getDoc(doc(db, 'doctor_login_overrides', oldKey));
    if (!oldSnap.exists()) return;

    const oldData = oldSnap.data() as DoctorLoginOverride;
    const newKey = encodeDoctorEmailKey(newClean);
    await setDoc(doc(db, 'doctor_login_overrides', newKey), {
      ...oldData,
      email: newClean,
      updatedAt: new Date().toISOString()
    });
    await deleteDoc(doc(db, 'doctor_login_overrides', oldKey)).catch(() => {});
  } catch (err) {
    console.warn('Could not migrate doctor login override email:', err);
  }
}

/**
 * Checks during login whether an Admin-set password override exists for this doctor email.
 * - If no override exists -> returns `{ handled: false }` so normal Firebase Auth runs.
 * - If an override exists -> verifies the password against the bcrypt hash; if valid, signs into
 *   Firebase Auth via the linked alias and returns the primary doctor profile.
 */
export async function tryDoctorOverrideSignIn(
  email: string,
  plainPassword: string
): Promise<{ handled: boolean; user?: UserProfile; error?: 'invalid_password' | 'rejected' | 'auth_failed' }> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return { handled: false };

  try {
    const emailKey = encodeDoctorEmailKey(cleanEmail);
    const overrideSnap = await getDoc(doc(db, 'doctor_login_overrides', emailKey)).catch(() => null);
    if (!overrideSnap || !overrideSnap.exists()) {
      return { handled: false };
    }

    const override = overrideSnap.data() as DoctorLoginOverride;
    const matches = await comparePassword(plainPassword, override.passwordHash);
    if (!matches) {
      return { handled: true, error: 'invalid_password' };
    }

    // Sign into Firebase Auth using the linked alias
    const authSecret = getDoctorAuthSecret(override.passwordHash);
    await signInWithEmailAndPassword(auth, override.authEmail, authSecret);

    // Load the doctor's primary profile document (with all transactions)
    const userSnap = await getDoc(doc(db, 'users', override.primaryUid));
    if (!userSnap.exists()) {
      return { handled: true, error: 'auth_failed' };
    }

    const profile = {
      ...(userSnap.data() as UserProfile),
      uid: (userSnap.data() as UserProfile).uid || override.primaryUid
    };

    if (profile.status === 'rejected') {
      await signOut(auth).catch(() => {});
      return { handled: true, error: 'rejected' };
    }

    updateDoc(doc(db, 'users', override.primaryUid), {
      lastLoginAt: new Date().toISOString()
    }).catch(() => {});

    return { handled: true, user: profile };
  } catch (err) {
    console.warn('Doctor override sign-in error:', err);
    return { handled: true, error: 'auth_failed' };
  }
}

/**
 * Keeps an existing doctor login override in sync when the doctor changes their own password
 * from inside DoctorDashboard.
 */
export async function syncDoctorSelfPasswordUpdate(
  email: string,
  newPlainPassword: string,
  newHash: string
): Promise<boolean> {
  const cleanEmail = (email || '').trim().toLowerCase();
  if (!cleanEmail) return false;

  try {
    const emailKey = encodeDoctorEmailKey(cleanEmail);
    const snap = await getDoc(doc(db, 'doctor_login_overrides', emailKey)).catch(() => null);
    if (!snap || !snap.exists()) return false;

    // If signed in via @justsmile.local alias, update Firebase Auth password to the new derived secret
    if (auth.currentUser && auth.currentUser.email?.endsWith('@justsmile.local')) {
      const nextSecret = getDoctorAuthSecret(newHash);
      await updatePassword(auth.currentUser, nextSecret).catch((e) => {
        console.warn('Alias updatePassword notice:', e);
      });
    } else if (auth.currentUser) {
      await updatePassword(auth.currentUser, newPlainPassword).catch(() => {});
    }

    await updateDoc(doc(db, 'doctor_login_overrides', emailKey), {
      passwordHash: newHash,
      updatedAt: new Date().toISOString()
    });
    return true;
  } catch (err) {
    console.warn('syncDoctorSelfPasswordUpdate notice:', err);
    return false;
  }
}

/**
 * Sends Firebase's official password reset email to a doctor's email address.
 */
export async function sendDoctorPasswordResetLink(email: string): Promise<void> {
  const cleanEmail = email.trim();
  if (!cleanEmail) throw new Error('Email is required');
  await sendPasswordResetEmail(auth, cleanEmail);
}
