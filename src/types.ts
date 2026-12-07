/**
 * JUST SMILE B2B Dental E-commerce Types
 */

export type UserRole = 'admin' | 'manager' | 'cashier' | 'accountant' | 'commercial' | 'doctor';
export type UserStatus = 'pending' | 'approved' | 'active' | 'rejected';

export interface UserProfile {
  uid: string;
  name: string;
  phone: string;
  email: string;
  clinicName: string;
  location: string; // Legacy free-text or derived "Wilaya, Commune"
  // ── Structured location fields (set during registration) ──────────────────
  wilayaCode?: string;      // e.g. "17"
  wilayaName?: string;      // e.g. "الجلفة"
  communeName?: string;     // e.g. "الجلفة" (commune)
  communeNameAscii?: string; // e.g. "Djelfa"
  // ─────────────────────────────────────────────────────────────────────────
  role: UserRole;
  status: UserStatus;
  createdAt: string;
  discountPercent?: number; // per-doctor custom discount (applied to invoice level)
  commercialName?: string; // assigned sales representative
  allowCreditPayment?: boolean; // if true, doctor can pay by credit (20 days debt). if false, only cash payment allowed
  extraGraceDays?: number; // extra grace period days added by admin for debt payment
  password?: string; // for staff accounts login
  authEmail?: string; // dedicated Firebase Auth email alias for staff accounts
  lastLoginAt?: string; // track last login time
  isProfileComplete?: boolean; // check if Google Auth user has completed profile details
  isDeleted?: boolean; // Soft delete flag
}

export interface ProductVariant {
  id: string;
  name: string; // e.g. "Size 4g - Color A1"
  attributes: Record<string, string>; // e.g. { "Taille": "4g", "Couleur": "A1" }
  price: number; // Specific price for this variant
  purchasePrice?: number; // Specific purchase cost for this variant
  stock: number; // Specific stock for this variant
  barcode?: string;
  image?: string;
  sku?: string;
}

export interface ProductAttribute {
  name: string; // e.g. "اللون / Couleur" or "الحجم / Taille"
  options: string[]; // e.g. ["A1", "A2", "A3", "B2"]
}

export interface Product {
  id: string;
  name: string;
  price: number; // in DZD
  purchasePrice?: number; // سعر الشراء لحساب الفائدة
  stock: number;
  description: string;
  category: string; // dynamic - can be custom category
  technicalSheet?: string; // Specifications
  image?: string; // Placeholder or generated SVG data-url
  expiryDate?: string; // Expiration alert if applicable (YYYY-MM-DD)
  lowStockAlert?: number; // Alert threshold (default 5)
  discountPercent?: number; // per-product custom discount
  barcode?: string; // EAN / barcode for scanner
  isDeleted?: boolean; // Soft delete flag
  salesCount?: number; // Total units sold
  isRoutineClinic?: boolean; // flag for routine clinic products
  createdAt?: string; // creation timestamp
  isVariable?: boolean; // Variable Product flag
  attributes?: ProductAttribute[]; // Attributes list for variable products
  variants?: ProductVariant[]; // Variant combinations
}

export type OrderStatus = 'pending' | 'confirmed' | 'preparing' | 'shipped' | 'delivered' | 'cancelled';
export type PaymentStatus = 'unpaid' | 'partial' | 'paid';

export interface CartItem {
  product: Product;
  quantity: number;
  selectedVariant?: ProductVariant;
}

export type DeliveryType = 'free' | 'to_office' | 'to_clinic';

export interface Order {
  id: string;
  userId: string;
  doctorName: string;
  doctorClinic: string;
  doctorPhone: string;
  commercialName?: string; // assigned sales representative for this order
  items: {
    productId: string;
    name: string;
    price: number;
    quantity: number;
    category: string;
    discountPercent?: number;
    variantId?: string;
    variantName?: string;
    variantAttributes?: Record<string, string>;
    purchasePrice?: number;
  }[];
  totalBeforeDiscount: number;
  discountAmount: number; // Total combined discounts
  totalAfterDiscount: number; // This creates the debt
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  paidAmount: number;
  remainingBalance: number;
  createdAt: string;
  deadlineDate?: string; // createdAt + 15 days
  paymentMethod?: 'credit' | 'cash'; // 'credit' = 20-day debt, 'cash' = cash on delivery immediate
  isEmergency?: boolean; // Emergency order for urgent clinic needs
  notes?: string;
  processedBy?: string; // uid of staff member who processed this order
  processedByName?: string; // name of staff member who processed this order
  scheduledDeliveryDate?: string; // Doctor-scheduled delivery date (optional)
  // ── Cancellation ───────────────────────────────────────────────────────────
  cancelledAt?: string;
  cancelledBy?: string;
  cancelledByName?: string;
  // ── Delivery ─────────────────────────────────────────────────────────────
  deliveryType?: DeliveryType;   // 'free' | 'to_office' | 'to_clinic'
  deliveryCost?: number;          // 0 for free, otherwise in DZD
  doctorWilayaCode?: string;      // wilaya code at order time
  doctorWilayaName?: string;      // wilaya name at order time
  doctorCommuneName?: string;     // commune at order time
  // Yalidine Integration Fields
  yalidineTrackingNumber?: string;
  yalidineStatus?: string;
  yalidineLabelUrl?: string;
}

export interface Payment {
  id: string;
  orderId: string;
  userId: string;
  amount: number;
  paymentDate: string;
  notes?: string;
}

export interface ProductReturn {
  id: string;
  userId: string;
  doctorName: string;
  orderId?: string;
  items?: {
    productId: string;
    name: string;
    quantity: number;
    amount: number;
  }[];
  totalAmount: number;
  reason?: string;
  createdAt: string;
}

