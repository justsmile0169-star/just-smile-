import React, { useState, useEffect, useMemo, useRef, lazy, Suspense } from 'react';
import { collection, updateDoc, doc, addDoc, setDoc, getDoc, getDocs, query, where, writeBatch, deleteDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { Order, Product, ProductVariant, ProductAttribute, OrderStatus, UserProfile, ShopInfo, Payment, ProductReturn, Promotion, Expense, ActivityLog, AdminMessage, Supplier, PurchaseInvoice, SupplierPayment, ProfileUpdateRequest } from '../types';
import { Language, getTranslation } from '../translations';
import { getLogoUrl } from '../constants/brand';
import { useAppDialog } from '../context/AppDialogContext';
import { cleanFirestoreData } from '../utils/firestoreHelpers';
import { hasPermission } from '../utils/permissions';
import { ensureStaffFirebaseAuth, syncStaffDirectory } from '../utils/staffAuth';
import { logActivity } from '../utils/activityLogger';
import { deleteProductFully, findProductByCode } from '../utils/productFirestore';
import { syncDoctorProfileEverywhere, mergeDuplicateDoctorAccount } from '../utils/syncDoctorProfileAcrossApp';
import { adminSetDoctorPassword, migrateDoctorLoginOverrideEmail, sendDoctorPasswordResetLink } from '../utils/doctorAuthManager';
import { playScanBeep } from '../utils/barcodeGenerator';
import { LinearBarcodeSvg } from './BarcodePrintView';
import BarcodeScanner from './BarcodeScanner';
import { getYalidineConfig, saveYalidineConfig, createYalidineParcel } from '../utils/yalidineService';
import { compressImage } from '../utils/localProductStorage';
import { uploadImageToCloud, migrateAllProductsToCloud, MigrationProgress } from '../utils/cloudImageStorage';
import { sendOrderNotifications } from '../utils/orderNotificationService';
import { filterAndRankProducts, isProductInStock } from '../utils/productSearch';
import {
  DollarSign, Package, Tag, AlertTriangle, Calendar,
  Trash2, Plus, Edit3, Check, X, FileSpreadsheet, Percent, Heart, ShieldAlert,
  Settings, Save, FileText, Stethoscope, ClipboardList, BarChart3, Wallet,
  History, Shield, Cloud, ImageIcon, Search, MessageSquare, Truck, Megaphone, Printer, Loader2, MapPin,
  ShoppingBag, ShoppingCart, Layers, Sliders, Eye, EyeOff, RefreshCw, Upload, Pencil, Clock, CheckCircle2, XCircle, User,
  ScanBarcode, Camera, Key, Copy, Mail
} from 'lucide-react';

// Lazy load heavy admin sub-components
const ExpiryScanner = lazy(() => import('./ExpiryScanner'));
const ExcelImporter = lazy(() => import('./ExcelImporter'));
const ClientSituationView = lazy(() => import('./ClientSituationView'));
const AnalyticsDashboard = lazy(() => import('./admin/AnalyticsDashboard'));
const PromotionManager = lazy(() => import('./admin/PromotionManager'));
const ExpenseManager = lazy(() => import('./admin/ExpenseManager'));
const ActivityLogView = lazy(() => import('./admin/ActivityLogView'));
const StaffManager = lazy(() => import('./admin/StaffManager'));
const BackupManager = lazy(() => import('./admin/BackupManager'));
const AnnouncementsSection = lazy(() => import('./AnnouncementsSection'));
const CatalogGenerator = lazy(() => import('./CatalogGenerator'));
const DoctorMap = lazy(() => import('./DoctorMap'));
const SupplierManager = lazy(() => import('./admin/SupplierManager'));
const VisitorAnalyticsView = lazy(() => import('./admin/VisitorAnalyticsView'));
const NotificationSettingsManager = lazy(() => import('./admin/NotificationSettingsManager').then(m => ({ default: m.NotificationSettingsManager })));

interface AdminDashboardProps {
  lang: Language;
  currentUser: UserProfile;
  usersList: UserProfile[];
  ordersList: Order[];
  paymentsList: Payment[];
  returnsList: ProductReturn[];
  promotionsList: Promotion[];
  expensesList: Expense[];
  activityLogsList: ActivityLog[];
  productsList: Product[];
  adminMessagesList: AdminMessage[];
  suppliersList?: Supplier[];
  purchasesList?: PurchaseInvoice[];
  supplierPaymentsList?: SupplierPayment[];
  profileUpdateRequestsList?: ProfileUpdateRequest[];
  shopInfo: ShopInfo;
  onShopInfoChange: (info: ShopInfo) => void;
  onRefreshData: () => void;
  onPrintInvoice: (order: Order) => void;
  onPrintBarcode?: (product: Product) => void;
  seedBarcode?: string | null;
  onSeedBarcodeConsumed?: () => void;
}

type AdminSubTab =
  | 'orders' | 'analytics' | 'visitors' | 'doctors' | 'clientSituation' | 'debts' | 'inventory' | 'suppliers'
  | 'promotions' | 'catalog' | 'doctorsMap' | 'expenses' | 'discounts' | 'staff' | 'activityLogs' | 'backup' | 'settings' | 'messages' | 'announcements';

export default function AdminDashboard({
  lang,
  currentUser,
  usersList,
  ordersList,
  paymentsList,
  returnsList,
  promotionsList,
  expensesList,
  activityLogsList,
  productsList,
  adminMessagesList,
  suppliersList = [],
  purchasesList = [],
  supplierPaymentsList = [],
  profileUpdateRequestsList = [],
  shopInfo,
  onShopInfoChange,
  onRefreshData,
  onPrintInvoice,
  onPrintBarcode,
  seedBarcode,
  onSeedBarcodeConsumed
}: AdminDashboardProps) {
  const { alert, confirm } = useAppDialog();
  const [activeSubTab, setActiveSubTab] = useState<AdminSubTab>(
    hasPermission(currentUser, 'view_analytics') ? 'analytics' : 'orders'
  );

  // Scroll to top when switching between admin tabs/sections
  useEffect(() => {
    const scrollToTop = () => {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
      document.documentElement.scrollTo({ top: 0, left: 0, behavior: 'instant' });
      document.body.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    };
    scrollToTop();
    const raf = requestAnimationFrame(scrollToTop);
    const timeout = setTimeout(scrollToTop, 50);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timeout);
    };
  }, [activeSubTab]);

  const [loading, setLoading] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const isRtl = lang === 'ar';

  const formatPrice = (num: number) => {
    return new Intl.NumberFormat(lang === 'fr' ? 'fr-FR' : 'ar-DZ').format(num) + ' ' + getTranslation(lang, 'currency');
  };

  const staffEmailsSet = useMemo(() => {
    const set = new Set<string>();
    usersList.forEach((u) => {
      if (!u.isDeleted && u.role !== 'doctor' && u.email) {
        set.add(u.email.trim().toLowerCase());
      }
    });
    return set;
  }, [usersList]);

  const approvedDoctors = useMemo(
    () =>
      usersList.filter(
        (u) =>
          !u.isDeleted &&
          u.role === 'doctor' &&
          u.clinicName !== 'Staff' &&
          (!u.email || !staffEmailsSet.has(u.email.trim().toLowerCase()))
      ),
    [usersList, staffEmailsSet]
  );
  const allDoctors = approvedDoctors;

  // Automatically reconcile any staff member who was previously misclassified as a doctor on login
  // and ensure every staff account has a dedicated Firebase Auth credential synced to `settings/staff_directory`
  useEffect(() => {
    if ((currentUser.role !== 'admin' && currentUser.role !== 'manager') || !usersList || usersList.length === 0) return;

    const healStaffAccounts = async () => {
      const staffMembers = usersList.filter((u) => !u.isDeleted && u.role !== 'doctor');
      const doctorRecords = usersList.filter((u) => !u.isDeleted && u.role === 'doctor');
      let hasChanges = false;

      if (currentUser.role === 'admin') {
        for (const staff of staffMembers) {
          if (!staff.email) continue;
          const emailLower = staff.email.trim().toLowerCase();
          const duplicateDocs = doctorRecords.filter(
            (d) => d.email && d.email.trim().toLowerCase() === emailLower && d.uid !== staff.uid
          );

          for (const dup of duplicateDocs) {
            try {
              await deleteDoc(doc(db, 'users', dup.uid));
              hasChanges = true;
            } catch (err) {
              console.warn('Could not remove duplicate doctor record for staff:', err);
            }
          }

          if (staff.uid !== currentUser.uid && staff.password && !staff.authEmail) {
            try {
              const { uid: authUid, authEmail } = await ensureStaffFirebaseAuth(staff.password);
              const migratedStaff: UserProfile = {
                ...staff,
                uid: authUid,
                email: emailLower,
                authEmail,
                clinicName: 'Staff',
                location: 'Main Office',
                status: 'active',
                isProfileComplete: true
              };
              await setDoc(doc(db, 'users', authUid), migratedStaff);
              if (staff.uid !== authUid) {
                await deleteDoc(doc(db, 'users', staff.uid)).catch(() => {});
              }
              hasChanges = true;
            } catch (err) {
              console.warn('Could not auto-provision Firebase Auth for staff:', err);
            }
          }
        }
      }

      if (!hasChanges) {
        await syncStaffDirectory(usersList);
      }
    };

    healStaffAccounts();
  }, [currentUser.role, currentUser.uid, usersList]);

  const [doctorSearchQuery, setDoctorSearchQuery] = useState('');
  const [isMigratingImages, setIsMigratingImages] = useState(false);
  const [migrationProgress, setMigrationProgress] = useState<MigrationProgress | null>(null);
  const [isUploadingImage, setIsUploadingImage] = useState(false);

  // --- Doctor Profile Update Requests State ---
  const [doctorSubView, setDoctorSubView] = useState<'all' | 'requests'>('all');
  const [profileRequestFilter, setProfileRequestFilter] = useState<'all' | 'pending' | 'approved' | 'rejected'>('all');
  const [profileRequestSearch, setProfileRequestSearch] = useState('');
  const [processingProfileRequestId, setProcessingProfileRequestId] = useState<string | null>(null);
  const [rejectingRequest, setRejectingRequest] = useState<ProfileUpdateRequest | null>(null);
  const [rejectionReasonText, setRejectionReasonText] = useState('');

  const doctorsByIdMap = useMemo(() => {
    const map = new Map<string, UserProfile>();
    (usersList || []).forEach((u) => {
      if (u.uid) map.set(u.uid, u);
    });
    return map;
  }, [usersList]);

  const pendingProfileRequestsCount = useMemo(() => {
    return (profileUpdateRequestsList || []).filter((r) => r.status === 'pending').length;
  }, [profileUpdateRequestsList]);

  // Automatically reconcile any previously-approved profile update requests whose
  // doctor records in `users` are still out of sync (e.g. duplicate/old UID, case-different email, or old name)
  const autoReconciledReqIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (
      (currentUser.role !== 'admin' && currentUser.role !== 'manager') ||
      !profileUpdateRequestsList?.length ||
      !usersList?.length
    ) {
      return;
    }

    const approvedRequests = [...profileUpdateRequestsList]
      .filter((r) => r.status === 'approved' && r.requestedChanges?.name)
      .sort((a, b) => (a.reviewedAt || a.createdAt || '').localeCompare(b.reviewedAt || b.createdAt || ''));

    const latestByDoctor = new Map<string, ProfileUpdateRequest>();
    approvedRequests.forEach((r) => {
      if (r.doctorId) latestByDoctor.set(r.doctorId, r);
    });

    const norm = (s?: string) => (s || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const normPhone = (s?: string) => {
      const d = (s || '').replace(/\D/g, '');
      return d.length >= 9 ? d.slice(-9) : d;
    };

    const runAutoReconcile = async () => {
      for (const req of latestByDoctor.values()) {
        if (autoReconciledReqIdsRef.current.has(req.id)) continue;

        const targetName = norm(req.requestedChanges.name);
        const targetEmail = norm(req.requestedChanges.email || req.currentData?.email || req.doctorEmail);
        const targetPhone = normPhone(req.requestedChanges.phone);
        const oldName = norm(req.currentData?.name);
        const oldEmail = norm(req.currentData?.email || req.doctorEmail);
        const oldPhone = normPhone(req.currentData?.phone || req.doctorPhone);

        const relatedDocs = usersList.filter((u) => {
          if (u.isDeleted || u.role !== 'doctor' || u.clinicName === 'Staff') return false;
          if (u.uid === req.doctorId) return true;
          const uEmail = norm(u.email);
          const uPhone = normPhone(u.phone);
          const uName = norm(u.name);
          if (uEmail && (uEmail === oldEmail || uEmail === targetEmail)) return true;
          if (uPhone.length >= 8 && (uPhone === oldPhone || uPhone === targetPhone)) return true;
          if (oldName.length >= 3 && uName === oldName) return true;
          return false;
        });

        const needsSync = relatedDocs.some((u) => {
          if (norm(u.name) !== targetName) return true;
          if (targetEmail && norm(u.email) !== targetEmail) return true;
          if (targetPhone.length >= 8 && normPhone(u.phone) !== targetPhone) return true;
          if (req.requestedChanges.clinicName && norm(u.clinicName) !== norm(req.requestedChanges.clinicName)) return true;
          return false;
        });

        autoReconciledReqIdsRef.current.add(req.id);

        if (needsSync) {
          try {
            await syncDoctorProfileEverywhere({
              primaryDoctorId: req.doctorId,
              oldName: req.currentData?.name,
              oldEmail: req.currentData?.email || req.doctorEmail,
              oldPhone: req.currentData?.phone || req.doctorPhone,
              fallbackCreatedAt: req.createdAt,
              updates: {
                name: req.requestedChanges.name,
                email: (req.requestedChanges.email || req.currentData?.email || req.doctorEmail || '').trim() || undefined,
                phone: req.requestedChanges.phone,
                clinicName: req.requestedChanges.clinicName,
                location: req.requestedChanges.location,
                wilayaCode: req.requestedChanges.wilayaCode,
                wilayaName: req.requestedChanges.wilayaName,
                communeName: req.requestedChanges.communeName,
                communeNameAscii: req.requestedChanges.communeNameAscii
              }
            });
          } catch (err) {
            console.warn('Auto-reconcile approved profile request notice:', err);
          }
        }
      }
    };

    runAutoReconcile();
  }, [currentUser.role, profileUpdateRequestsList, usersList]);

  // --- Automatic & Manual Duplicate Doctor Deduplication (Keeps account with transactions, removes empty twin) ---
  const autoDeduplicatedUidsRef = useRef<Set<string>>(new Set());
  const [mergingDuplicateUid, setMergingDuplicateUid] = useState<string | null>(null);

  const duplicateDoctorPairs = useMemo(() => {
    const activeDoctors = (usersList || []).filter(
      (u) => !u.isDeleted && u.role === 'doctor' && u.clinicName !== 'Staff'
    );
    if (activeDoctors.length < 2) return [];

    const norm = (s?: string) => (s || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const normPhone = (s?: string) => {
      const d = (s || '').replace(/\D/g, '');
      return d.length >= 9 ? d.slice(-9) : d;
    };

    const txCountByUid = new Map<string, number>();
    const bump = (uid?: string) => {
      if (!uid) return;
      txCountByUid.set(uid, (txCountByUid.get(uid) || 0) + 1);
    };
    (ordersList || []).forEach((o) => bump(o.userId));
    (paymentsList || []).forEach((p) => bump(p.userId));
    (returnsList || []).forEach((r) => bump(r.userId));

    // Group doctors sharing identical normalized email OR identical normalized (name + phone)
    const groups = new Map<string, UserProfile[]>();
    for (const d of activeDoctors) {
      const emailKey = norm(d.email);
      const phoneKey = normPhone(d.phone);
      const nameKey = norm(d.name);
      const key =
        emailKey
          ? `email:${emailKey}`
          : phoneKey.length >= 8 && nameKey
          ? `namephone:${nameKey}|${phoneKey}`
          : '';
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(d);
    }

    const pairs: Array<{
      keep: UserProfile;
      remove: UserProfile;
      keepTxCount: number;
      removeTxCount: number;
      isExactIdenticalEmptyTwin: boolean;
    }> = [];

    groups.forEach((groupDocs) => {
      if (groupDocs.length < 2) return;
      // Sort descending by transaction count (keep the one with most transactions)
      const sorted = [...groupDocs].sort((a, b) => {
        const diff = (txCountByUid.get(b.uid) || 0) - (txCountByUid.get(a.uid) || 0);
        if (diff !== 0) return diff;
        return (a.createdAt || '').localeCompare(b.createdAt || '');
      });
      const keep = sorted[0];
      const keepTxCount = txCountByUid.get(keep.uid) || 0;

      for (let i = 1; i < sorted.length; i++) {
        const remove = sorted[i];
        if (remove.uid === keep.uid) continue;
        const removeTxCount = txCountByUid.get(remove.uid) || 0;

        const sameName = norm(keep.name) === norm(remove.name) && norm(keep.name).length > 0;
        const sameEmail = norm(keep.email) === norm(remove.email) && norm(keep.email).length > 0;
        const samePhone = normPhone(keep.phone) === normPhone(remove.phone) && normPhone(keep.phone).length >= 8;

        pairs.push({
          keep,
          remove,
          keepTxCount,
          removeTxCount,
          isExactIdenticalEmptyTwin: sameName && sameEmail && samePhone && keepTxCount > 0 && removeTxCount === 0
        });
      }
    });

    return pairs;
  }, [usersList, ordersList, paymentsList, returnsList]);

  useEffect(() => {
    if (currentUser.role !== 'admin' || duplicateDoctorPairs.length === 0) return;

    const autoMergeEmptyTwins = async () => {
      for (const pair of duplicateDoctorPairs) {
        if (!pair.isExactIdenticalEmptyTwin) continue;
        if (autoDeduplicatedUidsRef.current.has(pair.remove.uid)) continue;
        autoDeduplicatedUidsRef.current.add(pair.remove.uid);

        try {
          const res = await mergeDuplicateDoctorAccount(pair.keep.uid, pair.remove.uid, {
            requireEmptyRemoveAccount: true
          });
          if (res.merged) {
            await logActivity(
              currentUser,
              'Fusion automatique compte médecin dupliqué',
              'user',
              `Supprimé le doublon vide (${pair.remove.uid}) du Dr. ${pair.keep.name} et conservé le compte actif (${pair.keep.uid})`,
              pair.keep.uid
            ).catch(() => {});
          }
        } catch (err) {
          console.warn('Auto-deduplicate empty doctor twin notice:', err);
        }
      }
    };

    autoMergeEmptyTwins();
  }, [currentUser, duplicateDoctorPairs]);

  const handleManualMergeDuplicateDoctor = async (keep: UserProfile, remove: UserProfile) => {
    const ok = await confirm(
      lang === 'fr'
        ? `Fusionner le compte dupliqué (${remove.uid}) dans le compte principal (${keep.uid}) du Dr. ${keep.name} ? Toutes les transactions seront conservées sur ${keep.uid} et le doublon sera supprimé.`
        : `هل تريد دمج الحساب المكرر (${remove.uid}) داخل الحساب الرئيسي (${keep.uid}) للطبيب ${keep.name}؟ سيتم الإبقاء على جميع المعاملات في الحساب الرئيسي وحذف الحساب المكرر نهائياً.`
    );
    if (!ok) return;

    setMergingDuplicateUid(remove.uid);
    try {
      const res = await mergeDuplicateDoctorAccount(keep.uid, remove.uid, {
        requireEmptyRemoveAccount: false
      });
      if (res.merged) {
        await logActivity(
          currentUser,
          'Fusion compte médecin dupliqué',
          'user',
          `Fusionné le doublon (${remove.uid}) dans le compte principal (${keep.uid}) du Dr. ${keep.name}`,
          keep.uid
        ).catch(() => {});
        alert(
          lang === 'fr'
            ? `Doublon supprimé et fusionné avec succès dans le compte ${keep.uid} !`
            : `تم دمج وحذف الحساب المكرر (${remove.uid}) بنجاح والإبقاء على الحساب الرئيسي (${keep.uid})!`,
          'success'
        );
      }
    } catch (err) {
      console.error('Error merging duplicate doctor account:', err);
      alert(
        lang === 'fr' ? 'Erreur lors de la fusion du doublon.' : 'حدث خطأ أثناء دمج الحساب المكرر.',
        'error'
      );
    } finally {
      setMergingDuplicateUid(null);
    }
  };

  const handleApproveProfileRequest = async (req: ProfileUpdateRequest) => {
    const confirmed = await confirm(
      lang === 'fr'
        ? `Voulez-vous vraiment approuver les modifications demandées pour le Dr. ${req.doctorName} et les synchroniser sur toutes les pages (commandes, situation client, factures, messages) ?`
        : `هل أنت متأكد من قبول التعديلات وتحديث بيانات الطبيب ${req.doctorName} ومزامنتها تلقائياً في كل الصفحات (وضعية الزبون، الطلبيات، الفواتير، الرسائل)؟`
    );
    if (!confirmed) return;

    setProcessingProfileRequestId(req.id);
    try {
      const resolvedEmail = (req.requestedChanges.email || req.currentData?.email || req.doctorEmail || '').trim();

      // 1. Update doctor profile in `users` AND cascade across `orders`, `returns`, `admin_messages`, `profile_update_requests`
      const syncResult = await syncDoctorProfileEverywhere({
        primaryDoctorId: req.doctorId,
        oldName: req.currentData?.name || req.doctorName,
        oldEmail: req.currentData?.email || req.doctorEmail,
        oldPhone: req.currentData?.phone || req.doctorPhone,
        fallbackCreatedAt: req.createdAt,
        updates: {
          name: req.requestedChanges.name,
          email: resolvedEmail || undefined,
          phone: req.requestedChanges.phone,
          clinicName: req.requestedChanges.clinicName,
          location: req.requestedChanges.location,
          wilayaCode: req.requestedChanges.wilayaCode,
          wilayaName: req.requestedChanges.wilayaName,
          communeName: req.requestedChanges.communeName,
          communeNameAscii: req.requestedChanges.communeNameAscii
        }
      });

      // 2. Mark request as approved
      await updateDoc(doc(db, 'profile_update_requests', req.id), cleanFirestoreData({
        status: 'approved',
        doctorName: req.requestedChanges.name,
        doctorPhone: req.requestedChanges.phone,
        ...(resolvedEmail ? { doctorEmail: resolvedEmail } : {}),
        reviewedAt: new Date().toISOString(),
        reviewedBy: currentUser.uid,
        reviewedByName: currentUser.name
      }));

      // 3. Send notification to doctor
      await addDoc(collection(db, 'notifications'), {
        userId: syncResult.primaryUserDocId,
        titleFr: 'Demande de modification acceptée !',
        titleAr: 'تمت الموافقة على طلب تعديل الملف الشخصي!',
        messageFr: 'Votre demande de modification de coordonnées a été validée et votre profil est maintenant mis à jour partout.',
        messageAr: 'تمت مراجعة وقبول طلب تعديل بيانات ملفك الشخصي من قبل الإدارة، وتم تحديث بياناتك في جميع الصفحات بنجاح.',
        type: 'profile_request',
        isRead: false,
        createdAt: new Date().toISOString()
      }).catch(console.error);

      // 4. Log activity
      await logActivity(
        currentUser,
        'Approbation modification profil médecin',
        'profile_request',
        `Approbation & synchronisation globale pour le Dr. ${req.requestedChanges.name} (UID: ${syncResult.primaryUserDocId} • ${syncResult.updatedUsersCount} profil(s), ${syncResult.updatedOrdersCount} commande(s), ${syncResult.updatedReturnsCount} retour(s), ${syncResult.updatedMessagesCount} message(s))`,
        req.id
      );

      alert(
        lang === 'fr'
          ? `Modifications approuvées et synchronisées partout (${syncResult.updatedUsersCount} compte, ${syncResult.updatedOrdersCount} commande(s)) !`
          : `تمت الموافقة وتحديث بيانات الطبيب في كل الصفحات بنجاح (تمت مزامنة ${syncResult.updatedUsersCount} حساب و ${syncResult.updatedOrdersCount} طلبية)!`,
        'success'
      );
    } catch (err: any) {
      console.error('Approve profile request error:', err);
      const isPermErr = err?.code === 'permission-denied';
      alert(
        isPermErr
          ? (lang === 'fr'
              ? 'Le document de ce médecin est introuvable dans "users" et les règles Firestore bloquent sa recréation. Déployez firestore.rules ou rejetez cette demande.'
              : 'وثيقة حساب هذا الطبيب غير موجودة في قاعدة البيانات (users) وقواعد الحماية تمنع إعادة إنشائها تلقائياً. يرجى تحديث قواعد Firestore أو رفض هذا الطلب.')
          : (lang === 'fr'
              ? 'Erreur lors de l\'approbation de la demande.'
              : 'حدث خطأ أثناء الموافقة على طلب التعديل.'),
        'error'
      );
    } finally {
      setProcessingProfileRequestId(null);
    }
  };

  const handleResyncApprovedProfileRequest = async (req: ProfileUpdateRequest) => {
    setProcessingProfileRequestId(req.id);
    try {
      const resolvedEmail = (req.requestedChanges.email || req.currentData?.email || req.doctorEmail || '').trim();
      const syncResult = await syncDoctorProfileEverywhere({
        primaryDoctorId: req.doctorId,
        oldName: req.currentData?.name || req.doctorName,
        oldEmail: req.currentData?.email || req.doctorEmail,
        oldPhone: req.currentData?.phone || req.doctorPhone,
        fallbackCreatedAt: req.createdAt,
        updates: {
          name: req.requestedChanges.name,
          email: resolvedEmail || undefined,
          phone: req.requestedChanges.phone,
          clinicName: req.requestedChanges.clinicName,
          location: req.requestedChanges.location,
          wilayaCode: req.requestedChanges.wilayaCode,
          wilayaName: req.requestedChanges.wilayaName,
          communeName: req.requestedChanges.communeName,
          communeNameAscii: req.requestedChanges.communeNameAscii
        }
      });

      alert(
        lang === 'fr'
          ? `Synchronisation terminée : ${syncResult.updatedUsersCount} profil(s), ${syncResult.updatedOrdersCount} commande(s), ${syncResult.updatedReturnsCount} retour(s), ${syncResult.updatedMessagesCount} message(s) mis à jour !`
          : `تمت إعادة مزامنة بيانات الطبيب في جميع الصفحات بنجاح (${syncResult.updatedUsersCount} حساب، ${syncResult.updatedOrdersCount} طلبية، ${syncResult.updatedReturnsCount} مرتجع، ${syncResult.updatedMessagesCount} رسالة)!`,
        'success'
      );
    } catch (err) {
      console.error('Resync approved profile request error:', err);
      alert(
        lang === 'fr' ? 'Erreur lors de la synchronisation.' : 'حدث خطأ أثناء إعادة مزامنة البيانات.',
        'error'
      );
    } finally {
      setProcessingProfileRequestId(null);
    }
  };

  const handleConfirmRejectProfileRequest = async () => {
    if (!rejectingRequest) return;
    setProcessingProfileRequestId(rejectingRequest.id);
    try {
      const reason = rejectionReasonText.trim();
      // 1. Mark request as rejected
      await updateDoc(doc(db, 'profile_update_requests', rejectingRequest.id), {
        status: 'rejected',
        rejectionReason: reason || null,
        reviewedAt: new Date().toISOString(),
        reviewedBy: currentUser.uid,
        reviewedByName: currentUser.name
      });

      // 2. Send notification to doctor
      await addDoc(collection(db, 'notifications'), {
        userId: rejectingRequest.doctorId,
        titleFr: 'Demande de modification refusée',
        titleAr: 'تم رفض طلب تعديل الملف الشخصي',
        messageFr: `Votre demande de modification de profil n'a pas été acceptée.${reason ? ` Motif : ${reason}` : ''}`,
        messageAr: `نأسف، لم تتم الموافقة على طلب تعديل بيانات حسابك.${reason ? ` السبب: ${reason}` : ''}`,
        type: 'profile_request',
        isRead: false,
        createdAt: new Date().toISOString()
      }).catch(console.error);

      // 3. Log activity
      await logActivity(
        currentUser,
        'Rejet modification profil médecin',
        'profile_request',
        `Rejet des modifications pour le Dr. ${rejectingRequest.doctorName}. Motif: ${reason || 'Non spécifié'}`,
        rejectingRequest.id
      );

      setRejectingRequest(null);
      setRejectionReasonText('');
      alert(
        lang === 'fr'
          ? 'Demande rejetée et médecin notifié.'
          : 'تم رفض الطلب وإشعار الطبيب بنجاح.',
        'success'
      );
    } catch (err) {
      console.error('Reject profile request error:', err);
      alert(
        lang === 'fr'
          ? 'Erreur lors du rejet de la demande.'
          : 'حدث خطأ أثناء رفض الطلب.',
        'error'
      );
    } finally {
      setProcessingProfileRequestId(null);
    }
  };

  // --- Direct Doctor Profile Edit (Admin / Manager) with Global Cascade & Password Change ---
  const [editingDoctorProfile, setEditingDoctorProfile] = useState<UserProfile | null>(null);
  const [editDocName, setEditDocName] = useState('');
  const [editDocEmail, setEditDocEmail] = useState('');
  const [editDocPhone, setEditDocPhone] = useState('');
  const [editDocClinic, setEditDocClinic] = useState('');
  const [editDocLocation, setEditDocLocation] = useState('');
  const [editDocNewPassword, setEditDocNewPassword] = useState('');
  const [showEditDocPassword, setShowEditDocPassword] = useState(false);
  const [sendingResetEmail, setSendingResetEmail] = useState(false);
  const [savingDoctorEdit, setSavingDoctorEdit] = useState(false);

  const handleOpenEditDoctorModal = (docProfile: UserProfile) => {
    setEditingDoctorProfile(docProfile);
    setEditDocName(docProfile.name || '');
    setEditDocEmail(docProfile.email || '');
    setEditDocPhone(docProfile.phone || '');
    setEditDocClinic(docProfile.clinicName || '');
    setEditDocLocation(docProfile.location || '');
    setEditDocNewPassword('');
    setShowEditDocPassword(false);
  };

  const handleGenerateDoctorPassword = () => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
    let pwd = '';
    for (let i = 0; i < 8; i++) {
      pwd += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    setEditDocNewPassword(pwd);
    setShowEditDocPassword(true);
  };

  const handleSendResetEmailToDoctor = async () => {
    const targetEmail = (editDocEmail || editingDoctorProfile?.email || '').trim();
    if (!targetEmail) {
      alert(lang === 'fr' ? 'Veuillez saisir un email valide.' : 'يرجى إدخال بريد إلكتروني صالح أولاً.', 'error');
      return;
    }
    setSendingResetEmail(true);
    try {
      await sendDoctorPasswordResetLink(targetEmail);
      alert(
        lang === 'fr'
          ? `Lien de réinitialisation envoyé à ${targetEmail} !`
          : `تم إرسال رابط إعادة تعيين كلمة المرور إلى البريد ${targetEmail} بنجاح!`,
        'success'
      );
    } catch (err) {
      console.error('Error sending reset email:', err);
      alert(
        lang === 'fr'
          ? "Impossible d'envoyer le lien de réinitialisation à cet email."
          : 'تعذر إرسال رابط إعادة التعيين إلى هذا البريد (تأكد من أنه مسجل مسبقاً).',
        'error'
      );
    } finally {
      setSendingResetEmail(false);
    }
  };

  const handleSaveDirectDoctorEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDoctorProfile || !editDocName.trim()) {
      alert(lang === 'fr' ? 'Le nom du médecin est requis.' : 'اسم الطبيب مطلوب.', 'error');
      return;
    }

    const newPwd = editDocNewPassword.trim();
    const targetEmail = (editDocEmail.trim() || editingDoctorProfile.email || '').trim();

    if (newPwd && newPwd.length < 6) {
      alert(
        lang === 'fr'
          ? 'Le nouveau mot de passe doit contenir au moins 6 caractères.'
          : 'يجب أن تتكون كلمة المرور الجديدة من 6 أحرف على الأقل.',
        'error'
      );
      return;
    }
    if (newPwd && !targetEmail) {
      alert(
        lang === 'fr'
          ? "L'email du médecin est requis pour modifier son mot de passe."
          : 'البريد الإلكتروني للطبيب مطلوب لتغيير كلمة المرور.',
        'error'
      );
      return;
    }

    setSavingDoctorEdit(true);
    try {
      const syncResult = await syncDoctorProfileEverywhere({
        primaryDoctorId: editingDoctorProfile.uid,
        oldName: editingDoctorProfile.name,
        oldEmail: editingDoctorProfile.email,
        oldPhone: editingDoctorProfile.phone,
        fallbackCreatedAt: editingDoctorProfile.createdAt,
        updates: {
          name: editDocName.trim(),
          email: targetEmail || undefined,
          phone: editDocPhone.trim(),
          clinicName: editDocClinic.trim(),
          location: editDocLocation.trim(),
          wilayaCode: editingDoctorProfile.wilayaCode,
          wilayaName: editingDoctorProfile.wilayaName,
          communeName: editingDoctorProfile.communeName,
          communeNameAscii: editingDoctorProfile.communeNameAscii
        }
      });

      let passwordUpdated = false;
      if (newPwd) {
        await adminSetDoctorPassword({
          doctorUid: syncResult.primaryUserDocId,
          email: targetEmail,
          oldEmail: editingDoctorProfile.email,
          newPassword: newPwd
        });
        passwordUpdated = true;
      } else if (targetEmail && editingDoctorProfile.email && targetEmail.toLowerCase() !== editingDoctorProfile.email.trim().toLowerCase()) {
        await migrateDoctorLoginOverrideEmail(editingDoctorProfile.email, targetEmail);
      }

      await logActivity(
        currentUser,
        passwordUpdated ? 'Modification profil & mot de passe médecin' : 'Modification profil médecin',
        'user',
        `Mis à jour et synchronisé les infos du Dr. ${editDocName.trim()}${passwordUpdated ? ' (+ mot de passe changé)' : ''} (${syncResult.updatedUsersCount} compte, ${syncResult.updatedOrdersCount} commande(s))`,
        editingDoctorProfile.uid
      );

      setEditingDoctorProfile(null);
      setEditDocNewPassword('');
      alert(
        passwordUpdated
          ? (lang === 'fr'
              ? `Profil et mot de passe mis à jour ! Le Dr. ${editDocName.trim()} peut désormais se connecter avec ${targetEmail} et le nouveau mot de passe.`
              : `تم تحديث البيانات وكلمة المرور بنجاح! يمكن للطبيب ${editDocName.trim()} تسجيل الدخول فوراً باستخدام (${targetEmail}) وكلمة المرور الجديدة.`)
          : (lang === 'fr'
              ? `Profil mis à jour et synchronisé partout (${syncResult.updatedOrdersCount} commande(s) actualisée(s)) !`
              : `تم تحديث بيانات الطبيب ومزامنتها في كل الصفحات بنجاح (${syncResult.updatedOrdersCount} طلبية محدثة)!`),
        'success'
      );
    } catch (err) {
      console.error('Error updating doctor profile:', err);
      alert(
        lang === 'fr' ? 'Erreur lors de la mise à jour du profil.' : 'حدث خطأ أثناء تحديث بيانات الطبيب.',
        'error'
      );
    } finally {
      setSavingDoctorEdit(false);
    }
  };

  // --- Doctor Debt Grace Extension State ---
  const [selectedDoctorForGrace, setSelectedDoctorForGrace] = useState<UserProfile | null>(null);
  const [graceDaysInput, setGraceDaysInput] = useState<number>(0);
  const [extendUnpaidOrders, setExtendUnpaidOrders] = useState<boolean>(true);

  // --- 2. Debt Management ---
  const [selectedOrderForPayment, setSelectedOrderForPayment] = useState<Order | null>(null);
  const [paymentAmount, setPaymentAmount] = useState<number>(0);
  const [paymentNotes, setPaymentNotes] = useState('');
  const [orderPaymentFilter, setOrderPaymentFilter] = useState<'all' | 'unpaid' | 'paid'>('unpaid');
  const [orderSearchQuery, setOrderSearchQuery] = useState('');

  // --- Order Details & Edit States ---
  const [selectedOrderForDetail, setSelectedOrderForDetail] = useState<Order | null>(null);
  const [editingOrder, setEditingOrder] = useState<Order | null>(null);
  const [editingOrderItems, setEditingOrderItems] = useState<Order['items']>([]);
  const [editingPaymentMethod, setEditingPaymentMethod] = useState<'cash' | 'credit'>('credit');
  const [editingDeliveryCost, setEditingDeliveryCost] = useState<number>(0);
  const [editingOrderPaidAmount, setEditingOrderPaidAmount] = useState<number>(0);
  const [editingOrderDoctorId, setEditingOrderDoctorId] = useState<string>('');
  const [editingOrderDoctorName, setEditingOrderDoctorName] = useState<string>('');
  const [editingOrderDoctorClinic, setEditingOrderDoctorClinic] = useState<string>('');
  const [editingOrderDoctorPhone, setEditingOrderDoctorPhone] = useState<string>('');
  const [editingOrderWilayaCode, setEditingOrderWilayaCode] = useState<string>('');
  const [editingOrderWilayaName, setEditingOrderWilayaName] = useState<string>('');
  const [editingOrderCommuneName, setEditingOrderCommuneName] = useState<string>('');
  const [editingOrderCommercialName, setEditingOrderCommercialName] = useState<string>('');
  const [editOrderDoctorSearch, setEditOrderDoctorSearch] = useState<string>('');
  const [showEditOrderDoctorDropdown, setShowEditOrderDoctorDropdown] = useState<boolean>(false);
  const [yalidineSubmitting, setYalidineSubmitting] = useState(false);

  const matchedEditOrderDoctors = useMemo(() => {
    const activeDoctors = (usersList || []).filter(
      (u) => !u.isDeleted && u.role === 'doctor' && u.clinicName !== 'Staff'
    );
    const q = editOrderDoctorSearch.trim().toLowerCase();
    if (!q) return activeDoctors;
    return activeDoctors.filter(
      (d) =>
        (d.name && d.name.toLowerCase().includes(q)) ||
        (d.clinicName && d.clinicName.toLowerCase().includes(q)) ||
        (d.phone && d.phone.toLowerCase().includes(q)) ||
        (d.email && d.email.toLowerCase().includes(q)) ||
        (d.wilayaName && d.wilayaName.toLowerCase().includes(q))
    );
  }, [editOrderDoctorSearch, usersList]);

  // --- Edit Order Payment from Debts Monitor State ---
  const [selectedOrderForEditPayment, setSelectedOrderForEditPayment] = useState<Order | null>(null);
  const [editOrderPaidAmount, setEditOrderPaidAmount] = useState<number>(0);
  const [savingEditOrderPayment, setSavingEditOrderPayment] = useState(false);

  // --- Direct Product Search in Order Edit Modal State ---
  const [orderProductSearch, setOrderProductSearch] = useState('');
  const [showOrderProductDropdown, setShowOrderProductDropdown] = useState(false);
  const [orderSelectedProduct, setOrderSelectedProduct] = useState<Product | null>(null);
  const [recentlyAddedToOrderProductId, setRecentlyAddedToOrderProductId] = useState<string | null>(null);

  const matchedOrderProducts = useMemo(() => {
    if (!orderProductSearch.trim() || !productsList || productsList.length === 0) return [];
    const activeProducts = productsList.filter((p) => !p.isDeleted);
    return filterAndRankProducts(activeProducts, orderProductSearch, 'all').slice(0, 15);
  }, [orderProductSearch, productsList]);

  const handleAddProductToOrderEdit = (product: Product, variant?: ProductVariant) => {
    const finalPrice = variant?.price ?? (
      product.discountPercent
        ? Math.round(product.price * (1 - product.discountPercent / 100))
        : product.price
    );
    const purchaseCost = variant?.purchasePrice ?? product.purchasePrice;

    // Check if same product & variant already in editingOrderItems
    const existingIndex = editingOrderItems.findIndex(
      (it) => it.productId === product.id && (variant ? it.variantId === variant.id : !it.variantId)
    );

    if (existingIndex >= 0) {
      setEditingOrderItems((prev) => {
        const updated = [...prev];
        updated[existingIndex] = {
          ...updated[existingIndex],
          quantity: updated[existingIndex].quantity + 1
        };
        return updated;
      });
    } else {
      const newItem: Order['items'][0] = {
        productId: product.id,
        name: product.name,
        price: finalPrice,
        quantity: 1,
        category: product.category,
        discountPercent: product.discountPercent || 0,
        ...(variant ? {
          variantId: variant.id,
          variantName: variant.name,
          variantAttributes: variant.attributes
        } : {}),
        ...(purchaseCost !== undefined && Number(purchaseCost) > 0 ? {
          purchasePrice: Number(purchaseCost)
        } : {})
      };
      setEditingOrderItems((prev) => [...prev, newItem]);
    }

    const trackId = variant ? `${product.id}_${variant.id}` : product.id;
    setRecentlyAddedToOrderProductId(trackId);
    setTimeout(() => setRecentlyAddedToOrderProductId(null), 1500);
    setOrderProductSearch('');
    setShowOrderProductDropdown(false);
    setOrderSelectedProduct(null);
  };

  // --- Create New Order / Invoice State ---
  const [showCreateOrderModal, setShowCreateOrderModal] = useState(false);
  const [newOrderDoctorId, setNewOrderDoctorId] = useState('');
  const [newOrderDoctorSearch, setNewOrderDoctorSearch] = useState('');
  const [showNewOrderDoctorDropdown, setShowNewOrderDoctorDropdown] = useState(false);
  const [newOrderDoctorName, setNewOrderDoctorName] = useState('');
  const [newOrderDoctorClinic, setNewOrderDoctorClinic] = useState('');
  const [newOrderDoctorPhone, setNewOrderDoctorPhone] = useState('');
  const [newOrderWilayaCode, setNewOrderWilayaCode] = useState('');
  const [newOrderWilayaName, setNewOrderWilayaName] = useState('');
  const [newOrderCommuneName, setNewOrderCommuneName] = useState('');
  const [newOrderPaymentMethod, setNewOrderPaymentMethod] = useState<'cash' | 'credit'>('credit');
  const [newOrderDeliveryCost, setNewOrderDeliveryCost] = useState<number>(0);
  const [newOrderPaidAmount, setNewOrderPaidAmount] = useState<number>(0);
  const [newOrderNotes, setNewOrderNotes] = useState('');
  const [newOrderItems, setNewOrderItems] = useState<Order['items']>([]);
  const [newOrderProductSearch, setNewOrderProductSearch] = useState('');
  const [showNewOrderProductDropdown, setShowNewOrderProductDropdown] = useState(false);
  const [newOrderSelectedProduct, setNewOrderSelectedProduct] = useState<Product | null>(null);
  const [newOrderCategoryFilter, setNewOrderCategoryFilter] = useState<string>('all');
  const [newOrderStockFilter, setNewOrderStockFilter] = useState<'all' | 'in_stock' | 'discounted'>('all');
  const [newOrderViewMode, setNewOrderViewMode] = useState<'list' | 'grid'>('list');
  const [newOrderPreviewImage, setNewOrderPreviewImage] = useState<{ url: string; title: string } | null>(null);
  const [recentlyAddedToNewOrderProductId, setRecentlyAddedToNewOrderProductId] = useState<string | null>(null);
  const [showInvoiceCameraScanner, setShowInvoiceCameraScanner] = useState(false);
  const [invoiceScanBanner, setInvoiceScanBanner] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const newOrderCategories = useMemo(() => {
    const cats = new Set<string>();
    (productsList || []).forEach((p) => {
      if (!p.isDeleted && p.category && p.category.trim()) {
        cats.add(p.category.trim());
      }
    });
    return Array.from(cats).sort();
  }, [productsList]);

  const matchedNewOrderProducts = useMemo(() => {
    if (!productsList || productsList.length === 0) return [];
    const activeProducts = productsList.filter((p) => !p.isDeleted);
    let results = filterAndRankProducts(activeProducts, newOrderProductSearch, newOrderCategoryFilter);

    if (newOrderStockFilter === 'in_stock') {
      results = results.filter((p) => isProductInStock(p));
    } else if (newOrderStockFilter === 'discounted') {
      results = results.filter((p) => (p.discountPercent || 0) > 0);
    }

    return results.slice(0, 36);
  }, [newOrderProductSearch, newOrderCategoryFilter, newOrderStockFilter, productsList]);

  const handleAddProductToNewOrder = (product: Product, variant?: ProductVariant, qtyToAdd: number = 1) => {
    const finalPrice = variant?.price ?? (
      product.discountPercent
        ? Math.round(product.price * (1 - product.discountPercent / 100))
        : product.price
    );
    const purchaseCost = variant?.purchasePrice ?? product.purchasePrice;

    const existingIndex = newOrderItems.findIndex(
      (it) => it.productId === product.id && (variant ? it.variantId === variant.id : !it.variantId)
    );

    if (existingIndex >= 0) {
      setNewOrderItems((prev) => {
        const updated = [...prev];
        updated[existingIndex] = {
          ...updated[existingIndex],
          quantity: Math.max(1, updated[existingIndex].quantity + qtyToAdd)
        };
        return updated;
      });
    } else if (qtyToAdd > 0) {
      const newItem: Order['items'][0] = {
        productId: product.id,
        name: product.name,
        price: finalPrice,
        quantity: qtyToAdd,
        category: product.category,
        discountPercent: product.discountPercent || 0,
        ...(variant ? {
          variantId: variant.id,
          variantName: variant.name,
          variantAttributes: variant.attributes
        } : {}),
        ...(purchaseCost !== undefined && Number(purchaseCost) > 0 ? {
          purchasePrice: Number(purchaseCost)
        } : {})
      };
      setNewOrderItems((prev) => [...prev, newItem]);
    }

    const trackId = variant ? `${product.id}_${variant.id}` : product.id;
    setRecentlyAddedToNewOrderProductId(trackId);
    setTimeout(() => setRecentlyAddedToNewOrderProductId(null), 1200);
    setNewOrderProductSearch('');
    setShowNewOrderProductDropdown(false);
    setNewOrderSelectedProduct(null);
    setNewOrderCategoryFilter('all');
    setNewOrderStockFilter('all');
  };

  // Scan a barcode directly into "Create New Invoice" (supports both main product barcode and variant barcode)
  const handleScanBarcodeIntoNewOrder = (rawCode: string, qtyToAdd: number = 1): boolean => {
    const clean = (rawCode || '').trim();
    if (!clean) return false;

    const activeProducts = (productsList || []).filter((p) => !p.isDeleted);

    // 1. Check variant barcode match first
    for (const prod of activeProducts) {
      if (prod.isVariable && prod.variants && prod.variants.length > 0) {
        const matchedVariant = prod.variants.find(
          (v) => v.barcode && v.barcode.trim().toLowerCase() === clean.toLowerCase()
        );
        if (matchedVariant) {
          playScanBeep('success');
          handleAddProductToNewOrder(prod, matchedVariant, qtyToAdd);
          setInvoiceScanBanner({
            type: 'success',
            message:
              lang === 'fr'
                ? `✓ Scanné et ajouté : ${prod.name} (${matchedVariant.name})`
                : `✓ تم مسح وإضافة: ${prod.name} (${matchedVariant.name})`
          });
          setTimeout(() => setInvoiceScanBanner(null), 3200);
          return true;
        }
      }
    }

    // 2. Check main product barcode / ID via findProductByCode
    const matchedProd = findProductByCode(activeProducts, clean);
    if (matchedProd) {
      playScanBeep('success');
      if (matchedProd.isVariable && matchedProd.variants && matchedProd.variants.length > 0) {
        setNewOrderSelectedProduct(matchedProd);
        setNewOrderProductSearch('');
        setShowNewOrderProductDropdown(false);
        setInvoiceScanBanner({
          type: 'success',
          message:
            lang === 'fr'
              ? `✓ Produit détecté : ${matchedProd.name} — choisissez la variante`
              : `✓ تم التعرف على: ${matchedProd.name} — اختر المقاس/النوع المطلوب`
        });
      } else {
        handleAddProductToNewOrder(matchedProd, undefined, qtyToAdd);
        setInvoiceScanBanner({
          type: 'success',
          message:
            lang === 'fr'
              ? `✓ Code-barres scanné et ajouté : ${matchedProd.name} (+${qtyToAdd})`
              : `✓ تم مسح الباركود وإضافة: ${matchedProd.name} (+${qtyToAdd})`
        });
      }
      setTimeout(() => setInvoiceScanBanner(null), 3200);
      return true;
    }

    playScanBeep('error');
    setInvoiceScanBanner({
      type: 'error',
      message:
        lang === 'fr'
          ? `⚠️ Le code-barres (${clean}) n'est associé à aucun produit en stock`
          : `⚠️ الباركود (${clean}) غير مسجل لأي منتج في المخزون`
    });
    setTimeout(() => setInvoiceScanBanner(null), 3800);
    return false;
  };

  // Automatic Hardware USB Laser Scanner Listener inside "Create New Invoice"
  useEffect(() => {
    if (!showCreateOrderModal || showInvoiceCameraScanner) return;

    let buffer = '';
    let lastKeyTime = 0;

    const handleGlobalUsbScan = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      // If user is typing inside an input/textarea other than the product search input, ignore
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }

      const now = Date.now();
      if (now - lastKeyTime > 85) {
        buffer = '';
      }
      lastKeyTime = now;

      if (e.key === 'Enter') {
        if (buffer.trim().length >= 3) {
          e.preventDefault();
          const code = buffer.trim();
          buffer = '';
          handleScanBarcodeIntoNewOrder(code, 1);
        }
      } else if (e.key.length === 1) {
        buffer += e.key;
      }
    };

    window.addEventListener('keydown', handleGlobalUsbScan);
    return () => window.removeEventListener('keydown', handleGlobalUsbScan);
  }, [showCreateOrderModal, showInvoiceCameraScanner, productsList, newOrderItems]);

  const handleDecrementNewOrderProduct = (product: Product, variant?: ProductVariant) => {
    const existingIndex = newOrderItems.findIndex(
      (it) => it.productId === product.id && (variant ? it.variantId === variant.id : !it.variantId)
    );
    if (existingIndex < 0) return;

    setNewOrderItems((prev) => {
      const updated = [...prev];
      const currentQty = updated[existingIndex].quantity;
      if (currentQty <= 1) {
        return updated.filter((_, idx) => idx !== existingIndex);
      }
      updated[existingIndex] = {
        ...updated[existingIndex],
        quantity: currentQty - 1
      };
      return updated;
    });
  };

  const matchedNewOrderDoctors = useMemo(() => {
    const doctors = (usersList || []).filter((u) => !u.isDeleted && u.role === 'doctor');
    if (!newOrderDoctorSearch.trim()) return doctors;
    const q = newOrderDoctorSearch.trim().toLowerCase();
    return doctors.filter(
      (doc) =>
        (doc.name && doc.name.toLowerCase().includes(q)) ||
        (doc.phone && doc.phone.toLowerCase().includes(q)) ||
        (doc.clinicName && doc.clinicName.toLowerCase().includes(q))
    );
  }, [newOrderDoctorSearch, usersList]);

  const selectedNewOrderDoctor = useMemo(() => {
    if (!newOrderDoctorId) return null;
    return (usersList || []).find((u) => u.uid === newOrderDoctorId) || null;
  }, [newOrderDoctorId, usersList]);

  const handleSelectDoctorForNewOrder = (doctorId: string) => {
    setNewOrderDoctorSearch('');
    setShowNewOrderDoctorDropdown(false);
    setNewOrderDoctorId(doctorId);
    const doc = usersList.find((u) => u.uid === doctorId);
    if (doc) {
      setNewOrderDoctorName(doc.name);
      setNewOrderDoctorClinic(doc.clinicName || '');
      setNewOrderDoctorPhone(doc.phone || '');
      setNewOrderWilayaCode(doc.wilayaCode || '');
      setNewOrderWilayaName(doc.wilayaName || '');
      setNewOrderCommuneName(doc.communeName || '');
    } else {
      setNewOrderDoctorName('');
      setNewOrderDoctorClinic('');
      setNewOrderDoctorPhone('');
      setNewOrderWilayaCode('');
      setNewOrderWilayaName('');
      setNewOrderCommuneName('');
    }
  };

  const handleSaveNewOrder = async () => {
    if (!newOrderDoctorName.trim()) {
      alert(lang === 'fr' ? 'Veuillez saisir ou choisir un médecin.' : 'يرجى اختيار الطبيب أو كتابة الاسم.', 'error');
      return;
    }
    if (newOrderItems.length === 0) {
      alert(lang === 'fr' ? 'Veuillez ajouter au moins un produit à la facture.' : 'يرجى إضافة منتج واحد على الأقل إلى الفاتورة.', 'error');
      return;
    }

    setLoading(true);
    try {
      const now = new Date();
      const deadline = new Date();
      deadline.setDate(now.getDate() + 15);

      const totalBefore = newOrderItems.reduce(
        (sum, item) => sum + (Number(item.price) || 0) * (Number(item.quantity) || 1),
        0
      );
      const delivery = Number(newOrderDeliveryCost) || 0;
      const netTotal = totalBefore + delivery;
      const paid = Math.max(0, Number(newOrderPaidAmount) || 0);
      const remaining = Math.max(0, netTotal - paid);
      const paymentStatus = netTotal === 0 ? 'paid' : paid >= netTotal ? 'paid' : paid > 0 ? 'partial' : 'unpaid';

      const newOrderDocRef = doc(collection(db, 'orders'));
      const newOrderId = newOrderDocRef.id;

      const orderData: Order = {
        id: newOrderId,
        userId: newOrderDoctorId || `guest_${Date.now()}`,
        doctorName: newOrderDoctorName.trim(),
        doctorClinic: newOrderDoctorClinic.trim() || 'عيادة خاصة',
        doctorPhone: newOrderDoctorPhone.trim(),
        items: newOrderItems,
        totalBeforeDiscount: totalBefore,
        discountAmount: 0,
        totalAfterDiscount: netTotal,
        status: 'confirmed',
        paymentStatus: paymentStatus,
        paidAmount: paid,
        remainingBalance: remaining,
        createdAt: now.toISOString(),
        deadlineDate: deadline.toISOString(),
        paymentMethod: newOrderPaymentMethod,
        notes: newOrderNotes.trim(),
        deliveryType: 'to_clinic',
        deliveryCost: delivery,
        doctorWilayaCode: newOrderWilayaCode,
        doctorWilayaName: newOrderWilayaName,
        doctorCommuneName: newOrderCommuneName,
        processedBy: currentUser.uid,
        processedByName: currentUser.name
      };

      await setDoc(newOrderDocRef, cleanFirestoreData(orderData));

      // Decrement stock for items (aggregated by product ID to avoid batch duplicates)
      try {
        const productUpdatesMap = new Map<string, {
          product: Product;
          totalDeductQty: number;
          variantDeductions: Map<string, number>;
        }>();

        newOrderItems.forEach((item) => {
          const prod = productsList.find((p) => p.id === item.productId);
          if (prod) {
            if (!productUpdatesMap.has(prod.id)) {
              productUpdatesMap.set(prod.id, {
                product: prod,
                totalDeductQty: 0,
                variantDeductions: new Map<string, number>()
              });
            }
            const entry = productUpdatesMap.get(prod.id)!;
            entry.totalDeductQty += item.quantity;
            if (item.variantId) {
              const currentVarDeduct = entry.variantDeductions.get(item.variantId) || 0;
              entry.variantDeductions.set(item.variantId, currentVarDeduct + item.quantity);
            }
          }
        });

        const batch = writeBatch(db);
        productUpdatesMap.forEach(({ product, totalDeductQty, variantDeductions }) => {
          const prodRef = doc(db, 'products', product.id);
          const currentStock = typeof product.stock === 'number' ? product.stock : 0;
          const newStock = Math.max(0, currentStock - totalDeductQty);
          const newSalesCount = (product.salesCount || 0) + totalDeductQty;

          if (product.isVariable && product.variants && product.variants.length > 0) {
            const updatedVariants = product.variants.map((v) => {
              const deduct = variantDeductions.get(v.id) || 0;
              return deduct > 0 ? { ...v, stock: Math.max(0, (v.stock || 0) - deduct) } : v;
            });
            batch.update(prodRef, cleanFirestoreData({ stock: newStock, salesCount: newSalesCount, variants: updatedVariants }));
          } else {
            batch.update(prodRef, cleanFirestoreData({ stock: newStock, salesCount: newSalesCount }));
          }
        });

        await batch.commit();
      } catch (stockErr) {
        console.warn('Stock decrement warning:', stockErr);
      }

      await logActivity(
        currentUser,
        'order_create',
        'order',
        `Créé une nouvelle facture/commande #${newOrderId.slice(-6).toUpperCase()} pour ${newOrderDoctorName}: ${netTotal} DA`,
        newOrderId
      );

      // Trigger Telegram & WhatsApp notifications asynchronously
      sendOrderNotifications(orderData).catch((err) => {
        console.warn('Could not dispatch order notification:', err);
      });

      alert(lang === 'fr' ? 'Facture créée avec succès !' : 'تم إنشاء الفاتورة والطلب بنجاح!', 'success');
      setShowCreateOrderModal(false);
      setNewOrderItems([]);
      setNewOrderDoctorName('');
      setNewOrderDoctorClinic('');
      setNewOrderDoctorPhone('');
      setNewOrderPaidAmount(0);
      setNewOrderDeliveryCost(0);
      setNewOrderNotes('');
      onRefreshData();
    } catch (err) {
      console.error('Error creating order:', err);
      alert(lang === 'fr' ? 'Erreur lors de la création de la facture.' : 'حدث خطأ أثناء إنشاء الفاتورة.', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleStartEditOrder = (order: Order) => {
    const liveDoc = doctorsByIdMap.get(order.userId);
    setEditingOrder(order);
    setEditingOrderItems(order.items.map((item) => ({ ...item })));
    setEditingPaymentMethod(order.paymentMethod || 'credit');
    setEditingDeliveryCost(order.deliveryCost || 0);
    setEditingOrderPaidAmount(order.paidAmount || 0);
    setEditingOrderDoctorId(order.userId || '');
    setEditingOrderDoctorName(liveDoc?.name || order.doctorName || '');
    setEditingOrderDoctorClinic(liveDoc?.clinicName || order.doctorClinic || '');
    setEditingOrderDoctorPhone(liveDoc?.phone || order.doctorPhone || '');
    setEditingOrderWilayaCode(liveDoc?.wilayaCode || order.doctorWilayaCode || '');
    setEditingOrderWilayaName(liveDoc?.wilayaName || order.doctorWilayaName || '');
    setEditingOrderCommuneName(liveDoc?.communeName || order.doctorCommuneName || '');
    setEditingOrderCommercialName(order.commercialName || liveDoc?.commercialName || '');
    setEditOrderDoctorSearch('');
    setShowEditOrderDoctorDropdown(false);
    setOrderProductSearch('');
    setShowOrderProductDropdown(false);
    setOrderSelectedProduct(null);
  };

  const handleSelectDoctorForEditOrder = (doctor: UserProfile) => {
    setEditingOrderDoctorId(doctor.uid);
    setEditingOrderDoctorName(doctor.name || '');
    setEditingOrderDoctorClinic(doctor.clinicName || '');
    setEditingOrderDoctorPhone(doctor.phone || '');
    setEditingOrderWilayaCode(doctor.wilayaCode || '');
    setEditingOrderWilayaName(doctor.wilayaName || '');
    setEditingOrderCommuneName(doctor.communeName || '');
    setEditingOrderCommercialName(doctor.commercialName || '');
    setEditOrderDoctorSearch('');
    setShowEditOrderDoctorDropdown(false);
  };

  const handleItemPriceChange = (index: number, newPrice: number) => {
    setEditingOrderItems((prev) => {
      const updated = [...prev];
      updated[index] = { ...updated[index], price: Math.max(0, newPrice) };
      return updated;
    });
  };

  const handleItemQuantityChange = (index: number, newQty: number) => {
    setEditingOrderItems((prev) => {
      const updated = [...prev];
      updated[index] = { ...updated[index], quantity: Math.max(1, newQty) };
      return updated;
    });
  };

  const handleRemoveItemFromEdit = (index: number) => {
    setEditingOrderItems((prev) => prev.filter((_, i) => i !== index));
  };

  const calculateEditingTotals = () => {
    const totalBefore = editingOrderItems.reduce(
      (sum, item) => sum + (Number(item.price) || 0) * (Number(item.quantity) || 1),
      0
    );
    const delivery = Number(editingDeliveryCost) || 0;
    const netTotal = totalBefore + delivery;
    const paid = Math.max(0, Number(editingOrderPaidAmount) || 0);
    const remaining = Math.max(0, netTotal - paid);
    return { totalBefore, delivery, netTotal, paid, remaining };
  };

  const handleSaveOrderEdit = async () => {
    if (!editingOrder) return;
    if (editingOrderItems.length === 0) {
      alert(lang === 'fr' ? 'La commande doit contenir au moins un produit.' : 'يجب أن يحتوي الطلب على منتج واحد على الأقل.', 'error');
      return;
    }
    if (!editingOrderDoctorName.trim()) {
      alert(lang === 'fr' ? 'Veuillez choisir ou saisir le nom du médecin.' : 'يرجى اختيار الطبيب أو كتابة الاسم.', 'error');
      return;
    }

    setLoading(true);
    try {
      const { totalBefore, delivery, netTotal, paid, remaining } = calculateEditingTotals();
      const orderRef = doc(db, 'orders', editingOrder.id);

      const newPaymentStatus = netTotal === 0 ? 'paid' : paid >= netTotal ? 'paid' : paid > 0 ? 'partial' : 'unpaid';
      const targetDoctorId = editingOrderDoctorId || editingOrder.userId;
      const doctorAccountChanged = Boolean(targetDoctorId && targetDoctorId !== editingOrder.userId);
      const oldDoctorName = doctorsByIdMap.get(editingOrder.userId)?.name || editingOrder.doctorName;

      const updatePayload: Partial<Order> = cleanFirestoreData({
        userId: targetDoctorId,
        doctorName: editingOrderDoctorName.trim(),
        doctorClinic: editingOrderDoctorClinic.trim() || 'عيادة خاصة',
        doctorPhone: editingOrderDoctorPhone.trim(),
        doctorWilayaCode: editingOrderWilayaCode || undefined,
        doctorWilayaName: editingOrderWilayaName || undefined,
        doctorCommuneName: editingOrderCommuneName || undefined,
        ...(editingOrderCommercialName ? { commercialName: editingOrderCommercialName } : {}),
        items: editingOrderItems,
        paymentMethod: editingPaymentMethod,
        totalBeforeDiscount: totalBefore,
        totalAfterDiscount: netTotal,
        deliveryCost: delivery,
        paidAmount: paid,
        remainingBalance: remaining,
        paymentStatus: newPaymentStatus,
      });

      await updateDoc(orderRef, updatePayload);

      // If the order was reassigned to a different doctor, move any order-linked payments & returns
      // so both doctors' Client Situation balances stay 100% accurate!
      let movedPaymentsCount = 0;
      let movedReturnsCount = 0;
      if (doctorAccountChanged) {
        try {
          const linkedPaymentsSnap = await getDocs(
            query(collection(db, 'payments'), where('orderId', '==', editingOrder.id))
          );
          if (!linkedPaymentsSnap.empty) {
            const batch = writeBatch(db);
            linkedPaymentsSnap.forEach((pDoc) => {
              batch.update(pDoc.ref, { userId: targetDoctorId });
            });
            await batch.commit();
            movedPaymentsCount = linkedPaymentsSnap.size;
          }
        } catch (payErr) {
          console.warn('Could not migrate order-linked payments to new doctor:', payErr);
        }

        try {
          const linkedReturnsSnap = await getDocs(
            query(collection(db, 'returns'), where('orderId', '==', editingOrder.id))
          );
          if (!linkedReturnsSnap.empty) {
            const batch = writeBatch(db);
            linkedReturnsSnap.forEach((rDoc) => {
              batch.update(rDoc.ref, {
                userId: targetDoctorId,
                doctorName: editingOrderDoctorName.trim()
              });
            });
            await batch.commit();
            movedReturnsCount = linkedReturnsSnap.size;
          }
        } catch (retErr) {
          console.warn('Could not migrate order-linked returns to new doctor:', retErr);
        }
      }

      await logActivity(
        currentUser,
        doctorAccountChanged ? 'order_reassign_client' : 'order_edit',
        'order',
        doctorAccountChanged
          ? `Commande #${editingOrder.id.slice(-6).toUpperCase()} transférée du Dr. ${oldDoctorName} vers le Dr. ${editingOrderDoctorName.trim()} (${movedPaymentsCount} paiement(s), ${movedReturnsCount} retour(s) transférés) • total=${netTotal} DA`
          : `Edited order #${editingOrder.id.slice(-6).toUpperCase()}: paymentMethod=${editingPaymentMethod}, total=${netTotal} DA, paid=${paid} DA`,
        editingOrder.id
      );

      alert(
        doctorAccountChanged
          ? (lang === 'fr'
              ? `Commande modifiée et transférée au Dr. ${editingOrderDoctorName.trim()} avec succès !`
              : `تم تعديل الطلب ونقله إلى حساب الطبيب ${editingOrderDoctorName.trim()} بنجاح!`)
          : (lang === 'fr' ? 'Commande modifiée avec succès !' : 'تم تعديل الطلب بنجاح!'),
        'success'
      );

      setEditingOrder(null);
      setSelectedOrderForDetail((prev) => (prev && prev.id === editingOrder.id ? { ...prev, ...updatePayload } : prev));
      onRefreshData();
    } catch (err: any) {
      console.error('Error updating order:', err);
      alert(lang === 'fr' ? 'Erreur lors de la modification du produit.' : 'حدث خطأ أثناء تعديل الطلب.', 'error');
    } finally {
      setLoading(false);
    }
  };

  // Reusable Change-Customer / Doctor Switcher block inside Edit Order modals
  const renderEditOrderDoctorSection = () => {
    if (!editingOrder) return null;
    const originalDocName = doctorsByIdMap.get(editingOrder.userId)?.name || editingOrder.doctorName;
    const isReassigned =
      Boolean(editingOrderDoctorId && editingOrderDoctorId !== editingOrder.userId) ||
      editingOrderDoctorName.trim() !== originalDocName;

    return (
      <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-xs font-black text-slate-800 flex items-center gap-1.5">
            <User size={15} className="text-brand-cyan" />
            <span>
              {lang === 'fr'
                ? 'Client / Médecin de la commande (modifiable)'
                : 'الزبون / الطبيب صاحب الطلبية (يمكنك تغييره)'}
            </span>
          </label>
          <span className="bg-slate-200 text-slate-700 font-mono font-extrabold text-[10px] px-2.5 py-0.5 rounded-lg">
            #{editingOrder.id ? editingOrder.id.slice(-6).toUpperCase() : ''}
          </span>
        </div>

        {/* Transfer Highlight Banner when switched to another doctor */}
        {isReassigned && (
          <div className="bg-amber-50 border border-amber-300 text-amber-900 rounded-xl px-3.5 py-2 text-[11px] font-bold flex items-center justify-between gap-2">
            <span>
              {lang === 'fr'
                ? `🔄 Transfert de la commande : ${originalDocName} → ${editingOrderDoctorName}`
                : `🔄 سيتم نقل الطلبية (ومدفوعاتها ومرتجعاتها المرتبطة) من: ${originalDocName} ⬅️ إلى: ${editingOrderDoctorName}`}
            </span>
            <button
              type="button"
              onClick={() => handleStartEditOrder(editingOrder)}
              className="shrink-0 text-[10px] font-black text-amber-800 underline hover:text-amber-950 cursor-pointer"
            >
              {lang === 'fr' ? 'Annuler transfert' : 'تراجع'}
            </button>
          </div>
        )}

        {/* Searchable Doctor Switcher Dropdown */}
        <div className="relative">
          <div className="relative">
            <Search size={14} className={`absolute top-2.5 text-slate-400 pointer-events-none ${isRtl ? 'right-3' : 'left-3'}`} />
            <input
              type="text"
              value={editOrderDoctorSearch}
              onFocus={() => setShowEditOrderDoctorDropdown(true)}
              onChange={(e) => {
                setEditOrderDoctorSearch(e.target.value);
                setShowEditOrderDoctorDropdown(true);
              }}
              placeholder={
                lang === 'fr'
                  ? '🔍 Changer de médecin : rechercher par nom, cabinet, téléphone ou email...'
                  : '🔍 لتغيير الزبون: ابحث عن الطبيب الآخر بالاسم، العيادة، الهاتف أو البريد...'
              }
              className={`w-full bg-white border border-slate-200 rounded-xl py-2.5 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan ${isRtl ? 'pr-9 pl-8' : 'pl-9 pr-8'}`}
            />
            {showEditOrderDoctorDropdown && (
              <button
                type="button"
                onClick={() => setShowEditOrderDoctorDropdown(false)}
                className={`absolute top-2 text-slate-400 hover:text-slate-600 p-0.5 cursor-pointer ${isRtl ? 'left-2.5' : 'right-2.5'}`}
              >
                <X size={14} />
              </button>
            )}
          </div>

          {showEditOrderDoctorDropdown && (
            <div className="absolute z-30 mt-1.5 w-full bg-white border border-slate-200 rounded-2xl shadow-xl max-h-56 overflow-y-auto divide-y divide-slate-100">
              {matchedEditOrderDoctors.length === 0 ? (
                <div className="p-4 text-center text-xs text-slate-400 font-bold">
                  {lang === 'fr' ? 'Aucun médecin trouvé' : 'لم يتم العثور على أي طبيب مطابق'}
                </div>
              ) : (
                matchedEditOrderDoctors.map((docItem) => {
                  const isCurrent = docItem.uid === editingOrderDoctorId;
                  return (
                    <button
                      key={docItem.uid}
                      type="button"
                      onClick={() => handleSelectDoctorForEditOrder(docItem)}
                      className={`w-full text-left rtl:text-right px-3.5 py-2.5 flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                        isCurrent ? 'bg-sky-50 text-sky-900' : 'hover:bg-slate-50 text-slate-800'
                      }`}
                    >
                      <div className="min-w-0">
                        <p className="font-extrabold text-xs truncate">
                          {docItem.name}
                          {isCurrent && (
                            <span className="mx-1.5 text-[10px] font-black text-sky-700 bg-sky-100 px-1.5 py-0.5 rounded">
                              {lang === 'fr' ? 'Sélectionné' : 'المختار حالياً'}
                            </span>
                          )}
                        </p>
                        <p className="text-[10px] text-slate-500 truncate">
                          🏥 {docItem.clinicName || 'عيادة'} • 📞 {docItem.phone || '-'}
                          {docItem.wilayaName ? ` • 📍 ${docItem.wilayaName}` : ''}
                        </p>
                      </div>
                      <Check size={14} className={isCurrent ? 'text-sky-600 shrink-0' : 'opacity-0 shrink-0'} />
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>

        {/* Selected Doctor Details (Editable) */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <div>
            <label className="block text-[10px] font-bold text-slate-500 mb-0.5">
              {lang === 'fr' ? 'Nom du médecin' : 'اسم الطبيب'}
            </label>
            <input
              type="text"
              value={editingOrderDoctorName}
              onChange={(e) => setEditingOrderDoctorName(e.target.value)}
              className="w-full bg-white border border-slate-200 rounded-xl py-1.5 px-2.5 text-xs font-extrabold text-slate-900 focus:outline-hidden focus:border-brand-cyan"
            />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-500 mb-0.5">
              {lang === 'fr' ? 'Cabinet / Clinique' : 'العيادة'}
            </label>
            <input
              type="text"
              value={editingOrderDoctorClinic}
              onChange={(e) => setEditingOrderDoctorClinic(e.target.value)}
              className="w-full bg-white border border-slate-200 rounded-xl py-1.5 px-2.5 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
            />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-500 mb-0.5">
              {lang === 'fr' ? 'Téléphone' : 'الهاتف'}
            </label>
            <input
              type="text"
              value={editingOrderDoctorPhone}
              onChange={(e) => setEditingOrderDoctorPhone(e.target.value)}
              dir="ltr"
              className="w-full bg-white border border-slate-200 rounded-xl py-1.5 px-2.5 text-xs font-mono font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
            />
          </div>
        </div>
      </div>
    );
  };

  const handleSaveOrderPaymentFromDebts = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrderForEditPayment || editOrderPaidAmount < 0) return;
    setSavingEditOrderPayment(true);
    try {
      const newPaid = editOrderPaidAmount;
      const newRemaining = Math.max(0, selectedOrderForEditPayment.totalAfterDiscount - newPaid);
      const newPaymentStatus = newRemaining <= 0 ? 'paid' : newPaid > 0 ? 'partial' : 'unpaid';

      await updateDoc(doc(db, 'orders', selectedOrderForEditPayment.id), {
        paidAmount: newPaid,
        remainingBalance: newRemaining,
        paymentStatus: newPaymentStatus
      });

      await logActivity(
        currentUser,
        'order_payment_edit',
        'order',
        `Modifié le montant payé pour la commande #${selectedOrderForEditPayment.id.slice(-6).toUpperCase()} : ${selectedOrderForEditPayment.paidAmount} DA -> ${newPaid} DA`,
        selectedOrderForEditPayment.id
      );

      alert(lang === 'fr' ? 'Montant payé mis à jour !' : 'تم تحديث المبلغ المدفوع بنجاح!', 'success');
      setSelectedOrderForEditPayment(null);
      onRefreshData();
    } catch (err) {
      console.error(err);
      alert(lang === 'fr' ? 'Erreur lors de la mise à jour.' : 'حدث خطأ أثناء التحديث.', 'error');
    } finally {
      setSavingEditOrderPayment(false);
    }
  };

  const handleSendToYalidine = async (order: Order) => {
    setYalidineSubmitting(true);
    try {
      const result = await createYalidineParcel(order, yalidineConfig);
      if (result.success && result.trackingNumber) {
        const orderRef = doc(db, 'orders', order.id);
        const updateData = {
          yalidineTrackingNumber: result.trackingNumber,
          yalidineStatus: 'created',
          yalidineLabelUrl: result.labelUrl || '',
          status: 'confirmed' as const
        };
        await updateDoc(orderRef, updateData);

        alert(
          lang === 'fr'
            ? `Colis créé sur Yalidine ! N° de suivi : ${result.trackingNumber}`
            : `تم إنشاء الشحنة بنجاح في يالدين! رقم التتبع: ${result.trackingNumber}`,
          'success'
        );

        await logActivity(
          currentUser,
          'yalidine_parcel_created',
          'order',
          `Created Yalidine parcel for order ${order.id}. Tracking: ${result.trackingNumber}`,
          order.id
        );

        setSelectedOrderForDetail(prev => prev && prev.id === order.id ? {
          ...prev,
          ...updateData
        } : prev);
      } else {
        alert(
          lang === 'fr'
            ? `Erreur Yalidine: ${result.error}`
            : `خطأ في يالدين: ${result.error}`,
          'error'
        );
      }
    } catch (err: any) {
      console.error(err);
      alert('Erreur: ' + (err.message || err), 'error');
    } finally {
      setYalidineSubmitting(false);
    }
  };

  const handleUpdateOrderStatus = async (orderId: string, newStatus: any) => {
    try {
      const orderRef = doc(db, 'orders', orderId);
      await updateDoc(orderRef, { status: newStatus });

      const targetOrder = ordersList.find(o => o.id === orderId);
      if (targetOrder) {
        const statusArMap: Record<OrderStatus, string> = {
          pending: 'قيد الانتظار',
          confirmed: 'تم التأكيد',
          preparing: 'قيد التجهيز',
          shipped: 'تم الشحن',
          delivered: 'تم التسليم',
          cancelled: 'ملغى'
        };
        const statusFrMap: Record<OrderStatus, string> = {
          pending: 'En attente',
          confirmed: 'Confirmée',
          preparing: 'En préparation',
          shipped: 'Expédiée',
          delivered: 'Livrée',
          cancelled: 'Annulée'
        };
        await addDoc(collection(db, 'notifications'), {
          userId: targetOrder.userId,
          titleFr: `Statut de commande mis à jour`,
          titleAr: `تحديث حالة الطلب`,
          messageFr: `Votre commande #${orderId.slice(-6).toUpperCase()} est maintenant: ${statusFrMap[newStatus as OrderStatus] || newStatus}.`,
          messageAr: `حالة طلبك رقم #${orderId.slice(-6).toUpperCase()} أصبحت الآن: ${statusArMap[newStatus as OrderStatus] || newStatus}.`,
          type: 'order_update',
          isRead: false,
          createdAt: new Date().toISOString()
        }).catch(console.warn);
      }

      alert(lang === 'fr' ? 'Statut mis à jour !' : 'تم تحديث حالة الطلب!', 'success');

      setSelectedOrderForDetail(prev => prev && prev.id === orderId ? {
        ...prev,
        status: newStatus
      } : prev);
      onRefreshData();
    } catch (err) {
      console.error(err);
      alert('Erreur lors de la mise à jour.', 'error');
    }
  };

  const [deletingOrderId, setDeletingOrderId] = useState<string | null>(null);
  const [deletingAllCancelled, setDeletingAllCancelled] = useState(false);

  const canDeleteCancelledOrders = currentUser.role === 'admin' || currentUser.role === 'manager';

  const handleDeleteCancelledOrder = async (order: Order) => {
    if (!canDeleteCancelledOrders || order.status !== 'cancelled') return;

    const shortId = order.id ? order.id.slice(-6).toUpperCase() : 'N/A';
    const docName = doctorsByIdMap.get(order.userId)?.name || order.doctorName;
    const confirmed = await confirm(
      lang === 'fr'
        ? `Supprimer définitivement la commande annulée #${shortId} (${docName}) ? Cette action est irréversible.`
        : `هل أنت متأكد من حذف الطلبية الملغاة #${shortId} (${docName}) نهائياً؟ لا يمكن التراجع عن هذا الإجراء.`
    );
    if (!confirmed) return;

    setDeletingOrderId(order.id);
    try {
      await deleteDoc(doc(db, 'orders', order.id));
      await logActivity(
        currentUser,
        'order_delete_cancelled',
        'order',
        `Supprimé la commande annulée #${shortId} du Dr. ${docName} (${order.totalAfterDiscount} DA)`,
        order.id
      ).catch(() => {});

      if (selectedOrderForDetail?.id === order.id) {
        setSelectedOrderForDetail(null);
      }
      alert(
        lang === 'fr'
          ? `Commande annulée #${shortId} supprimée définitivement !`
          : `تم حذف الطلبية الملغاة #${shortId} نهائياً بنجاح!`,
        'success'
      );
      onRefreshData();
    } catch (err) {
      console.error('Error deleting cancelled order:', err);
      alert(
        lang === 'fr'
          ? 'Erreur lors de la suppression de la commande annulée.'
          : 'حدث خطأ أثناء حذف الطلبية الملغاة.',
        'error'
      );
    } finally {
      setDeletingOrderId(null);
    }
  };

  const handleDeleteAllCancelledOrders = async () => {
    if (!canDeleteCancelledOrders) return;
    const cancelledList = ordersList.filter((o) => o.status === 'cancelled');
    if (cancelledList.length === 0) return;

    const confirmed = await confirm(
      lang === 'fr'
        ? `Voulez-vous vraiment supprimer définitivement toutes les commandes annulées (${cancelledList.length}) ? Cette action est irréversible.`
        : `هل أنت متأكد من حذف جميع الطلبيات الملغاة (${cancelledList.length} طلبية) نهائياً؟ لا يمكن التراجع عن هذا الإجراء.`
    );
    if (!confirmed) return;

    setDeletingAllCancelled(true);
    try {
      const CHUNK_SIZE = 450;
      for (let i = 0; i < cancelledList.length; i += CHUNK_SIZE) {
        const chunk = cancelledList.slice(i, i + CHUNK_SIZE);
        const batch = writeBatch(db);
        chunk.forEach((o) => batch.delete(doc(db, 'orders', o.id)));
        await batch.commit();
      }

      await logActivity(
        currentUser,
        'order_delete_all_cancelled',
        'order',
        `Supprimé définitivement ${cancelledList.length} commande(s) annulée(s)`
      ).catch(() => {});

      if (selectedOrderForDetail?.status === 'cancelled') {
        setSelectedOrderForDetail(null);
      }

      alert(
        lang === 'fr'
          ? `${cancelledList.length} commande(s) annulée(s) supprimée(s) avec succès !`
          : `تم حذف جميع الطلبيات الملغاة (${cancelledList.length} طلبية) بنجاح!`,
        'success'
      );
      onRefreshData();
    } catch (err) {
      console.error('Error bulk-deleting cancelled orders:', err);
      alert(
        lang === 'fr'
          ? 'Erreur lors de la suppression des commandes annulées.'
          : 'حدث خطأ أثناء حذف الطلبيات الملغاة.',
        'error'
      );
    } finally {
      setDeletingAllCancelled(false);
    }
  };

  const handleExportCSV = (ordersToExport: Order[]) => {
    // CSV headers
    const headers = [
      'ID de Commande',
      'Date de Creation',
      'Medecin',
      'Clinique',
      'Telephone',
      'Wilaya',
      'Commune',
      'Type Livraison',
      'Frais Livraison (DA)',
      'Total Brut (DA)',
      'Remise (DA)',
      'Total Net (DA)',
      'Montant Paye (DA)',
      'Reste a Regler (DA)',
      'Statut Paiement',
      'Statut Commande',
      'Date Echeance',
      'N° Suivi Yalidine',
      'Resume des Produits'
    ];

    // Map rows
    const rows = ordersToExport.map((order) => {
      const itemsSummary = order.items
        .map((item) => `${item.name} (x${item.quantity})`)
        .join('; ');

      const formatDate = (dateStr: string) => {
        try {
          return new Date(dateStr).toLocaleDateString('fr-FR');
        } catch {
          return dateStr;
        }
      };

      const deliveryTypeLabel =
        order.deliveryType === 'free' ? 'Gratuit (Djelfa)' :
          order.deliveryType === 'to_office' ? 'Bureau de livraison' :
            order.deliveryType === 'to_clinic' ? 'Clinique' : '';

      return [
        order.id ? order.id.slice(-6).toUpperCase() : 'UNKNOWN',
        formatDate(order.createdAt),
        order.doctorName,
        order.doctorClinic,
        order.doctorPhone,
        order.doctorWilayaName || '',
        order.doctorCommuneName || '',
        deliveryTypeLabel,
        order.deliveryCost ?? 0,
        order.totalBeforeDiscount,
        order.discountAmount,
        order.totalAfterDiscount,
        order.paidAmount,
        order.remainingBalance,
        order.paymentStatus,
        order.status,
        formatDate(order.deadlineDate),
        order.yalidineTrackingNumber || '',
        itemsSummary
      ];
    });

    // Construct CSV string with UTF-8 BOM to support accents and special characters
    const csvContent = [
      headers.join(','),
      ...rows.map((row) =>
        row
          .map((val) => {
            const str = val === undefined || val === null ? '' : String(val);
            // Escape double quotes and wrap in double quotes
            const escaped = str.replace(/"/g, '""');
            return `"${escaped}"`;
          })
          .join(',')
      )
    ].join('\n');

    const BOM = '\uFEFF';
    const blob = new Blob([BOM + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `justsmile_export_commandes_${new Date().toISOString().split('T')[0]}.csv`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleRegisterPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrderForPayment) return;
    if (paymentAmount <= 0 || paymentAmount > selectedOrderForPayment.remainingBalance) {
      alert(lang === 'fr' ? 'Montant de paiement invalide.' : 'قيمة الدفعة غير صالحة.', 'error');
      return;
    }

    setLoading(true);
    try {
      const newPaid = selectedOrderForPayment.paidAmount + paymentAmount;
      const newRemaining = selectedOrderForPayment.remainingBalance - paymentAmount;
      const newPaymentStatus = newRemaining <= 0 ? 'paid' : 'partial';

      // 1. Update order document
      await updateDoc(doc(db, 'orders', selectedOrderForPayment.id), {
        paidAmount: newPaid,
        remainingBalance: newRemaining,
        paymentStatus: newPaymentStatus
      });

      // 2. Add history log of payment
      await addDoc(collection(db, 'payments'), {
        orderId: selectedOrderForPayment.id,
        userId: selectedOrderForPayment.userId,
        amount: paymentAmount,
        paymentDate: new Date().toISOString(),
        notes: paymentNotes
      });

      // 3. Send payment received notification to doctor
      await addDoc(collection(db, 'notifications'), {
        userId: selectedOrderForPayment.userId,
        titleFr: 'Paiement enregistré !',
        titleAr: 'تم تسجيل دفعة مالية!',
        messageFr: `Un paiement de ${formatPrice(paymentAmount)} a été validé pour la commande #${selectedOrderForPayment.id ? selectedOrderForPayment.id.slice(-6).toUpperCase() : 'UNKNOWN'}. Solde restant: ${formatPrice(newRemaining)}.`,
        messageAr: `تم تسجيل دفعة بقيمة ${formatPrice(paymentAmount)} للطلب رقم #${selectedOrderForPayment.id ? selectedOrderForPayment.id.slice(-6).toUpperCase() : 'UNKNOWN'}. الرصيد المتبقي: ${formatPrice(newRemaining)}.`,
        type: 'payment_reminder',
        isRead: false,
        createdAt: new Date().toISOString()
      });

      alert(lang === 'fr' ? 'Paiement enregistré avec succès !' : 'تم تسجيل الدفعة بنجاح!', 'success');
      setSelectedOrderForPayment(null);
      setPaymentAmount(0);
      setPaymentNotes('');
      onRefreshData();
    } catch (err) {
      console.error(err);
      alert('Erreur lors de l\'enregistrement du paiement.', 'error');
    } finally {
      setLoading(false);
    }
  };

  // --- Orders SubTab State ---
  const [orderStatusFilter, setOrderStatusFilter] = useState<'all' | OrderStatus>('all');

  // --- 3. Product Inventory State ---
  const [showProductForm, setShowProductForm] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [selectedProducts, setSelectedProducts] = useState<Set<string>>(new Set());
  const [productSearchQuery, setProductSearchQuery] = useState('');

  // Filter products based on search query
  const filteredProducts = productsList.filter((product) => {
    const query = productSearchQuery.trim().toLowerCase();
    if (!query) return true;
    return (
      product.name.toLowerCase().includes(query) ||
      product.category.toLowerCase().includes(query) ||
      (product.barcode && product.barcode.toLowerCase().includes(query)) ||
      (product.description && product.description.toLowerCase().includes(query))
    );
  });

  // Product Form states
  const [pName, setPName] = useState('');
  const [pPrice, setPPrice] = useState(0);
  const [pStock, setPStock] = useState(0);
  const [pDesc, setPDesc] = useState('');
  const [pCategory, setPCategory] = useState<any>('Consommables');
  const [pTechSheet, setPTechSheet] = useState('');
  const [pExpiry, setPExpiry] = useState('');
  const [pLowStock, setPLowStock] = useState(5);
  const [pDiscount, setPDiscount] = useState(0);
  const [pImage, setPImage] = useState('');
  const [pBarcode, setPBarcode] = useState('');
  const [pIsRoutineClinic, setPIsRoutineClinic] = useState(false);
  const [pPurchasePrice, setPPurchasePrice] = useState(0); // سعر الشراء لحساب الفائدة

  // Custom Categories Management
  const [customCategories, setCustomCategories] = useState<string[]>([
    'Équipements', 'Consommables', 'Instruments', 'Orthodontie', 'Hygiène & Stérilisation', 'Prothèse dentaire'
  ]);
  const [newCategoryInput, setNewCategoryInput] = useState('');
  const [savingCategory, setSavingCategory] = useState(false);

  // Load custom categories from Firestore on mount
  useEffect(() => {
    const loadCategories = async () => {
      try {
        const snap = await getDoc(doc(db, 'settings', 'categories'));
        if (snap.exists()) {
          const data = snap.data();
          if (Array.isArray(data.list) && data.list.length > 0) {
            setCustomCategories(data.list);
          }
        }
      } catch (err) {
        console.error('Error loading categories:', err);
      }
    };
    loadCategories();
  }, []);

  const handleAddCategory = async () => {
    const trimmed = newCategoryInput.trim();
    if (!trimmed) return;
    if (customCategories.includes(trimmed)) {
      alert(lang === 'fr' ? 'Cette catégorie existe déjà.' : 'هذه الفئة موجودة مسبقاً.', 'error');
      return;
    }
    setSavingCategory(true);
    try {
      const updated = [...customCategories, trimmed];
      await setDoc(doc(db, 'settings', 'categories'), { list: updated });
      setCustomCategories(updated);
      setNewCategoryInput('');
      alert(lang === 'fr' ? `Catégorie "${trimmed}" ajoutée !` : `تمت إضافة الفئة "${trimmed}" بنجاح!`, 'success');
    } catch (err) {
      console.error(err);
      alert('Erreur.', 'error');
    } finally {
      setSavingCategory(false);
    }
  };

  const handleDeleteCategory = async (cat: string) => {
    const defaultCats = ['Équipements', 'Consommables', 'Instruments', 'Orthodontie', 'Hygiène & Stérilisation', 'Prothèse dentaire'];
    if (defaultCats.includes(cat)) {
      alert(lang === 'fr' ? 'Impossible de supprimer une catégorie par défaut.' : 'لا يمكن حذف الفئات الأساسية.', 'error');
      return;
    }
    const ok = await confirm(
      lang === 'fr' ? `Supprimer la catégorie "${cat}" ?` : `حذف الفئة "${cat}" ؟`,
      lang === 'fr' ? 'Cette action ne supprime pas les produits existants dans cette catégorie.' : 'هذا لن يحذف المنتجات الموجودة في هذه الفئة.'
    );
    if (!ok) return;
    setSavingCategory(true);
    try {
      const updated = customCategories.filter(c => c !== cat);
      await setDoc(doc(db, 'settings', 'categories'), { list: updated });
      setCustomCategories(updated);
    } catch (err) {
      console.error(err);
    } finally {
      setSavingCategory(false);
    }
  };

  // Variable Product States inside Product Form
  const [pIsVariable, setPIsVariable] = useState(false);
  const [pAttributes, setPAttributes] = useState<ProductAttribute[]>([]);
  const [pVariants, setPVariants] = useState<ProductVariant[]>([]);
  const [newAttrName, setNewAttrName] = useState('');
  const [newAttrOptions, setNewAttrOptions] = useState('');

  const handleAddAttribute = () => {
    if (!newAttrName.trim() || !newAttrOptions.trim()) return;
    const options = newAttrOptions.split(',').map(s => s.trim()).filter(Boolean);
    if (options.length === 0) return;
    setPAttributes(prev => [...prev, { name: newAttrName.trim(), options }]);
    setNewAttrName('');
    setNewAttrOptions('');
  };

  const handleRemoveAttribute = (index: number) => {
    setPAttributes(prev => prev.filter((_, i) => i !== index));
  };

  const handleGenerateVariants = () => {
    if (pAttributes.length === 0) {
      alert(lang === 'fr' ? 'Veuillez ajouter au moins un attribut.' : 'يرجى إضافة خاصية واحدة على الأقل.', 'error');
      return;
    }

    const cartesian = (args: ProductAttribute[]): Record<string, string>[] => {
      let r: Record<string, string>[] = [{}];
      for (const attr of args) {
        const next: Record<string, string>[] = [];
        for (const prevObj of r) {
          for (const opt of attr.options) {
            next.push({ ...prevObj, [attr.name]: opt });
          }
        }
        r = next;
      }
      return r;
    };

    const combinations = cartesian(pAttributes);
    const generated: ProductVariant[] = combinations.map((combo, idx) => {
      const variantName = Object.values(combo).join(' - ');
      return {
        id: `var_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`,
        name: variantName,
        attributes: combo,
        price: pPrice > 0 ? pPrice : 0,
        purchasePrice: pPurchasePrice > 0 ? pPurchasePrice : 0,
        stock: pStock > 0 ? pStock : 10,
        barcode: '',
        image: pImage || ''
      };
    });

    setPVariants(generated);
    alert(lang === 'fr' ? `${generated.length} variants générés !` : `تم توليد ${generated.length} خيار بنجاح!`, 'success');
  };

  const handleUpdateVariant = (variantId: string, field: keyof ProductVariant, value: any) => {
    setPVariants(prev => prev.map(v => v.id === variantId ? { ...v, [field]: value } : v));
  };

  const handleVariantNumericBlur = (variantId: string, field: 'stock' | 'price', raw: string) => {
    const parsed = parseFloat(raw);
    const safeValue = isNaN(parsed) || parsed < 0 ? 0 : parsed;
    handleUpdateVariant(variantId, field, safeValue);
  };

  const handleRemoveVariant = (variantId: string) => {
    setPVariants(prev => prev.filter(v => v.id !== variantId));
  };

  const [showProductFormCameraScanner, setShowProductFormCameraScanner] = useState(false);

  // Automatic USB Laser Scanner Listener inside "Add / Edit Product" modal
  // Allows scanning an existing factory barcode directly onto the product without generating a new one
  useEffect(() => {
    if (!showProductForm || showProductFormCameraScanner) return;

    let buffer = '';
    let lastKeyTime = 0;

    const handleProductFormUsbScan = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }

      const now = Date.now();
      if (now - lastKeyTime > 85) {
        buffer = '';
      }
      lastKeyTime = now;

      if (e.key === 'Enter') {
        if (buffer.trim().length >= 3) {
          e.preventDefault();
          const scannedFactoryCode = buffer.trim();
          buffer = '';
          playScanBeep('success');
          setPBarcode(scannedFactoryCode);
        }
      } else if (e.key.length === 1) {
        buffer += e.key;
      }
    };

    window.addEventListener('keydown', handleProductFormUsbScan);
    return () => window.removeEventListener('keydown', handleProductFormUsbScan);
  }, [showProductForm, showProductFormCameraScanner]);

  // Generate a random EAN-13 style barcode
  const generateBarcode = () => {
    const base = '613' + String(Date.now()).slice(-9);
    const digits = base.split('').map(Number);
    let sum = 0;
    for (let i = 0; i < 12; i++) {
      sum += digits[i] * (i % 2 === 0 ? 1 : 3);
    }
    const checkDigit = (10 - (sum % 10)) % 10;
    setPBarcode(base + checkDigit);
    playScanBeep('success');
  };

  const handleQuickStockUpdate = async (product: Product, delta: number) => {
    const currentStock = typeof product.stock === 'number' && !isNaN(product.stock) ? product.stock : 0;
    const newStock = Math.max(0, currentStock + delta);
    try {
      if (product.isVariable && product.variants && product.variants.length > 0) {
        const updatedVariants = product.variants.map((v, i) => {
          const vStock = typeof v.stock === 'number' && !isNaN(v.stock) ? v.stock : 0;
          return i === 0 ? { ...v, stock: Math.max(0, vStock + delta) } : v;
        });
        const computedStock = updatedVariants.reduce((sum, v) => sum + (v.stock || 0), 0);
        await updateDoc(doc(db, 'products', product.id), cleanFirestoreData({
          stock: computedStock,
          variants: updatedVariants
        }));
      } else {
        await updateDoc(doc(db, 'products', product.id), cleanFirestoreData({ stock: newStock }));
      }
      alert(
        lang === 'fr'
          ? `Stock mis à jour pour "${product.name}": ${newStock}`
          : `تم تحديث مخزون "${product.name}" إلى: ${newStock}`,
        'success'
      );
      onRefreshData();
    } catch (err: any) {
      console.error(err);
      alert('Erreur lors de la mise à jour du stock.', 'error');
    }
  };

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIsUploadingImage(true);
    try {
      const cloudUrl = await uploadImageToCloud(file, 'products');
      setPImage(cloudUrl);
    } catch {
      const compressed = await compressImage(file, 600, 600, 0.72);
      setPImage(compressed);
    } finally {
      setIsUploadingImage(false);
    }
  };

  const handleOpenProductForm = (prod?: Product) => {
    if (prod) {
      setEditingProduct(prod);
      setPName(prod.name);
      setPPrice(prod.price);
      setPStock(prod.stock);
      setPDesc(prod.description);
      setPCategory(prod.category);
      setPTechSheet(prod.technicalSheet || '');
      setPExpiry(prod.expiryDate || '');
      setPLowStock(prod.lowStockAlert || 5);
      setPDiscount(prod.discountPercent || 0);
      setPImage(prod.image || '');
      setPBarcode(prod.barcode || '');
      setPIsRoutineClinic(prod.isRoutineClinic ?? false);
      setPIsVariable(prod.isVariable ?? false);
      setPAttributes(prod.attributes || []);
      setPVariants(prod.variants || []);
      setPPurchasePrice((prod as any).purchasePrice || 0);
    } else {
      setEditingProduct(null);
      setPName('');
      setPPrice(0);
      setPStock(0);
      setPDesc('');
      setPCategory('Consommables');
      setPTechSheet('');
      setPExpiry('');
      setPLowStock(5);
      setPDiscount(0);
      setPImage('');
      setPIsRoutineClinic(false);
      setPIsVariable(false);
      setPAttributes([]);
      setPVariants([]);
      setPPurchasePrice(0);
      const scannedBarcode = localStorage.getItem('justsmile_new_product_barcode');
      setPBarcode(scannedBarcode || '');
      if (scannedBarcode) {
        localStorage.removeItem('justsmile_new_product_barcode');
      }
    }
    setShowProductForm(true);
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pName || (!pIsVariable && pPrice <= 0) || (!pIsVariable && pStock < 0)) {
      alert(lang === 'fr' ? 'Champs invalides.' : 'معلومات غير صالحة.', 'error');
      return;
    }

    setLoading(true);
    try {
      // Prepare clean variants and calculate total stock
      let finalVariants = pVariants.map(v => ({
        ...v,
        price: Number(v.price) || 0,
        purchasePrice: v.purchasePrice !== undefined && Number(v.purchasePrice) > 0 ? Number(v.purchasePrice) : undefined,
        stock: Number(v.stock) || 0,
      }));
      const initialVariantSum = finalVariants.reduce((sum, v) => sum + (Number(v.stock) || 0), 0);

      // If user entered a main stock > 0 but variants sum is 0, assign stock to variants
      if (pIsVariable && finalVariants.length > 0 && initialVariantSum === 0 && Number(pStock) > 0) {
        const stockPerVar = Math.max(1, Math.floor(Number(pStock) / finalVariants.length));
        finalVariants = finalVariants.map((v) => ({ ...v, stock: stockPerVar }));
      }

      const finalVariantSum = finalVariants.reduce((sum, v) => sum + (Number(v.stock) || 0), 0);

      const computedStock = pIsVariable
        ? (finalVariants.length > 0
            ? (finalVariantSum > 0 ? finalVariantSum : Number(pStock))
            : Number(pStock))
        : Number(pStock);

      const computedMinPrice = pIsVariable && finalVariants.length > 0
        ? Math.min(...finalVariants.map(v => Number(v.price) || 0))
        : Number(pPrice);

      const payload = cleanFirestoreData({
        name: pName.trim(),
        price: computedMinPrice > 0 ? computedMinPrice : Number(pPrice),
        purchasePrice: Number(pPurchasePrice) > 0 ? Number(pPurchasePrice) : undefined,
        stock: computedStock,
        description: pDesc.trim(),
        category: pCategory,
        technicalSheet: pTechSheet.trim() || undefined,
        expiryDate: pExpiry || undefined,
        lowStockAlert: Number(pLowStock),
        discountPercent: Number(pDiscount),
        image: pImage || editingProduct?.image || `https://images.unsplash.com/photo-1588776814546-1ffcf47267a5?auto=format&fit=crop&q=80&w=300`,
        barcode: pBarcode.trim() || undefined,
        isRoutineClinic: pIsRoutineClinic,
        isVariable: pIsVariable,
        attributes: pIsVariable ? pAttributes : undefined,
        variants: pIsVariable ? finalVariants : undefined,
        ...(!editingProduct && { createdAt: new Date().toISOString() })
      });

      if (editingProduct) {
        await updateDoc(doc(db, 'products', editingProduct.id), payload);
        await logActivity(currentUser, 'update_product', 'product', pName, editingProduct.id);
        alert(lang === 'fr' ? 'Produit mis à jour !' : 'تم تحديث المنتج!', 'success');

        // Check if stock fell below threshold
        const threshold = payload.lowStockAlert;
        const oldThreshold = editingProduct.lowStockAlert ?? 5;
        const wasLow = editingProduct.stock <= oldThreshold;
        const isLow = payload.stock <= threshold;
        if (isLow && !wasLow) {
          await addDoc(collection(db, 'notifications'), {
            userId: 'admin',
            titleFr: 'Alerte Stock Bas !',
            titleAr: 'تنبيـه انخفاض المخزون!',
            messageFr: `Le produit "${payload.name}" est sous son seuil d'alerte. Stock actuel : ${payload.stock} (Seuil : ${threshold}).`,
            messageAr: `المنتج "${payload.name}" تحت حد التنبيه. المخزون الحالي: ${payload.stock} (الحد: ${threshold}).`,
            type: 'system',
            isRead: false,
            createdAt: new Date().toISOString()
          });
        }
      } else {
        const newRef = doc(collection(db, 'products'));
        await setDoc(newRef, cleanFirestoreData({
          ...payload,
          id: newRef.id
        }));

        const createdSnap = await getDoc(newRef);
        if (!createdSnap.exists()) {
          throw new Error('Product was not persisted to Firestore');
        }
        await logActivity(currentUser, 'create_product', 'product', pName, newRef.id);

        alert(lang === 'fr' ? 'Produit ajouté à la base de données !' : 'تم إضافة المنتج إلى قاعدة البيانات!', 'success');

        // Check if created with low stock
        const threshold = payload.lowStockAlert;
        if (payload.stock <= threshold) {
          await addDoc(collection(db, 'notifications'), {
            userId: 'admin',
            titleFr: 'Alerte Stock Bas !',
            titleAr: 'تنبيـه انخفاض المخزون!',
            messageFr: `Le produit "${payload.name}" a été créé sous son seuil d'alerte. Stock actuel : ${payload.stock} (Seuil : ${threshold}).`,
            messageAr: `تم إنشاء المنتج "${payload.name}" تحت حد التنبيه. المخزون الحالي: ${payload.stock} (الحد: ${threshold}).`,
            type: 'system',
            isRead: false,
            createdAt: new Date().toISOString()
          });
        }
      }

      setShowProductForm(false);
      onRefreshData();
    } catch (err) {
      console.error(err);
      alert('Erreur lors de l\'enregistrement.', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteProduct = async (product: Product) => {
    if (!(await confirm(
      lang === 'fr'
        ? `Supprimer "${product.name}" ? Cette action est irréversible.`
        : `حذف "${product.name}"؟ لا يمكن التراجع عن هذا الإجراء.`
    ))) return;

    setLoading(true);
    try {
      const deletedCount = await deleteProductFully(product);
      if (deletedCount === 0) {
        alert(lang === 'fr' ? 'Produit introuvable dans la base de données.' : 'المنتج غير موجود في قاعدة البيانات.', 'error');
        return;
      }
      await logActivity(currentUser, 'delete_product', 'product', `${product.name} (${deletedCount} doc(s))`, product.id);
      alert(
        lang === 'fr'
          ? `Produit supprimé de la base de données (${deletedCount} entrée(s)).`
          : `تم حذف المنتج من قاعدة البيانات (${deletedCount} سجل).`,
        'success'
      );
      onRefreshData();
    } catch (err) {
      console.error(err);
      alert(lang === 'fr' ? 'Erreur lors de la suppression.' : 'حدث خطأ أثناء الحذف.', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteMultipleProducts = async () => {
    if (selectedProducts.size === 0) return;

    if (!(await confirm(
      lang === 'fr'
        ? `Supprimer ${selectedProducts.size} produit(s) ? Cette action est irréversible.`
        : `حذف ${selectedProducts.size} منتج(ات)؟ لا يمكن التراجع عن هذا الإجراء.`
    ))) return;

    setLoading(true);
    try {
      let deletedCount = 0;
      for (const productId of selectedProducts) {
        const product = productsList.find(p => p.id === productId);
        if (product) {
          const count = await deleteProductFully(product);
          deletedCount += count;
        }
      }
      await logActivity(currentUser, 'delete_products', 'product', `${selectedProducts.size} produits (${deletedCount} docs)`, Array.from(selectedProducts).join(','));
      alert(
        lang === 'fr'
          ? `${selectedProducts.size} produit(s) supprimé(s) de la base de données.`
          : `تم حذف ${selectedProducts.size} منتج(ات) من قاعدة البيانات.`,
        'success'
      );
      setSelectedProducts(new Set());
      onRefreshData();
    } catch (err) {
      console.error(err);
      alert(lang === 'fr' ? 'Erreur lors de la suppression.' : 'حدث خطأ أثناء الحذف.', 'error');
    } finally {
      setLoading(false);
    }
  };

  const toggleProductSelection = (productId: string) => {
    const newSelected = new Set(selectedProducts);
    if (newSelected.has(productId)) {
      newSelected.delete(productId);
    } else {
      newSelected.add(productId);
    }
    setSelectedProducts(newSelected);
  };

  const toggleAllProducts = () => {
    if (selectedProducts.size === filteredProducts.length) {
      setSelectedProducts(new Set());
    } else {
      setSelectedProducts(new Set(filteredProducts.map(p => p.id)));
    }
  };

  // --- 4. Special Custom Doctor Discounts ---
  const [selectedDoctorForDiscount, setSelectedDoctorForDiscount] = useState<UserProfile | null>(null);
  const [doctorDiscountPercent, setDoctorDiscountPercent] = useState<number>(0);
  const [doctorCommercial, setDoctorCommercial] = useState('');
  const [doctorAllowCredit, setDoctorAllowCredit] = useState<boolean>(true);

  const handleUpdateDoctorDiscount = async () => {
    if (!selectedDoctorForDiscount) return;
    setLoading(true);
    try {
      await updateDoc(doc(db, 'users', selectedDoctorForDiscount.uid), {
        discountPercent: doctorDiscountPercent,
        commercialName: doctorCommercial.trim() || undefined,
        allowCreditPayment: doctorAllowCredit
      });
      alert(lang === 'fr' ? 'Remise, commercial et mode de paiement mis à jour !' : 'تم تطبيق التخفيض والمندوب وطريقة الدفع!', 'success');
      setSelectedDoctorForDiscount(null);
      setDoctorDiscountPercent(0);
      setDoctorCommercial('');
      setDoctorAllowCredit(true);
      onRefreshData();
    } catch (err) {
      console.error(err);
      alert('Erreur.', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleToggleDoctorCredit = async (doctor: UserProfile) => {
    setLoading(true);
    try {
      await updateDoc(doc(db, 'users', doctor.uid), {
        allowCreditPayment: !doctor.allowCreditPayment
      });
      alert(
        lang === 'fr'
          ? `Mode de paiement mis à jour pour ${doctor.name}.`
          : `تم تحديث طريقة الدفع لـ ${doctor.name}.`,
        'success'
      );
      onRefreshData();
    } catch (err) {
      console.error(err);
      alert('Erreur.', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleSaveDoctorGraceDays = async () => {
    if (!selectedDoctorForGrace) return;
    setLoading(true);
    try {
      const addedDays = Math.max(0, Number(graceDaysInput) || 0);
      await updateDoc(doc(db, 'users', selectedDoctorForGrace.uid), {
        extraGraceDays: addedDays
      });

      if (extendUnpaidOrders && addedDays > 0) {
        const doctorUnpaidOrders = ordersList.filter(
          o => o.userId === selectedDoctorForGrace.uid && o.remainingBalance > 0 && o.paymentMethod !== 'cash'
        );
        for (const order of doctorUnpaidOrders) {
          const currentDeadline = new Date(order.deadlineDate || order.createdAt);
          currentDeadline.setDate(currentDeadline.getDate() + addedDays);
          await updateDoc(doc(db, 'orders', order.id), {
            deadlineDate: currentDeadline.toISOString()
          });
        }
      }

      await logActivity(
        currentUser,
        'doctor_grace_extended',
        'user',
        `Extended debt grace period for doctor ${selectedDoctorForGrace.name} (+${addedDays} days)`,
        selectedDoctorForGrace.uid
      );

      alert(
        lang === 'fr'
          ? `Délai de grâce de +${addedDays} jours appliqué à ${selectedDoctorForGrace.name} !`
          : `تم تمديد مهلة الدين لـ ${selectedDoctorForGrace.name} بـ +${addedDays} أيام بنجاح!`,
        'success'
      );

      setSelectedDoctorForGrace(null);
      onRefreshData();
    } catch (err: any) {
      console.error(err);
      alert('Erreur: ' + (err.message || err), 'error');
    } finally {
      setLoading(false);
    }
  };

  // Low Stock Warnings list
  const lowStockProducts = productsList.filter((p) => p.stock <= (p.lowStockAlert || 5));

  // Expiring soon Products list (within 90 days)
  const expiringProducts = productsList.filter((p) => {
    if (!p.expiryDate) return false;
    const expiry = new Date(p.expiryDate);
    const today = new Date();
    const diffTime = expiry.getTime() - today.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    return diffDays > 0 && diffDays <= 90;
  });

  // --- 5. Shop Settings State ---
  const [shopForm, setShopForm] = useState<ShopInfo>(shopInfo);
  const [shopSaving, setShopSaving] = useState(false);
  const [yalidineConfig, setYalidineConfig] = useState<any>({
    enabled: false,
    apiKey: '',
    apiToken: '',
    senderName: 'JUST SMILE',
    senderPhone: '0770821021',
    senderAddress: 'Djelfa, Algérie',
    isSandbox: true,
  });

  useEffect(() => { setShopForm(shopInfo); }, [shopInfo]);

  useEffect(() => {
    async function loadYalidine() {
      const cfg = await getYalidineConfig();
      setYalidineConfig(cfg);
    }
    loadYalidine();
  }, []);

  useEffect(() => {
    if (!seedBarcode) return;
    setActiveSubTab('inventory');
    setEditingProduct(null);
    setPName('');
    setPPrice(0);
    setPStock(0);
    setPDesc('');
    setPCategory('Consommables');
    setPTechSheet('');
    setPExpiry('');
    setPLowStock(5);
    setPDiscount(0);
    setPImage('');
    setPBarcode(seedBarcode);
    setShowProductForm(true);
    onSeedBarcodeConsumed?.();
  }, [seedBarcode, onSeedBarcodeConsumed]);

  const handleSaveShopInfo = async () => {
    setShopSaving(true);
    try {
      await setDoc(doc(db, 'settings', 'shop_info'), shopForm);
      onShopInfoChange(shopForm);
      await saveYalidineConfig(yalidineConfig);
      alert(lang === 'fr' ? 'Paramètres sauvegardés !' : 'تم حفظ الإعدادات!', 'success');
    } catch (err) {
      console.error(err);
      alert('Erreur lors de la sauvegarde.', 'error');
    } finally {
      setShopSaving(false);
    }
  };

  const suppliersWithDebtCount = useMemo(() => {
    return suppliersList.filter((s) => {
      const initial = Number(s.initialDebt || 0);
      const sInvoices = purchasesList.filter((p) => p.supplierId === s.id);
      const sPayments = supplierPaymentsList.filter((p) => p.supplierId === s.id);
      const totalPurchases = initial + sInvoices.reduce((sum, inv) => sum + (Number(inv.totalAmount) || 0), 0);
      const totalPayments = sPayments.reduce((sum, pay) => sum + (Number(pay.amount) || 0), 0);
      return (totalPurchases - totalPayments) > 0;
    }).length;
  }, [suppliersList, purchasesList, supplierPaymentsList]);

  return (
    <div className="space-y-8" dir={isRtl ? 'rtl' : 'ltr'}>

      {/* Sub Tabs Selection Navigation Bar */}
      <div className="flex w-full max-w-full min-w-0 border-b border-slate-100 bg-white p-2 rounded-2xl shadow-xs gap-1.5 overflow-x-auto scrollbar-hide">
        <button
          onClick={() => setActiveSubTab('orders')}
          className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'orders'
              ? 'bg-brand-cyan text-white shadow-xs'
              : 'text-slate-500 hover:bg-slate-50'
            }`}
        >
          <ShoppingCart size={16} />
          {lang === 'fr' ? 'Commandes' : 'إدارة الطلبات'}
          {ordersList.filter(o => o.status === 'pending').length > 0 && (
            <span className="bg-amber-500 text-white text-[10px] font-bold px-2 py-0.5 rounded-full animate-pulse">
              {ordersList.filter(o => o.status === 'pending').length}
            </span>
          )}
        </button>

        {hasPermission(currentUser, 'view_analytics') && (
          <button onClick={() => setActiveSubTab('analytics')} className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'analytics' ? 'bg-brand-cyan text-white shadow-xs' : 'text-slate-500 hover:bg-slate-50'}`}>
            <BarChart3 size={16} />{lang === 'fr' ? 'Analytics' : 'التحليلات'}
          </button>
        )}
        {(hasPermission(currentUser, 'view_analytics') || hasPermission(currentUser, 'view_doctors')) && (
          <button
            onClick={() => setActiveSubTab('visitors')}
            className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap cursor-pointer ${
              activeSubTab === 'visitors'
                ? 'bg-brand-cyan text-white shadow-xs'
                : 'text-slate-500 hover:bg-slate-50'
            }`}
          >
            <Eye size={16} />
            {lang === 'fr' ? 'Visiteurs & Radar' : 'الزوار والرادار'}
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
          </button>
        )}
        {hasPermission(currentUser, 'view_doctors') && (
          <button
            onClick={() => setActiveSubTab('doctors')}
            className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap cursor-pointer ${activeSubTab === 'doctors'
                ? 'bg-brand-cyan text-white shadow-xs'
                : 'text-slate-500 hover:bg-slate-50'
              }`}
          >
            <Stethoscope size={16} />
            {getTranslation(lang, 'registeredDoctors')} ({allDoctors.length})
            {pendingProfileRequestsCount > 0 && (
              <span className="bg-amber-500 text-white text-[10px] font-bold px-2 py-0.5 rounded-full animate-pulse">
                {pendingProfileRequestsCount} {lang === 'fr' ? 'demandes' : 'طلبات'}
              </span>
            )}
          </button>
        )}

        {hasPermission(currentUser, 'view_client_situation') && (
          <button
            onClick={() => setActiveSubTab('clientSituation')}
            className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'clientSituation'
                ? 'bg-brand-cyan text-white shadow-xs'
                : 'text-slate-500 hover:bg-slate-50'
              }`}
          >
            <ClipboardList size={16} />
            {getTranslation(lang, 'clientSituation')}
          </button>
        )}

        {hasPermission(currentUser, 'manage_payments') && (
          <button
            onClick={() => setActiveSubTab('debts')}
            className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'debts'
                ? 'bg-brand-cyan text-white shadow-xs'
                : 'text-slate-500 hover:bg-slate-50'
              }`}
          >
            <DollarSign size={16} />
            {lang === 'fr' ? 'Suivi des Dettes' : 'متابعة الديون والمدفوعات'}
          </button>
        )}

        {hasPermission(currentUser, 'manage_inventory') && (
          <button
            onClick={() => setActiveSubTab('inventory')}
            className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap cursor-pointer ${activeSubTab === 'inventory'
                ? 'bg-brand-cyan text-white shadow-xs'
                : 'text-slate-500 hover:bg-slate-50'
              }`}
          >
            <Package size={16} />
            {getTranslation(lang, 'inventory')}
          </button>
        )}

        {hasPermission(currentUser, 'view_suppliers') && (
          <button
            onClick={() => setActiveSubTab('suppliers')}
            className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap cursor-pointer ${activeSubTab === 'suppliers'
                ? 'bg-brand-cyan text-white shadow-xs'
                : 'text-slate-500 hover:bg-slate-50'
              }`}
          >
            <Truck size={16} />
            {getTranslation(lang, 'suppliers')}
            {suppliersWithDebtCount > 0 && (
              <span className="bg-rose-500 text-white text-[10px] font-bold px-2 py-0.5 rounded-full animate-pulse">
                {suppliersWithDebtCount}
              </span>
            )}
          </button>
        )}

        {hasPermission(currentUser, 'manage_promotions') && (
          <button onClick={() => setActiveSubTab('promotions')} className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'promotions' ? 'bg-brand-cyan text-white shadow-xs' : 'text-slate-500 hover:bg-slate-50'}`}>
            <Tag size={16} />{lang === 'fr' ? 'Promotions' : 'العروض'}
          </button>
        )}
        {(hasPermission(currentUser, 'view_catalog') || hasPermission(currentUser, 'view_analytics')) && (
          <button onClick={() => setActiveSubTab('catalog')} className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'catalog' ? 'bg-brand-cyan text-white shadow-xs' : 'text-slate-500 hover:bg-slate-50'}`}>
            <FileText size={16} />{lang === 'fr' ? 'Catalogue' : 'كتالوج'}
          </button>
        )}
        {(hasPermission(currentUser, 'view_doctors_map') || hasPermission(currentUser, 'view_analytics')) && (
          <button onClick={() => setActiveSubTab('doctorsMap')} className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'doctorsMap' ? 'bg-brand-cyan text-white shadow-xs' : 'text-slate-500 hover:bg-slate-50'}`}>
            <MapPin size={16} />{lang === 'fr' ? 'Carte Médecins' : 'خريطة الأطباء'}
          </button>
        )}
        {hasPermission(currentUser, 'view_expenses') && (
          <button onClick={() => setActiveSubTab('expenses')} className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'expenses' ? 'bg-brand-cyan text-white shadow-xs' : 'text-slate-500 hover:bg-slate-50'}`}>
            <Wallet size={16} />{lang === 'fr' ? 'Dépenses' : 'المصروفات'}
          </button>
        )}
        {(currentUser.role === 'admin' || currentUser.role === 'manager') && (
          <button
            onClick={() => setActiveSubTab('discounts')}
            className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'discounts'
                ? 'bg-brand-cyan text-white shadow-xs'
                : 'text-slate-500 hover:bg-slate-50'
              }`}
          >
            <Percent size={16} />
            {getTranslation(lang, 'doctorDiscounts')}
          </button>
        )}

        {hasPermission(currentUser, 'manage_staff') && (
          <button onClick={() => setActiveSubTab('staff')} className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'staff' ? 'bg-brand-cyan text-white shadow-xs' : 'text-slate-500 hover:bg-slate-50'}`}>
            <Shield size={16} />{lang === 'fr' ? 'Rôles' : 'الصلاحيات'}
          </button>
        )}
        {hasPermission(currentUser, 'view_activity_logs') && (
          <button onClick={() => setActiveSubTab('activityLogs')} className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'activityLogs' ? 'bg-brand-cyan text-white shadow-xs' : 'text-slate-500 hover:bg-slate-50'}`}>
            <History size={16} />{lang === 'fr' ? 'Journal' : 'السجل'}
          </button>
        )}
        {hasPermission(currentUser, 'manage_backup') && (
          <button onClick={() => setActiveSubTab('backup')} className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'backup' ? 'bg-brand-cyan text-white shadow-xs' : 'text-slate-500 hover:bg-slate-50'}`}>
            <Cloud size={16} />{lang === 'fr' ? 'Backup' : 'نسخ احتياطي'}
          </button>
        )}
        {hasPermission(currentUser, 'manage_settings') && (
          <button
            onClick={() => setActiveSubTab('settings')}
            className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'settings'
                ? 'bg-brand-cyan text-white shadow-xs'
                : 'text-slate-500 hover:bg-slate-50'
              }`}
          >
            <Settings size={16} />
            {lang === 'fr' ? 'Paramètres' : 'إعدادات المتجر'}
          </button>
        )}

        {currentUser.role === 'admin' && (
          <button
            onClick={() => setActiveSubTab('messages')}
            className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'messages'
                ? 'bg-brand-cyan text-white shadow-xs'
                : 'text-slate-500 hover:bg-slate-50'
              }`}
          >
            <MessageSquare size={16} />
            {lang === 'fr' ? 'Messages' : 'الرسائل'}
            {adminMessagesList.filter(m => !m.isRead).length > 0 && (
              <span className="bg-rose-500 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-full">
                {adminMessagesList.filter(m => !m.isRead).length}
              </span>
            )}
          </button>
        )}

        {(currentUser.role === 'admin' || currentUser.role === 'manager' || currentUser.role === 'cashier') && (
          <button
            onClick={() => setActiveSubTab('announcements')}
            className={`shrink-0 flex items-center gap-2 px-4 py-2.5 text-sm font-extrabold rounded-xl transition-all whitespace-nowrap ${activeSubTab === 'announcements'
                ? 'bg-brand-cyan text-white shadow-xs'
                : 'text-slate-500 hover:bg-slate-50'
              }`}
          >
            <Megaphone size={16} />
            {lang === 'fr' ? 'Publicités / Annonces' : 'إعلانات الواجهة'}
          </button>
        )}
      </div>

      {/* --- CONTENT RENDER PANELS --- */}

      {activeSubTab === 'orders' && (
        <div className="space-y-6">
          {/* Header & Metric Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white p-5 rounded-2xl border border-slate-100 shadow-xs flex items-center justify-between">
              <div>
                <p className="text-xs text-slate-400 font-bold uppercase">{lang === 'fr' ? 'Total Commandes' : 'إجمالي الطلبات'}</p>
                <h3 className="text-2xl font-black text-slate-900 mt-1">{ordersList.length}</h3>
              </div>
              <div className="p-3 bg-cyan-50 text-brand-cyan rounded-xl">
                <ShoppingCart size={24} />
              </div>
            </div>

            <div className="bg-white p-5 rounded-2xl border border-amber-100 shadow-xs flex items-center justify-between">
              <div>
                <p className="text-xs text-amber-600 font-bold uppercase">{lang === 'fr' ? 'En attente' : 'طلبات قيد الانتظار'}</p>
                <h3 className="text-2xl font-black text-amber-600 mt-1">
                  {ordersList.filter(o => o.status === 'pending').length}
                </h3>
              </div>
              <div className="p-3 bg-amber-50 text-amber-600 rounded-xl">
                <AlertTriangle size={24} />
              </div>
            </div>

            <div className="bg-white p-5 rounded-2xl border border-emerald-100 shadow-xs flex items-center justify-between">
              <div>
                <p className="text-xs text-emerald-600 font-bold uppercase">{lang === 'fr' ? 'Confirmées / Livrées' : 'طلبات مؤكدة / مسلّمة'}</p>
                <h3 className="text-2xl font-black text-emerald-600 mt-1">
                  {ordersList.filter(o => o.status === 'confirmed' || o.status === 'delivered').length}
                </h3>
              </div>
              <div className="p-3 bg-emerald-50 text-emerald-600 rounded-xl">
                <Check size={24} />
              </div>
            </div>

            <div className="bg-white p-5 rounded-2xl border border-slate-100 shadow-xs flex items-center justify-between">
              <div>
                <p className="text-xs text-slate-400 font-bold uppercase">{lang === 'fr' ? 'Chiffre d\'affaires' : 'إجمالي المبيعات'}</p>
                <h3 className="text-xl font-black text-brand-dark mt-1">
                  {formatPrice(ordersList.filter(o => o.status !== 'cancelled').reduce((sum, o) => sum + Math.max(0, o.totalAfterDiscount - (Number(o.deliveryCost) || 0)), 0))}
                </h3>
              </div>
              <div className="p-3 bg-purple-50 text-purple-600 rounded-xl">
                <DollarSign size={24} />
              </div>
            </div>
          </div>

          {/* Filter Bar */}
          <div className="bg-white p-4 md:p-6 rounded-3xl border border-slate-100 shadow-xs space-y-4">
            <div className="flex flex-col md:flex-row gap-4 items-center justify-between">
              {/* Search input */}
              <div className="relative flex-1 w-full">
                <Search size={18} className="absolute top-3.5 right-3.5 text-slate-400" />
                <input
                  type="text"
                  value={orderSearchQuery}
                  onChange={(e) => setOrderSearchQuery(e.target.value)}
                  placeholder={lang === 'fr' ? 'Rechercher par N° commande, nom médecin, téléphone, clinique...' : 'ابحث برقم الطلب، اسم الطبيب، العيادة، رقم الهاتف...'}
                  className="w-full bg-slate-50 border border-slate-200 rounded-2xl py-3 pr-10 pl-4 text-sm focus:outline-hidden focus:border-brand-cyan font-medium text-slate-800"
                />
              </div>

              {/* Action buttons & Status Filter */}
              <div className="flex items-center gap-2 w-full md:w-auto justify-between md:justify-end flex-wrap">
                {(currentUser.role === 'admin' || currentUser.role === 'manager' || currentUser.role === 'cashier' || currentUser.role === 'accountant' || currentUser.role === 'commercial') && (
                  <button
                    type="button"
                    onClick={() => {
                      setNewOrderDoctorId('');
                      setNewOrderDoctorSearch('');
                      setShowNewOrderDoctorDropdown(false);
                      setNewOrderDoctorName('');
                      setNewOrderDoctorClinic('');
                      setNewOrderDoctorPhone('');
                      setNewOrderWilayaCode('');
                      setNewOrderWilayaName('');
                      setNewOrderCommuneName('');
                      setNewOrderItems([]);
                      setNewOrderPaymentMethod('credit');
                      setNewOrderDeliveryCost(0);
                      setNewOrderPaidAmount(0);
                      setNewOrderNotes('');
                      setNewOrderProductSearch('');
                      setShowNewOrderProductDropdown(false);
                      setNewOrderSelectedProduct(null);
                      setShowCreateOrderModal(true);
                    }}
                    className="bg-brand-cyan hover:bg-brand-cyan/90 text-white px-4 py-2.5 rounded-2xl font-extrabold text-xs flex items-center gap-1.5 shadow-xs shrink-0 cursor-pointer transition-all"
                  >
                    <Plus size={16} />
                    <span>{lang === 'fr' ? 'Nouvelle Facture' : 'إنشاء فاتورة جديدة'}</span>
                  </button>
                )}

                {/* Bulk Delete All Cancelled Orders Button (Admin / Manager) */}
                {canDeleteCancelledOrders && ordersList.some((o) => o.status === 'cancelled') && (
                  <button
                    type="button"
                    onClick={handleDeleteAllCancelledOrders}
                    disabled={deletingAllCancelled}
                    className="shrink-0 flex items-center gap-1.5 bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 font-black text-xs px-3.5 py-2.5 rounded-xl transition-all cursor-pointer disabled:opacity-50"
                    title={lang === 'fr' ? 'Supprimer définitivement toutes les commandes annulées' : 'حذف جميع الطلبيات الملغاة نهائياً'}
                  >
                    {deletingAllCancelled ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                    <span>
                      {lang === 'fr'
                        ? `Vider annulées (${ordersList.filter((o) => o.status === 'cancelled').length})`
                        : `حذف كل الملغاة (${ordersList.filter((o) => o.status === 'cancelled').length})`}
                    </span>
                  </button>
                )}

                {/* Status Filter Buttons */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1 md:pb-0 scrollbar-hide max-w-full min-w-0">
                  {(['all', 'pending', 'confirmed', 'preparing', 'shipped', 'delivered', 'cancelled'] as const).map((st) => {
                    const labelMap: Record<string, { ar: string; fr: string }> = {
                      all: { ar: 'الكل', fr: 'Tous' },
                      pending: { ar: 'قيد الانتظار', fr: 'En attente' },
                      confirmed: { ar: 'مؤكد', fr: 'Confirmée' },
                      preparing: { ar: 'قيد التجهيز', fr: 'Préparation' },
                      shipped: { ar: 'تم الشحن', fr: 'Expédiée' },
                      delivered: { ar: 'تم التسليم', fr: 'Livrée' },
                      cancelled: { ar: 'ملغى', fr: 'Annulée' }
                    };
                    const count = st === 'all' ? ordersList.length : ordersList.filter(o => o.status === st).length;
                    const isAct = orderStatusFilter === st;

                    return (
                      <button
                        key={st}
                        onClick={() => setOrderStatusFilter(st)}
                        className={`shrink-0 px-3 py-1.5 rounded-xl text-xs font-extrabold whitespace-nowrap transition-all flex items-center gap-1.5 cursor-pointer ${
                          isAct
                            ? 'bg-brand-cyan text-white shadow-xs'
                            : 'bg-slate-50 text-slate-600 hover:bg-slate-100 border border-slate-200'
                        }`}
                      >
                        <span>{lang === 'fr' ? labelMap[st].fr : labelMap[st].ar}</span>
                        <span className={`text-[10px] px-1.5 py-0.2 rounded-full ${isAct ? 'bg-white/20 text-white' : 'bg-slate-200 text-slate-700'}`}>
                          {count}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Orders List Table / Cards */}
            {(() => {
              const filtered = ordersList.filter((order) => {
                const query = orderSearchQuery.trim().toLowerCase();
                const matchesStatus = orderStatusFilter === 'all' || order.status === orderStatusFilter;
                if (!query) return matchesStatus;

                const liveDoc = doctorsByIdMap.get(order.userId);
                const searchTarget = `${order.id} ${liveDoc?.name || order.doctorName} ${liveDoc?.clinicName || order.doctorClinic} ${liveDoc?.phone || order.doctorPhone} ${liveDoc?.email || ''} ${liveDoc?.wilayaName || order.doctorWilayaName || ''}`.toLowerCase();
                return matchesStatus && searchTarget.includes(query);
              });

              if (filtered.length === 0) {
                return (
                  <div className="text-center py-12 bg-slate-50 rounded-2xl border border-dashed border-slate-200">
                    <ShoppingCart size={40} className="text-slate-300 mx-auto mb-3" />
                    <p className="text-slate-500 font-bold text-sm">
                      {lang === 'fr' ? 'Aucune commande trouvée' : 'لا توجد طلبات مطابقة للبحث'}
                    </p>
                  </div>
                );
              }

              return (
                <div className="space-y-4 pt-2">
                  {filtered.map((order) => {
                    const statusBadgeColors: Record<OrderStatus, string> = {
                      pending: 'bg-amber-100 text-amber-800 border-amber-200',
                      confirmed: 'bg-blue-100 text-blue-800 border-blue-200',
                      preparing: 'bg-indigo-100 text-indigo-800 border-indigo-200',
                      shipped: 'bg-purple-100 text-purple-800 border-purple-200',
                      delivered: 'bg-emerald-100 text-emerald-800 border-emerald-200',
                      cancelled: 'bg-rose-100 text-rose-800 border-rose-200'
                    };

                    const statusLabels: Record<OrderStatus, { ar: string; fr: string }> = {
                      pending: { ar: 'قيد الانتظار', fr: 'En attente' },
                      confirmed: { ar: 'تم التأكيد', fr: 'Confirmée' },
                      preparing: { ar: 'قيد التجهيز', fr: 'En préparation' },
                      shipped: { ar: 'تم الشحن', fr: 'Expédiée' },
                      delivered: { ar: 'تم التسليم', fr: 'Livrée' },
                      cancelled: { ar: 'ملغى', fr: 'Annulée' }
                    };

                    const isUrgentEmergency = order.isEmergency && order.status !== 'delivered' && order.status !== 'cancelled';

                    return (
                      <div
                        key={order.id}
                        className={`bg-white p-5 rounded-2xl border transition-all ${
                          isUrgentEmergency
                            ? 'border-2 border-rose-500 shadow-xl ring-2 ring-rose-300 bg-rose-50/20'
                            : order.status === 'pending'
                            ? 'border-amber-200 shadow-md ring-1 ring-amber-100'
                            : 'border-slate-200 hover:border-brand-cyan/30'
                        }`}
                      >
                        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-100 pb-4">
                          {/* Doctor & Order Header Info */}
                          <div className="space-y-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              {order.isEmergency && (
                                isUrgentEmergency ? (
                                  <span className="text-xs bg-rose-600 text-white font-black px-3 py-1 rounded-full animate-pulse shadow-md flex items-center gap-1">
                                    🚨 {lang === 'fr' ? 'URGENCE CABINET - PRIORITÉ' : 'طلب طوارئ عاجل للعيادة - أولوية قصوى!'}
                                  </span>
                                ) : (
                                  <span className="text-xs bg-emerald-600 text-white font-bold px-3 py-1 rounded-full shadow-xs flex items-center gap-1">
                                    ✓ {lang === 'fr' ? 'URGENCE LIVRÉE' : 'طلب طوارئ (تم التسليم)'}
                                  </span>
                                )
                              )}
                              <span className="font-mono text-xs bg-slate-100 px-2 py-0.5 rounded-md font-bold text-slate-700">
                                #{order.id ? order.id.slice(-8).toUpperCase() : 'N/A'}
                              </span>
                              <h4 className="font-extrabold text-slate-900 text-base">
                                {doctorsByIdMap.get(order.userId)?.name || order.doctorName}
                              </h4>
                              <span className={`text-xs font-extrabold px-2.5 py-0.5 rounded-full border ${statusBadgeColors[order.status]}`}>
                                {lang === 'fr' ? statusLabels[order.status].fr : statusLabels[order.status].ar}
                              </span>
                              {order.paymentMethod === 'credit' && (
                                <span className="text-[10px] bg-purple-100 text-purple-700 font-bold px-2 py-0.5 rounded-full border border-purple-200">
                                  {lang === 'fr' ? 'Crédit (20j)' : 'دَين (20 يوم)'}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-4 text-xs text-slate-500 flex-wrap">
                              <span>🏥 {doctorsByIdMap.get(order.userId)?.clinicName || order.doctorClinic}</span>
                              <span>📞 {doctorsByIdMap.get(order.userId)?.phone || order.doctorPhone}</span>
                              {doctorsByIdMap.get(order.userId)?.email && (
                                <span>✉️ {doctorsByIdMap.get(order.userId)?.email}</span>
                              )}
                              {(doctorsByIdMap.get(order.userId)?.wilayaName || order.doctorWilayaName) && (
                                <span>
                                  📍 {doctorsByIdMap.get(order.userId)?.wilayaName || order.doctorWilayaName} (
                                  {doctorsByIdMap.get(order.userId)?.communeName || order.doctorCommuneName || ''})
                                </span>
                              )}
                              <span>🕒 {new Date(order.createdAt).toLocaleString(lang === 'fr' ? 'fr-FR' : 'ar-DZ')}</span>
                            </div>
                          </div>

                          {/* Order Price summary */}
                          <div className="flex items-center gap-3 shrink-0">
                            <div className="text-right">
                              <p className="text-xs text-slate-400 font-semibold">{lang === 'fr' ? 'Montant Net' : 'الصافي للإجمالي'}</p>
                              <p className="text-lg font-black text-brand-dark">{formatPrice(order.totalAfterDiscount)}</p>
                              {order.remainingBalance > 0 && (
                                <p className="text-[11px] font-bold text-rose-500">
                                  {lang === 'fr' ? `Reste: ${formatPrice(order.remainingBalance)}` : `المتبقي: ${formatPrice(order.remainingBalance)}`}
                                </p>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Order Items Preview */}
                        <div className="py-3 border-b border-slate-100">
                          <p className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-2">
                            {lang === 'fr' ? 'Articles' : 'المنتجات المطلوبة'} ({order.items.length}):
                          </p>
                          <div className="flex flex-wrap gap-2">
                            {order.items.map((item, i) => (
                              <div key={i} className="bg-slate-50 px-3 py-1.5 rounded-xl border border-slate-100 text-xs flex items-center gap-2">
                                <span className="font-bold text-slate-800">{item.name}</span>
                                {item.variantName && (
                                  <span className="bg-cyan-100 text-cyan-800 text-[10px] font-extrabold px-1.5 py-0.2 rounded-md">
                                    {item.variantName}
                                  </span>
                                )}
                                <span className="bg-brand-cyan/10 text-brand-cyan font-black px-1.5 py-0.2 rounded-md">
                                  x{item.quantity}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>

                        {/* Order Actions Footer */}
                        <div className="pt-3 flex flex-col sm:flex-row items-center justify-between gap-3">
                          {/* Status Updater Select */}
                          <div className="flex items-center gap-2 w-full sm:w-auto">
                            <label className="text-xs font-bold text-slate-500 whitespace-nowrap">
                              {lang === 'fr' ? 'Changer statut:' : 'تغيير الحالة:'}
                            </label>
                            <select
                              value={order.status}
                              onChange={(e) => handleUpdateOrderStatus(order.id, e.target.value as OrderStatus)}
                              disabled={loading}
                              className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-1.5 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
                            >
                              <option value="pending">قيد الانتظار (En attente)</option>
                              <option value="confirmed">تم التأكيد (Confirmée)</option>
                              <option value="preparing">قيد التجهيز (En préparation)</option>
                              <option value="shipped">تم الشحن (Expédiée)</option>
                              <option value="delivered">تم التسليم (Livrée)</option>
                              <option value="cancelled">ملغى (Annulée)</option>
                            </select>
                          </div>

                          {/* Quick Action Buttons */}
                          <div className="flex items-center gap-2 w-full sm:w-auto justify-end flex-wrap">
                            {currentUser.role !== 'commercial' && (
                              <button
                                onClick={() => handleStartEditOrder(order)}
                                className="px-3 py-1.5 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-xs font-bold transition-all flex items-center gap-1"
                              >
                                <Edit3 size={14} />
                                {lang === 'fr' ? 'Modifier' : 'تعديل الطلب'}
                              </button>
                            )}

                            <button
                              onClick={() => setSelectedOrderForDetail(order)}
                              className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-all flex items-center gap-1"
                            >
                              <Eye size={14} />
                              {lang === 'fr' ? 'Détails' : 'التفاصيل'}
                            </button>

                            <button
                              onClick={() => onPrintInvoice(order)}
                              className="px-3 py-1.5 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 text-xs font-bold transition-all flex items-center gap-1"
                            >
                              <Printer size={14} />
                              {lang === 'fr' ? 'Facture' : 'طباعة الفاتورة'}
                            </button>

                            {order.remainingBalance > 0 && order.status !== 'cancelled' && (
                              <button
                                onClick={() => setSelectedOrderForPayment(order)}
                                className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 transition-all flex items-center gap-1"
                              >
                                <DollarSign size={14} />
                                {lang === 'fr' ? 'Régler' : 'تسجيل دفعة'}
                              </button>
                            )}

                            {canDeleteCancelledOrders && order.status === 'cancelled' && (
                              <button
                                type="button"
                                onClick={() => handleDeleteCancelledOrder(order)}
                                disabled={deletingOrderId === order.id}
                                className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold transition-all flex items-center gap-1 shadow-xs cursor-pointer disabled:opacity-50"
                                title={lang === 'fr' ? 'Supprimer définitivement cette commande annulée' : 'حذف هذه الطلبية الملغاة نهائياً'}
                              >
                                {deletingOrderId === order.id ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                                {lang === 'fr' ? 'Supprimer' : 'حذف نهائي'}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })()}
          </div>

          {/* Full Order Detail Modal */}
          {selectedOrderForDetail && (
            <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
              <div className="bg-white rounded-3xl w-full max-w-3xl shadow-2xl border border-slate-100 overflow-hidden flex flex-col max-h-[85vh]">
                <div className="px-6 py-4 bg-slate-50 border-b border-slate-100 flex items-center justify-between">
                  <h3 className="font-extrabold text-slate-900 text-lg flex items-center gap-2">
                    <ShoppingCart className="text-brand-cyan" size={20} />
                    {lang === 'fr' ? `Détails de la commande #${selectedOrderForDetail.id.slice(-6).toUpperCase()}` : `تفاصيل الطلب رقم #${selectedOrderForDetail.id.slice(-6).toUpperCase()}`}
                  </h3>
                  <button
                    onClick={() => setSelectedOrderForDetail(null)}
                    className="p-1 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 transition-colors"
                  >
                    <X size={20} />
                  </button>
                </div>

                <div className="p-6 overflow-y-auto space-y-6">
                  {/* Doctor Info Card */}
                  <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                    <div>
                      <p className="text-slate-400 font-bold uppercase">{lang === 'fr' ? 'Praticien' : 'اسم الطبيب والعيادة'}</p>
                      <p className="font-extrabold text-slate-900 text-sm mt-0.5">{selectedOrderForDetail.doctorName}</p>
                      <p className="text-slate-600 font-medium">{selectedOrderForDetail.doctorClinic}</p>
                      <p className="text-slate-500 mt-1">📞 {selectedOrderForDetail.doctorPhone}</p>
                    </div>

                    <div>
                      <p className="text-slate-400 font-bold uppercase">{lang === 'fr' ? 'Livraison & Paiement' : 'معلومات الشحن والسداد'}</p>
                      <p className="text-slate-700 font-semibold mt-0.5">
                        📍 {selectedOrderForDetail.doctorWilayaName || ''} {selectedOrderForDetail.doctorCommuneName ? `(${selectedOrderForDetail.doctorCommuneName})` : ''}
                      </p>
                      <p className="text-slate-700 font-semibold">
                        💳 {selectedOrderForDetail.paymentMethod === 'credit' ? 'دَين مؤجل (20 يوم)' : 'دفع فوري عند الاستلام'}
                      </p>
                      <p className="text-slate-500 mt-1">
                        📅 {new Date(selectedOrderForDetail.createdAt).toLocaleString(lang === 'fr' ? 'fr-FR' : 'ar-DZ')}
                      </p>
                    </div>
                  </div>

                  {/* Items List Table */}
                  <div className="space-y-3">
                    <h4 className="font-extrabold text-slate-800 text-sm">{lang === 'fr' ? 'Liste des produits' : 'قائمة المنتجات والكميات'}</h4>
                    <div className="border border-slate-100 rounded-2xl overflow-hidden divide-y divide-slate-100 text-xs">
                      {selectedOrderForDetail.items.map((item, idx) => (
                        <div key={idx} className="p-3 bg-white flex items-center justify-between gap-3">
                          <div>
                            <p className="font-bold text-slate-900">{item.name}</p>
                            {item.variantName && (
                              <p className="text-[11px] text-purple-600 font-semibold mt-0.5">
                                {lang === 'fr' ? `Option: ${item.variantName}` : `النوع: ${item.variantName}`}
                              </p>
                            )}
                          </div>
                          <div className="text-right">
                            <p className="font-extrabold text-slate-800">{formatPrice(item.price)} x {item.quantity}</p>
                            <p className="font-black text-brand-dark">{formatPrice(item.price * item.quantity)}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Financial Summary */}
                  <div className="bg-purple-50/50 p-4 rounded-2xl border border-purple-100 space-y-2 text-xs font-semibold text-slate-700">
                    <div className="flex justify-between">
                      <span>{lang === 'fr' ? 'Sous-total' : 'المجموع قبل التخفيض'}</span>
                      <span>{formatPrice(selectedOrderForDetail.totalBeforeDiscount)}</span>
                    </div>
                    {selectedOrderForDetail.discountAmount > 0 && (
                      <div className="flex justify-between text-rose-600 font-bold">
                        <span>{lang === 'fr' ? 'Remises' : 'مجموع التخفيضات'}</span>
                        <span>-{formatPrice(selectedOrderForDetail.discountAmount)}</span>
                      </div>
                    )}
                    {selectedOrderForDetail.deliveryCost !== undefined && selectedOrderForDetail.deliveryCost > 0 && (
                      <div className="flex justify-between">
                        <span>{lang === 'fr' ? 'Frais de livraison' : 'سعر التوصيل'}</span>
                        <span>+{formatPrice(selectedOrderForDetail.deliveryCost)}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-sm font-black text-slate-900 border-t border-purple-100 pt-2">
                      <span>{lang === 'fr' ? 'Net à payer' : 'إجمالي المظفي للطلب'}</span>
                      <span>{formatPrice(selectedOrderForDetail.totalAfterDiscount)}</span>
                    </div>
                  </div>

                  {selectedOrderForDetail.notes && (
                    <div className="bg-amber-50 p-3.5 rounded-2xl border border-amber-100 text-xs">
                      <p className="font-bold text-amber-800">{lang === 'fr' ? 'Notes du médecin:' : 'ملاحظات الطبيب:'}</p>
                      <p className="text-amber-900 mt-1 whitespace-pre-wrap">{selectedOrderForDetail.notes}</p>
                    </div>
                  )}
                </div>

                <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex flex-wrap justify-end gap-2">
                  <button
                    onClick={() => {
                      handleStartEditOrder(selectedOrderForDetail);
                    }}
                    className="bg-amber-500 hover:bg-amber-600 text-white px-4 py-2.5 rounded-xl font-bold text-xs transition-all flex items-center gap-1.5"
                  >
                    <Edit3 size={16} />
                    {lang === 'fr' ? 'Modifier la commande' : 'تعديل الطلب'}
                  </button>
                  <button
                    onClick={() => {
                      onPrintInvoice(selectedOrderForDetail);
                    }}
                    className="bg-brand-cyan text-white px-5 py-2.5 rounded-xl font-bold text-xs hover:bg-brand-cyan/90 transition-all flex items-center gap-1.5"
                  >
                    <Printer size={16} />
                    {lang === 'fr' ? 'Imprimer la facture' : 'طباعة الفاتورة'}
                  </button>
                  <button
                    onClick={() => setSelectedOrderForDetail(null)}
                    className="bg-slate-200 text-slate-700 px-5 py-2.5 rounded-xl font-bold text-xs hover:bg-slate-300 transition-all"
                  >
                    {lang === 'fr' ? 'Fermer' : 'إغلاق'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Edit Order Modal */}
          {editingOrder && (
            <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
              <div className="bg-white rounded-3xl w-full max-w-3xl shadow-2xl border border-slate-100 overflow-hidden flex flex-col max-h-[90vh]" dir={isRtl ? 'rtl' : 'ltr'}>
                {/* Header */}
                <div className="px-6 py-4 bg-slate-50 border-b border-slate-100 flex items-center justify-between">
                  <h3 className="font-extrabold text-slate-900 text-base md:text-lg flex items-center gap-2">
                    <Edit3 className="text-amber-500" size={20} />
                    {lang === 'fr' ? `Modifier la commande #${editingOrder.id.slice(-6).toUpperCase()}` : `تعديل الطلب رقم #${editingOrder.id.slice(-6).toUpperCase()}`}
                  </h3>
                  <button
                    onClick={() => setEditingOrder(null)}
                    className="p-1 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 transition-colors"
                  >
                    <X size={20} />
                  </button>
                </div>

                <div className="p-6 overflow-y-auto space-y-6">
                  {/* Doctor Summary & Switcher */}
                  {renderEditOrderDoctorSection()}

                  {/* 1. Payment Method Selection (Cash vs Credit) */}
                  <div className="space-y-2">
                    <label className="text-xs font-black uppercase text-slate-500 tracking-wider block">
                      💳 {lang === 'fr' ? 'Mode de paiement de la commande :' : 'طريقة دفع الفاتورة (نقداً أم دَين):'}
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <button
                        type="button"
                        onClick={() => setEditingPaymentMethod('cash')}
                        className={`p-4 rounded-2xl border text-right font-extrabold text-xs md:text-sm transition-all flex items-center justify-between ${
                          editingPaymentMethod === 'cash'
                            ? 'bg-emerald-50 border-emerald-500 text-emerald-800 ring-2 ring-emerald-200'
                            : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        <div>
                          <p className="font-black">{lang === 'fr' ? 'Paiement Comptant (Cash)' : 'دفع نقداً (دفع فوري)'}</p>
                          <p className="text-[11px] text-slate-500 font-normal mt-0.5">{lang === 'fr' ? 'Règlement direct lors de la livraison' : 'تسليم وتصفية الحساب كاش عند الاستلام'}</p>
                        </div>
                        <Check className={`shrink-0 ${editingPaymentMethod === 'cash' ? 'opacity-100 text-emerald-600' : 'opacity-0'}`} size={18} />
                      </button>

                      <button
                        type="button"
                        onClick={() => setEditingPaymentMethod('credit')}
                        className={`p-4 rounded-2xl border text-right font-extrabold text-xs md:text-sm transition-all flex items-center justify-between ${
                          editingPaymentMethod === 'credit'
                            ? 'bg-purple-50 border-purple-500 text-purple-800 ring-2 ring-purple-200'
                            : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        <div>
                          <p className="font-black">{lang === 'fr' ? 'Paiement Crédit (Dette 15j)' : 'دفع كدين (مهلة 15 يوماً)'}</p>
                          <p className="text-[11px] text-slate-500 font-normal mt-0.5">{lang === 'fr' ? 'Compte débité pour le médecin' : 'إبقاء الفاتورة كدين على حساب الطبيب'}</p>
                        </div>
                        <Check className={`shrink-0 ${editingPaymentMethod === 'credit' ? 'opacity-100 text-purple-600' : 'opacity-0'}`} size={18} />
                      </button>
                    </div>
                  </div>

                  {/* 2. Product Items and Price Modifications */}
                  <div className="space-y-3">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <h4 className="font-extrabold text-slate-800 text-xs md:text-sm uppercase tracking-wider">
                        📦 {lang === 'fr' ? 'Modification des prix & quantités :' : 'تعديل أسعار وكميات المنتجات المطلوبة:'}
                      </h4>
                      <span className="text-xs text-slate-400 font-medium">
                        {lang === 'fr' ? 'Vous pouvez augmenter, réduire ou laisser le prix d’origine.' : 'يمكنك رفع السعر، تخفيضه (عمل تخفيض)، أو إبقائه كما هو.'}
                      </span>
                    </div>

                    <div className="border border-slate-200 rounded-2xl overflow-hidden divide-y divide-slate-100">
                      {editingOrderItems.map((item, idx) => {
                        const originalProduct = productsList.find(p => p.id === item.productId);
                        const originalPrice = originalProduct?.price ?? item.price;
                        const subtotal = item.price * item.quantity;
                        const isDiscounted = item.price < originalPrice;
                        const isIncreased = item.price > originalPrice;

                        return (
                          <div key={idx} className="p-4 bg-white hover:bg-slate-50/50 transition-colors space-y-3">
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                              <div className="space-y-0.5">
                                <p className="font-extrabold text-slate-900 text-xs md:text-sm">{item.name}</p>
                                {item.variantName && (
                                  <span className="bg-purple-100 text-purple-800 text-[10px] font-bold px-2 py-0.5 rounded-md inline-block">
                                    {item.variantName}
                                  </span>
                                )}
                                <p className="text-[11px] text-slate-400">
                                  {lang === 'fr' ? `Prix d'origine : ${formatPrice(originalPrice)}` : `السعر الأصلي للمنتج: ${formatPrice(originalPrice)}`}
                                </p>
                              </div>

                              <button
                                type="button"
                                onClick={() => handleRemoveItemFromEdit(idx)}
                                className="text-rose-500 hover:text-rose-700 text-xs font-bold self-start sm:self-center flex items-center gap-1 bg-rose-50 px-2.5 py-1 rounded-lg hover:bg-rose-100 transition-colors"
                              >
                                <Trash2 size={13} />
                                {lang === 'fr' ? 'Supprimer' : 'حذف المنتج'}
                              </button>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-center bg-slate-50 p-3 rounded-xl border border-slate-100">
                              {/* Price Edit Input */}
                              <div>
                                <label className="text-[11px] font-bold text-slate-600 block mb-1">
                                  {lang === 'fr' ? 'Prix unitaire (DA) :' : 'سعر المنتج المحسوب (دج):'}
                                </label>
                                <input
                                  type="number"
                                  min="0"
                                  value={item.price}
                                  onChange={(e) => handleItemPriceChange(idx, parseFloat(e.target.value) || 0)}
                                  className={`w-full bg-white border rounded-xl px-3 py-1.5 text-xs font-extrabold text-slate-900 focus:outline-hidden focus:ring-2 ${
                                    isDiscounted
                                      ? 'border-emerald-400 focus:ring-emerald-200 text-emerald-700'
                                      : isIncreased
                                      ? 'border-amber-400 focus:ring-amber-200 text-amber-700'
                                      : 'border-slate-300 focus:ring-brand-cyan/20'
                                  }`}
                                />
                                {isDiscounted && (
                                  <span className="text-[10px] font-bold text-emerald-600 mt-0.5 block">
                                    ↓ {lang === 'fr' ? 'Prix réduit (Remise)' : 'تخفيض خاص للزبون'} (-{formatPrice(originalPrice - item.price)})
                                  </span>
                                )}
                                {isIncreased && (
                                  <span className="text-[10px] font-bold text-amber-600 mt-0.5 block">
                                    ↑ {lang === 'fr' ? 'Prix augmenté' : 'سعر مرفوع للزبون'} (+{formatPrice(item.price - originalPrice)})
                                  </span>
                                )}
                              </div>

                              {/* Quantity Edit Input */}
                              <div>
                                <label className="text-[11px] font-bold text-slate-600 block mb-1">
                                  {lang === 'fr' ? 'Quantité :' : 'الكمية المطلوبة:'}
                                </label>
                                <input
                                  type="number"
                                  min="1"
                                  value={item.quantity}
                                  onChange={(e) => handleItemQuantityChange(idx, parseInt(e.target.value) || 1)}
                                  className="w-full bg-white border border-slate-300 rounded-xl px-3 py-1.5 text-xs font-extrabold text-slate-900 focus:outline-hidden focus:ring-2 focus:ring-brand-cyan/20"
                                />
                              </div>

                              {/* Item Subtotal Preview */}
                              <div className="text-right">
                                <span className="text-[10px] text-slate-400 font-bold uppercase block">{lang === 'fr' ? 'Sous-total' : 'إجمالي المادة'}</span>
                                <span className="text-sm font-black text-brand-dark">{formatPrice(subtotal)}</span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* 3. Delivery Cost Edit */}
                  <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 flex items-center justify-between gap-4">
                    <label className="text-xs font-extrabold text-slate-700 whitespace-nowrap">
                      🚚 {lang === 'fr' ? 'Frais de livraison (DA) :' : 'مصاريف / سعر التوصيل (دج):'}
                    </label>
                    <input
                      type="number"
                      min="0"
                      value={editingDeliveryCost}
                      onChange={(e) => setEditingDeliveryCost(parseFloat(e.target.value) || 0)}
                      className="w-36 bg-white border border-slate-300 rounded-xl px-3 py-1.5 text-xs font-extrabold text-slate-900 focus:outline-hidden focus:ring-2 focus:ring-brand-cyan/20"
                    />
                  </div>

                  {/* 4. Live Total Recalculation Summary */}
                  {(() => {
                    const { totalBefore, delivery, netTotal, remaining } = calculateEditingTotals();
                    return (
                      <div className="bg-gradient-to-br from-brand-dark to-[#164e63] p-5 rounded-2xl text-white space-y-2 shadow-md">
                        <div className="flex justify-between text-xs text-slate-200">
                          <span>{lang === 'fr' ? 'Sous-total produits :' : 'مجموع المنتجات:'}</span>
                          <span className="font-bold">{formatPrice(totalBefore)}</span>
                        </div>
                        {delivery > 0 && (
                          <div className="flex justify-between text-xs text-slate-200">
                            <span>{lang === 'fr' ? 'Frais de livraison :' : 'مصاريف التوصيل:'}</span>
                            <span className="font-bold">+{formatPrice(delivery)}</span>
                          </div>
                        )}
                        <div className="flex justify-between text-base font-black border-t border-white/20 pt-2 text-white">
                          <span>{lang === 'fr' ? 'Nouveau Total Net :' : 'الصافي النهائي الجديد للطلب:'}</span>
                          <span className="text-brand-cyan">{formatPrice(netTotal)}</span>
                        </div>
                        {editingPaymentMethod === 'credit' && (
                          <div className="flex justify-between text-xs text-amber-300 font-bold pt-1">
                            <span>{lang === 'fr' ? 'Nouveau Solde Reste à Payer (Dette) :' : 'المبلغ المتبقي كدين على الطبيب:'}</span>
                            <span>{formatPrice(remaining)}</span>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Action Footer */}
                <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-3">
                  <button
                    type="button"
                    onClick={() => setEditingOrder(null)}
                    className="bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold text-xs px-5 py-2.5 rounded-xl transition-all cursor-pointer"
                  >
                    {lang === 'fr' ? 'Annuler' : 'إلغاء'}
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveOrderEdit}
                    disabled={loading}
                    className="bg-amber-500 hover:bg-amber-600 text-white font-extrabold text-xs px-6 py-2.5 rounded-xl shadow-md transition-all flex items-center gap-2 cursor-pointer"
                  >
                    {loading ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
                    {lang === 'fr' ? 'Enregistrer les modifications' : 'حفظ التعديلات على الطلب'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {activeSubTab === 'analytics' && hasPermission(currentUser, 'view_analytics') && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <AnalyticsDashboard
              lang={lang}
              ordersList={ordersList}
              expensesList={expensesList}
              productsList={productsList}
              onViewDebts={() => setActiveSubTab('clientSituation')}
            />
          </Suspense>
        </div>
      )}

      {activeSubTab === 'visitors' && (hasPermission(currentUser, 'view_analytics') || hasPermission(currentUser, 'view_doctors')) && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <VisitorAnalyticsView
              lang={lang}
              ordersList={ordersList}
              productsList={productsList}
              usersList={usersList}
            />
          </Suspense>
        </div>
      )}

      {activeSubTab === 'promotions' && hasPermission(currentUser, 'manage_promotions') && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <PromotionManager lang={lang} promotions={promotionsList} productsList={productsList} currentUser={currentUser} />
          </Suspense>
        </div>
      )}

      {activeSubTab === 'catalog' && (hasPermission(currentUser, 'view_catalog') || hasPermission(currentUser, 'view_analytics')) && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <CatalogGenerator
              products={productsList}
              lang={lang}
              shopInfo={shopInfo}
              hidePurchasePrices={!hasPermission(currentUser, 'view_purchase_prices')}
            />
          </Suspense>
        </div>
      )}

      {activeSubTab === 'doctorsMap' && (hasPermission(currentUser, 'view_doctors_map') || hasPermission(currentUser, 'view_analytics')) && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <DoctorMap doctors={allDoctors} orders={ordersList} lang={lang} />
          </Suspense>
        </div>
      )}

      {activeSubTab === 'suppliers' && hasPermission(currentUser, 'view_suppliers') && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <SupplierManager
              lang={lang}
              suppliers={suppliersList}
              purchases={purchasesList}
              supplierPayments={supplierPaymentsList}
              productsList={productsList}
              currentUser={currentUser}
              shopInfo={shopInfo}
            />
          </Suspense>
        </div>
      )}

      {activeSubTab === 'expenses' && hasPermission(currentUser, 'view_expenses') && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <ExpenseManager lang={lang} expenses={expensesList} ordersList={ordersList} productsList={productsList} currentUser={currentUser} />
          </Suspense>
        </div>
      )}

      {activeSubTab === 'staff' && hasPermission(currentUser, 'manage_staff') && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <StaffManager lang={lang} usersList={usersList} currentUser={currentUser} />
          </Suspense>
        </div>
      )}

      {activeSubTab === 'activityLogs' && hasPermission(currentUser, 'view_activity_logs') && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <ActivityLogView lang={lang} logs={activityLogsList} />
          </Suspense>
        </div>
      )}

      {activeSubTab === 'backup' && hasPermission(currentUser, 'manage_backup') && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <BackupManager lang={lang} currentUser={currentUser} />
          </Suspense>
        </div>
      )}

      {activeSubTab === 'announcements' && (currentUser.role === 'admin' || currentUser.role === 'manager' || currentUser.role === 'cashier') && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <AnnouncementsSection lang={lang} currentUser={currentUser} />
          </Suspense>
        </div>
      )}


      {/* 1b. All registered doctors & Profile Update Requests */}
      {activeSubTab === 'doctors' && hasPermission(currentUser, 'view_doctors') && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs space-y-6">
          
          {/* Header & Sub-view Switcher */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-100 pb-5">
            <div>
              <h3 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
                <Stethoscope size={20} className="text-brand-cyan" />
                {lang === 'fr' ? 'Gestion des Praticiens' : 'إدارة الأطباء المسجلين'}
              </h3>
              <p className="text-xs text-slate-400 mt-1">
                {lang === 'fr'
                  ? 'Consultez la liste des praticiens et gérez les demandes de modification de profil.'
                  : 'استعراض قائمة الأطباء وإدارة ومراجعة طلبات تعديل البيانات الشخصية.'}
              </p>
            </div>

            {/* Toggle Pills */}
            <div className="flex items-center gap-2 bg-slate-100 p-1 rounded-2xl shrink-0">
              <button
                onClick={() => setDoctorSubView('all')}
                className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                  doctorSubView === 'all'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <Stethoscope size={14} />
                <span>{getTranslation(lang, 'registeredDoctors')} ({allDoctors.length})</span>
              </button>

              <button
                onClick={() => setDoctorSubView('requests')}
                className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                  doctorSubView === 'requests'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <Edit3 size={14} />
                <span>{lang === 'fr' ? 'Demandes de modification' : 'طلبات تعديل الملف'}</span>
                {pendingProfileRequestsCount > 0 && (
                  <span className="bg-amber-500 text-white text-[10px] font-black px-1.5 py-0.2 rounded-full animate-pulse">
                    {pendingProfileRequestsCount}
                  </span>
                )}
              </button>
            </div>
          </div>

          {/* VIEW 1: All Registered Doctors */}
          {doctorSubView === 'all' && (
            <div className="space-y-4">
              {/* Duplicate Doctor Accounts Detector Banner (Admin Only) */}
              {currentUser.role === 'admin' && duplicateDoctorPairs.length > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 space-y-2.5">
                  <div className="flex items-center gap-2 text-amber-900 font-black text-xs">
                    <AlertTriangle size={16} className="text-amber-600 shrink-0" />
                    <span>
                      {lang === 'fr'
                        ? `Comptes médecins en double détectés (${duplicateDoctorPairs.length}) — Cliquez pour conserver uniquement le compte avec transactions`
                        : `تم اكتشاف حسابات أطباء مكررة (${duplicateDoctorPairs.length}) — يمكنك دمجها والإبقاء على الحساب الذي يحتوي على المعاملات فقط`}
                    </span>
                  </div>
                  <div className="space-y-2">
                    {duplicateDoctorPairs.map((pair) => (
                      <div
                        key={`${pair.keep.uid}_${pair.remove.uid}`}
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-white border border-amber-200/80 rounded-xl px-3.5 py-2.5 text-xs"
                      >
                        <div className="space-y-0.5">
                          <p className="font-extrabold text-slate-900">
                            {pair.keep.name} <span className="font-mono text-[11px] text-slate-500">({pair.keep.email})</span>
                          </p>
                          <p className="text-[11px] text-slate-600">
                            <span className="text-emerald-700 font-bold">
                              {lang === 'fr' ? 'Conservé' : 'الحساب الرئيسي'}: <span className="font-mono">{pair.keep.uid}</span> ({pair.keepTxCount} {lang === 'fr' ? 'opérations' : 'معاملات'})
                            </span>
                            {' • '}
                            <span className="text-rose-600 font-bold">
                              {lang === 'fr' ? 'Doublon à supprimer' : 'الحساب المكرر'}: <span className="font-mono">{pair.remove.uid}</span> ({pair.removeTxCount} {lang === 'fr' ? 'opérations' : 'معاملات'})
                            </span>
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleManualMergeDuplicateDoctor(pair.keep, pair.remove)}
                          disabled={mergingDuplicateUid === pair.remove.uid}
                          className="shrink-0 bg-amber-600 hover:bg-amber-700 text-white font-black text-xs px-3.5 py-2 rounded-xl transition-all cursor-pointer disabled:opacity-50"
                        >
                          {mergingDuplicateUid === pair.remove.uid
                            ? (lang === 'fr' ? 'Fusion...' : 'جاري الدمج...')
                            : (lang === 'fr' ? 'Fusionner & Supprimer doublon' : 'دمج وحذف الحساب المكرر')}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <input
                type="text"
                value={doctorSearchQuery}
                onChange={(e) => setDoctorSearchQuery(e.target.value)}
                placeholder={getTranslation(lang, 'clientSearchPlaceholder')}
                className="w-full max-w-md bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3.5 text-sm focus:outline-hidden focus:border-brand-cyan font-medium text-slate-800"
              />

              {allDoctors.length === 0 ? (
                <div className="text-center py-12 text-slate-400 font-semibold text-sm">
                  {lang === 'fr' ? 'Aucun praticien inscrit.' : 'لا يوجد أطباء مسجلون.'}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left md:rtl:text-right border-collapse text-sm min-w-[700px]">
                    <thead>
                      <tr className="text-xs font-extrabold text-slate-400 uppercase border-b border-slate-100">
                        <th className="pb-3">{getTranslation(lang, 'name')}</th>
                        <th className="pb-3">{getTranslation(lang, 'clinicName')}</th>
                        <th className="pb-3">{getTranslation(lang, 'phone')}</th>
                        <th className="pb-3">{getTranslation(lang, 'email')}</th>
                        <th className="pb-3">{getTranslation(lang, 'location')}</th>
                        <th className="pb-3">{getTranslation(lang, 'status')}</th>
                        <th className="pb-3">{lang === 'fr' ? 'Paiement Crédit' : 'البيع بالدين'}</th>
                        <th className="pb-3">{lang === 'fr' ? 'Grâce dette' : 'مهلة الدين الإضافية'}</th>
                        <th className="pb-3">ID</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-50">
                      {allDoctors
                        .filter((d) => {
                          const q = doctorSearchQuery.trim().toLowerCase();
                          if (!q) return true;
                          return (
                            d.name.toLowerCase().includes(q) ||
                            d.uid.toLowerCase().includes(q) ||
                            d.clinicName.toLowerCase().includes(q) ||
                            d.email.toLowerCase().includes(q)
                          );
                        })
                        .map((docProfile) => (
                          <tr key={docProfile.uid} className="hover:bg-slate-50/50 transition-colors">
                            <td className="py-3 font-bold text-slate-800">{docProfile.name}</td>
                            <td className="py-3 text-slate-600 text-xs">{docProfile.clinicName}</td>
                            <td className="py-3 text-slate-500 text-xs">{docProfile.phone}</td>
                            <td className="py-3 text-slate-500 text-xs">{docProfile.email}</td>
                            <td className="py-3 text-slate-500 text-xs">{docProfile.location}</td>
                            <td className="py-3">
                              <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-600">
                                {lang === 'fr' ? 'Actif' : 'مفعّل'}
                              </span>
                            </td>
                            <td className="py-3">
                              <button
                                onClick={() => currentUser.role !== 'commercial' && handleToggleDoctorCredit(docProfile)}
                                disabled={loading || currentUser.role === 'commercial'}
                                className={`px-2 py-1 rounded-lg text-[10px] font-bold transition-all ${docProfile.allowCreditPayment !== false
                                    ? 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200'
                                    : 'bg-rose-100 text-rose-700 hover:bg-rose-200'
                                  }`}
                              >
                                {docProfile.allowCreditPayment !== false
                                  ? (lang === 'fr' ? 'Activé' : 'مفعّل')
                                  : (lang === 'fr' ? 'Désactivé' : 'معطّل')}
                              </button>
                            </td>
                            <td className="py-3">
                              <div className="flex items-center gap-1.5">
                                <span className={`text-[10px] font-extrabold px-2 py-0.5 rounded-md ${
                                  docProfile.extraGraceDays && docProfile.extraGraceDays > 0
                                    ? 'bg-blue-50 text-blue-700 border border-blue-200'
                                    : 'bg-slate-100 text-slate-500'
                                }`}>
                                  {docProfile.extraGraceDays && docProfile.extraGraceDays > 0
                                    ? `+${docProfile.extraGraceDays} ${lang === 'fr' ? 'j' : 'أيام'}`
                                    : (lang === 'fr' ? '15j' : '15 يوم')}
                                </span>
                                {currentUser.role !== 'commercial' && (
                                  <button
                                    onClick={() => {
                                      setSelectedDoctorForGrace(docProfile);
                                      setGraceDaysInput(docProfile.extraGraceDays || 0);
                                      setExtendUnpaidOrders(true);
                                    }}
                                    className="p-1 text-slate-500 hover:text-brand-cyan hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
                                    title={lang === 'fr' ? 'Prolonger la grâce' : 'تمديد مهلة الدين'}
                                  >
                                    <Clock size={14} />
                                  </button>
                                )}
                              </div>
                            </td>
                            <td className="py-3 font-mono text-[10px] text-slate-400 max-w-[120px] truncate">
                              <div className="flex items-center gap-1.5">
                                {currentUser.role !== 'commercial' && (
                                  <button
                                    type="button"
                                    onClick={() => handleOpenEditDoctorModal(docProfile)}
                                    className="p-1.5 bg-sky-50 hover:bg-sky-100 text-sky-700 rounded-lg border border-sky-200 transition-colors cursor-pointer shrink-0"
                                    title={lang === 'fr' ? 'Modifier infos & synchroniser partout' : 'تعديل بيانات الطبيب ومزامنتها في كل الصفحات'}
                                  >
                                    <Pencil size={13} />
                                  </button>
                                )}
                                <span className="truncate">{docProfile.uid}</span>
                              </div>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* VIEW 2: Profile Update Requests Review */}
          {doctorSubView === 'requests' && (
            <div className="space-y-6">
              {/* Controls: Search and Filter Chips */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <input
                  type="text"
                  value={profileRequestSearch}
                  onChange={(e) => setProfileRequestSearch(e.target.value)}
                  placeholder={lang === 'fr' ? 'Rechercher par nom, clinique, téléphone...' : 'البحث بالاسم، العيادة، رقم الهاتف...'}
                  className="w-full max-w-sm bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3.5 text-xs focus:outline-hidden focus:border-brand-cyan font-medium text-slate-800"
                />

                <div className="flex flex-wrap items-center gap-1.5 bg-slate-50 p-1 rounded-xl border border-slate-100">
                  <button
                    onClick={() => setProfileRequestFilter('all')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                      profileRequestFilter === 'all'
                        ? 'bg-brand-cyan text-white shadow-2xs'
                        : 'text-slate-600 hover:bg-slate-200/60'
                    }`}
                  >
                    {lang === 'fr' ? 'Tous' : 'الكل'} ({(profileUpdateRequestsList || []).length})
                  </button>
                  <button
                    onClick={() => setProfileRequestFilter('pending')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5 ${
                      profileRequestFilter === 'pending'
                        ? 'bg-amber-500 text-white shadow-2xs'
                        : 'text-amber-700 hover:bg-amber-100/60'
                    }`}
                  >
                    <span>{lang === 'fr' ? 'En attente' : 'قيد المراجعة'}</span>
                    <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-black ${profileRequestFilter === 'pending' ? 'bg-amber-600 text-white' : 'bg-amber-200 text-amber-900'}`}>
                      {pendingProfileRequestsCount}
                    </span>
                  </button>
                  <button
                    onClick={() => setProfileRequestFilter('approved')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                      profileRequestFilter === 'approved'
                        ? 'bg-emerald-600 text-white shadow-2xs'
                        : 'text-emerald-700 hover:bg-emerald-100/60'
                    }`}
                  >
                    {lang === 'fr' ? 'Approuvées' : 'المقبولة'} ({(profileUpdateRequestsList || []).filter(r => r.status === 'approved').length})
                  </button>
                  <button
                    onClick={() => setProfileRequestFilter('rejected')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                      profileRequestFilter === 'rejected'
                        ? 'bg-rose-600 text-white shadow-2xs'
                        : 'text-rose-700 hover:bg-rose-100/60'
                    }`}
                  >
                    {lang === 'fr' ? 'Rejetées' : 'المرفوضة'} ({(profileUpdateRequestsList || []).filter(r => r.status === 'rejected').length})
                  </button>
                </div>
              </div>

              {/* Requests List */}
              {(() => {
                const filtered = (profileUpdateRequestsList || []).filter((req) => {
                  if (profileRequestFilter !== 'all' && req.status !== profileRequestFilter) return false;
                  if (!profileRequestSearch.trim()) return true;
                  const q = profileRequestSearch.trim().toLowerCase();
                  return (
                    (req.doctorName || '').toLowerCase().includes(q) ||
                    (req.doctorEmail || '').toLowerCase().includes(q) ||
                    (req.doctorPhone || '').toLowerCase().includes(q) ||
                    (req.requestedChanges.name || '').toLowerCase().includes(q) ||
                    (req.requestedChanges.clinicName || '').toLowerCase().includes(q) ||
                    (req.requestedChanges.location || '').toLowerCase().includes(q)
                  );
                });

                if (filtered.length === 0) {
                  return (
                    <div className="text-center py-16 border border-dashed border-slate-200 rounded-3xl bg-slate-50/50 space-y-3">
                      <Edit3 className="mx-auto text-slate-300" size={40} />
                      <p className="text-sm font-bold text-slate-500">
                        {lang === 'fr' ? 'Aucune demande de modification trouvée.' : 'لا توجد طلبات تعديل ملف شخصي في هذه القائمة.'}
                      </p>
                    </div>
                  );
                }

                return (
                  <div className="space-y-4">
                    {filtered.map((req) => {
                      const isPending = req.status === 'pending';
                      const isApproved = req.status === 'approved';
                      const isRejected = req.status === 'rejected';

                      const currentEmail = req.currentData?.email || req.doctorEmail || '';
                      const requestedEmail = req.requestedChanges?.email || currentEmail;
                      const nameChanged = req.currentData?.name !== req.requestedChanges?.name;
                      const emailChanged = Boolean(requestedEmail && currentEmail !== requestedEmail);
                      const phoneChanged = req.currentData?.phone !== req.requestedChanges?.phone;
                      const clinicChanged = req.currentData?.clinicName !== req.requestedChanges?.clinicName;
                      const locationChanged = req.currentData?.location !== req.requestedChanges?.location;

                      return (
                        <div
                          key={req.id}
                          className={`rounded-3xl border p-5 md:p-6 transition-all ${
                            isPending
                              ? 'border-amber-200 bg-amber-50/20 shadow-xs'
                              : isApproved
                              ? 'border-emerald-150 bg-emerald-50/15'
                              : 'border-rose-150 bg-rose-50/15'
                          }`}
                        >
                          {/* Top Row: Doctor Info & Status */}
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-4">
                            <div className="space-y-1">
                              <div className="flex items-center gap-2">
                                <h4 className="text-base font-black text-slate-900">
                                  {req.doctorName}
                                </h4>
                                <span className="text-xs text-slate-400 font-mono">({req.doctorEmail})</span>
                              </div>
                              <p className="text-xs text-slate-500 font-medium flex items-center gap-2">
                                <span>{lang === 'fr' ? 'Date de la demande :' : 'تاريخ تقديم الطلب :'}</span>
                                <span className="font-bold text-slate-700">
                                  {new Date(req.createdAt).toLocaleString(lang === 'fr' ? 'fr-FR' : 'ar-DZ')}
                                </span>
                              </p>
                            </div>

                            {/* Status Badge */}
                            <div>
                              {isPending && (
                                <span className="inline-flex items-center gap-1.5 bg-amber-100 text-amber-800 text-xs font-black px-3 py-1 rounded-full border border-amber-200 animate-pulse">
                                  <Clock size={12} />
                                  {lang === 'fr' ? 'En attente de révision' : 'قيد مراجعة الإدارة'}
                                </span>
                              )}
                              {isApproved && (
                                <span className="inline-flex items-center gap-1.5 bg-emerald-100 text-emerald-800 text-xs font-black px-3 py-1 rounded-full border border-emerald-200">
                                  <CheckCircle2 size={12} />
                                  {lang === 'fr' ? 'Approuvée' : 'تمت الموافقة'}
                                </span>
                              )}
                              {isRejected && (
                                <span className="inline-flex items-center gap-1.5 bg-rose-100 text-rose-800 text-xs font-black px-3 py-1 rounded-full border border-rose-200">
                                  <XCircle size={12} />
                                  {lang === 'fr' ? 'Rejetée' : 'مرفوضة'}
                                </span>
                              )}
                            </div>
                          </div>

                          {/* Comparison Grid: Current vs Requested */}
                          <div className="my-4 overflow-hidden rounded-2xl border border-slate-200 bg-white">
                            <table className="w-full text-xs text-left md:rtl:text-right">
                              <thead>
                                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-extrabold uppercase">
                                  <th className="py-2.5 px-3.5 w-1/4">{lang === 'fr' ? 'Champ' : 'الحقل'}</th>
                                  <th className="py-2.5 px-3.5 w-3/8 text-slate-400">{lang === 'fr' ? 'Valeur Actuelle' : 'البيانات الحالية'}</th>
                                  <th className="py-2.5 px-3.5 w-3/8 text-brand-dark">{lang === 'fr' ? 'Nouvelle Valeur Demandée' : 'التعديل المطلوب'}</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {/* Name */}
                                <tr className={nameChanged ? 'bg-amber-50/40' : ''}>
                                  <td className="py-2 px-3.5 font-bold text-slate-700">{getTranslation(lang, 'name')}</td>
                                  <td className="py-2 px-3.5 text-slate-500">{req.currentData?.name || '—'}</td>
                                  <td className="py-2 px-3.5">
                                    <span className={`font-bold ${nameChanged ? 'text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200' : 'text-slate-800'}`}>
                                      {req.requestedChanges.name}
                                    </span>
                                  </td>
                                </tr>
                                {/* Email */}
                                <tr className={emailChanged ? 'bg-amber-50/40' : ''}>
                                  <td className="py-2 px-3.5 font-bold text-slate-700">{lang === 'fr' ? 'Email' : 'البريد الإلكتروني'}</td>
                                  <td className="py-2 px-3.5 text-slate-500 font-mono">{currentEmail || '—'}</td>
                                  <td className="py-2 px-3.5">
                                    <span className={`font-bold font-mono ${emailChanged ? 'text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200' : 'text-slate-800'}`}>
                                      {requestedEmail || '—'}
                                    </span>
                                  </td>
                                </tr>
                                {/* Phone */}
                                <tr className={phoneChanged ? 'bg-amber-50/40' : ''}>
                                  <td className="py-2 px-3.5 font-bold text-slate-700">{getTranslation(lang, 'phone')}</td>
                                  <td className="py-2 px-3.5 text-slate-500">{req.currentData?.phone || '—'}</td>
                                  <td className="py-2 px-3.5">
                                    <span className={`font-bold ${phoneChanged ? 'text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200' : 'text-slate-800'}`}>
                                      {req.requestedChanges.phone}
                                    </span>
                                  </td>
                                </tr>
                                {/* Clinic */}
                                <tr className={clinicChanged ? 'bg-amber-50/40' : ''}>
                                  <td className="py-2 px-3.5 font-bold text-slate-700">{getTranslation(lang, 'clinicName')}</td>
                                  <td className="py-2 px-3.5 text-slate-500">{req.currentData?.clinicName || '—'}</td>
                                  <td className="py-2 px-3.5">
                                    <span className={`font-bold ${clinicChanged ? 'text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200' : 'text-slate-800'}`}>
                                      {req.requestedChanges.clinicName}
                                    </span>
                                  </td>
                                </tr>
                                {/* Location */}
                                <tr className={locationChanged ? 'bg-amber-50/40' : ''}>
                                  <td className="py-2 px-3.5 font-bold text-slate-700">{getTranslation(lang, 'location')}</td>
                                  <td className="py-2 px-3.5 text-slate-500">{req.currentData?.location || '—'}</td>
                                  <td className="py-2 px-3.5">
                                    <span className={`font-bold ${locationChanged ? 'text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200' : 'text-slate-800'}`}>
                                      {req.requestedChanges.location}
                                    </span>
                                  </td>
                                </tr>
                              </tbody>
                            </table>
                          </div>

                          {/* Rejection / Reviewer Notes */}
                          {req.rejectionReason && (
                            <div className="bg-rose-50 border border-rose-200 text-rose-800 p-3 rounded-xl text-xs mb-3">
                              <span className="font-bold">{lang === 'fr' ? 'Motif du refus :' : 'سبب الرفض :'} </span>
                              <span>{req.rejectionReason}</span>
                            </div>
                          )}

                          {req.reviewedBy && (
                            <p className="text-[11px] text-slate-400 mb-3 font-medium">
                              {lang === 'fr' ? 'Traité par :' : 'تمت المعالجة بواسطة :'} <span className="font-bold text-slate-600">{req.reviewedByName || req.reviewedBy}</span>
                              {req.reviewedAt && ` • ${new Date(req.reviewedAt).toLocaleString(lang === 'fr' ? 'fr-FR' : 'ar-DZ')}`}
                            </p>
                          )}

                          {/* Action Buttons for Pending Requests */}
                          {isPending && (
                            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
                              <button
                                onClick={() => handleApproveProfileRequest(req)}
                                disabled={processingProfileRequestId === req.id}
                                className="flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs px-4 py-2 rounded-xl transition-all shadow-xs cursor-pointer disabled:opacity-50"
                              >
                                <Check size={14} />
                                <span>{lang === 'fr' ? 'Accepter & Mettre à jour' : 'الموافقة وتحديث الحساب'}</span>
                              </button>

                              <button
                                onClick={() => {
                                  setRejectingRequest(req);
                                  setRejectionReasonText('');
                                }}
                                disabled={processingProfileRequestId === req.id}
                                className="flex items-center gap-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-bold text-xs px-4 py-2 rounded-xl transition-all cursor-pointer disabled:opacity-50"
                              >
                                <X size={14} />
                                <span>{lang === 'fr' ? 'Rejeter la demande' : 'رفض الطلب'}</span>
                              </button>
                            </div>
                          )}

                          {/* Action Button for Approved Requests: Re-sync across all pages (Client Situation, Orders, Returns, Messages) */}
                          {isApproved && (
                            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
                              <button
                                type="button"
                                onClick={() => handleResyncApprovedProfileRequest(req)}
                                disabled={processingProfileRequestId === req.id}
                                className="flex items-center gap-1.5 bg-sky-50 hover:bg-sky-100 text-sky-700 border border-sky-200 font-extrabold text-xs px-3.5 py-2 rounded-xl transition-all cursor-pointer disabled:opacity-50"
                              >
                                <RefreshCw size={13} className={processingProfileRequestId === req.id ? 'animate-spin' : ''} />
                                <span>
                                  {lang === 'fr'
                                    ? 'Synchroniser ces infos sur toutes les pages'
                                    : 'مزامنة هذه البيانات في كل الصفحات (وضعية الزبون، الطلبيات، الفواتير)'}
                                </span>
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
          )}

        </div>
      )}

      {/* Reject Request Reason Modal */}
      {rejectingRequest && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl w-full max-w-md shadow-2xl border border-slate-100 overflow-hidden" dir={isRtl ? 'rtl' : 'ltr'}>
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 bg-rose-50/50">
              <h3 className="font-extrabold text-rose-800 text-base flex items-center gap-2">
                <XCircle size={18} className="text-rose-600" />
                {lang === 'fr' ? 'Refuser la demande de modification' : 'رفض طلب تعديل الملف الشخصي'}
              </h3>
              <button
                onClick={() => setRejectingRequest(null)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 transition-colors"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-6 space-y-4">
              <p className="text-xs text-slate-600 font-medium leading-relaxed">
                {lang === 'fr'
                  ? `Vous êtes sur le point de rejeter la demande de modification pour le Dr. ${rejectingRequest.doctorName}.`
                  : `أنت على وشك رفض طلب تعديل البيانات المقدم من الطبيب ${rejectingRequest.doctorName}.`}
              </p>

              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-700">
                  {lang === 'fr' ? 'Motif du refus (optionnel) :' : 'سبب الرفض الموجه للطبيب (اختياري) :'}
                </label>
                <textarea
                  value={rejectionReasonText}
                  onChange={(e) => setRejectionReasonText(e.target.value)}
                  placeholder={lang === 'fr' ? 'Ex: Coordonnées de localisation imprécises...' : 'مثال: يرجى كتابة عنوان العيادة بدقة أو رقم هاتف متاح...'}
                  rows={3}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl p-3 text-xs focus:outline-hidden focus:border-rose-400 resize-none font-medium text-slate-800"
                />
              </div>

              <div className="flex gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setRejectingRequest(null)}
                  className="flex-1 px-4 py-2.5 rounded-xl font-bold text-xs text-slate-600 bg-slate-100 hover:bg-slate-200 transition-colors cursor-pointer"
                >
                  {lang === 'fr' ? 'Annuler' : 'إلغاء'}
                </button>
                <button
                  type="button"
                  onClick={handleConfirmRejectProfileRequest}
                  disabled={processingProfileRequestId === rejectingRequest.id}
                  className="flex-1 px-4 py-2.5 rounded-xl font-bold text-xs text-white bg-rose-600 hover:bg-rose-700 transition-colors cursor-pointer shadow-xs disabled:opacity-50"
                >
                  {processingProfileRequestId === rejectingRequest.id ? (
                    <span>{lang === 'fr' ? 'En cours...' : 'جاري الرفض...'}</span>
                  ) : (
                    <span>{lang === 'fr' ? 'Confirmer le rejet' : 'تأكيد الرفض'}</span>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Direct Doctor Profile Edit Modal (Syncs Everywhere) */}
      {editingDoctorProfile && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-3xl w-full max-w-md shadow-2xl border border-slate-100 overflow-hidden max-h-[92vh] flex flex-col my-auto" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 bg-slate-50 shrink-0">
              <h3 className="font-extrabold text-slate-800 text-sm md:text-base flex items-center gap-2">
                <Pencil size={17} className="text-brand-cyan" />
                <span>
                  {lang === 'fr'
                    ? 'Modifier & Synchroniser le Profil Médecin'
                    : 'تعديل بيانات وكلمة مرور الطبيب'}
                </span>
              </h3>
              <button
                type="button"
                onClick={() => setEditingDoctorProfile(null)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-200/60 transition-colors cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveDirectDoctorEdit} className="p-6 space-y-3.5 overflow-y-auto flex-1">
              <p className="text-[11px] bg-sky-50 border border-sky-200 text-sky-800 rounded-xl p-2.5 font-semibold">
                {lang === 'fr'
                  ? 'Les modifications seront automatiquement appliquées sur toutes les pages : Situation client, Commandes, Factures, Retours et Messages.'
                  : 'سيتم تطبيق التعديلات تلقائياً في كل الصفحات: وضعية الزبون، الطلبيات، الفواتير، المرتجعات والرسائل.'}
              </p>

              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">{getTranslation(lang, 'name')}</label>
                <input
                  type="text"
                  required
                  value={editDocName}
                  onChange={(e) => setEditDocName(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3.5 text-sm font-bold text-slate-900 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">{lang === 'fr' ? 'Email' : 'البريد الإلكتروني'}</label>
                <input
                  type="email"
                  value={editDocEmail}
                  onChange={(e) => setEditDocEmail(e.target.value)}
                  dir="ltr"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3.5 text-sm font-mono font-bold text-slate-900 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">{getTranslation(lang, 'phone')}</label>
                <input
                  type="text"
                  value={editDocPhone}
                  onChange={(e) => setEditDocPhone(e.target.value)}
                  dir="ltr"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3.5 text-sm font-mono font-bold text-slate-900 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">{getTranslation(lang, 'clinicName')}</label>
                <input
                  type="text"
                  value={editDocClinic}
                  onChange={(e) => setEditDocClinic(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3.5 text-sm font-bold text-slate-900 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">{getTranslation(lang, 'location')}</label>
                <input
                  type="text"
                  value={editDocLocation}
                  onChange={(e) => setEditDocLocation(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3.5 text-sm font-bold text-slate-900 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>

              {/* Change Doctor Password Section */}
              <div className="p-3.5 bg-amber-50/70 border border-amber-200/80 rounded-2xl space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-black text-amber-950 flex items-center gap-1.5">
                    <Key size={14} className="text-amber-600" />
                    <span>
                      {lang === 'fr'
                        ? 'Nouveau mot de passe (optionnel)'
                        : 'تغيير كلمة مرور الحساب (اختياري)'}
                    </span>
                  </label>
                  <button
                    type="button"
                    onClick={handleGenerateDoctorPassword}
                    className="text-[11px] font-black text-amber-800 bg-amber-100 hover:bg-amber-200 px-2.5 py-1 rounded-lg transition-colors cursor-pointer"
                  >
                    {lang === 'fr' ? 'Générer' : 'توليد تلقائي'}
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  <div className="relative flex-1">
                    <input
                      type={showEditDocPassword ? 'text' : 'password'}
                      value={editDocNewPassword}
                      onChange={(e) => setEditDocNewPassword(e.target.value)}
                      placeholder={
                        lang === 'fr'
                          ? 'Laisser vide pour ne pas changer (min. 6 car.)'
                          : 'اتركه فارغاً للإبقاء على الحالية (6 أحرف فأكثر)'
                      }
                      dir="ltr"
                      autoComplete="new-password"
                      className="w-full bg-white border border-amber-200 rounded-xl py-2.5 px-3.5 text-sm font-mono font-bold text-slate-900 focus:outline-hidden focus:border-amber-500"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowEditDocPassword((v) => !v)}
                    className="p-2.5 bg-white border border-amber-200 hover:bg-amber-100 text-slate-600 rounded-xl transition-colors cursor-pointer"
                    title={lang === 'fr' ? 'Afficher / Masquer' : 'إظهار / إخفاء'}
                  >
                    {showEditDocPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                  {editDocNewPassword && (
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(editDocNewPassword);
                        alert(lang === 'fr' ? 'Mot de passe copié !' : 'تم نسخ كلمة المرور!', 'success');
                      }}
                      className="p-2.5 bg-white border border-amber-200 hover:bg-amber-100 text-amber-700 rounded-xl transition-colors cursor-pointer"
                      title={lang === 'fr' ? 'Copier' : 'نسخ كلمة المرور'}
                    >
                      <Copy size={15} />
                    </button>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <p className="text-[10px] text-amber-800 font-medium leading-snug">
                    {lang === 'fr'
                      ? 'La nouvelle clé remplace immédiatement l’ancien mot de passe et conserve toutes les commandes du médecin.'
                      : 'تحل كلمة المرور الجديدة محل القديمة فوراً مع الحفاظ على جميع طلبيات ومعاملات الطبيب.'}
                  </p>
                  <button
                    type="button"
                    onClick={handleSendResetEmailToDoctor}
                    disabled={sendingResetEmail || !(editDocEmail || editingDoctorProfile?.email)}
                    className="shrink-0 inline-flex items-center gap-1 text-[10px] font-black text-sky-700 bg-white hover:bg-sky-50 border border-sky-200 px-2.5 py-1.5 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                    title={lang === 'fr' ? 'Envoyer un lien de réinitialisation par email' : 'إرسال رابط إعادة التعيين عبر البريد'}
                  >
                    <Mail size={12} />
                    <span>{sendingResetEmail ? '...' : (lang === 'fr' ? 'Lien email' : 'رابط بالبريد')}</span>
                  </button>
                </div>
              </div>

              <div className="flex gap-2.5 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setEditingDoctorProfile(null)}
                  className="flex-1 py-2.5 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs cursor-pointer"
                >
                  {lang === 'fr' ? 'Annuler' : 'إلغاء'}
                </button>
                <button
                  type="submit"
                  disabled={savingDoctorEdit}
                  className="flex-1 py-2.5 px-4 rounded-xl bg-brand-cyan hover:bg-brand-cyan/90 text-white font-black text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {savingDoctorEdit ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />}
                  <span>{lang === 'fr' ? 'Enregistrer & Synchroniser' : 'حفظ ومزامنة في كل الصفحات'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 1c. Client account statement */}
      {activeSubTab === 'clientSituation' && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs">
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <ClientSituationView
              lang={lang}
              usersList={usersList}
              ordersList={ordersList}
              paymentsList={paymentsList}
              returnsList={returnsList}
              onPrintInvoice={onPrintInvoice}
              onEditDoctor={currentUser.role !== 'commercial' ? handleOpenEditDoctorModal : undefined}
              currentUser={currentUser}
              shopInfo={shopInfo}
            />
          </Suspense>
        </div>
      )}

      {/* 2. Debts and payments Monitor */}
      {activeSubTab === 'debts' && (() => {
        const filteredOrders = ordersList.filter((order) => {
          // 1. Payment status filter
          if (orderPaymentFilter === 'unpaid' && order.remainingBalance <= 0) return false;
          if (orderPaymentFilter === 'paid' && order.remainingBalance > 0) return false;

          // 2. Search query filter (Doctor, Clinic, Order ID)
          if (orderSearchQuery) {
            const queryLower = orderSearchQuery.toLowerCase();
            const matchName = order.doctorName.toLowerCase().includes(queryLower);
            const matchClinic = order.doctorClinic.toLowerCase().includes(queryLower);
            const matchId = order.id.toLowerCase().includes(queryLower);
            return matchName || matchClinic || matchId;
          }

          return true;
        });

        return (
          <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs space-y-6 animate-fade-in">
            <div className="border-b border-slate-50 pb-4">
              <h3 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
                <DollarSign size={20} className="text-brand-cyan" />
                {lang === 'fr' ? 'Suivi du Crédit et des Règlements' : 'متابعة الديون والتحصيلات'}
              </h3>
              <p className="text-xs text-slate-400 mt-1">
                {lang === 'fr'
                  ? 'Supervisez l\'état financier des praticiens et enregistrez les paiements partiels.'
                  : 'راقب المبالغ المتبقية على العيادات وسجل الدفعات المقبوضة.'}
              </p>
            </div>

            {/* Filter Bar with Search & Export to CSV */}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 bg-slate-50 p-4 rounded-2xl border border-slate-100/80">
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 flex-1 max-w-2xl">
                <div className="relative flex-1">
                  <input
                    type="text"
                    value={orderSearchQuery}
                    onChange={(e) => setOrderSearchQuery(e.target.value)}
                    placeholder={lang === 'fr' ? 'Rechercher un médecin, clinique ou ID...' : 'بحث عن طبيب، عيادة، أو رقم الطلب...'}
                    className="w-full bg-white border border-slate-200 rounded-xl py-2 px-3.5 text-sm focus:outline-hidden focus:border-brand-cyan placeholder:text-slate-400 font-medium text-slate-800"
                  />
                </div>

                <div className="flex bg-white border border-slate-200 rounded-xl p-0.5 shadow-2xs shrink-0">
                  <button
                    type="button"
                    onClick={() => setOrderPaymentFilter('all')}
                    className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-all cursor-pointer ${orderPaymentFilter === 'all'
                        ? 'bg-brand-cyan text-white shadow-2xs'
                        : 'text-slate-500 hover:text-slate-800'
                      }`}
                  >
                    {lang === 'fr' ? 'Tous' : 'الكل'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setOrderPaymentFilter('unpaid')}
                    className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-all cursor-pointer ${orderPaymentFilter === 'unpaid'
                        ? 'bg-brand-cyan text-white shadow-2xs'
                        : 'text-slate-500 hover:text-slate-800'
                      }`}
                  >
                    {lang === 'fr' ? 'Crédits' : 'الديون'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setOrderPaymentFilter('paid')}
                    className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-all cursor-pointer ${orderPaymentFilter === 'paid'
                        ? 'bg-brand-cyan text-white shadow-2xs'
                        : 'text-slate-500 hover:text-slate-800'
                      }`}
                  >
                    {lang === 'fr' ? 'Payés' : 'المسددة'}
                  </button>
                </div>
              </div>

              <button
                type="button"
                onClick={() => handleExportCSV(filteredOrders)}
                disabled={filteredOrders.length === 0}
                className="flex items-center justify-center gap-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-extrabold text-xs py-2.5 px-4 rounded-xl transition-all shadow-sm cursor-pointer border border-emerald-700 shrink-0"
                title={lang === 'fr' ? 'Exporter au format CSV' : 'تصدير بصيغة CSV'}
              >
                <FileSpreadsheet size={16} />
                <span>{lang === 'fr' ? 'Exporter en CSV' : 'تصدير إلى CSV'}</span>
              </button>
            </div>

            {filteredOrders.length === 0 ? (
              <div className="text-center py-12 text-slate-400 font-semibold text-sm bg-slate-50/50 rounded-2xl border border-dashed border-slate-200">
                {lang === 'fr'
                  ? 'Aucune commande ne correspond à vos filtres.'
                  : 'لم يتم العثور على أي طلبات تطابق خيارات البحث.'}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left md:rtl:text-right border-collapse min-w-[700px]">
                  <thead>
                    <tr className="text-xs font-extrabold text-slate-400 uppercase border-b border-slate-100 pb-3">
                      <th className="pb-3">{lang === 'fr' ? 'Médecin / Cabinet' : 'الطبيب / العيادة'}</th>
                      <th className="pb-3">{getTranslation(lang, 'orderId')}</th>
                      <th className="pb-3">{getTranslation(lang, 'status')}</th>
                      <th className="pb-3">{getTranslation(lang, 'deadline')}</th>
                      <th className="pb-3">{getTranslation(lang, 'total')}</th>
                      <th className="pb-3">{getTranslation(lang, 'paidAmount')}</th>
                      <th className="pb-3">{getTranslation(lang, 'remainingBalance')}</th>
                      <th className="pb-3 text-right">{getTranslation(lang, 'actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-50 text-sm">
                    {filteredOrders.map((order) => {
                      const orderDocProfile = usersList.find((u) => u.uid === order.userId);
                      const extraDays = orderDocProfile?.extraGraceDays || 0;
                      const deadlineDateObj = new Date(order.deadlineDate);
                      if (extraDays > 0) {
                        deadlineDateObj.setDate(deadlineDateObj.getDate() + extraDays);
                      }
                      const isOverdue = order.paymentMethod !== 'cash' && new Date() > deadlineDateObj;
                      return (
                        <tr key={order.id} className="hover:bg-slate-50/50 transition-colors">
                          <td className="py-4">
                            <p className="font-bold text-slate-900">{orderDocProfile?.name || order.doctorName}</p>
                            <p className="text-xs text-slate-400">{orderDocProfile?.clinicName || order.doctorClinic}</p>
                            {extraDays > 0 && (
                              <span className="inline-block mt-0.5 text-[10px] font-extrabold text-blue-700 bg-blue-50 px-1.5 py-0.2 rounded border border-blue-200">
                                {lang === 'fr' ? `+${extraDays}j de grâce` : `+${extraDays} أيام مهلة`}
                              </span>
                            )}
                          </td>
                          <td className="py-4">
                            <p className="font-mono font-bold">#{order.id ? order.id.slice(-6).toUpperCase() : 'UNKNOWN'}</p>
                            <p className="text-[10px] text-slate-400 font-semibold mt-0.5">
                              {order.paymentMethod === 'cash'
                                ? (lang === 'fr' ? 'Comptant (COD)' : 'نقدي عند الاستلام')
                                : (lang === 'fr' ? 'Crédit' : 'آجل (دين)')}
                            </p>
                          </td>
                          <td className="py-4">
                            <span className={`px-2.5 py-1 rounded-full text-xs font-extrabold tracking-wide uppercase ${order.status === 'delivered'
                                ? 'bg-emerald-50 text-emerald-600'
                                : order.status === 'cancelled'
                                  ? 'bg-rose-50 text-rose-600'
                                  : 'bg-brand-cyan/10 text-brand-cyan'
                              }`}>
                              {getTranslation(lang, `status_${order.status}` as any)}
                            </span>
                            {order.cancelledByName && (
                              <p className="text-[10px] text-rose-500 mt-1">
                                {lang === 'fr' ? 'Annulé par' : 'ألغاه'}: {order.cancelledByName}
                              </p>
                            )}
                          </td>
                          <td className="py-4">
                            {order.paymentMethod === 'cash' ? (
                              <span className="text-xs font-extrabold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-lg">
                                {lang === 'fr' ? 'À la livraison' : 'عند التوصيل'}
                              </span>
                            ) : (
                              <span className={`text-xs font-bold ${isOverdue ? 'text-rose-600 bg-rose-50 px-2 py-0.5 rounded-lg' : 'text-slate-600'}`}>
                                {deadlineDateObj.toLocaleDateString(lang === 'fr' ? 'fr-FR' : 'ar-DZ')}
                                {isOverdue && ' (' + getTranslation(lang, 'overdueBadge') + ')'}
                              </span>
                            )}
                          </td>
                          <td className="py-4 font-extrabold">{formatPrice(order.totalAfterDiscount)}</td>
                          <td className="py-4 text-emerald-600 font-bold">{formatPrice(order.paidAmount)}</td>
                          <td className="py-4 text-rose-600 font-black">{formatPrice(order.remainingBalance)}</td>
                          <td className="py-4 text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              {orderDocProfile && currentUser.role !== 'commercial' && (
                                <button
                                  onClick={() => {
                                    setSelectedDoctorForGrace(orderDocProfile);
                                    setGraceDaysInput(orderDocProfile.extraGraceDays || 0);
                                    setExtendUnpaidOrders(true);
                                  }}
                                  className="p-1.5 text-slate-400 hover:text-amber-600 hover:bg-amber-50 rounded-lg transition-colors cursor-pointer"
                                  title={lang === 'fr' ? 'Prolonger la grâce du médecin' : 'تمديد مهلة الدين للطبيب'}
                                >
                                  <Clock size={14} />
                                </button>
                              )}
                              {/* View Details + Yalidine button */}
                              <button
                                onClick={() => setSelectedOrderForDetail(order)}
                                className="p-1.5 text-slate-400 hover:text-brand-cyan hover:bg-brand-cyan/10 rounded-lg transition-colors"
                                title={lang === 'fr' ? 'Détails & Yalidine' : 'التفاصيل ويالدين'}
                              >
                                <Truck size={14} />
                              </button>
                              <button
                                onClick={() => onPrintInvoice(order)}
                                className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                                title={lang === 'fr' ? 'Imprimer Facture' : 'طباعة الفاتورة'}
                              >
                                <FileText size={14} />
                              </button>
                              {currentUser.role !== 'commercial' && (
                                <button
                                  onClick={() => {
                                    setSelectedOrderForEditPayment(order);
                                    setEditOrderPaidAmount(order.paidAmount || 0);
                                  }}
                                  className="p-1.5 text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors cursor-pointer"
                                  title={lang === 'fr' ? 'Modifier le montant payé' : 'تعديل المبلغ المدفوع'}
                                >
                                  <Pencil size={14} />
                                </button>
                              )}
                              {canDeleteCancelledOrders && order.status === 'cancelled' && (
                                <button
                                  type="button"
                                  onClick={() => handleDeleteCancelledOrder(order)}
                                  disabled={deletingOrderId === order.id}
                                  className="p-1.5 text-rose-500 hover:text-white hover:bg-rose-600 bg-rose-50 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                                  title={lang === 'fr' ? 'Supprimer définitivement cette commande annulée' : 'حذف الطلبية الملغاة نهائياً'}
                                >
                                  {deletingOrderId === order.id ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                                </button>
                              )}
                              {order.remainingBalance > 0 ? (
                                <button
                                  onClick={() => setSelectedOrderForPayment(order)}
                                  className="bg-brand-cyan/10 text-brand-cyan hover:bg-brand-cyan hover:text-white font-bold text-xs py-1.5 px-3 rounded-lg transition-all"
                                >
                                  {getTranslation(lang, 'registerPayment')}
                                </button>
                              ) : (
                                <span className="text-emerald-600 font-bold text-xs bg-emerald-50 px-2.5 py-1 rounded-lg">
                                  {lang === 'fr' ? 'Payé' : 'مسدد'}
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })()}

      {/* 3. Product Inventory & Stock levels */}
      {activeSubTab === 'inventory' && (
        <div className="space-y-6">
          {/* Alerts Row */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Low stock indicators */}
            <div className="bg-amber-50/50 border border-amber-100 p-5 rounded-2xl">
              <h4 className="font-extrabold text-amber-800 text-sm flex items-center gap-1.5 mb-2">
                <AlertTriangle size={16} />
                {getTranslation(lang, 'lowStock')} ({lowStockProducts.length})
              </h4>
              <p className="text-xs text-amber-700 leading-relaxed">
                {lang === 'fr'
                  ? 'Ces produits ont atteint ou dépassé le seuil minimum de stock.'
                  : 'لقد قاربت هذه المواد على النفاد وهي تحت حد التنبيه.'}
              </p>
              {lowStockProducts.length > 0 && (
                <div className="mt-3 max-h-24 overflow-y-auto space-y-1 text-xs">
                  {lowStockProducts.map((p) => (
                    <div key={p.id} className="flex justify-between text-amber-900 bg-white/70 p-1.5 rounded-lg border border-amber-100/50">
                      <span className="font-bold truncate max-w-[200px]">{p.name}</span>
                      <span className="font-black">Stock: {p.stock}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Expiry alerts */}
            <div className="bg-rose-50/50 border border-rose-100 p-5 rounded-2xl">
              <h4 className="font-extrabold text-rose-800 text-sm flex items-center gap-1.5 mb-2">
                <Calendar size={16} />
                {getTranslation(lang, 'expiryAlerts')} ({expiringProducts.length})
              </h4>
              <p className="text-xs text-rose-700 leading-relaxed">
                {lang === 'fr'
                  ? 'Consommables ou produits de désinfection arrivant à expiration sous 90 jours.'
                  : 'مستلزمات ومواد تعقيم تنتهي صلاحيتها في غضون الـ 90 يومًا القادمة.'}
              </p>
              {expiringProducts.length > 0 && (
                <div className="mt-3 max-h-24 overflow-y-auto space-y-1 text-xs">
                  {expiringProducts.map((p) => (
                    <div key={p.id} className="flex justify-between text-rose-900 bg-white/70 p-1.5 rounded-lg border border-rose-100/50">
                      <span className="font-bold truncate max-w-[200px]">{p.name}</span>
                      <span className="font-black text-rose-600">{p.expiryDate}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Expiry Date Scanner & Warnings Utility */}
          <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
            <ExpiryScanner
              lang={lang}
              productsList={productsList}
              onRefreshData={onRefreshData}
            />
          </Suspense>

          {showImportModal && (
            <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 className="animate-spin text-slate-400" size={32} /></div>}>
              <ExcelImporter
                lang={lang}
                existingProducts={productsList}
                onImportComplete={onRefreshData}
                onClose={() => setShowImportModal(false)}
              />
            </Suspense>
          )}

          {/* Standard product inventory listing */}
          <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-50 pb-4">
              <div>
                <h3 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
                  <Package size={20} className="text-brand-cyan" />
                  {getTranslation(lang, 'inventory')}
                </h3>
              </div>
              <div className="flex flex-wrap gap-2.5 items-center">
                <div className="relative">
                  <input
                    type="text"
                    placeholder={lang === 'fr' ? 'Rechercher...' : 'بحث...'}
                    value={productSearchQuery}
                    onChange={(e) => setProductSearchQuery(e.target.value)}
                    className="pl-9 pr-3 py-2 text-xs font-bold border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-brand-cyan/20 focus:border-brand-cyan w-48 md:w-64"
                  />
                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                </div>
                <button
                  onClick={() => setShowImportModal(true)}
                  className="bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs py-2 px-3.5 rounded-xl transition-all flex items-center gap-1.5 shadow-xs border border-slate-200"
                >
                  <FileSpreadsheet size={14} className="text-teal-600" />
                  {lang === 'fr' ? 'Importer Produits (Excel)' : 'استيراد منتجات (إكسل)'}
                </button>
                {selectedProducts.size > 0 && (
                  <button
                    onClick={handleDeleteMultipleProducts}
                    disabled={loading}
                    className="bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs py-2 px-3.5 rounded-xl transition-all flex items-center gap-1.5 shadow-xs disabled:opacity-50"
                  >
                    <Trash2 size={14} />
                    {lang === 'fr' ? `Supprimer (${selectedProducts.size})` : `حذف (${selectedProducts.size})`}
                  </button>
                )}
                <button
                  onClick={() => handleOpenProductForm()}
                  className="bg-brand-cyan text-white font-bold text-xs py-2 px-3.5 rounded-xl hover:bg-brand-cyan/90 transition-all flex items-center gap-1.5 shadow-xs"
                >
                  <Plus size={14} />
                  {getTranslation(lang, 'addNewProduct')}
                </button>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left md:rtl:text-right border-collapse text-sm min-w-[650px]">
                <thead>
                  <tr className="text-xs font-extrabold text-slate-400 uppercase border-b border-slate-100 pb-3">
                    <th className="pb-3 w-10">
                      <input
                        type="checkbox"
                        checked={selectedProducts.size === filteredProducts.length && filteredProducts.length > 0}
                        onChange={toggleAllProducts}
                        className="w-4 h-4 rounded border-slate-300 text-brand-cyan focus:ring-brand-cyan"
                      />
                    </th>
                    <th className="pb-3">{lang === 'fr' ? 'Produit' : 'المنتج'}</th>
                    <th className="pb-3">{getTranslation(lang, 'categories')}</th>
                    <th className="pb-3">{lang === 'fr' ? 'Prix Brut' : 'السعر الإجمالي'}</th>
                    <th className="pb-3">{lang === 'fr' ? 'Remise' : 'تخفيض'}</th>
                    <th className="pb-3">{lang === 'fr' ? 'Marge' : 'الفائدة'}</th>
                    <th className="pb-3">Stock</th>
                    <th className="pb-3">{getTranslation(lang, 'expiryDate')}</th>
                    <th className="pb-3 text-right">{getTranslation(lang, 'actions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {filteredProducts.map((p) => {
                    const isLow = p.stock <= (p.lowStockAlert || 5);
                    return (
                      <tr key={p.id} className={`hover:bg-slate-50/50 transition-colors ${selectedProducts.has(p.id) ? 'bg-brand-cyan/5' : ''}`}>
                        <td className="py-3">
                          <input
                            type="checkbox"
                            checked={selectedProducts.has(p.id)}
                            onChange={() => toggleProductSelection(p.id)}
                            className="w-4 h-4 rounded border-slate-300 text-brand-cyan focus:ring-brand-cyan"
                          />
                        </td>
                        <td className="py-3 font-bold text-slate-800">{p.name}</td>
                        <td className="py-3 text-slate-500 text-xs font-bold">{p.category}</td>
                        <td className="py-3 font-extrabold">{p.price > 0 ? formatPrice(p.price) : '-'}</td>
                        <td className="py-3 text-rose-500 font-bold">
                          {p.discountPercent && p.discountPercent > 0 ? `-${p.discountPercent}%` : '-'}
                        </td>
                        <td className="py-3">
                          {(p as any).purchasePrice && (p as any).purchasePrice > 0 ? (
                            <span className={`text-xs font-bold px-2 py-0.5 rounded-lg ${
                              p.price > (p as any).purchasePrice
                                ? 'text-emerald-700 bg-emerald-50'
                                : 'text-rose-600 bg-rose-50'
                            }`}>
                              {p.price > (p as any).purchasePrice
                                ? `+${Math.round(((p.price - (p as any).purchasePrice) / (p as any).purchasePrice) * 100)}%`
                                : `-${Math.round((((p as any).purchasePrice - p.price) / (p as any).purchasePrice) * 100)}%`}
                            </span>
                          ) : <span className="text-slate-300 text-xs">—</span>}
                        </td>
                        <td className="py-3">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleQuickStockUpdate(p, -1)}
                              className="w-6 h-6 rounded-md bg-slate-100 hover:bg-rose-100 hover:text-rose-600 text-slate-600 font-extrabold flex items-center justify-center text-xs transition-colors shrink-0 cursor-pointer"
                              title={lang === 'fr' ? 'Diminuer stock (-1)' : 'إنقاص المخزون (-1)'}
                            >
                              -
                            </button>
                            <span className={`font-black text-xs px-1 ${isLow ? 'text-amber-600' : 'text-slate-800'}`}>
                              {p.stock}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleQuickStockUpdate(p, 1)}
                              className="w-6 h-6 rounded-md bg-slate-100 hover:bg-emerald-100 hover:text-emerald-600 text-slate-600 font-extrabold flex items-center justify-center text-xs transition-colors shrink-0 cursor-pointer"
                              title={lang === 'fr' ? 'Augmenter stock (+1)' : 'زيادة المخزون (+1)'}
                            >
                              +
                            </button>
                            {p.isVariable && (
                              <span className="text-[10px] bg-purple-100 text-purple-700 font-bold px-1.5 py-0.2 rounded-md">
                                {p.variants?.length || 0} variants
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-3 text-xs text-slate-500">{p.expiryDate || '-'}</td>
                        <td className="py-3 text-right">
                          <div className="flex items-center justify-end gap-1">
                            <button
                              onClick={() => onPrintBarcode?.(p)}
                              className="p-1.5 text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors"
                              title={lang === 'fr' ? 'Imprimer le code-barres' : 'طباعة الباركود'}
                            >
                              <Printer size={14} />
                            </button>
                            <button
                              onClick={() => handleOpenProductForm(p)}
                              className="p-1.5 text-slate-400 hover:text-brand-cyan hover:bg-brand-cyan/5 rounded-lg transition-colors"
                              title={lang === 'fr' ? 'Modifier' : 'تعديل'}
                            >
                              <Edit3 size={14} />
                            </button>
                            <button
                              onClick={() => handleDeleteProduct(p)}
                              disabled={loading}
                              className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors disabled:opacity-50"
                              title={lang === 'fr' ? 'Supprimer' : 'حذف'}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* 4. Special doctor discounts */}
      {activeSubTab === 'discounts' && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs space-y-6">
          <div className="border-b border-slate-50 pb-4">
            <h3 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
              <Percent size={20} className="text-brand-cyan" />
              {getTranslation(lang, 'doctorDiscounts')}
            </h3>
            <p className="text-xs text-slate-400 mt-1">
              {lang === 'fr'
                ? 'Attribuez des remises fidélité uniques applicables sur l\'ensemble des commandes de certains médecins.'
                : 'حدد نسب تخفيض دائمة لبعض الأطباء تطبق تلقائياً على فواتيرهم.'}
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* List of Doctors with their discount settings */}
            <div className="space-y-4">
              <h4 className="font-extrabold text-slate-700 text-xs uppercase tracking-wider">
                {lang === 'fr' ? 'Remises par médecin' : 'نسب التخفيض المعتمدة للأطباء'}
              </h4>
              <div className="divide-y divide-slate-100 border border-slate-100 rounded-2xl overflow-hidden max-h-96 overflow-y-auto bg-slate-50/35">
                {approvedDoctors.map((docProfile) => (
                  <div key={docProfile.uid} className="p-4 flex items-center justify-between hover:bg-slate-50 transition-colors">
                    <div>
                      <p className="font-bold text-slate-800 text-sm">{docProfile.name}</p>
                      <p className="text-xs text-slate-400">{docProfile.clinicName} • {docProfile.location}</p>
                      {docProfile.commercialName && (
                        <p className="text-xs text-brand-cyan font-bold mt-0.5">Commercial: {docProfile.commercialName}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-black bg-rose-50 text-rose-600 px-2 py-1 rounded-lg">
                        {docProfile.discountPercent ? `${docProfile.discountPercent}%` : '0%'}
                      </span>
                      <button
                        onClick={() => {
                          setSelectedDoctorForDiscount(docProfile);
                          setDoctorDiscountPercent(docProfile.discountPercent || 0);
                          setDoctorCommercial(docProfile.commercialName || '');
                          setDoctorAllowCredit(docProfile.allowCreditPayment ?? true);
                        }}
                        className="p-1.5 text-slate-400 hover:text-brand-cyan hover:bg-brand-cyan/5 rounded-lg transition-colors"
                      >
                        <Edit3 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Discount + Commercial Form Editor */}
            {selectedDoctorForDiscount && (
              <div className="bg-slate-50 border border-slate-100 rounded-3xl p-6 space-y-4">
                <h4 className="font-bold text-slate-900 text-base">
                  {lang === 'fr' ? 'Modifier' : 'تعديل'} – {selectedDoctorForDiscount.name}
                </h4>

                <div className="space-y-1">
                  <label className="text-slate-500 font-bold text-xs">{lang === 'fr' ? 'Remise globale (%)' : 'نسبة التخفيض (%)'}</label>
                  <input
                    type="number" min="0" max="100"
                    value={doctorDiscountPercent}
                    onChange={(e) => setDoctorDiscountPercent(Number(e.target.value))}
                    className="w-full bg-white border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-slate-500 font-bold text-xs">{lang === 'fr' ? 'Commercial assigné' : 'المندوب التجاري'}</label>
                  <input
                    type="text"
                    placeholder={lang === 'fr' ? 'Ex: Karim, Sofiane...' : 'مثال: كريم، صوفيان...'}
                    value={doctorCommercial}
                    onChange={(e) => setDoctorCommercial(e.target.value)}
                    className="w-full bg-white border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                  />
                </div>

                {/* Credit Payment Toggle */}
                <div className="flex items-center justify-between p-3 bg-white border border-slate-200 rounded-2xl">
                  <div>
                    <p className="text-sm font-bold text-slate-700">{lang === 'fr' ? 'Autoriser le crédit (15 jours)' : 'السماح بالدفع الآجل (15 يوم)'}</p>
                    <p className="text-[10px] text-slate-400 mt-0.5">{lang === 'fr' ? 'Actif = paiement à crédit autorisé' : 'مفعل = يُسمح بالدفع الآجل'}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDoctorAllowCredit(prev => !prev)}
                    className={`w-12 h-6 rounded-full transition-all relative shrink-0 ${
                      doctorAllowCredit ? 'bg-brand-cyan' : 'bg-slate-200'
                    }`}
                  >
                    <div className={`w-4 h-4 rounded-full bg-white absolute top-1 transition-all shadow-sm ${
                      doctorAllowCredit ? 'right-1' : 'left-1'
                    }`} />
                  </button>
                </div>

                <div className="flex gap-2 pt-2">
                  <button
                    onClick={handleUpdateDoctorDiscount}
                    className="flex-1 bg-brand-cyan text-white font-bold text-xs py-3 px-4 rounded-xl hover:bg-brand-cyan/90 transition-all flex items-center justify-center gap-1.5 shadow-xs"
                  >
                    <Check size={14} />
                    {getTranslation(lang, 'submit')}
                  </button>
                  <button
                    onClick={() => { setSelectedDoctorForDiscount(null); setDoctorDiscountPercent(0); setDoctorCommercial(''); setDoctorAllowCredit(true); }}
                    className="bg-white text-slate-500 border border-slate-200 text-xs font-bold py-3 px-4 rounded-xl hover:bg-slate-50 transition-all"
                  >
                    {lang === 'fr' ? 'Annuler' : 'إلغاء'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* --- DIALOGS & OVERLAYS --- */}

      {/* 5. Shop Settings Panel */}
      {activeSubTab === 'settings' && (
        <div className="space-y-8">
          {/* Cloud Image Migration Card (Super Performance Booster) */}
          <div className="bg-gradient-to-r from-sky-500/5 via-cyan-500/10 to-teal-500/5 p-6 md:p-8 rounded-3xl border border-cyan-200/60 dark:border-cyan-800/40 shadow-xs space-y-5">
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div className="space-y-1 max-w-2xl">
                <div className="flex items-center gap-2">
                  <span className="p-2 bg-brand-cyan/10 text-brand-cyan rounded-xl">
                    <Cloud size={22} className="animate-pulse" />
                  </span>
                  <h3 className="text-lg font-black text-slate-900 dark:text-slate-100">
                    {lang === 'fr' ? 'Migration des Images vers le Cloud ⚡' : 'ترقية الصور إلى السحابة السريعة (Cloud Migration) ⚡'}
                  </h3>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed pt-1">
                  {lang === 'fr'
                    ? 'Convertit automatiquement toutes les anciennes images Base64 stockées dans la base en URLs Cloud ultra-rapides. Réduit le poids de la base de 99% et permet un affichage immédiat sans aucun temps d\'attente.'
                    : 'يقوم بنقرة واحدة بتحويل جميع الصور القديمة المخزنة داخل قاعدة البيانات (Base64) إلى روابط سحابية فائقة السرعة (Cloud URLs)، مما يقلل حجم قاعدة البيانات بنسبة 99% ويجعل المنتجات تفتح بشكل فوري تماماً.'}
                </p>
              </div>

              <button
                type="button"
                disabled={isMigratingImages}
                onClick={async () => {
                  const confirmed = await confirm(
                    lang === 'fr'
                      ? 'Voulez-vous lancer la migration de toutes les images de produits vers le Cloud ? Cette opération est automatique et sécurisée.'
                      : 'هل ترغب في بدء تحويل جميع صور المنتجات الحالية إلى روابط سحابية خفيفة؟ العملية آمنة وتلقائية بالكامل.'
                  );
                  if (!confirmed) return;

                  setIsMigratingImages(true);
                  setMigrationProgress({ current: 0, total: 0, currentProduct: '', percentage: 0 });
                  try {
                    const result = await migrateAllProductsToCloud((progress) => {
                      setMigrationProgress(progress);
                    });
                    alert(
                      lang === 'fr'
                        ? `Migration terminée avec succès ! (${result.success} produits migrés, ${result.skipped} déjà optimisés).`
                        : `تمت ترقية الصور بنجاح تام! (تم تحويل ${result.success} منتج، و ${result.skipped} كانت محسنة مسبقاً).`,
                      'success'
                    );
                    onRefreshData();
                  } catch (err: any) {
                    alert(
                      lang === 'fr'
                        ? `Erreur lors de la migration: ${err?.message || 'Erreur inconnue'}`
                        : `حدث خطأ أثناء التحويل: ${err?.message || 'خطأ غير معروف'}`,
                      'error'
                    );
                  } finally {
                    setIsMigratingImages(false);
                    setMigrationProgress(null);
                  }
                }}
                className="bg-brand-cyan hover:bg-brand-cyan/90 text-white font-extrabold text-xs md:text-sm px-6 py-3.5 rounded-2xl shadow-md transition-all cursor-pointer disabled:opacity-50 flex items-center gap-2"
              >
                {isMigratingImages ? (
                  <>
                    <Loader2 className="animate-spin" size={18} />
                    <span>{lang === 'fr' ? 'Migration en cours...' : 'جاري التحويل...'}</span>
                  </>
                ) : (
                  <>
                    <Cloud size={18} />
                    <span>{lang === 'fr' ? 'Démarrer la Migration vers le Cloud' : 'بدء تحويل جميع الصور إلى السحابة'}</span>
                  </>
                )}
              </button>
            </div>

            {/* Real-time Progress Bar */}
            {isMigratingImages && migrationProgress && (
              <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-cyan-100 dark:border-cyan-900/40 space-y-2">
                <div className="flex justify-between items-center text-xs font-bold text-slate-700 dark:text-slate-200">
                  <span className="truncate max-w-md">
                    {lang === 'fr' ? 'En cours: ' : 'جاري معالجة: '}
                    <span className="text-brand-cyan">{migrationProgress.currentProduct}</span>
                  </span>
                  <span>
                    {migrationProgress.current} / {migrationProgress.total} ({migrationProgress.percentage}%)
                  </span>
                </div>
                <div className="w-full bg-slate-100 dark:bg-slate-800 rounded-full h-3 overflow-hidden">
                  <div
                    className="bg-brand-cyan h-3 rounded-full transition-all duration-300"
                    style={{ width: `${migrationProgress.percentage}%` }}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs space-y-6">
          <div className="border-b border-slate-50 pb-4">
            <h3 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
              <Settings size={20} className="text-brand-cyan" />
              {lang === 'fr' ? 'Paramètres de la Boutique' : 'إعدادات المتجر والفاتورة'}
            </h3>
            <p className="text-xs text-slate-400 mt-1">
              {lang === 'fr' ? 'Ces informations apparaissent sur toutes vos factures imprimées.' : 'هذه المعلومات تظهر على جميع فواتيرك المطبوعة.'}
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {[
              { key: 'companyName', label: lang === 'fr' ? 'Nom de la Société' : 'اسم الشركة', placeholder: 'JUST SMILE' },
              { key: 'activity', label: lang === 'fr' ? 'Activité / Secteur' : 'النشاط التجاري', placeholder: 'Vente de consommables et matériel dentaire' },
              { key: 'phone', label: lang === 'fr' ? 'Téléphone' : 'رقم الهاتف', placeholder: '0770821021 / 0780212989' },
              { key: 'email', label: 'Email', placeholder: 'justsmile0169@gmail.com' },
              { key: 'address', label: lang === 'fr' ? 'Adresse Complète' : 'العنوان الكامل', placeholder: 'Algeria, Djelfa' },
              { key: 'nrc', label: 'NRC (Registre du Commerce)', placeholder: '16/00-098544B' },
              { key: 'nif', label: 'NIF (Identifiant Fiscal)', placeholder: '001916019028835' },
              { key: 'nis', label: 'NIS (Numéro Identification Stat.)', placeholder: '00195614098835' },
              { key: 'logoUrl', label: lang === 'fr' ? 'URL du Logo (facultatif)' : 'رابط الشعار (اختياري)', placeholder: '/logo.png' },
            ].map(({ key, label, placeholder }) => (
              <div key={key} className="space-y-1">
                <label className="text-slate-500 font-bold text-xs">{label}</label>
                <input
                  type="text"
                  value={(shopForm as any)[key] ?? ''}
                  onChange={(e) => setShopForm(prev => ({ ...prev, [key]: e.target.value }))}
                  placeholder={placeholder}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-none focus:border-brand-cyan text-sm text-slate-800 placeholder:text-slate-300"
                />
              </div>
            ))}

            <div className="space-y-1">
              <label className="text-slate-500 font-bold text-xs">{lang === 'fr' ? 'Taux TVA (%)' : 'نسبة الضريبة TVA (%)'}</label>
              <input
                type="number" min="0" max="100"
                value={shopForm.tvaRate ?? 19}
                onChange={(e) => setShopForm(prev => ({ ...prev, tvaRate: Number(e.target.value) }))}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-none focus:border-brand-cyan text-sm text-slate-800"
              />
            </div>
          </div>

          {/* Logo Preview */}
          <div className="flex items-center gap-4 bg-slate-50 p-4 rounded-2xl border border-slate-100">
            <img src={getLogoUrl(shopForm.logoUrl)} alt="Logo preview" width={64} height={64} loading="lazy" decoding="async" style={{ aspectRatio: '1 / 1' }} className="h-16 w-16 object-contain rounded-xl border border-slate-200 bg-white p-1 shrink-0" />
            <div>
              <p className="text-xs font-bold text-slate-700">{lang === 'fr' ? 'Aperçu du Logo' : 'معاينة الشعار'}</p>
              <p className="text-xs text-slate-400 mt-0.5">{lang === 'fr' ? 'Visible sur le site, le pied de page et les factures.' : 'يظهر في الموقع والفوتر والفواتير.'}</p>
            </div>
          </div>

          {/* Yalidine Express Integration */}
          <div className="border-t border-slate-100 pt-6 mt-6 space-y-6">
            <div>
              <h4 className="text-sm font-extrabold text-slate-800 flex items-center gap-2">
                <Truck size={18} className="text-brand-cyan" />
                {lang === 'fr' ? 'Intégration Yalidine Express' : 'ربط شركة التوصيل يالدين إكسبريس (Yalidine)'}
              </h4>
              <p className="text-xs text-slate-400 mt-1">
                {lang === 'fr'
                  ? 'Connectez directement votre boutique à Yalidine Express pour générer automatiquement les colis, le suivi et imprimer les bordereaux.'
                  : 'اربط متجرك مباشرة بـ Yalidine لإنشاء الطرود تلقائياً وتتبع الشحنات وطباعة ملصقات الشحن.'}
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="flex items-center justify-between p-3.5 bg-slate-50 rounded-2xl border border-slate-100">
                <div>
                  <p className="text-xs font-bold text-slate-700">
                    {lang === 'fr' ? 'Activer la connexion Yalidine' : 'تفعيل ربط شركة يالدين'}
                  </p>
                  <p className="text-[10px] text-slate-400">
                    {lang === 'fr' ? 'Activer la synchronisation automatique.' : 'تفعيل إرسال الطلبات لشركة الشحن.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setYalidineConfig((prev: any) => ({ ...prev, enabled: !prev.enabled }))}
                  className={`w-11 h-6 rounded-full transition-all relative ${yalidineConfig.enabled ? 'bg-brand-cyan' : 'bg-slate-200'
                    }`}
                >
                  <div
                    className={`w-4 h-4 rounded-full bg-white absolute top-1 transition-all shadow-sm ${yalidineConfig.enabled ? (isRtl ? 'left-1' : 'right-1') : (isRtl ? 'right-1' : 'left-1')
                      }`}
                  />
                </button>
              </div>

              <div className="flex items-center justify-between p-3.5 bg-slate-50 rounded-2xl border border-slate-100">
                <div>
                  <p className="text-xs font-bold text-slate-700">
                    {lang === 'fr' ? 'Mode Simulation / Sandbox' : 'وضع المحاكاة (Sandbox)'}
                  </p>
                  <p className="text-[10px] text-slate-400">
                    {lang === 'fr' ? 'Simule les appels API sans envoyer de colis réels.' : 'محاكاة الطلبات والعمليات دون إرسال شحنات حقيقية.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setYalidineConfig((prev: any) => ({ ...prev, isSandbox: !prev.isSandbox }))}
                  className={`w-11 h-6 rounded-full transition-all relative ${yalidineConfig.isSandbox ? 'bg-amber-500' : 'bg-slate-200'
                    }`}
                >
                  <div
                    className={`w-4 h-4 rounded-full bg-white absolute top-1 transition-all shadow-sm ${yalidineConfig.isSandbox ? (isRtl ? 'left-1' : 'right-1') : (isRtl ? 'right-1' : 'left-1')
                      }`}
                  />
                </button>
              </div>
            </div>

            {yalidineConfig.enabled && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 border border-slate-100 p-4 rounded-2xl bg-slate-50/20">
                <div className="space-y-1">
                  <label className="text-slate-500 font-bold text-xs">API Key</label>
                  <input
                    type="text"
                    value={yalidineConfig.apiKey || ''}
                    onChange={(e) => setYalidineConfig((prev: any) => ({ ...prev, apiKey: e.target.value }))}
                    placeholder="Ex: 87192837198273928172"
                    className="w-full bg-white border border-slate-200 rounded-xl py-3 px-4 focus:outline-none focus:border-brand-cyan text-sm text-slate-800"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-slate-500 font-bold text-xs">API Token</label>
                  <input
                    type="password"
                    value={yalidineConfig.apiToken || ''}
                    onChange={(e) => setYalidineConfig((prev: any) => ({ ...prev, apiToken: e.target.value }))}
                    placeholder="••••••••••••••••"
                    className="w-full bg-white border border-slate-200 rounded-xl py-3 px-4 focus:outline-none focus:border-brand-cyan text-sm text-slate-800"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-slate-500 font-bold text-xs">
                    {lang === 'fr' ? 'Nom de l\'Expéditeur' : 'اسم المرسل'}
                  </label>
                  <input
                    type="text"
                    value={yalidineConfig.senderName || ''}
                    onChange={(e) => setYalidineConfig((prev: any) => ({ ...prev, senderName: e.target.value }))}
                    className="w-full bg-white border border-slate-200 rounded-xl py-3 px-4 focus:outline-none focus:border-brand-cyan text-sm text-slate-800"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-slate-500 font-bold text-xs">
                    {lang === 'fr' ? 'Téléphone de l\'Expéditeur' : 'هاتف المرسل'}
                  </label>
                  <input
                    type="text"
                    value={yalidineConfig.senderPhone || ''}
                    onChange={(e) => setYalidineConfig((prev: any) => ({ ...prev, senderPhone: e.target.value }))}
                    className="w-full bg-white border border-slate-200 rounded-xl py-3 px-4 focus:outline-none focus:border-brand-cyan text-sm text-slate-800"
                  />
                </div>

                <div className="space-y-1 md:col-span-2">
                  <label className="text-slate-500 font-bold text-xs">
                    {lang === 'fr' ? 'Adresse de l\'Expéditeur' : 'عنوان المرسل'}
                  </label>
                  <input
                    type="text"
                    value={yalidineConfig.senderAddress || ''}
                    onChange={(e) => setYalidineConfig((prev: any) => ({ ...prev, senderAddress: e.target.value }))}
                    className="w-full bg-white border border-slate-200 rounded-xl py-3 px-4 focus:outline-none focus:border-brand-cyan text-sm text-slate-800"
                  />
                </div>
              </div>
            )}
          </div>

          <div className="flex justify-end pt-2">
            <button
              onClick={handleSaveShopInfo}
              disabled={shopSaving}
              className="flex items-center gap-2 bg-brand-cyan text-white font-bold px-6 py-3 rounded-xl hover:bg-brand-cyan/90 transition-all shadow-xs disabled:opacity-50"
            >
              {shopSaving ? <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" /> : <Save size={16} />}
              {lang === 'fr' ? 'Sauvegarder les Paramètres' : 'حفظ الإعدادات'}
            </button>
          </div>
        </div>

        {/* Telegram & WhatsApp Order Notifications Manager */}
        <Suspense fallback={
          <div className="bg-white p-8 rounded-3xl border border-slate-100 flex items-center justify-center">
            <Loader2 className="animate-spin text-brand-cyan" size={28} />
          </div>
        }>
          <NotificationSettingsManager
            lang={lang}
            onShowToast={(msg, type) => alert(msg, type || 'info')}
            usersList={usersList}
            ordersList={ordersList}
            paymentsList={paymentsList}
            returnsList={returnsList}
          />
        </Suspense>
        </div>
      )}

      {/* Register Payment Modal Dialogue */}

      {selectedOrderForPayment && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <form
            onSubmit={handleRegisterPayment}
            className="bg-white rounded-3xl w-full max-w-md shadow-2xl border border-slate-100 overflow-hidden flex flex-col"
          >
            <div className="px-6 py-4 border-b border-slate-100 bg-slate-50 flex justify-between items-center">
              <span className="font-extrabold text-slate-800 text-base">
                {getTranslation(lang, 'registerPayment')}
              </span>
              <button
                type="button"
                onClick={() => setSelectedOrderForPayment(null)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-6 space-y-4">
              <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 text-xs text-slate-600 space-y-1">
                <p><strong>Commande:</strong> #{selectedOrderForPayment.id ? selectedOrderForPayment.id.slice(-6).toUpperCase() : 'UNKNOWN'}</p>
                <p><strong>Médecin:</strong> {selectedOrderForPayment.doctorName}</p>
                <p><strong>Total Facture:</strong> {formatPrice(selectedOrderForPayment.totalAfterDiscount)}</p>
                <p><strong>Montant déjà payé:</strong> {formatPrice(selectedOrderForPayment.paidAmount)}</p>
                <p className="text-red-600 font-extrabold"><strong>Reste à régler:</strong> {formatPrice(selectedOrderForPayment.remainingBalance)}</p>
              </div>

              <div className="space-y-1">
                <label className="text-slate-500 font-bold text-xs">{lang === 'fr' ? 'Montant reçu (DA)' : 'المبلغ المقبوض (دج)'}</label>
                <input
                  type="number"
                  required
                  min="1"
                  max={selectedOrderForPayment.remainingBalance}
                  value={paymentAmount}
                  onChange={(e) => setPaymentAmount(Number(e.target.value))}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan font-extrabold text-slate-800"
                />
              </div>

              <div className="space-y-1">
                <label className="text-slate-500 font-bold text-xs">{lang === 'fr' ? 'Notes / Justificatif' : 'ملاحظات / رقم الإيصال'}</label>
                <input
                  type="text"
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  placeholder="Versement CCP / Cash au livreur..."
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>
            </div>

            <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex gap-3">
              <button
                type="submit"
                disabled={loading}
                className="flex-1 bg-brand-cyan text-white font-bold text-xs py-3 rounded-xl hover:bg-brand-cyan/90 transition-all flex items-center justify-center shadow-xs"
              >
                {loading ? (
                  <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white"></div>
                ) : (
                  getTranslation(lang, 'submit')
                )}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Edit Order Paid Amount Modal (Debts Monitor) */}
      {selectedOrderForEditPayment && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveOrderPaymentFromDebts}
            className="bg-white rounded-3xl w-full max-w-md shadow-2xl border border-slate-100 overflow-hidden flex flex-col animate-fade-in"
          >
            <div className="px-6 py-4 border-b border-slate-100 bg-slate-50 flex justify-between items-center">
              <div className="flex items-center gap-2">
                <Pencil size={18} className="text-emerald-600" />
                <span className="font-extrabold text-slate-800 text-base">
                  {lang === 'fr' ? 'Modifier le montant payé' : 'تعديل المبلغ المدفوع للطلب'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSelectedOrderForEditPayment(null)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-6 space-y-4 text-xs">
              <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-slate-500 font-bold">{lang === 'fr' ? 'N° Commande :' : 'رقم الطلب :'}</span>
                  <span className="font-mono font-bold text-slate-800">
                    #{selectedOrderForEditPayment.id ? selectedOrderForEditPayment.id.slice(-6).toUpperCase() : 'UNKNOWN'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 font-bold">{lang === 'fr' ? 'Médecin :' : 'الطبيب :'}</span>
                  <span className="font-bold text-slate-800">{selectedOrderForEditPayment.doctorName}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 font-bold">{lang === 'fr' ? 'Total Facture :' : 'إجمالي الفاتورة :'}</span>
                  <span className="font-extrabold text-slate-900">{formatPrice(selectedOrderForEditPayment.totalAfterDiscount)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 font-bold">{lang === 'fr' ? 'Payé actuellement :' : 'المدفوع حالياً :'}</span>
                  <span className="font-bold text-emerald-600">{formatPrice(selectedOrderForEditPayment.paidAmount)}</span>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="font-extrabold text-slate-700 text-xs">
                  {lang === 'fr' ? 'Nouveau montant payé (DA) *' : 'المبلغ المدفوع الجديد (دج) *'}
                </label>
                <input
                  type="number"
                  required
                  min="0"
                  step="1"
                  value={editOrderPaidAmount}
                  onChange={(e) => setEditOrderPaidAmount(Number(e.target.value))}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 text-base font-extrabold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>

              <p className="text-[11px] text-slate-400 leading-relaxed bg-emerald-50/60 p-3 rounded-xl border border-emerald-100">
                💡 {lang === 'ar'
                  ? 'سيتم خصم هذا المبلغ من إجمالي الطلب، وإعادة حساب الدين المتبقي وتغيير حالة الفاتورة تلقائياً.'
                  : 'Le reste à payer et le statut de paiement seront automatiquement mis à jour.'}
              </p>
            </div>

            <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setSelectedOrderForEditPayment(null)}
                className="px-4 py-2 bg-slate-200 hover:bg-slate-300 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer"
              >
                {lang === 'fr' ? 'Annuler' : 'إلغاء'}
              </button>
              <button
                type="submit"
                disabled={savingEditOrderPayment}
                className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-extrabold rounded-xl transition-all flex items-center gap-2 shadow-xs cursor-pointer"
              >
                <Pencil size={16} />
                {savingEditOrderPayment
                  ? (lang === 'fr' ? 'Enregistrement...' : 'جاري الحفظ...')
                  : (lang === 'fr' ? 'Valider la modification' : 'تأكيد الحفظ')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Order Edit Modal Overlay */}
      {editingOrder && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-3xl w-full max-w-2xl shadow-2xl border border-slate-100 overflow-hidden flex flex-col my-8 animate-fade-in">
            <div className="px-6 py-4 border-b border-slate-100 bg-slate-50 flex justify-between items-center">
              <div className="flex items-center gap-2">
                <Edit3 size={18} className="text-amber-600" />
                <span className="font-extrabold text-slate-800 text-base">
                  {lang === 'fr'
                    ? `Modifier Commande #${editingOrder.id ? editingOrder.id.slice(-6).toUpperCase() : 'UNKNOWN'}`
                    : `تعديل الطلب #${editingOrder.id ? editingOrder.id.slice(-6).toUpperCase() : 'UNKNOWN'}`}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setEditingOrder(null)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-6 space-y-5 text-xs max-h-[70vh] overflow-y-auto">
              {/* Doctor info summary & switcher */}
              {renderEditOrderDoctorSection()}

              {/* Add Product by Direct Search section */}
              <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200 space-y-3">
                <div className="flex items-center justify-between">
                  <label className="font-extrabold text-slate-800 text-xs flex items-center gap-1.5">
                    <Search size={14} className="text-brand-cyan" />
                    <span>{lang === 'fr' ? 'Ajouter un produit à la facture (Recherche directe)' : 'إضافة منتج إلى الفاتورة (بحث مباشر)'}</span>
                  </label>
                  <span className="text-[10px] text-slate-400 font-bold">
                    {lang === 'fr' ? `${productsList.length} produits au catalogue` : `${productsList.length} منتج متاح`}
                  </span>
                </div>

                <div className="relative">
                  <input
                    type="text"
                    value={orderProductSearch}
                    onFocus={() => setShowOrderProductDropdown(true)}
                    onChange={(e) => {
                      setOrderProductSearch(e.target.value);
                      setShowOrderProductDropdown(true);
                    }}
                    placeholder={
                      lang === 'fr'
                        ? 'Rechercher un produit par nom, catégorie ou code-barres...'
                        : 'ابحث عن المنتج بالاسم، الفئة أو الباركود لإضافته...'
                    }
                    className="w-full bg-white border border-slate-200 rounded-xl py-2.5 px-3 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
                  />
                  {orderProductSearch && (
                    <button
                      type="button"
                      onClick={() => {
                        setOrderProductSearch('');
                        setShowOrderProductDropdown(false);
                      }}
                      className="absolute top-2.5 right-2.5 p-0.5 text-slate-400 hover:text-slate-600 rounded"
                    >
                      <X size={14} />
                    </button>
                  )}

                  {/* Dropdown Results */}
                  {showOrderProductDropdown && orderProductSearch.trim().length > 0 && (
                    <div className="absolute top-full left-0 right-0 mt-1 bg-white rounded-xl border border-slate-200 shadow-xl max-h-72 overflow-y-auto z-50 divide-y divide-slate-100">
                      {matchedOrderProducts.length === 0 ? (
                        <div className="p-3 text-center text-xs text-slate-400 font-bold">
                          {lang === 'fr' ? 'Aucun produit trouvé' : 'لم يتم العثور على أي منتج'}
                        </div>
                      ) : (
                        matchedOrderProducts.map((p) => {
                          const hasDiscount = (p.discountPercent || 0) > 0;
                          const effectivePrice = hasDiscount ? Math.round(p.price * (1 - p.discountPercent! / 100)) : p.price;
                          const isJustAdded = recentlyAddedToOrderProductId === p.id;
                          const inInvoiceCount = editingOrderItems
                            .filter((it) => it.productId === p.id)
                            .reduce((sum, it) => sum + it.quantity, 0);

                          return (
                            <div
                              key={p.id}
                              onClick={() => {
                                if (p.isVariable && p.variants && p.variants.length > 0) {
                                  setOrderSelectedProduct(p);
                                  setOrderProductSearch('');
                                  setShowOrderProductDropdown(false);
                                } else {
                                  handleAddProductToOrderEdit(p);
                                }
                              }}
                              className="p-2.5 hover:bg-slate-50 flex items-center justify-between gap-2.5 transition-colors cursor-pointer"
                            >
                              <div className="w-11 h-11 rounded-xl bg-slate-100 border border-slate-200 overflow-hidden shrink-0 flex items-center justify-center">
                                {p.image ? (
                                  <img
                                    src={p.image}
                                    alt={p.name}
                                    className="w-full h-full object-cover"
                                  />
                                ) : (
                                  <Package size={16} className="text-slate-400" />
                                )}
                              </div>

                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <p className="font-bold text-xs text-slate-800 truncate">{p.name}</p>
                                  {inInvoiceCount > 0 && (
                                    <span className="bg-emerald-100 text-emerald-700 text-[9px] font-black px-1.5 py-0.5 rounded-full shrink-0">
                                      {lang === 'fr' ? `Dans facture: ${inInvoiceCount}` : `في الفاتورة: ${inInvoiceCount}`}
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-[10px] text-slate-500">
                                  <span className="bg-slate-100 text-slate-700 px-1.5 py-0.2 rounded font-bold">{p.category}</span>
                                  {p.barcode && <span className="font-mono text-slate-400">#{p.barcode}</span>}
                                  <span className="font-black text-brand-dark">{formatPrice(effectivePrice)}</span>
                                  <span className={`${p.stock > 0 ? 'text-emerald-600' : 'text-rose-500'} font-bold`}>
                                    ({p.stock > 0 ? `${p.stock} ${lang === 'fr' ? 'en stock' : 'متوفر'}` : (lang === 'fr' ? 'Rupture' : 'نفذ')})
                                  </span>
                                </div>
                              </div>

                              <div className="shrink-0">
                                {p.isVariable && p.variants && p.variants.length > 0 ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setOrderSelectedProduct(p);
                                      setOrderProductSearch('');
                                      setShowOrderProductDropdown(false);
                                    }}
                                    className="px-2.5 py-1.5 bg-purple-100 text-purple-800 rounded-lg text-[10px] font-black hover:bg-purple-200 transition-colors flex items-center gap-1 cursor-pointer"
                                  >
                                    <Layers size={11} />
                                    <span>{lang === 'fr' ? 'Variantes' : 'الخيارات'} ({p.variants.length})</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleAddProductToOrderEdit(p);
                                    }}
                                    className={`px-3 py-1.5 rounded-lg text-xs font-black transition-all flex items-center gap-1 cursor-pointer ${
                                      isJustAdded ? 'bg-emerald-600 text-white' : 'bg-brand-cyan text-white hover:bg-brand-cyan/90'
                                    }`}
                                  >
                                    {isJustAdded ? <Check size={12} /> : <Plus size={12} />}
                                    <span>{isJustAdded ? (lang === 'fr' ? 'Ajouté' : 'تمت الإضافة') : (lang === 'fr' ? 'Ajouter' : 'إضافة')}</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>

                {/* If variable product selected, show its variants to pick */}
                {orderSelectedProduct && orderSelectedProduct.variants && (
                  <div className="p-3 bg-purple-50 rounded-xl border border-purple-200 space-y-2">
                    <div className="flex items-center justify-between">
                      <p className="text-[11px] font-black text-purple-900">
                        {lang === 'fr' ? `Choisir une variante pour ${orderSelectedProduct.name} :` : `اختر النوع / المقاس المطلوب لـ ${orderSelectedProduct.name}:`}
                      </p>
                      <button
                        type="button"
                        onClick={() => setOrderSelectedProduct(null)}
                        className="text-purple-500 hover:text-purple-700 p-0.5"
                      >
                        <X size={13} />
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {orderSelectedProduct.variants.map((v) => {
                        const vImg = v.image || orderSelectedProduct.image;
                        return (
                          <button
                            key={v.id}
                            type="button"
                            onClick={() => handleAddProductToOrderEdit(orderSelectedProduct, v)}
                            className="p-2 bg-white rounded-lg border border-purple-200 hover:border-purple-400 text-left flex items-center justify-between gap-2 text-xs font-bold transition-all cursor-pointer hover:shadow-xs"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <div className="w-8 h-8 rounded-lg bg-slate-100 border border-slate-200 overflow-hidden shrink-0 flex items-center justify-center">
                                {vImg ? (
                                  <img src={vImg} alt={v.name} className="w-full h-full object-cover" />
                                ) : (
                                  <Layers size={12} className="text-purple-400" />
                                )}
                              </div>
                              <div className="min-w-0">
                                <span className="block text-slate-800 truncate">{v.name}</span>
                                <span className="text-[10px] text-slate-500">{formatPrice(v.price)} • ({v.stock})</span>
                              </div>
                            </div>
                            <span className="text-[10px] bg-purple-100 text-purple-800 px-2 py-0.5 rounded font-black shrink-0">
                              + {lang === 'fr' ? 'Ajouter' : 'إضافة'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Items List */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="font-extrabold text-slate-700 text-xs uppercase block">
                    {lang === 'fr' ? 'Articles de la facture' : 'منتجات الفاتورة'} ({editingOrderItems.length})
                  </label>
                </div>
                <div className="space-y-2">
                  {editingOrderItems.map((item, idx) => (
                    <div key={idx} className="flex items-center gap-2 bg-slate-50 p-3 rounded-2xl border border-slate-100">
                      <div className="flex-1">
                        <p className="font-bold text-slate-800">{item.name}</p>
                        <p className="text-[10px] text-slate-400">{item.category}</p>
                      </div>
                      <div className="w-24">
                        <label className="text-[9px] font-bold text-slate-400 block">{lang === 'fr' ? 'Prix (DA)' : 'السعر (دج)'}</label>
                        <input
                          type="number"
                          min="0"
                          value={item.price}
                          onChange={(e) => handleItemPriceChange(idx, Number(e.target.value))}
                          className="w-full bg-white border border-slate-200 rounded-lg px-2 py-1 font-bold text-slate-800 text-xs"
                        />
                      </div>
                      <div className="w-16">
                        <label className="text-[9px] font-bold text-slate-400 block">{lang === 'fr' ? 'Qté' : 'الكمية'}</label>
                        <input
                          type="number"
                          min="1"
                          value={item.quantity}
                          onChange={(e) => handleItemQuantityChange(idx, Number(e.target.value))}
                          className="w-full bg-white border border-slate-200 rounded-lg px-2 py-1 font-bold text-slate-800 text-xs text-center"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveItemFromEdit(idx)}
                        className="p-1 text-rose-500 hover:text-rose-700 hover:bg-rose-50 rounded-lg mt-3"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              {/* Delivery cost & Payment Method & Paid Amount */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2">
                <div className="space-y-1">
                  <label className="font-extrabold text-slate-700 text-xs">
                    {lang === 'fr' ? 'Frais de livraison (DA)' : 'تكلفة التوصيل (دج)'}
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={editingDeliveryCost}
                    onChange={(e) => setEditingDeliveryCost(Number(e.target.value))}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
                  />
                </div>

                <div className="space-y-1">
                  <label className="font-extrabold text-slate-700 text-xs">
                    {lang === 'fr' ? 'Montant Payé (DA)' : 'المبلغ المدفوع (دج)'}
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={editingOrderPaidAmount}
                    onChange={(e) => setEditingOrderPaidAmount(Number(e.target.value))}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3 text-xs font-extrabold text-emerald-600 focus:outline-hidden focus:border-brand-cyan"
                  />
                </div>

                <div className="space-y-1">
                  <label className="font-extrabold text-slate-700 text-xs">
                    {lang === 'fr' ? 'Mode de paiement' : 'طريقة الدفع'}
                  </label>
                  <select
                    value={editingPaymentMethod}
                    onChange={(e) => setEditingPaymentMethod(e.target.value as 'cash' | 'credit')}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
                  >
                    <option value="credit">{lang === 'fr' ? 'Crédit (Dette 20j)' : 'آجل (دين 20 يوم)'}</option>
                    <option value="cash">{lang === 'fr' ? 'Comptant / Cash' : 'نقداً عند التسليم'}</option>
                  </select>
                </div>
              </div>

              {/* Totals Preview */}
              {(() => {
                const totals = calculateEditingTotals();
                return (
                  <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 space-y-1.5 font-bold">
                    <div className="flex justify-between text-slate-600">
                      <span>{lang === 'fr' ? 'Sous-total :' : 'المجموع الفرعي :'}</span>
                      <span>{formatPrice(totals.totalBefore)}</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>{lang === 'fr' ? 'Livraison :' : 'التوصيل :'}</span>
                      <span>+{formatPrice(totals.delivery)}</span>
                    </div>
                    <div className="flex justify-between text-slate-900 font-extrabold text-sm border-t border-slate-200 pt-1.5">
                      <span>{lang === 'fr' ? 'Nouveau Net :' : 'الصافي الجديد :'}</span>
                      <span>{formatPrice(totals.netTotal)}</span>
                    </div>
                    <div className="flex justify-between text-emerald-600">
                      <span>{lang === 'fr' ? 'Montant payé :' : 'المبلغ المدفوع :'}</span>
                      <span>{formatPrice(totals.paid)}</span>
                    </div>
                    <div className="flex justify-between text-rose-600 font-extrabold">
                      <span>{lang === 'fr' ? 'Reste à payer :' : 'المتبقي (الدين) :'}</span>
                      <span>{formatPrice(totals.remaining)}</span>
                    </div>
                  </div>
                );
              })()}
            </div>

            <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setEditingOrder(null)}
                className="px-4 py-2 bg-slate-200 hover:bg-slate-300 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer"
              >
                {lang === 'fr' ? 'Annuler' : 'إلغاء'}
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={handleSaveOrderEdit}
                className="px-5 py-2 bg-brand-cyan hover:bg-brand-cyan/90 disabled:opacity-50 text-white text-xs font-extrabold rounded-xl transition-all flex items-center gap-2 shadow-xs cursor-pointer"
              >
                <Save size={16} />
                {loading
                  ? (lang === 'fr' ? 'Enregistrement...' : 'جاري الحفظ...')
                  : (lang === 'fr' ? 'Enregistrer les modifications' : 'حفظ التعديلات')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* New Order / Invoice Modal Overlay */}
      {showCreateOrderModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-3xl w-full max-w-4xl shadow-2xl border border-slate-100 overflow-hidden flex flex-col my-6 animate-fade-in">
            {/* Header */}
            <div className="px-6 py-4 border-b border-slate-100 bg-slate-50 flex justify-between items-center">
              <div className="flex items-center gap-2">
                <Plus size={20} className="text-brand-cyan" />
                <span className="font-extrabold text-slate-800 text-base">
                  {lang === 'fr' ? 'Créer une nouvelle facture / commande' : 'إنشاء فاتورة / طلب جديد'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateOrderModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-6 space-y-5 text-xs max-h-[80vh] overflow-y-auto">
              {/* Doctor / Client Selection */}
              <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200 space-y-3">
                <div className="flex items-center justify-between">
                  <label className="font-extrabold text-slate-800 text-xs flex items-center gap-1.5">
                    <User size={14} className="text-brand-cyan" />
                    <span>{lang === 'fr' ? 'Informations du Médecin / Client' : 'بيانات الطبيب / العميل'}</span>
                  </label>
                  <span className="text-[10px] text-slate-400 font-bold">
                    {lang === 'fr' ? 'Sélectionner ou saisir' : 'اختر من القائمة أو اكتب مباشرة'}
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="space-y-1 relative">
                    <label className="text-[10px] font-bold text-slate-500">{lang === 'fr' ? 'Médecin inscrit :' : 'اختر طبيباً مسجلاً :'}</label>
                    <div className="relative">
                      <Search size={14} className="absolute top-2.5 right-3 text-slate-400 pointer-events-none" />
                      <input
                        type="text"
                        value={
                          showNewOrderDoctorDropdown
                            ? newOrderDoctorSearch
                            : selectedNewOrderDoctor
                              ? `${selectedNewOrderDoctor.name}${selectedNewOrderDoctor.clinicName ? ` (${selectedNewOrderDoctor.clinicName})` : ''}${selectedNewOrderDoctor.phone ? ` - ${selectedNewOrderDoctor.phone}` : ''}`
                              : newOrderDoctorSearch
                        }
                        onFocus={() => setShowNewOrderDoctorDropdown(true)}
                        onBlur={() => setShowNewOrderDoctorDropdown(false)}
                        onChange={(e) => {
                          setNewOrderDoctorSearch(e.target.value);
                          setShowNewOrderDoctorDropdown(true);
                        }}
                        placeholder={
                          lang === 'fr'
                            ? 'Rechercher un médecin par nom ou téléphone...'
                            : 'ابحث عن الطبيب بالاسم أو رقم الهاتف...'
                        }
                        className={`w-full bg-white border rounded-xl py-2 pr-8 pl-7 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan transition-colors ${
                          selectedNewOrderDoctor ? 'border-brand-cyan/60 bg-brand-cyan/5' : 'border-slate-200'
                        }`}
                      />
                      {(newOrderDoctorSearch || newOrderDoctorId) && (
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleSelectDoctorForNewOrder('')}
                          title={lang === 'fr' ? 'Effacer la sélection' : 'مسح الاختيار'}
                          className="absolute top-2 left-2 p-0.5 text-slate-400 hover:text-slate-600 rounded cursor-pointer"
                        >
                          <X size={14} />
                        </button>
                      )}

                      {showNewOrderDoctorDropdown && (
                        <div
                          onMouseDown={(e) => e.preventDefault()}
                          className="absolute top-full left-0 right-0 mt-1 bg-white rounded-xl border border-slate-200 shadow-xl max-h-60 overflow-y-auto z-50 divide-y divide-slate-100"
                        >
                          <button
                            type="button"
                            onClick={() => handleSelectDoctorForNewOrder('')}
                            className={`w-full text-right px-3 py-2 text-xs font-bold transition-colors flex items-center justify-between cursor-pointer ${
                              !newOrderDoctorId ? 'bg-slate-100 text-slate-800' : 'text-slate-500 hover:bg-slate-50'
                            }`}
                          >
                            <span>{lang === 'fr' ? '-- Médecin / Client non listé --' : '-- عميل / طبيب غير مسجل --'}</span>
                            {!newOrderDoctorId && <Check size={13} className="text-brand-cyan shrink-0" />}
                          </button>

                          {matchedNewOrderDoctors.length === 0 ? (
                            <div className="p-3 text-center text-xs text-slate-400 font-bold">
                              {lang === 'fr' ? 'Aucun médecin trouvé' : 'لم يتم العثور على أي طبيب مطابق'}
                            </div>
                          ) : (
                            matchedNewOrderDoctors.map((doc) => {
                              const isSelected = newOrderDoctorId === doc.uid;
                              return (
                                <button
                                  key={doc.uid}
                                  type="button"
                                  onClick={() => handleSelectDoctorForNewOrder(doc.uid)}
                                  className={`w-full text-right px-3 py-2.5 hover:bg-brand-cyan/5 transition-colors flex items-center justify-between gap-2 cursor-pointer ${
                                    isSelected ? 'bg-brand-cyan/10' : ''
                                  }`}
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="font-extrabold text-slate-800 text-xs truncate">
                                      {doc.name}
                                      {doc.clinicName && (
                                        <span className="text-slate-500 font-bold"> ({doc.clinicName})</span>
                                      )}
                                    </div>
                                    {doc.phone && (
                                      <div className="text-[10px] text-slate-500 font-mono mt-0.5" dir="ltr">
                                        {doc.phone}
                                      </div>
                                    )}
                                  </div>
                                  {isSelected && <Check size={14} className="text-brand-cyan shrink-0" />}
                                </button>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="text-[10px] font-bold text-slate-500">{lang === 'fr' ? 'Nom du Médecin / Client *' : 'اسم الطبيب / العميل *'}</label>
                    <input
                      type="text"
                      required
                      value={newOrderDoctorName}
                      onChange={(e) => setNewOrderDoctorName(e.target.value)}
                      placeholder={lang === 'fr' ? 'Ex: Dr. Ahmed Benali' : 'مثال: د. أحمد بن علي'}
                      className="w-full bg-white border border-slate-200 rounded-xl py-2 px-3 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-[10px] font-bold text-slate-500">{lang === 'fr' ? 'Nom de la Clinique' : 'اسم العيادة / المركز'}</label>
                    <input
                      type="text"
                      value={newOrderDoctorClinic}
                      onChange={(e) => setNewOrderDoctorClinic(e.target.value)}
                      placeholder={lang === 'fr' ? 'Ex: Clinique Sourire' : 'مثال: عيادة النور'}
                      className="w-full bg-white border border-slate-200 rounded-xl py-2 px-3 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-[10px] font-bold text-slate-500">{lang === 'fr' ? 'Numéro de Téléphone' : 'رقم الهاتف'}</label>
                    <input
                      type="text"
                      value={newOrderDoctorPhone}
                      onChange={(e) => setNewOrderDoctorPhone(e.target.value)}
                      placeholder="0550000000"
                      className="w-full bg-white border border-slate-200 rounded-xl py-2 px-3 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
                    />
                  </div>
                </div>
              </div>

              {/* Advanced Visual Product Search & POS Picker Section */}
              <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="font-extrabold text-slate-800 text-xs flex items-center gap-1.5">
                    <Search size={15} className="text-brand-cyan" />
                    <span>
                      {lang === 'fr'
                        ? 'Moteur de Recherche Visuel & Scanner POS'
                        : 'محرك البحث الذكي والمسح المباشر بالباركود (USB / كاميرا)'}
                    </span>
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[10px] bg-white border border-slate-200 px-2.5 py-1 rounded-full text-slate-500 font-bold">
                      {lang === 'fr'
                        ? `${matchedNewOrderProducts.length} / ${productsList.filter((p) => !p.isDeleted).length} produits`
                        : `عرض ${matchedNewOrderProducts.length} من أصل ${productsList.filter((p) => !p.isDeleted).length} منتج`}
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowInvoiceCameraScanner(true)}
                      className="px-3 py-1.5 rounded-xl text-[11px] font-black transition-all flex items-center gap-1.5 cursor-pointer bg-gradient-to-r from-emerald-600 to-teal-600 text-white hover:from-emerald-700 hover:to-teal-700 shadow-sm shadow-emerald-600/20"
                    >
                      <ScanBarcode size={14} />
                      <span>
                        {lang === 'fr' ? 'Scanner (Caméra / USB)' : 'مسح الباركود (كاميرا / USB)'}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowNewOrderProductDropdown((prev) => !prev)}
                      className={`px-3 py-1.5 rounded-xl text-[11px] font-black transition-all flex items-center gap-1.5 cursor-pointer ${
                        showNewOrderProductDropdown
                          ? 'bg-slate-800 text-white'
                          : 'bg-brand-cyan/10 text-brand-cyan hover:bg-brand-cyan/20'
                      }`}
                    >
                      <ShoppingBag size={12} />
                      <span>
                        {showNewOrderProductDropdown
                          ? (lang === 'fr' ? 'Masquer le catalogue' : 'إخفاء المتصفح المصور')
                          : (lang === 'fr' ? 'Parcourir le catalogue' : 'تصفح الكتالوج المصور')}
                      </span>
                    </button>
                  </div>
                </div>

                {/* Live Barcode Scan Confirmation / Warning Banner */}
                {invoiceScanBanner && (
                  <div
                    className={`flex items-center justify-between px-3.5 py-2 rounded-xl text-xs font-black border animate-in fade-in duration-150 ${
                      invoiceScanBanner.type === 'success'
                        ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                        : 'bg-rose-50 border-rose-300 text-rose-700'
                    }`}
                  >
                    <span>{invoiceScanBanner.message}</span>
                    <button
                      type="button"
                      onClick={() => setInvoiceScanBanner(null)}
                      className="text-current opacity-60 hover:opacity-100"
                    >
                      <X size={14} />
                    </button>
                  </div>
                )}

                {/* Search Input + Quick Controls */}
                <div className="flex flex-col sm:flex-row gap-2">
                  <div className="relative flex-1">
                    <Search size={15} className="absolute top-2.5 right-3 text-slate-400 pointer-events-none" />
                    <input
                      type="text"
                      value={newOrderProductSearch}
                      onFocus={() => {
                        setNewOrderSelectedProduct(null);
                        setShowNewOrderProductDropdown(true);
                      }}
                      onChange={(e) => {
                        setNewOrderProductSearch(e.target.value);
                        setNewOrderSelectedProduct(null);
                        setShowNewOrderProductDropdown(true);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          const raw = newOrderProductSearch.trim();
                          if (!raw) return;
                          // Try barcode lookup (main product or variant barcode) first
                          const matchedByScan = handleScanBarcodeIntoNewOrder(raw, 1);
                          if (matchedByScan) return;

                          // Otherwise fallback to single search match
                          if (matchedNewOrderProducts.length === 1) {
                            const targetProd = matchedNewOrderProducts[0];
                            if (targetProd.isVariable && targetProd.variants && targetProd.variants.length > 0) {
                              setNewOrderSelectedProduct(targetProd);
                              setNewOrderProductSearch('');
                              setShowNewOrderProductDropdown(false);
                            } else {
                              playScanBeep('success');
                              handleAddProductToNewOrder(targetProd, undefined, 1);
                            }
                          }
                        }
                      }}
                      placeholder={
                        lang === 'fr'
                          ? 'Scannez au lecteur USB ou recherchez par nom, code-barres, catégorie...'
                          : 'امسح مباشرة بقارئ الباركود (USB) أو ابحث بالاسم، الباركود، الفئة...'
                      }
                      className="w-full bg-white border border-slate-200 rounded-xl py-2.5 pr-9 pl-8 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan shadow-2xs"
                    />
                    {newOrderProductSearch && (
                      <button
                        type="button"
                        onClick={() => setNewOrderProductSearch('')}
                        className="absolute top-2.5 left-2.5 p-0.5 text-slate-400 hover:text-slate-600 rounded cursor-pointer"
                        title={lang === 'fr' ? 'Effacer' : 'مسح البحث'}
                      >
                        <X size={14} />
                      </button>
                    )}
                  </div>

                  {/* Stock Filter & View Mode Toggles */}
                  <div className="flex items-center gap-1.5 shrink-0">
                    <div className="flex bg-white border border-slate-200 rounded-xl p-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          setNewOrderStockFilter('all');
                          setShowNewOrderProductDropdown(true);
                        }}
                        className={`px-2.5 py-1.5 rounded-lg text-[10px] font-extrabold transition-all cursor-pointer ${
                          newOrderStockFilter === 'all'
                            ? 'bg-slate-800 text-white'
                            : 'text-slate-500 hover:text-slate-800'
                        }`}
                      >
                        {lang === 'fr' ? 'Tous' : 'الكل'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setNewOrderStockFilter('in_stock');
                          setShowNewOrderProductDropdown(true);
                        }}
                        className={`px-2.5 py-1.5 rounded-lg text-[10px] font-extrabold transition-all cursor-pointer ${
                          newOrderStockFilter === 'in_stock'
                            ? 'bg-emerald-600 text-white'
                            : 'text-slate-500 hover:text-emerald-700'
                        }`}
                      >
                        {lang === 'fr' ? 'En stock' : 'المتوفر فقط'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setNewOrderStockFilter('discounted');
                          setShowNewOrderProductDropdown(true);
                        }}
                        className={`px-2.5 py-1.5 rounded-lg text-[10px] font-extrabold transition-all cursor-pointer ${
                          newOrderStockFilter === 'discounted'
                            ? 'bg-rose-600 text-white'
                            : 'text-slate-500 hover:text-rose-600'
                        }`}
                      >
                        {lang === 'fr' ? 'Promos' : 'العروض %'}
                      </button>
                    </div>

                    <div className="flex bg-white border border-slate-200 rounded-xl p-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          setNewOrderViewMode('list');
                          setShowNewOrderProductDropdown(true);
                        }}
                        title={lang === 'fr' ? 'Vue Liste détaillée' : 'عرض قائمة مفصلة'}
                        className={`px-2.5 py-1.5 rounded-lg text-[10px] font-extrabold transition-all cursor-pointer ${
                          newOrderViewMode === 'list'
                            ? 'bg-brand-cyan text-white'
                            : 'text-slate-500 hover:text-slate-800'
                        }`}
                      >
                        {lang === 'fr' ? 'Liste' : 'قائمة'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setNewOrderViewMode('grid');
                          setShowNewOrderProductDropdown(true);
                        }}
                        title={lang === 'fr' ? 'Vue Grille avec grandes images' : 'عرض شبكة مصورة كبيرة'}
                        className={`px-2.5 py-1.5 rounded-lg text-[10px] font-extrabold transition-all cursor-pointer ${
                          newOrderViewMode === 'grid'
                            ? 'bg-brand-cyan text-white'
                            : 'text-slate-500 hover:text-slate-800'
                        }`}
                      >
                        {lang === 'fr' ? 'Grille' : 'شبكة مصورة'}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Category Filter Pills */}
                {newOrderCategories.length > 0 && (
                  <div className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar">
                    <button
                      type="button"
                      onClick={() => {
                        setNewOrderCategoryFilter('all');
                        setShowNewOrderProductDropdown(true);
                      }}
                      className={`px-3 py-1 rounded-full text-[10px] font-extrabold whitespace-nowrap transition-all cursor-pointer ${
                        newOrderCategoryFilter === 'all'
                          ? 'bg-brand-cyan text-white shadow-2xs'
                          : 'bg-white text-slate-600 border border-slate-200 hover:border-brand-cyan/50'
                      }`}
                    >
                      {lang === 'fr' ? 'Toutes les catégories' : 'جميع الفئات'}
                    </button>
                    {newOrderCategories.map((cat) => (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => {
                          setNewOrderCategoryFilter(cat);
                          setShowNewOrderProductDropdown(true);
                        }}
                        className={`px-3 py-1 rounded-full text-[10px] font-extrabold whitespace-nowrap transition-all cursor-pointer ${
                          newOrderCategoryFilter === cat
                            ? 'bg-brand-cyan text-white shadow-2xs'
                            : 'bg-white text-slate-600 border border-slate-200 hover:border-brand-cyan/50'
                        }`}
                      >
                        {cat}
                      </button>
                    ))}
                  </div>
                )}

                {/* Visual Search & Catalog Results Panel */}
                {!newOrderSelectedProduct && (showNewOrderProductDropdown || newOrderProductSearch.trim().length > 0) && (
                  <div className="bg-white rounded-2xl border border-slate-200 shadow-lg overflow-hidden">
                    <div className="px-3.5 py-2 bg-slate-100/80 border-b border-slate-200 flex items-center justify-between text-[10px] font-bold text-slate-500">
                      <span>
                        {newOrderProductSearch.trim()
                          ? (lang === 'fr'
                              ? `Résultats pour "${newOrderProductSearch}" (${matchedNewOrderProducts.length})`
                              : `نتائج البحث عن "${newOrderProductSearch}" (${matchedNewOrderProducts.length})`)
                          : (lang === 'fr'
                              ? `Catalogue visuel (${matchedNewOrderProducts.length} produits)`
                              : `الكتالوج المصور السريع (${matchedNewOrderProducts.length} منتج)`)}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setShowNewOrderProductDropdown(false);
                          setNewOrderSelectedProduct(null);
                        }}
                        className="text-slate-400 hover:text-slate-700 flex items-center gap-1 cursor-pointer"
                      >
                        <span>{lang === 'fr' ? 'Fermer' : 'إغلاق'}</span>
                        <X size={12} />
                      </button>
                    </div>

                    {matchedNewOrderProducts.length === 0 ? (
                      <div className="p-8 text-center space-y-2">
                        <Package size={28} className="mx-auto text-slate-300" />
                        <p className="text-xs text-slate-500 font-extrabold">
                          {lang === 'fr' ? 'Aucun produit correspondant trouvé' : 'لم يتم العثور على أي منتج مطابق للبحث'}
                        </p>
                        {(newOrderCategoryFilter !== 'all' || newOrderStockFilter !== 'all' || newOrderProductSearch) && (
                          <button
                            type="button"
                            onClick={() => {
                              setNewOrderProductSearch('');
                              setNewOrderCategoryFilter('all');
                              setNewOrderStockFilter('all');
                            }}
                            className="text-[11px] text-brand-cyan font-black hover:underline cursor-pointer"
                          >
                            {lang === 'fr' ? 'Réinitialiser les filtres' : 'إعادة تعيين جميع الفلاتر'}
                          </button>
                        )}
                      </div>
                    ) : newOrderViewMode === 'grid' ? (
                      /* GRID VIEW (POS Visual Cards with Large Product Images) */
                      <div className="p-3 max-h-96 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                        {matchedNewOrderProducts.map((p) => {
                          const hasDiscount = (p.discountPercent || 0) > 0;
                          const effectivePrice = hasDiscount ? Math.round(p.price * (1 - p.discountPercent! / 100)) : p.price;
                          const inStock = isProductInStock(p);
                          const inInvoiceQty = newOrderItems
                            .filter((it) => it.productId === p.id)
                            .reduce((sum, it) => sum + it.quantity, 0);
                          const isJustAdded = recentlyAddedToNewOrderProductId === p.id;
                          const isExpandedVariants = newOrderSelectedProduct?.id === p.id;

                          return (
                            <div
                              key={p.id}
                              onClick={() => {
                                if (p.isVariable && p.variants && p.variants.length > 0) {
                                  setNewOrderSelectedProduct(p);
                                  setNewOrderProductSearch('');
                                  setShowNewOrderProductDropdown(false);
                                } else {
                                  handleAddProductToNewOrder(p, undefined, 1);
                                }
                              }}
                              className={`group rounded-2xl border p-2.5 flex flex-col justify-between transition-all cursor-pointer ${
                                inInvoiceQty > 0
                                  ? 'border-emerald-400 bg-emerald-50/30 shadow-xs'
                                  : isExpandedVariants
                                    ? 'border-purple-400 bg-purple-50/20'
                                    : 'border-slate-200 bg-white hover:border-brand-cyan/60 hover:shadow-sm'
                              }`}
                            >
                              <div>
                                {/* Product Thumbnail Image */}
                                <div className="relative w-full h-28 rounded-xl bg-slate-100 border border-slate-100 overflow-hidden mb-2 flex items-center justify-center">
                                  {p.image ? (
                                    <>
                                      <img
                                        src={p.image}
                                        alt={p.name}
                                        loading="lazy"
                                        className="w-full h-full object-contain bg-white group-hover:scale-105 transition-transform duration-200"
                                      />
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setNewOrderPreviewImage({ url: p.image, title: p.name });
                                        }}
                                        title={lang === 'fr' ? 'Agrandir l’image' : 'تكبير صورة المنتج'}
                                        className="absolute bottom-1.5 left-1.5 p-1 rounded-lg bg-slate-900/60 text-white opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                                      >
                                        <Eye size={12} />
                                      </button>
                                    </>
                                  ) : (
                                    <div className="flex flex-col items-center justify-center text-slate-300">
                                      <ImageIcon size={24} />
                                      <span className="text-[9px] font-bold mt-1">{lang === 'fr' ? 'Sans image' : 'بدون صورة'}</span>
                                    </div>
                                  )}

                                  {/* Top Badges */}
                                  <div className="absolute top-1.5 right-1.5 flex flex-col gap-1 items-end">
                                    {hasDiscount && (
                                      <span className="bg-rose-600 text-white text-[9px] font-black px-1.5 py-0.5 rounded-md shadow-2xs">
                                        -{p.discountPercent}%
                                      </span>
                                    )}
                                    {inInvoiceQty > 0 && (
                                      <span className="bg-emerald-600 text-white text-[9px] font-black px-2 py-0.5 rounded-full shadow-2xs">
                                        {lang === 'fr' ? `Facture: ${inInvoiceQty}` : `بالفاتورة: ${inInvoiceQty}`}
                                      </span>
                                    )}
                                  </div>

                                  <span
                                    className={`absolute bottom-1.5 right-1.5 text-[9px] font-black px-1.5 py-0.5 rounded-md ${
                                      inStock ? 'bg-emerald-100/95 text-emerald-800' : 'bg-rose-100/95 text-rose-800'
                                    }`}
                                  >
                                    {inStock ? `${lang === 'fr' ? 'Stock:' : 'متوفر:'} ${p.stock}` : (lang === 'fr' ? 'Rupture' : 'نفذ المخزون')}
                                  </span>
                                </div>

                                {/* Product Title & Category */}
                                <p className="font-extrabold text-xs text-slate-800 line-clamp-2 leading-snug" title={p.name}>
                                  {p.name}
                                </p>
                                <div className="flex items-center justify-between gap-1 mt-1">
                                  <span className="text-[9px] bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded font-bold truncate">
                                    {p.category}
                                  </span>
                                  {p.barcode && (
                                    <span className="text-[9px] font-mono text-slate-400 truncate">#{p.barcode}</span>
                                  )}
                                </div>
                              </div>

                              {/* Price & Action Footer */}
                              <div className="mt-2.5 pt-2 border-t border-slate-100 flex items-center justify-between gap-1.5">
                                <div>
                                  <span className="block font-black text-xs text-brand-dark">{formatPrice(effectivePrice)}</span>
                                  {hasDiscount && (
                                    <span className="block text-[9px] text-slate-400 line-through">{formatPrice(p.price)}</span>
                                  )}
                                </div>

                                {p.isVariable && p.variants && p.variants.length > 0 ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setNewOrderSelectedProduct(p);
                                      setNewOrderProductSearch('');
                                      setShowNewOrderProductDropdown(false);
                                    }}
                                    className="px-2.5 py-1.5 rounded-xl text-[10px] font-black transition-all flex items-center gap-1 cursor-pointer bg-purple-100 text-purple-800 hover:bg-purple-200"
                                  >
                                    <Layers size={11} />
                                    <span>{p.variants.length} {lang === 'fr' ? 'options' : 'خيارات'}</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleAddProductToNewOrder(p, undefined, 1);
                                    }}
                                    className={`px-3 py-1.5 rounded-xl text-[11px] font-black transition-all flex items-center gap-1 cursor-pointer ${
                                      isJustAdded
                                        ? 'bg-emerald-600 text-white'
                                        : 'bg-brand-cyan text-white hover:bg-brand-cyan/90'
                                    }`}
                                  >
                                    <Plus size={12} />
                                    <span>{lang === 'fr' ? 'Choisir' : 'اختيار'}</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      /* DETAILED LIST VIEW WITH PRODUCT IMAGES */
                      <div className="max-h-80 overflow-y-auto divide-y divide-slate-100">
                        {matchedNewOrderProducts.map((p) => {
                          const hasDiscount = (p.discountPercent || 0) > 0;
                          const effectivePrice = hasDiscount ? Math.round(p.price * (1 - p.discountPercent! / 100)) : p.price;
                          const inStock = isProductInStock(p);
                          const inInvoiceQty = newOrderItems
                            .filter((it) => it.productId === p.id)
                            .reduce((sum, it) => sum + it.quantity, 0);
                          const isJustAdded = recentlyAddedToNewOrderProductId === p.id;

                          return (
                            <div
                              key={p.id}
                              onClick={() => {
                                if (p.isVariable && p.variants && p.variants.length > 0) {
                                  setNewOrderSelectedProduct(p);
                                  setNewOrderProductSearch('');
                                  setShowNewOrderProductDropdown(false);
                                } else {
                                  handleAddProductToNewOrder(p, undefined, 1);
                                }
                              }}
                              className={`p-2.5 hover:bg-slate-50/90 flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                                inInvoiceQty > 0 ? 'bg-emerald-50/30' : ''
                              }`}
                            >
                              {/* Product Image Thumbnail */}
                              <div className="relative w-14 h-14 rounded-xl bg-slate-100 border border-slate-200 overflow-hidden shrink-0 flex items-center justify-center group">
                                {p.image ? (
                                  <>
                                    <img
                                      src={p.image}
                                      alt={p.name}
                                      loading="lazy"
                                      className="w-full h-full object-contain bg-white group-hover:scale-105 transition-transform"
                                    />
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setNewOrderPreviewImage({ url: p.image, title: p.name });
                                      }}
                                      title={lang === 'fr' ? 'Zoomer l’image' : 'تكبير الصورة'}
                                      className="absolute inset-0 bg-slate-900/40 text-white opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity cursor-pointer"
                                    >
                                      <Eye size={14} />
                                    </button>
                                  </>
                                ) : (
                                  <Package size={20} className="text-slate-300" />
                                )}
                                {hasDiscount && (
                                  <span className="absolute top-0.5 right-0.5 bg-rose-600 text-white text-[8px] font-black px-1 rounded">
                                    -{p.discountPercent}%
                                  </span>
                                )}
                              </div>

                              {/* Product Info */}
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <p className="font-extrabold text-xs text-slate-800 truncate">{p.name}</p>
                                  {inInvoiceQty > 0 && (
                                    <span className="bg-emerald-100 text-emerald-800 text-[9px] font-black px-2 py-0.5 rounded-full">
                                      {lang === 'fr' ? `Dans facture: ${inInvoiceQty}` : `في الفاتورة: ${inInvoiceQty}`}
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-2 mt-1 text-[10px] text-slate-500">
                                  <span className="bg-slate-100 text-slate-700 px-2 py-0.5 rounded-md font-bold">{p.category}</span>
                                  {p.barcode && (
                                    <span className="font-mono text-slate-400 bg-slate-50 px-1.5 py-0.5 rounded border border-slate-200">
                                      #{p.barcode}
                                    </span>
                                  )}
                                  <span className="font-black text-brand-dark text-xs">{formatPrice(effectivePrice)}</span>
                                  {hasDiscount && (
                                    <span className="text-slate-400 line-through text-[10px]">{formatPrice(p.price)}</span>
                                  )}
                                  <span
                                    className={`px-1.5 py-0.5 rounded font-bold text-[10px] ${
                                      inStock ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-600'
                                    }`}
                                  >
                                    {inStock
                                      ? `${lang === 'fr' ? 'Disponible:' : 'المخزون:'} ${p.stock}`
                                      : (lang === 'fr' ? 'Rupture de stock' : 'نفذت الكمية')}
                                  </span>
                                </div>
                              </div>

                              {/* Action Controls */}
                              <div className="shrink-0 flex items-center gap-1.5">
                                {p.isVariable && p.variants && p.variants.length > 0 ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setNewOrderSelectedProduct(p);
                                      setNewOrderProductSearch('');
                                      setShowNewOrderProductDropdown(false);
                                    }}
                                    className="px-3 py-1.5 rounded-xl text-[11px] font-black transition-all flex items-center gap-1.5 cursor-pointer bg-purple-100 text-purple-800 hover:bg-purple-200"
                                  >
                                    <Layers size={12} />
                                    <span>
                                      {lang === 'fr' ? 'Variantes' : 'الخيارات والمقاسات'} ({p.variants.length})
                                    </span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleAddProductToNewOrder(p, undefined, 1);
                                    }}
                                    className={`px-3.5 py-1.5 rounded-xl text-xs font-black transition-all flex items-center gap-1 cursor-pointer shadow-2xs ${
                                      isJustAdded
                                        ? 'bg-emerald-600 text-white'
                                        : 'bg-brand-cyan text-white hover:bg-brand-cyan/90'
                                    }`}
                                  >
                                    {isJustAdded ? <Check size={13} /> : <Plus size={13} />}
                                    <span>
                                      {isJustAdded
                                        ? (lang === 'fr' ? 'Ajouté' : 'تمت الإضافة')
                                        : (lang === 'fr' ? 'Choisir' : 'اختيار المنتج')}
                                    </span>
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* If variable product selected, show its variants with images & steppers */}
                {newOrderSelectedProduct && newOrderSelectedProduct.variants && (
                  <div className="p-3.5 bg-purple-50 rounded-2xl border border-purple-200 space-y-2.5 animate-fade-in">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        {newOrderSelectedProduct.image && (
                          <img
                            src={newOrderSelectedProduct.image}
                            alt={newOrderSelectedProduct.name}
                            className="w-8 h-8 rounded-lg object-cover border border-purple-200 bg-white"
                          />
                        )}
                        <p className="text-xs font-black text-purple-950">
                          {lang === 'fr'
                            ? `Choisir une variante pour "${newOrderSelectedProduct.name}" :`
                            : `اختر النوع أو المقاس المطلوب للمنتج "${newOrderSelectedProduct.name}":`}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setNewOrderSelectedProduct(null)}
                        className="p-1 text-purple-600 hover:bg-purple-100 rounded-lg cursor-pointer"
                      >
                        <X size={14} />
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {newOrderSelectedProduct.variants.map((v) => {
                        const vImage = v.image || newOrderSelectedProduct.image;
                        const vInInvoiceQty = newOrderItems
                          .filter((it) => it.productId === newOrderSelectedProduct.id && it.variantId === v.id)
                          .reduce((sum, it) => sum + it.quantity, 0);
                        return (
                          <button
                            key={v.id}
                            type="button"
                            onClick={() => handleAddProductToNewOrder(newOrderSelectedProduct, v, 1)}
                            className={`p-2 bg-white rounded-xl border text-right flex items-center justify-between gap-2 text-xs font-bold transition-all cursor-pointer hover:shadow-xs ${
                              vInInvoiceQty > 0 ? 'border-emerald-400 bg-emerald-50/20' : 'border-purple-200 hover:border-purple-400'
                            }`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <div className="w-10 h-10 rounded-lg bg-slate-100 border border-slate-200 overflow-hidden shrink-0 flex items-center justify-center">
                                {vImage ? (
                                  <img
                                    src={vImage}
                                    alt={v.name}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setNewOrderPreviewImage({ url: vImage, title: `${newOrderSelectedProduct.name} - ${v.name}` });
                                    }}
                                    className="w-full h-full object-cover cursor-zoom-in"
                                  />
                                ) : (
                                  <Layers size={14} className="text-purple-400" />
                                )}
                              </div>
                              <div className="min-w-0">
                                <span className="block text-slate-800 font-extrabold truncate">{v.name}</span>
                                <div className="flex items-center gap-2 text-[10px] text-slate-500">
                                  <span className="font-black text-purple-900">{formatPrice(v.price)}</span>
                                  <span className={v.stock > 0 ? 'text-emerald-600' : 'text-rose-500'}>
                                    ({lang === 'fr' ? 'Stock:' : 'المخزون:'} {v.stock})
                                  </span>
                                </div>
                              </div>
                            </div>

                            <span className="text-[10px] bg-purple-600 hover:bg-purple-700 text-white px-2.5 py-1.5 rounded-lg font-black shrink-0 transition-colors">
                              + {lang === 'fr' ? 'Choisir' : 'اختيار'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Items in New Invoice */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="font-extrabold text-slate-700 text-xs uppercase flex items-center gap-2">
                    <ShoppingCart size={14} className="text-brand-cyan" />
                    <span>
                      {lang === 'fr' ? 'Articles de la facture' : 'منتجات الفاتورة المختارة'} ({newOrderItems.length})
                    </span>
                    {newOrderItems.length > 0 && (
                      <span className="bg-brand-cyan/10 text-brand-cyan px-2 py-0.5 rounded-full text-[10px] font-black">
                        {lang === 'fr'
                          ? `${newOrderItems.reduce((acc, it) => acc + it.quantity, 0)} unités au total`
                          : `إجمالي القطع: ${newOrderItems.reduce((acc, it) => acc + it.quantity, 0)}`}
                      </span>
                    )}
                  </label>
                  {newOrderItems.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setNewOrderItems([])}
                      className="text-[10px] text-rose-500 hover:text-rose-700 font-extrabold flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 size={12} />
                      <span>{lang === 'fr' ? 'Vider la liste' : 'إفراغ القائمة'}</span>
                    </button>
                  )}
                </div>
                {newOrderItems.length === 0 ? (
                  <div className="p-6 bg-slate-50 border border-dashed border-slate-200 rounded-2xl text-center text-slate-400 font-bold text-xs">
                    {lang === 'fr'
                      ? 'Aucun produit ajouté. Recherchez ou parcourez le catalogue visuel ci-dessus pour ajouter des articles.'
                      : 'لم تتم إضافة أي منتج بعد. ابحث في المحرك أعلاه أو اضغط على "تصفح الكتالوج المصور" لاختيار المنتجات بالصور.'}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {newOrderItems.map((item, idx) => {
                      const matchedProd = productsList.find((p) => p.id === item.productId);
                      const matchedVar = matchedProd?.variants?.find((v) => v.id === item.variantId);
                      const itemImage = matchedVar?.image || matchedProd?.image;

                      return (
                        <div
                          key={idx}
                          className="flex flex-wrap sm:flex-nowrap items-center gap-3 bg-slate-50 p-3 rounded-2xl border border-slate-200/80 hover:border-slate-300 transition-colors"
                        >
                          {/* Product Thumbnail in Invoice List */}
                          <div className="w-12 h-12 rounded-xl bg-white border border-slate-200 overflow-hidden shrink-0 flex items-center justify-center">
                            {itemImage ? (
                              <img
                                src={itemImage}
                                alt={item.name}
                                onClick={() => setNewOrderPreviewImage({ url: itemImage, title: item.name })}
                                className="w-full h-full object-contain cursor-zoom-in"
                              />
                            ) : (
                              <Package size={18} className="text-slate-300" />
                            )}
                          </div>

                          <div className="flex-1 min-w-[140px]">
                            <p className="font-extrabold text-slate-800 text-xs">{item.name}</p>
                            <div className="flex items-center gap-1.5 mt-0.5 text-[10px] text-slate-500">
                              <span className="bg-white border border-slate-200 px-1.5 py-0.2 rounded font-bold">{item.category}</span>
                              {item.variantName && (
                                <span className="bg-purple-100 text-purple-800 px-1.5 py-0.2 rounded font-extrabold">
                                  {item.variantName}
                                </span>
                              )}
                            </div>
                          </div>

                          {/* Editable Unit Price */}
                          <div className="w-28">
                            <label className="text-[9px] font-bold text-slate-400 block mb-0.5">
                              {lang === 'fr' ? 'Prix unitaire (DA)' : 'سعر الوحدة (دج)'}
                            </label>
                            <input
                              type="number"
                              min="0"
                              value={item.price}
                              onChange={(e) => {
                                const val = Number(e.target.value);
                                setNewOrderItems((prev) => {
                                  const up = [...prev];
                                  up[idx] = { ...up[idx], price: Math.max(0, val) };
                                  return up;
                                });
                              }}
                              className="w-full bg-white border border-slate-200 rounded-lg px-2 py-1 font-bold text-slate-800 text-xs"
                            />
                          </div>

                          {/* Quantity Stepper */}
                          <div className="w-28">
                            <label className="text-[9px] font-bold text-slate-400 block mb-0.5 text-center">
                              {lang === 'fr' ? 'Quantité' : 'الكمية'}
                            </label>
                            <div className="flex items-center bg-white border border-slate-200 rounded-lg overflow-hidden">
                              <button
                                type="button"
                                onClick={() => {
                                  setNewOrderItems((prev) => {
                                    const up = [...prev];
                                    if (up[idx].quantity <= 1) return prev.filter((_, i) => i !== idx);
                                    up[idx] = { ...up[idx], quantity: up[idx].quantity - 1 };
                                    return up;
                                  });
                                }}
                                className="px-2 py-1 text-slate-600 hover:bg-slate-100 font-black text-xs cursor-pointer"
                              >
                                -
                              </button>
                              <input
                                type="number"
                                min="1"
                                value={item.quantity}
                                onChange={(e) => {
                                  const val = Number(e.target.value);
                                  setNewOrderItems((prev) => {
                                    const up = [...prev];
                                    up[idx] = { ...up[idx], quantity: Math.max(1, val) };
                                    return up;
                                  });
                                }}
                                className="w-full py-1 font-extrabold text-slate-800 text-xs text-center focus:outline-hidden"
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  setNewOrderItems((prev) => {
                                    const up = [...prev];
                                    up[idx] = { ...up[idx], quantity: up[idx].quantity + 1 };
                                    return up;
                                  });
                                }}
                                className="px-2 py-1 text-slate-600 hover:bg-slate-100 font-black text-xs cursor-pointer"
                              >
                                +
                              </button>
                            </div>
                          </div>

                          {/* Line Subtotal */}
                          <div className="w-24 text-left sm:text-right">
                            <span className="text-[9px] font-bold text-slate-400 block">
                              {lang === 'fr' ? 'Total ligne' : 'المجموع الجزئي'}
                            </span>
                            <span className="font-black text-xs text-brand-dark">
                              {formatPrice(item.price * item.quantity)}
                            </span>
                          </div>

                          <button
                            type="button"
                            onClick={() => setNewOrderItems((prev) => prev.filter((_, i) => i !== idx))}
                            className="p-1.5 text-rose-500 hover:text-rose-700 hover:bg-rose-50 rounded-lg mt-2 sm:mt-0 cursor-pointer"
                            title={lang === 'fr' ? 'Supprimer' : 'حذف من الفاتورة'}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Quick Image Zoom Lightbox inside Create Order Modal */}
              {newOrderPreviewImage && (
                <div
                  onClick={() => setNewOrderPreviewImage(null)}
                  className="fixed inset-0 z-60 bg-slate-900/75 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in"
                >
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="bg-white rounded-3xl max-w-md w-full p-4 shadow-2xl border border-slate-100 space-y-3"
                  >
                    <div className="flex items-center justify-between">
                      <h4 className="font-extrabold text-slate-800 text-xs truncate">{newOrderPreviewImage.title}</h4>
                      <button
                        type="button"
                        onClick={() => setNewOrderPreviewImage(null)}
                        className="p-1 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
                      >
                        <X size={16} />
                      </button>
                    </div>
                    <div className="w-full h-72 bg-slate-50 rounded-2xl overflow-hidden flex items-center justify-center border border-slate-100">
                      <img
                        src={newOrderPreviewImage.url}
                        alt={newOrderPreviewImage.title}
                        className="max-w-full max-h-full object-contain"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Delivery cost & Payment Method & Paid Amount */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2">
                <div className="space-y-1">
                  <label className="font-extrabold text-slate-700 text-xs">
                    {lang === 'fr' ? 'Frais de livraison (DA)' : 'تكلفة التوصيل (دج)'}
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={newOrderDeliveryCost}
                    onChange={(e) => setNewOrderDeliveryCost(Number(e.target.value))}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
                  />
                </div>

                <div className="space-y-1">
                  <label className="font-extrabold text-slate-700 text-xs">
                    {lang === 'fr' ? 'Montant Payé Immédiatement (DA)' : 'المبلغ المدفوع فوراً (دج)'}
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={newOrderPaidAmount}
                    onChange={(e) => setNewOrderPaidAmount(Number(e.target.value))}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3 text-xs font-extrabold text-emerald-600 focus:outline-hidden focus:border-brand-cyan"
                  />
                </div>

                <div className="space-y-1">
                  <label className="font-extrabold text-slate-700 text-xs">
                    {lang === 'fr' ? 'Mode de paiement' : 'طريقة الدفع'}
                  </label>
                  <select
                    value={newOrderPaymentMethod}
                    onChange={(e) => setNewOrderPaymentMethod(e.target.value as 'cash' | 'credit')}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3 text-xs font-bold text-slate-800 focus:outline-hidden focus:border-brand-cyan"
                  >
                    <option value="credit">{lang === 'fr' ? 'Crédit (Dette 20j)' : 'آجل (دين 20 يوم)'}</option>
                    <option value="cash">{lang === 'fr' ? 'Comptant / Cash' : 'نقداً عند التسليم'}</option>
                  </select>
                </div>
              </div>

              {/* Notes */}
              <div className="space-y-1">
                <label className="font-extrabold text-slate-700 text-xs">
                  {lang === 'fr' ? 'Remarques / Notes internes' : 'ملاحظات الفاتورة والطلب'}
                </label>
                <input
                  type="text"
                  value={newOrderNotes}
                  onChange={(e) => setNewOrderNotes(e.target.value)}
                  placeholder={lang === 'fr' ? 'Notes ou instructions de livraison...' : 'أي ملاحظات أو تعليمات خاصة...'}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-3 text-xs font-medium text-slate-800 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>

              {/* Totals Preview */}
              {(() => {
                const totalBefore = newOrderItems.reduce(
                  (sum, item) => sum + (Number(item.price) || 0) * (Number(item.quantity) || 1),
                  0
                );
                const delivery = Number(newOrderDeliveryCost) || 0;
                const netTotal = totalBefore + delivery;
                const paid = Math.max(0, Number(newOrderPaidAmount) || 0);
                const remaining = Math.max(0, netTotal - paid);

                return (
                  <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 space-y-1.5 font-bold">
                    <div className="flex justify-between text-slate-600">
                      <span>{lang === 'fr' ? 'Sous-total :' : 'المجموع الفرعي :'}</span>
                      <span>{formatPrice(totalBefore)}</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>{lang === 'fr' ? 'Livraison :' : 'التوصيل :'}</span>
                      <span>+{formatPrice(delivery)}</span>
                    </div>
                    <div className="flex justify-between text-slate-900 font-extrabold text-sm border-t border-slate-200 pt-1.5">
                      <span>{lang === 'fr' ? 'Total Net :' : 'الصافي الإجمالي :'}</span>
                      <span>{formatPrice(netTotal)}</span>
                    </div>
                    <div className="flex justify-between text-emerald-600">
                      <span>{lang === 'fr' ? 'Montant payé :' : 'المبلغ المدفوع :'}</span>
                      <span>{formatPrice(paid)}</span>
                    </div>
                    <div className="flex justify-between text-rose-600 font-extrabold">
                      <span>{lang === 'fr' ? 'Reste à payer (Dette) :' : 'المتبقي (دين) :'}</span>
                      <span>{formatPrice(remaining)}</span>
                    </div>
                  </div>
                );
              })()}
            </div>

            <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setShowCreateOrderModal(false)}
                className="px-4 py-2 bg-slate-200 hover:bg-slate-300 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer"
              >
                {lang === 'fr' ? 'Annuler' : 'إلغاء'}
              </button>
              <button
                type="button"
                disabled={loading || newOrderItems.length === 0 || !newOrderDoctorName.trim()}
                onClick={handleSaveNewOrder}
                className="px-5 py-2 bg-brand-cyan hover:bg-brand-cyan/90 disabled:opacity-50 text-white text-xs font-extrabold rounded-xl transition-all flex items-center gap-2 shadow-xs cursor-pointer"
              >
                <Check size={16} />
                {loading
                  ? (lang === 'fr' ? 'Création en cours...' : 'جاري الإنشاء...')
                  : (lang === 'fr' ? 'Créer la Facture' : 'تأكيد وحفظ الفاتورة')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Order Details & Yalidine express Modal */}
      {selectedOrderForDetail && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-3xl w-full max-w-4xl shadow-2xl border border-slate-100 overflow-hidden flex flex-col my-8">
            {/* Header */}
            <div className="px-6 py-4 border-b border-slate-100 bg-slate-50 flex justify-between items-center">
              <div className="flex items-center gap-3">
                <span className="font-extrabold text-slate-800 text-base">
                  {lang === 'fr' ? `Détails Commande #${selectedOrderForDetail.id ? selectedOrderForDetail.id.slice(-6).toUpperCase() : 'UNKNOWN'}` : `تفاصيل الطلب #${selectedOrderForDetail.id ? selectedOrderForDetail.id.slice(-6).toUpperCase() : 'UNKNOWN'}`}
                </span>
                <span className={`text-[10px] font-bold px-2 py-0.5 rounded-lg uppercase ${selectedOrderForDetail.status === 'delivered' ? 'bg-emerald-100 text-emerald-800' :
                    selectedOrderForDetail.status === 'cancelled' ? 'bg-rose-100 text-rose-800' :
                      selectedOrderForDetail.status === 'shipped' ? 'bg-blue-100 text-blue-800' :
                        selectedOrderForDetail.status === 'preparing' ? 'bg-amber-100 text-amber-800' :
                          'bg-slate-100 text-slate-800'
                  }`}>
                  {selectedOrderForDetail.status}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSelectedOrderForDetail(null)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100"
              >
                <X size={18} />
              </button>
            </div>

            {/* Content */}
            <div className="p-6 overflow-y-auto max-h-[70vh] space-y-6">
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">

                {/* Left side: Items & Financial Summary */}
                <div className="lg:col-span-2 space-y-4">
                  <h4 className="text-xs font-black text-slate-400 uppercase tracking-wider">
                    {lang === 'fr' ? 'Articles commandés' : 'المنتجات المطلوبة'}
                  </h4>
                  <div className="border border-slate-100 rounded-2xl overflow-hidden">
                    <table className="w-full text-left md:rtl:text-right border-collapse">
                      <thead>
                        <tr className="bg-slate-50 text-[10px] font-bold text-slate-500 border-b border-slate-100">
                          <th className="p-3">{lang === 'fr' ? 'Désignation' : 'المنتج'}</th>
                          <th className="p-3 text-center">{lang === 'fr' ? 'Prix' : 'السعر'}</th>
                          <th className="p-3 text-center">{lang === 'fr' ? 'Qté' : 'الكمية'}</th>
                          <th className="p-3 text-right">{lang === 'fr' ? 'Total' : 'المجموع'}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-50 text-xs">
                        {selectedOrderForDetail.items.map((item, idx) => (
                          <tr key={idx} className="hover:bg-slate-50/50">
                            <td className="p-3 font-semibold text-slate-800">{item.name}</td>
                            <td className="p-3 text-center text-slate-500">{formatPrice(item.price)}</td>
                            <td className="p-3 text-center font-bold text-slate-700">{item.quantity}</td>
                            <td className="p-3 text-right font-bold text-slate-800">{formatPrice(item.price * item.quantity)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Financial breakdown */}
                  <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 text-xs space-y-2">
                    <div className="flex justify-between text-slate-600">
                      <span>{lang === 'fr' ? 'Sous-total brut' : 'المجموع الإجمالي'}</span>
                      <span className="font-semibold">{formatPrice(selectedOrderForDetail.totalBeforeDiscount)}</span>
                    </div>
                    {selectedOrderForDetail.discountAmount > 0 && (
                      <div className="flex justify-between text-rose-500 font-semibold">
                        <span>{lang === 'fr' ? 'Remises appliquées' : 'التخفيضات المطبقة'}</span>
                        <span>-{formatPrice(selectedOrderForDetail.discountAmount)}</span>
                      </div>
                    )}
                    {selectedOrderForDetail.deliveryCost !== undefined && (
                      <div className="flex justify-between text-slate-600 font-semibold">
                        <span>{lang === 'fr' ? 'Frais de livraison' : 'تكلفة التوصيل'}</span>
                        <span>+{formatPrice(selectedOrderForDetail.deliveryCost)}</span>
                      </div>
                    )}
                    <div className="flex justify-between border-t border-slate-200/60 pt-2 font-black text-slate-800 text-sm">
                      <span>{lang === 'fr' ? 'Net à payer' : 'الصافي المطلوب'}</span>
                      <span>{formatPrice(selectedOrderForDetail.totalAfterDiscount)}</span>
                    </div>
                  </div>
                </div>

                {/* Right side: Doctor, Delivery Address & Yalidine Action */}
                <div className="space-y-4">
                  <div>
                    <h4 className="text-xs font-black text-slate-400 uppercase tracking-wider mb-2">
                      {lang === 'fr' ? 'Destinataire / Cabinet' : 'معلومات المستلم والعيادة'}
                    </h4>
                    <div className="bg-slate-50/50 p-4 rounded-2xl border border-slate-100 text-xs space-y-2">
                      <p className="text-slate-800"><strong className="text-slate-500">{lang === 'fr' ? 'Nom :' : 'الاسم:'}</strong> {selectedOrderForDetail.doctorName}</p>
                      <p className="text-slate-800"><strong className="text-slate-500">{lang === 'fr' ? 'Téléphone :' : 'الهاتف:'}</strong> {selectedOrderForDetail.doctorPhone}</p>
                      <p className="text-slate-800"><strong className="text-slate-500">{lang === 'fr' ? 'Clinique :' : 'العيادة:'}</strong> {selectedOrderForDetail.doctorClinic}</p>
                      {selectedOrderForDetail.doctorWilayaName && (
                        <p className="text-slate-800">
                          <strong className="text-slate-500">{lang === 'fr' ? 'Adresse :' : 'العنوان:'}</strong> {selectedOrderForDetail.doctorWilayaName} - {selectedOrderForDetail.doctorCommuneName}
                        </p>
                      )}
                      {selectedOrderForDetail.deliveryType && (
                        <p className="text-slate-800">
                          <strong className="text-slate-500">{lang === 'fr' ? 'Type Livraison :' : 'نوع التوصيل:'}</strong>{' '}
                          {selectedOrderForDetail.deliveryType === 'free' ? (lang === 'fr' ? 'Gratuit (Djelfa)' : 'مجاني (الجلفة)') :
                            selectedOrderForDetail.deliveryType === 'to_office' ? (lang === 'fr' ? 'Bureau de livraison' : 'مكتب شركة الشحن') :
                              (lang === 'fr' ? 'Clinique' : 'العيادة')}
                        </p>
                      )}
                      {selectedOrderForDetail.notes && (
                        <p className="text-slate-800 italic bg-amber-50/50 border border-amber-100 p-2 rounded-xl mt-1 text-[11px]">
                          <strong>Note:</strong> {selectedOrderForDetail.notes}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Status Management */}
                  <div>
                    <h4 className="text-xs font-black text-slate-400 uppercase tracking-wider mb-2">
                      {lang === 'fr' ? 'Statut du flux' : 'إدارة حالة الطلب'}
                    </h4>
                    <select
                      value={selectedOrderForDetail.status}
                      onChange={(e) => handleUpdateOrderStatus(selectedOrderForDetail.id, e.target.value as OrderStatus)}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2 px-3 focus:outline-none focus:border-brand-cyan text-xs text-slate-800 font-bold"
                    >
                      <option value="pending">En attente / Pending</option>
                      <option value="confirmed">Confirmé / Confirmed</option>
                      <option value="preparing">En préparation / Preparing</option>
                      <option value="shipped">Expédié / Shipped</option>
                      <option value="delivered">Livré / Delivered</option>
                      <option value="cancelled">Annulé / Cancelled</option>
                    </select>
                  </div>

                  {/* Yalidine Integration */}
                  <div className="border-t border-slate-100 pt-4">
                    <h4 className="text-xs font-black text-slate-400 uppercase tracking-wider mb-2 flex items-center gap-1.5">
                      <Truck size={14} className="text-brand-cyan" />
                      Yalidine Express
                    </h4>

                    {!yalidineConfig.enabled ? (
                      <p className="text-[10px] text-slate-400 italic">
                        {lang === 'fr' ? 'L\'intégration Yalidine est désactivée dans les réglages.' : 'ربط شركة يالدين معطل في الإعدادات.'}
                      </p>
                    ) : selectedOrderForDetail.yalidineTrackingNumber ? (
                      <div className="bg-emerald-50/50 border border-emerald-100 p-3.5 rounded-2xl text-xs space-y-2">
                        <div className="flex justify-between items-center">
                          <span className="text-slate-500 font-bold">{lang === 'fr' ? 'N° Suivi :' : 'رقم التتبع:'}</span>
                          <span className="font-mono font-black text-slate-800">{selectedOrderForDetail.yalidineTrackingNumber}</span>
                        </div>
                        <div className="flex justify-between items-center">
                          <span className="text-slate-500 font-bold">{lang === 'fr' ? 'Statut Yalidine :' : 'حالة الطرد:'}</span>
                          <span className="bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-md font-semibold text-[10px]">{selectedOrderForDetail.yalidineStatus || 'created'}</span>
                        </div>
                        {selectedOrderForDetail.yalidineLabelUrl && (
                          <a
                            href={selectedOrderForDetail.yalidineLabelUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block text-center bg-brand-cyan text-white font-extrabold text-[10px] py-1.5 rounded-xl hover:bg-brand-cyan/95 transition-colors mt-2"
                          >
                            {lang === 'fr' ? 'Imprimer le bordereau' : 'طباعة ملصق الشحن'}
                          </a>
                        )}
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleSendToYalidine(selectedOrderForDetail)}
                        disabled={yalidineSubmitting}
                        className="w-full flex items-center justify-center gap-2 bg-brand-cyan text-white font-bold text-xs py-2.5 px-4 rounded-xl hover:bg-brand-cyan/90 transition-all shadow-xs disabled:opacity-50"
                      >
                        {yalidineSubmitting ? (
                          <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" />
                        ) : (
                          <Truck size={14} />
                        )}
                        <span>
                          {yalidineConfig.isSandbox
                            ? (lang === 'fr' ? 'Simuler l\'envoi (Sandbox)' : 'محاكاة الشحن (تجريبي)')
                            : (lang === 'fr' ? 'Générer Colis Yalidine' : 'إرسال لشركة يالدين')}
                        </span>
                      </button>
                    )}
                  </div>

                </div>

              </div>
            </div>

            {/* Footer Buttons */}
            <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex flex-wrap justify-end gap-3">
              <button
                type="button"
                onClick={() => handleStartEditOrder(selectedOrderForDetail)}
                className="flex items-center gap-1.5 bg-amber-500 hover:bg-amber-600 text-white font-bold px-4 py-2 rounded-xl text-xs transition-colors"
              >
                <Edit3 size={14} />
                {lang === 'fr' ? 'Modifier la commande' : 'تعديل الطلب'}
              </button>
              <button
                type="button"
                onClick={() => onPrintInvoice(selectedOrderForDetail)}
                className="flex items-center gap-2 border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-bold px-4 py-2 rounded-xl text-xs transition-colors"
              >
                <FileText size={14} />
                {lang === 'fr' ? 'Imprimer Facture (A4)' : 'طباعة الفاتورة (A4)'}
              </button>
              <button
                type="button"
                onClick={() => setSelectedOrderForDetail(null)}
                className="bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold px-4 py-2 rounded-xl text-xs transition-colors"
              >
                {lang === 'fr' ? 'Fermer' : 'إغلاق'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Product Add/Edit Overlay Modal */}
      {showProductForm && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <form
            onSubmit={handleSaveProduct}
            className="bg-white rounded-3xl w-full max-w-lg shadow-2xl border border-slate-100 overflow-hidden flex flex-col my-8"
          >
            <div className="px-6 py-4 border-b border-slate-100 bg-slate-50 flex justify-between items-center">
              <span className="font-extrabold text-slate-800 text-base">
                {editingProduct ? getTranslation(lang, 'editProduct') : getTranslation(lang, 'addNewProduct')}
              </span>
              <button
                type="button"
                onClick={() => setShowProductForm(false)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-6 space-y-4 max-h-[70vh] overflow-y-auto text-sm font-medium">
              {/* Product Type Toggle: Simple vs Variable */}
              <div className="p-4 bg-purple-50/60 rounded-2xl border border-purple-100 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-extrabold text-purple-900">
                      {lang === 'fr' ? 'Type de produit : Variable (Options)' : 'نظام المنتجات المتغيرة (Variable Product)'}
                    </p>
                    <p className="text-[11px] text-purple-700">
                      {lang === 'fr'
                        ? 'Permet d\'ajouter des variantes (Tailles, Couleurs) avec prix et stock par variante.'
                        : 'إضافة خيارات وأحجام وألوان متعددة للمنتج لكل منها سعر ومخزون خاص.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPIsVariable(prev => !prev)}
                    className={`w-11 h-6 rounded-full transition-all relative shrink-0 ${pIsVariable ? 'bg-purple-600' : 'bg-slate-200'}`}
                  >
                    <div className={`w-4 h-4 rounded-full bg-white absolute top-1 transition-all shadow-sm ${pIsVariable ? 'right-1' : 'left-1'}`} />
                  </button>
                </div>

                {pIsVariable && (
                  <div className="space-y-4 pt-2 border-t border-purple-200">
                    {/* Add Attribute UI */}
                    <div className="space-y-2">
                      <label className="text-xs font-bold text-purple-900 block">
                        {lang === 'fr' ? '1. Ajouter un attribut (ex: Couleur, Taille)' : '1. إضافة خاصية جديدة (مثال: اللون، الحجم)'}
                      </label>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input
                          type="text"
                          placeholder={lang === 'fr' ? 'Nom (ex: Couleur)' : 'اسم الخاصية (مثال: اللون)'}
                          value={newAttrName}
                          onChange={(e) => setNewAttrName(e.target.value)}
                          className="bg-white border border-purple-200 rounded-xl px-3 py-2 text-xs font-semibold focus:outline-hidden focus:border-purple-500"
                        />
                        <input
                          type="text"
                          placeholder={lang === 'fr' ? 'Options séparées par virgules (ex: A1, A2, A3)' : 'الخيارات تفصل بفاصلة (مثال: A1, A2, A3)'}
                          value={newAttrOptions}
                          onChange={(e) => setNewAttrOptions(e.target.value)}
                          className="bg-white border border-purple-200 rounded-xl px-3 py-2 text-xs font-semibold focus:outline-hidden focus:border-purple-500"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={handleAddAttribute}
                        className="w-full bg-purple-600 text-white font-bold text-xs py-2 rounded-xl hover:bg-purple-700 transition-colors flex items-center justify-center gap-1"
                      >
                        <Plus size={14} />
                        {lang === 'fr' ? 'Ajouter cet attribut' : 'إضافة هذه الخاصية'}
                      </button>
                    </div>

                    {/* Attributes List */}
                    {pAttributes.length > 0 && (
                      <div className="space-y-2">
                        <label className="text-xs font-bold text-slate-700 block">
                          {lang === 'fr' ? 'Attributs créés :' : 'الخصائص المضافة:'}
                        </label>
                        <div className="space-y-1.5">
                          {pAttributes.map((attr, idx) => (
                            <div key={idx} className="flex items-center justify-between bg-white p-2.5 rounded-xl border border-purple-200 text-xs">
                              <div>
                                <span className="font-extrabold text-purple-900">{attr.name}: </span>
                                <span className="text-slate-600 font-semibold">{attr.options.join(', ')}</span>
                              </div>
                              <button
                                type="button"
                                onClick={() => handleRemoveAttribute(idx)}
                                className="text-rose-500 hover:bg-rose-50 p-1 rounded-lg transition-colors"
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          ))}
                        </div>

                        <button
                          type="button"
                          onClick={handleGenerateVariants}
                          className="w-full bg-emerald-600 text-white font-black text-xs py-2.5 rounded-xl hover:bg-emerald-700 transition-all flex items-center justify-center gap-1.5 shadow-xs mt-2"
                        >
                          <RefreshCw size={14} />
                          {lang === 'fr' ? 'Générer les combinaisons de variants' : 'توليد كافة خيارات التشكيل (Variants)'}
                        </button>
                      </div>
                    )}

                    {/* Variants Matrix Table */}
                    {pVariants.length > 0 && (
                      <div className="space-y-2">
                        <label className="text-xs font-bold text-slate-700 block">
                          {lang === 'fr' ? `Variantes générées (${pVariants.length}) :` : `قائمة الخيارات والتعديل عليها (${pVariants.length}):`}
                        </label>
                        <div className="max-h-60 overflow-y-auto space-y-2 border border-purple-200 rounded-2xl p-2 bg-white">
                          {pVariants.map((v) => (
                            <div key={v.id} className="p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs space-y-2">
                              <div className="flex items-center justify-between">
                                <div className="flex items-center gap-2">
                                  <span className="font-extrabold text-slate-800">{v.name}</span>
                                  {v.purchasePrice !== undefined && v.purchasePrice > 0 && v.price > 0 && (
                                    <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full ${
                                      v.price > v.purchasePrice ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700 border border-rose-200'
                                    }`}>
                                      {v.price > v.purchasePrice
                                        ? `+${Math.round(((v.price - v.purchasePrice) / v.purchasePrice) * 100)}%`
                                        : `-${Math.round(((v.purchasePrice - v.price) / v.purchasePrice) * 100)}%`}
                                    </span>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveVariant(v.id)}
                                  className="text-rose-500 hover:text-rose-700"
                                >
                                  <Trash2 size={14} />
                                </button>
                              </div>
                              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                                <div>
                                  <label className="text-[10px] text-slate-400 font-bold block">{lang === 'fr' ? 'Prix (DA)' : 'السعر (د.ج)'}</label>
                                  <input
                                    type="number"
                                    min="0"
                                    value={v.price ?? 0}
                                    onChange={(e) => handleUpdateVariant(v.id, 'price', e.target.value === '' ? 0 : parseFloat(e.target.value) || 0)}
                                    className="w-full bg-white border border-slate-200 rounded-lg px-2 py-1 text-xs font-bold font-mono text-purple-900"
                                  />
                                </div>
                                <div>
                                  <label className="text-[10px] text-emerald-700 font-bold block">{lang === 'fr' ? 'Prix d\'achat' : 'سعر الشراء'}</label>
                                  <input
                                    type="number"
                                    min="0"
                                    value={v.purchasePrice ?? 0}
                                    onChange={(e) => handleUpdateVariant(v.id, 'purchasePrice', e.target.value === '' ? 0 : parseFloat(e.target.value) || 0)}
                                    className="w-full bg-white border border-emerald-200 rounded-lg px-2 py-1 text-xs font-bold font-mono text-emerald-900"
                                    placeholder="0"
                                  />
                                </div>
                                <div>
                                  <label className="text-[10px] text-slate-400 font-bold block">{lang === 'fr' ? 'Stock' : 'المخزون'}</label>
                                  <input
                                    type="number"
                                    min="0"
                                    value={v.stock ?? 0}
                                    onChange={(e) => handleUpdateVariant(v.id, 'stock', e.target.value === '' ? 0 : parseInt(e.target.value, 10) || 0)}
                                    className="w-full bg-white border border-slate-200 rounded-lg px-2 py-1 text-xs font-bold"
                                  />
                                </div>
                                <div>
                                  <label className="text-[10px] text-slate-400 font-bold block">{lang === 'fr' ? 'Image (Upload/Lien)' : 'صورة الحجم'}</label>
                                  <div className="flex items-center gap-1.5">
                                    <input
                                      type="text"
                                      placeholder="https://..."
                                      value={v.image || ''}
                                      onChange={(e) => handleUpdateVariant(v.id, 'image', e.target.value)}
                                      className="w-full bg-white border border-slate-200 rounded-lg px-2 py-1 text-[11px] font-mono"
                                    />
                                    <input
                                      type="file"
                                      id={`v-file-${v.id}`}
                                      accept="image/*"
                                      onChange={async (e) => {
                                        const file = e.target.files?.[0];
                                        if (!file) return;
                                        try {
                                          const cloudUrl = await uploadImageToCloud(file, 'variants');
                                          handleUpdateVariant(v.id, 'image', cloudUrl);
                                        } catch {
                                          const compressed = await compressImage(file, 500, 500, 0.72);
                                          handleUpdateVariant(v.id, 'image', compressed);
                                        }
                                        e.target.value = '';
                                      }}
                                      className="hidden"
                                    />
                                    <label
                                      htmlFor={`v-file-${v.id}`}
                                      className="px-2 py-1 bg-purple-600 hover:bg-purple-700 text-white rounded-lg cursor-pointer text-xs font-bold shrink-0 flex items-center gap-1 shadow-xs"
                                      title={lang === 'fr' ? 'Téléverser depuis l\'appareil 📁' : 'رفع صورة من الجهاز 📁'}
                                    >
                                      <Upload size={12} />
                                    </label>
                                  </div>
                                  {v.image && (
                                    <img src={v.image} alt={v.name} width={32} height={32} loading="lazy" decoding="async" style={{ aspectRatio: '1 / 1' }} className="w-8 h-8 rounded-lg object-cover border border-slate-200 mt-1 shadow-2xs shrink-0" />
                                  )}
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <label className="text-slate-500 font-bold text-xs">{lang === 'fr' ? 'Nom du produit' : 'اسم المنتج'}</label>
                <input
                  type="text"
                  required
                  value={pName}
                  onChange={(e) => setPName(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>

              <div className="space-y-1">
                <label className="text-slate-500 font-bold text-xs flex items-center justify-between">
                  <span>{lang === 'fr' ? 'Prix Brut (DA)' : 'السعر الأساسي (دج)'}</span>
                  {pIsVariable && (
                    <span className="text-[10px] text-purple-600 font-normal">
                      ({lang === 'fr' ? 'Optionnel: calculé depuis les variantes' : 'اختياري: سيُحسب من المتغيرات تلقائياً'})
                    </span>
                  )}
                </label>
                <input
                  type="number"
                  required={!pIsVariable}
                  min={pIsVariable ? "0" : "1"}
                  value={pPrice}
                  onChange={(e) => setPPrice(Number(e.target.value))}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-slate-500 font-bold text-xs flex items-center gap-1">
                    <DollarSign size={11} className="text-emerald-500" />
                    {lang === 'fr' ? 'Prix d\'achat (DA)' : 'سعر الشراء (دج)'}
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={pPurchasePrice}
                    onChange={(e) => setPPurchasePrice(Number(e.target.value))}
                    className="w-full bg-slate-50 border border-emerald-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-emerald-400"
                    placeholder="0"
                  />
                  {pPurchasePrice > 0 && pPrice > 0 && (
                    <p className={`text-[10px] font-bold mt-0.5 ${
                      pPrice > pPurchasePrice ? 'text-emerald-600' : 'text-rose-500'
                    }`}>
                      {pPrice > pPurchasePrice
                        ? `✓ فائدة: ${Math.round(((pPrice - pPurchasePrice) / pPurchasePrice) * 100)}% (+${(pPrice - pPurchasePrice).toLocaleString()} دج)`
                        : `✗ خسارة: ${Math.round(((pPurchasePrice - pPrice) / pPurchasePrice) * 100)}%`
                      }
                    </p>
                  )}
                </div>

                <div className="space-y-1">
                  <label className="text-slate-500 font-bold text-xs">{lang === 'fr' ? 'Remise (%)' : 'التخفيض (%)'}</label>
                  <input
                    type="number"
                    min="0"
                    max="99"
                    value={pDiscount}
                    onChange={(e) => setPDiscount(Number(e.target.value))}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-slate-500 font-bold text-xs">Stock</label>
                  <input
                    type="number"
                    required
                    min="0"
                    value={pStock}
                    onChange={(e) => setPStock(Number(e.target.value))}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-slate-500 font-bold text-xs">{getTranslation(lang, 'stockAlert')}</label>
                  <input
                    type="number"
                    required
                    min="1"
                    value={pLowStock}
                    onChange={(e) => setPLowStock(Number(e.target.value))}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-slate-500 font-bold text-xs">{getTranslation(lang, 'categories')}</label>
                <div className="flex gap-2">
                  <select
                    value={pCategory}
                    onChange={(e) => setPCategory(e.target.value as any)}
                    className="flex-1 bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                  >
                    {customCategories.map(cat => (
                      <option key={cat} value={cat}>{cat}</option>
                    ))}
                  </select>
                  <div className="flex gap-1">
                    <input
                      type="text"
                      value={newCategoryInput}
                      onChange={(e) => setNewCategoryInput(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAddCategory(); } }}
                      placeholder={lang === 'fr' ? 'Nouvelle catégorie...' : 'فئة جديدة...'}
                      className="w-36 bg-slate-50 border border-slate-200 rounded-xl py-2 px-3 text-xs focus:outline-hidden focus:border-brand-cyan"
                    />
                    <button
                      type="button"
                      onClick={handleAddCategory}
                      disabled={savingCategory || !newCategoryInput.trim()}
                      className="bg-brand-cyan text-white font-bold text-xs px-3 rounded-xl hover:bg-brand-cyan/90 transition-all disabled:opacity-50 flex items-center gap-1"
                    >
                      {savingCategory ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
                      {lang === 'fr' ? 'Ajouter' : 'أضف'}
                    </button>
                  </div>
                </div>
                {customCategories.filter(c => !['Équipements','Consommables','Instruments','Orthodontie','Hygiène & Stérilisation','Prothèse dentaire'].includes(c)).length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1">
                    {customCategories.filter(c => !['Équipements','Consommables','Instruments','Orthodontie','Hygiène & Stérilisation','Prothèse dentaire'].includes(c)).map(cat => (
                      <span key={cat} className="flex items-center gap-1 bg-brand-cyan/10 text-brand-cyan text-[10px] font-bold px-2 py-0.5 rounded-md border border-brand-cyan/20">
                        {cat}
                        <button type="button" onClick={() => handleDeleteCategory(cat)} className="text-rose-400 hover:text-rose-600 ml-0.5"><X size={10} /></button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <label className="text-slate-500 font-bold text-xs">{getTranslation(lang, 'expiryDate')} (AAAA-MM-JJ)</label>
                <input
                  type="text"
                  placeholder="2027-12-31"
                  value={pExpiry}
                  onChange={(e) => setPExpiry(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>

              <div className="space-y-1">
                <label className="text-slate-500 font-bold text-xs flex items-center gap-1">
                  <ImageIcon size={12} />{lang === 'fr' ? 'Image du produit' : 'صورة المنتج'}
                </label>
                <div className="flex items-center gap-3">
                  {pImage && (
                    <img src={pImage} alt="" width={64} height={64} loading="lazy" decoding="async" style={{ aspectRatio: '1 / 1' }} className="w-16 h-16 rounded-xl object-cover border border-slate-200 shrink-0" referrerPolicy="no-referrer" />
                  )}
                  <input type="file" accept="image/*" onChange={handleImageUpload} className="text-xs file:mr-2 file:py-2 file:px-3 file:rounded-lg file:border-0 file:bg-brand-cyan/10 file:text-brand-cyan file:font-bold" />
                  {isUploadingImage && (
                    <div className="flex items-center gap-1.5 text-xs text-brand-cyan font-bold">
                      <Loader2 className="animate-spin" size={14} />
                      <span>{lang === 'fr' ? 'Téléversement...' : 'جاري الرفع...'}</span>
                    </div>
                  )}
                </div>
                <input
                  type="url"
                  value={pImage && !pImage.startsWith('data:') ? pImage : ''}
                  onChange={(e) => setPImage(e.target.value)}
                  placeholder={lang === 'fr' ? 'Ou URL de l\'image' : 'أو رابط الصورة'}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2 px-3 text-xs focus:outline-hidden focus:border-brand-cyan mt-1"
                />
              </div>

              {/* Barcode Generator + Factory Barcode Scanner + Live 1D Preview */}
              <div className="space-y-2.5 bg-slate-50/90 p-3.5 rounded-2xl border border-slate-200/80">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-slate-700 font-extrabold text-xs flex items-center gap-1.5">
                    <ScanBarcode size={15} className="text-brand-cyan" />
                    <span>{lang === 'fr' ? 'Code-barres 1D (EAN-13 / Code-128 • Étiquette 40×20mm)' : 'الباركود الخطي للمنتج (1D Barcode • ملصق 40×20 ملم)'}</span>
                  </label>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-100 text-sky-800">
                    {lang === 'fr' ? 'Compatible lecteur USB & Caméra' : 'متوافق مع الماسح الضوئي وكاميرا الهاتف'}
                  </span>
                </div>

                <div className="flex flex-wrap gap-2">
                  <input
                    type="text"
                    value={pBarcode}
                    onChange={(e) => setPBarcode(e.target.value)}
                    placeholder={lang === 'fr' ? 'Scannez le code usine ou générez un EAN-13...' : 'امسح باركود العلبة الأصلي بالـ USB أو اضغط توليد...'}
                    dir="ltr"
                    className="flex-1 min-w-[180px] bg-white border border-slate-200 rounded-xl py-2.5 px-3.5 focus:outline-hidden focus:border-brand-cyan font-mono font-bold text-sm text-slate-900"
                  />
                  <button
                    type="button"
                    onClick={() => setShowProductFormCameraScanner(true)}
                    title={lang === 'fr' ? 'Scanner le code-barres original du produit' : 'مسح الباركود الأصلي المطبوع على علبة المنتج بالكاميرا أو الماسح'}
                    className="shrink-0 flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-black text-xs px-3.5 py-2.5 rounded-xl transition-all shadow-sm cursor-pointer"
                  >
                    <Camera size={14} />
                    <span>{lang === 'fr' ? 'Scanner Original 📷' : 'مسح باركود العلبة 📷'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={generateBarcode}
                    title={lang === 'fr' ? 'Générer un nouveau code-barres EAN-13' : 'توليد باركود EAN-13 جديد للمنتجات التي ليس لها باركود'}
                    className="shrink-0 flex items-center gap-1.5 bg-brand-cyan/10 hover:bg-brand-cyan/20 text-brand-cyan border border-brand-cyan/30 font-black text-xs px-3 py-2.5 rounded-xl transition-all cursor-pointer"
                  >
                    <ScanBarcode size={14} />
                    <span>{lang === 'fr' ? 'Générer' : 'توليد جديد'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const codeToPrint = pBarcode.trim() || '613' + String(Date.now()).slice(-10);
                      if (!pBarcode.trim()) setPBarcode(codeToPrint);
                      onPrintBarcode?.({
                        id: editingProduct?.id || 'temp',
                        name: pName || (lang === 'fr' ? 'Nouveau produit' : 'منتج جديد'),
                        barcode: codeToPrint,
                        price: pPrice,
                        stock: pStock,
                        category: pCategory,
                        expiryDate: pExpiry || undefined,
                        description: pDesc,
                        isDeleted: false,
                        isRoutineClinic: pIsRoutineClinic
                      });
                    }}
                    title={lang === 'fr' ? 'Imprimer étiquette thermique 40x20mm' : 'معاينة وطباعة ملصق حراري 40×20 ملم'}
                    className="shrink-0 flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs px-3.5 py-2.5 rounded-xl transition-all shadow-sm cursor-pointer"
                  >
                    <Printer size={14} />
                    <span>{lang === 'fr' ? 'Étiquette 40×20' : 'طباعة ملصق 40×20'}</span>
                  </button>
                </div>

                {/* Live 1D Barcode Vector Preview */}
                {pBarcode.trim() && (
                  <div className="bg-white border border-slate-200 rounded-xl p-3 flex flex-col sm:flex-row items-center justify-between gap-3">
                    <div className="w-44 h-12 shrink-0 border border-slate-200 rounded-lg p-1 bg-white">
                      <LinearBarcodeSvg code={pBarcode.trim()} height={26} showText={true} />
                    </div>
                    <div className={`text-[11px] text-slate-600 font-medium leading-relaxed flex-1 ${lang === 'fr' ? 'text-left' : 'text-right'}`}>
                      <p className="font-extrabold text-slate-800">
                        {lang === 'fr'
                          ? '✓ Code-barres linéaire (1D) prêt pour le scan et l’impression'
                          : '✓ باركود خطي (1D Barcode) جاهز للمسح والطباعة'}
                      </p>
                      <p className="text-[10px] text-slate-500">
                        {lang === 'fr'
                          ? "S'il s'agit du code d'origine de la boîte, aucune impression n'est requise, ou cliquez sur « Étiquette 40×20 » pour imprimer sur rouleau thermique."
                          : 'إذا كان هذا باركود المصنع الأصلي فلا حاجة لطباعة ملصق جديد، أو اضغط «طباعة ملصق 40×20» للورق الحراري.'}
                      </p>
                    </div>
                  </div>
                )}

                <p className="text-[10px] text-slate-500 font-medium">
                  {lang === 'fr'
                    ? 'Astuce : Scannez directement le code-barres original du produit avec votre lecteur USB ou la caméra sans en générer un nouveau.'
                    : '💡 ملاحظة: للمنتجات التي تحتوي على باركود أصلي في العلبة، امسحه مباشرة بالماسح الضوئي (USB) أو اضغط «مسح باركود العلبة 📷» دون توليد باركود جديد.'}
                </p>
              </div>

              {/* Routine Clinic Product Toggle */}
              <div className="flex items-center justify-between p-4 bg-slate-50 rounded-2xl border border-slate-100">
                <div>
                  <p className="text-sm font-bold text-slate-700">
                    {lang === 'fr' ? 'Produit Clinique Routinier' : 'منتج عيادة روتيني'}
                  </p>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    {lang === 'fr'
                      ? 'Afficher ce produit dans la section "Clinique Routinière" de la boutique.'
                      : 'عرض هذا المنتج في قسم "منتجات العيادة الروتينية" في المتجر.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPIsRoutineClinic(prev => !prev)}
                  className={`w-11 h-6 rounded-full transition-all relative shrink-0 ${pIsRoutineClinic ? 'bg-brand-cyan' : 'bg-slate-200'
                    }`}
                >
                  <div
                    className={`w-4 h-4 rounded-full bg-white absolute top-1 transition-all shadow-sm ${pIsRoutineClinic ? 'right-1' : 'left-1'
                      }`}
                  />
                </button>
              </div>

              <div className="space-y-1">
                <label className="text-slate-500 font-bold text-xs">{lang === 'fr' ? 'Description' : 'الوصف'}</label>
                <textarea
                  value={pDesc}
                  onChange={(e) => setPDesc(e.target.value)}
                  rows={3}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>

              <div className="space-y-1">
                <label className="text-slate-500 font-bold text-xs">
                  {getTranslation(lang, 'technicalSheet')} ({lang === 'fr' ? 'Séparer par des points-virgules, ex: Marque: Dentsply; Matériau: Inox' : 'افصل بين الخصائص بفاصلة منقوطة'})
                </label>
                <input
                  type="text"
                  placeholder="Marque: Dentsply; Pays: Allemagne"
                  value={pTechSheet}
                  onChange={(e) => setPTechSheet(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 focus:outline-hidden focus:border-brand-cyan"
                />
              </div>
            </div>

            <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex gap-3">
              <button
                type="submit"
                disabled={loading}
                className="flex-1 bg-brand-cyan text-white font-bold text-xs py-3 rounded-xl hover:bg-brand-cyan/90 transition-all flex items-center justify-center shadow-xs"
              >
                {loading ? (
                  <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white"></div>
                ) : (
                  getTranslation(lang, 'submit')
                )}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Messages Section */}
      {activeSubTab === 'messages' && currentUser.role === 'admin' && (
        <div className="bg-white p-6 md:p-8 rounded-3xl border border-slate-100 shadow-xs space-y-6">
          <div className="border-b border-slate-50 pb-4">
            <h3 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
              <MessageSquare size={20} className="text-brand-cyan" />
              {lang === 'fr' ? 'Messages des médecins' : 'رسائل الأطباء'}
            </h3>
            <p className="text-xs text-slate-400 mt-1">
              {lang === 'fr'
                ? `Total: ${adminMessagesList.length} messages`
                : `المجموع: ${adminMessagesList.length} رسالة`}
            </p>
          </div>

          {adminMessagesList.length === 0 ? (
            <div className="text-center py-12">
              <MessageSquare size={48} className="text-slate-200 mx-auto mb-4" />
              <p className="text-slate-400 font-medium">
                {lang === 'fr' ? 'Aucun message' : 'لا توجد رسائل'}
              </p>
            </div>
          ) : (
            <div className="space-y-4 max-h-[600px] overflow-y-auto">
              {adminMessagesList
                .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
                .map((message) => (
                  <div
                    key={message.id}
                    className={`p-4 rounded-2xl border transition-all ${!message.isRead
                        ? 'bg-brand-cyan/5 border-brand-cyan/20'
                        : 'bg-slate-50 border-slate-100'
                      }`}
                  >
                    <div className="flex items-start justify-between gap-4 mb-3">
                      <div className="flex-1">
                        <div className="flex items-center gap-2 mb-1">
                          <h4 className="font-bold text-slate-900">{message.doctorName}</h4>
                          {!message.isRead && (
                            <span className="bg-brand-cyan text-white text-[10px] font-bold px-2 py-0.5 rounded-full">
                              {lang === 'fr' ? 'Nouveau' : 'جديد'}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500">
                          {message.doctorClinic} • {message.doctorPhone}
                        </p>
                        <p className="text-xs text-slate-400">
                          {message.doctorEmail}
                        </p>
                      </div>
                      <p className="text-xs text-slate-400 whitespace-nowrap">
                        {new Date(message.createdAt).toLocaleDateString(lang === 'fr' ? 'fr-FR' : 'ar-DZ')}
                      </p>
                    </div>

                    <div className="bg-white p-3 rounded-xl mb-3">
                      <p className="text-sm text-slate-700 leading-relaxed">{message.message}</p>
                    </div>

                    {message.reply ? (
                      <div className="bg-emerald-50 p-3 rounded-xl border border-emerald-100">
                        <p className="text-xs font-bold text-emerald-700 mb-1">
                          {lang === 'fr' ? 'Réponse:' : 'الرد:'}
                        </p>
                        <p className="text-sm text-emerald-800">{message.reply}</p>
                        <p className="text-xs text-emerald-600 mt-1">
                          {new Date(message.repliedAt!).toLocaleDateString(lang === 'fr' ? 'fr-FR' : 'ar-DZ')}
                        </p>
                      </div>
                    ) : (
                      <div className="flex gap-2">
                        <button
                          onClick={async () => {
                            const replyText = prompt(lang === 'fr' ? 'Votre réponse:' : 'ردك:');
                            if (replyText) {
                              await updateDoc(doc(db, 'admin_messages', message.id), {
                                reply: replyText,
                                repliedAt: new Date().toISOString(),
                                isRead: true
                              });
                              onRefreshData();
                            }
                          }}
                          className="flex-1 bg-brand-cyan text-white px-4 py-2 rounded-xl font-bold text-sm hover:bg-brand-cyan/90 transition-colors"
                        >
                          {lang === 'fr' ? 'Répondre' : 'الرد'}
                        </button>
                        <button
                          onClick={async () => {
                            await updateDoc(doc(db, 'admin_messages', message.id), {
                              isRead: true
                            });
                            onRefreshData();
                          }}
                          className="px-4 py-2 rounded-xl font-bold text-sm text-slate-600 bg-slate-100 hover:bg-slate-200 transition-colors"
                        >
                          {lang === 'fr' ? 'Marquer comme lu' : 'تعيين كمقروء'}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
            </div>
          )}
        </div>
      )}

      {/* Modal for Extending Doctor Debt Grace Period */}
      {selectedDoctorForGrace && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-50 flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-lg w-full p-6 md:p-8 shadow-2xl border border-slate-100 space-y-6 animate-scale-up">
            {/* Header */}
            <div className="flex items-center justify-between border-b border-slate-100 pb-4">
              <div className="flex items-center gap-3">
                <div className="p-2.5 bg-brand-cyan/10 text-brand-cyan rounded-2xl">
                  <Clock size={24} />
                </div>
                <div>
                  <h3 className="font-black text-slate-900 text-base md:text-lg">
                    {lang === 'fr' ? 'Prolonger la grâce du crédit' : 'تمديد مهلة سداد الدين للطبيب'}
                  </h3>
                  <p className="text-xs text-slate-400 font-semibold mt-0.5">
                    {selectedDoctorForGrace.name} — {selectedDoctorForGrace.clinicName}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setSelectedDoctorForGrace(null)}
                className="p-2 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-xl transition-colors cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            {/* Doctor Info card */}
            <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 space-y-2 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-500 font-semibold">{lang === 'fr' ? 'Téléphone' : 'رقم الهاتف'}:</span>
                <span className="font-bold text-slate-800">{selectedDoctorForGrace.phone || '-'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 font-semibold">{lang === 'fr' ? 'Délai actuel' : 'المهلة الإضافية الحالية'}:</span>
                <span className="font-extrabold text-brand-cyan">
                  {selectedDoctorForGrace.extraGraceDays && selectedDoctorForGrace.extraGraceDays > 0
                    ? `+${selectedDoctorForGrace.extraGraceDays} ${lang === 'fr' ? 'jours' : 'أيام إضافية'}`
                    : (lang === 'fr' ? 'Aucune (Standard 15j)' : 'بدون تمديد (الافتراضية 15 يوم)')}
                </span>
              </div>
            </div>

            {/* Preset Chips */}
            <div className="space-y-2">
              <label className="text-xs font-extrabold text-slate-700 block">
                {lang === 'fr' ? 'Sélection rapide d\'extension (jours)' : 'خيارات التمديد السريعة (بالأيام)'}:
              </label>
              <div className="flex flex-wrap gap-2">
                {[5, 7, 10, 15, 30].map((days) => (
                  <button
                    key={days}
                    type="button"
                    onClick={() => setGraceDaysInput(days)}
                    className={`px-3.5 py-2 rounded-xl text-xs font-black transition-all border cursor-pointer ${
                      graceDaysInput === days
                        ? 'bg-brand-cyan text-white border-brand-cyan shadow-sm'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    +{days} {lang === 'fr' ? 'Jours' : 'يوم'}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setGraceDaysInput(0)}
                  className={`px-3.5 py-2 rounded-xl text-xs font-black transition-all border cursor-pointer ${
                    graceDaysInput === 0
                      ? 'bg-rose-600 text-white border-rose-600 shadow-sm'
                      : 'bg-white text-rose-600 border-rose-200 hover:bg-rose-50'
                  }`}
                >
                  {lang === 'fr' ? 'Réinitialiser (0)' : 'إلغاء المهلة (0)'}
                </button>
              </div>
            </div>

            {/* Custom Input */}
            <div className="space-y-2">
              <label className="text-xs font-extrabold text-slate-700 block">
                {lang === 'fr' ? 'Nombre de jours d\'extension' : 'حدد عدد الأيام الإضافية كمهلة'}:
              </label>
              <div className="relative">
                <input
                  type="number"
                  min="0"
                  max="180"
                  value={graceDaysInput}
                  onChange={(e) => setGraceDaysInput(Math.max(0, parseInt(e.target.value) || 0))}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2.5 px-4 text-sm font-black text-slate-900 focus:outline-hidden focus:border-brand-cyan"
                  placeholder="0"
                />
                <span className="absolute left-3 md:right-3 top-2.5 text-xs font-bold text-slate-400">
                  {lang === 'fr' ? 'Jours' : 'يوم'}
                </span>
              </div>
            </div>

            {/* Checkbox for updating existing unpaid orders */}
            <label className="flex items-center gap-3 p-3 bg-amber-50/70 border border-amber-200 rounded-2xl cursor-pointer">
              <input
                type="checkbox"
                checked={extendUnpaidOrders}
                onChange={(e) => setExtendUnpaidOrders(e.target.checked)}
                className="w-4 h-4 rounded text-brand-cyan focus:ring-brand-cyan"
              />
              <span className="text-xs font-bold text-amber-900 leading-snug">
                {lang === 'fr'
                  ? 'Repousser également la date d\'échéance des factures en cours pour ce médecin'
                  : 'تحديث وتأخير تاريخ الاستحقاق الفعلي للطلبات المتبقية حالياً لهذا الطبيب'}
              </span>
            </label>

            {/* Actions */}
            <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setSelectedDoctorForGrace(null)}
                className="px-5 py-2.5 text-xs font-bold text-slate-600 hover:bg-slate-100 rounded-xl transition-all cursor-pointer"
              >
                {lang === 'fr' ? 'Annuler' : 'إلغاء'}
              </button>
              <button
                type="button"
                onClick={handleSaveDoctorGraceDays}
                disabled={loading}
                className="flex items-center gap-2 bg-brand-cyan hover:bg-brand-cyan/90 text-white font-extrabold text-xs px-6 py-2.5 rounded-xl shadow-md transition-all cursor-pointer disabled:opacity-50"
              >
                {loading ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
                <span>{lang === 'fr' ? 'Enregistrer la grâce' : 'حفظ المهلة وتطبيق التغييرات'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Camera / USB Barcode Scanner Modal for "Create New Invoice" (POS Mode) */}
      {showInvoiceCameraScanner && (
        <BarcodeScanner
          lang={lang}
          products={productsList}
          user={currentUser}
          mode="invoice_pos"
          onAddToCart={(product, qty) => handleAddProductToNewOrder(product, undefined, qty)}
          onInvoiceScanProduct={(product, qty) => {
            if (product.isVariable && product.variants && product.variants.length > 0) {
              setNewOrderSelectedProduct(product);
              setShowInvoiceCameraScanner(false);
            } else {
              handleAddProductToNewOrder(product, undefined, qty);
              setInvoiceScanBanner({
                type: 'success',
                message:
                  lang === 'fr'
                    ? `✓ Code-barres scanné et ajouté : ${product.name} (+${qty})`
                    : `✓ تم مسح الباركود وإضافة: ${product.name} (+${qty})`
              });
              setTimeout(() => setInvoiceScanBanner(null), 3200);
            }
          }}
          onPrintBarcode={(product) => {
            setShowInvoiceCameraScanner(false);
            onPrintBarcode?.(product);
          }}
          onCreateProduct={(barcode) => {
            setShowInvoiceCameraScanner(false);
            localStorage.setItem('justsmile_new_product_barcode', barcode);
            handleOpenProductForm();
          }}
          onClose={() => setShowInvoiceCameraScanner(false)}
        />
      )}

      {/* Camera / USB Barcode Scanner Modal for "Add / Edit Product" (Scan Existing Factory Barcode) */}
      {showProductFormCameraScanner && (
        <BarcodeScanner
          lang={lang}
          products={productsList}
          user={currentUser}
          mode="pick_raw_code"
          onPickRawCode={(scannedFactoryCode) => {
            setPBarcode(scannedFactoryCode);
            setShowProductFormCameraScanner(false);
          }}
          onAddToCart={() => {}}
          onPrintBarcode={() => {}}
          onCreateProduct={(barcode) => {
            setPBarcode(barcode);
            setShowProductFormCameraScanner(false);
          }}
          onClose={() => setShowProductFormCameraScanner(false)}
        />
      )}

    </div>
  );
}