export interface AppNotification {
  id: string;
  userId: string;
  titleFr: string;
  titleAr: string;
  messageFr: string;
  messageAr: string;
  type: 'payment_reminder' | 'order_update' | 'system';
  isRead: boolean;
  createdAt: string;
}

export interface AdminMessage {
  id: string;
  doctorId: string;
  doctorName: string;
  doctorClinic: string;
  doctorPhone: string;
  doctorEmail: string;
  message: string;
  createdAt: string;
  isRead: boolean;
  repliedAt?: string;
  reply?: string;
}

// Shop / Company Information (stored in Firestore settings/shop_info)
export interface ShopInfo {
  companyName: string;
  activity: string;
  phone: string;
  email: string;
  address: string;
  nrc: string;    // Registre du Commerce
  nif: string;    // Identifiant Fiscal
  nis: string;    // Numéro d'Identification Statistique
  tvaRate: number; // TVA rate in percent, e.g., 19
  logoUrl?: string; // Optional custom logo URL or base64 image
}

export type PromotionType = 'percentage' | 'buy_x_get_y';

export interface Promotion {
  id: string;
  name: string;
  type: PromotionType;
  discountPercent?: number;
  buyQuantity?: number;
  freeQuantity?: number;
  productIds?: string[];
  category?: Product['category'];
  startDate: string;
  endDate: string;
  isActive: boolean;
  createdAt: string;
  imageUrl?: string;
}

export type ExpenseCategory = 'rent' | 'electricity' | 'salaries' | 'supplies' | 'other';

export interface Expense {
  id: string;
  category: ExpenseCategory;
  description: string;
  amount: number;
  date: string;
  createdBy: string;
  createdByName: string;
  createdAt: string;
}

export interface ActivityLog {
  id: string;
  userId: string;
  userName: string;
  userRole: UserRole;
  action: string;
  entityType: string;
  entityId?: string;
  details?: string;
  createdAt: string;
}

export interface BackupMeta {
  lastBackupAt?: string;
  collectionCounts?: Record<string, number>;
}

// ── Announcements (Ads) ────────────────────────────────────────────────────────
export interface Announcement {
  id: string;
  titleFr: string;
  titleAr: string;
  descriptionFr?: string;
  descriptionAr?: string;
  imageUrl?: string;      // URL to image (base64 or https)
  linkUrl?: string;       // Optional CTA link
  isActive: boolean;
  createdBy: string;      // UID of creator
  createdByName: string;
  createdAt: string;
  expiresAt?: string;     // Optional expiry date ISO string
  order?: number;         // Display order (lower = first)
}

// ── Suppliers & Purchases (Fournisseurs & Achats) ──────────────────────────────
export interface Supplier {
  id: string;
  name: string;
  companyName?: string;
  phone: string;
  phone2?: string;
  email?: string;
  address?: string;
  wilaya?: string;
  initialDebt?: number; // Previous/Opening balance (الرصيد الافتتاحي أو مشتريات سابقة غير مسجلة تفصيلياً)
  notes?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface PurchaseItem {
  productId?: string;
  productName: string;
  quantity: number;
  purchasePrice: number;
  salePrice?: number;
  totalPrice: number;
  expiryDate?: string;
  barcode?: string;
  variantId?: string;
  variantName?: string;
}

export interface PurchaseInvoice {
  id: string;
  invoiceNumber?: string; // N° de bon / facture fournisseur
  supplierId: string;
  supplierName: string;
  date: string;
  items: PurchaseItem[];
  totalAmount: number;
  paidAmount: number;
  remainingDebt: number;
  paymentStatus: 'paid' | 'partial' | 'unpaid';
  paymentMethod?: 'cash' | 'check' | 'bank_transfer' | 'credit';
  checkNumber?: string;
  updateStock?: boolean;
  notes?: string;
  createdBy: string;
  createdByName: string;
  createdAt: string;
}

export interface SupplierPayment {
  id: string;
  supplierId: string;
  supplierName: string;
  purchaseId?: string; // Optional link to specific purchase invoice
  amount: number;
  paymentDate: string;
  paymentMethod: 'cash' | 'check' | 'bank_transfer' | 'other';
  checkNumber?: string;
  notes?: string;
  createdBy: string;
  createdByName: string;
  createdAt: string;
}

export interface ProfileUpdateRequest {
  id: string;
  doctorId: string;
  doctorName: string;
  doctorEmail: string;
  doctorPhone: string;
  currentData: {
    name: string;
    email?: string;
    phone: string;
    clinicName: string;
    location: string;
    wilayaCode?: string;
    wilayaName?: string;
    communeName?: string;
    communeNameAscii?: string;
  };
  requestedChanges: {
    name: string;
    email?: string;
    phone: string;
    clinicName: string;
    location: string;
    wilayaCode?: string;
    wilayaName?: string;
    communeName?: string;
    communeNameAscii?: string;
  };
  status: 'pending' | 'approved' | 'rejected';
  rejectionReason?: string;
  createdAt: string;
  reviewedAt?: string;
  reviewedBy?: string;
  reviewedByName?: string;
}


export interface VisitorViewedProduct {
  productId: string;
  productName: string;
  category?: string;
  viewedAt: string;
}

export interface VisitorSession {
  id: string;
  dateKey: string; // 'YYYY-MM-DD'
  visitorId: string;
  isDoctor: boolean;
  doctorId?: string;
  doctorName?: string;
  doctorClinic?: string;
  doctorPhone?: string;
  wilayaName?: string;
  firstVisitAt: string;
  lastActiveAt: string;
  hourOfDay: number; // 0 - 23
  pageViews: number;
  viewedProducts: VisitorViewedProduct[];
  cartItemsCount?: number;
  deviceType: 'mobile' | 'desktop';
}
