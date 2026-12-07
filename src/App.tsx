import { useState, useEffect, useRef, lazy, Suspense } from 'react';
import { onAuthStateChanged, signOut, signInWithEmailAndPassword } from 'firebase/auth';
import {
  collection, onSnapshot, query, where, doc, getDoc, getDocs, getDocFromServer, setDoc,
  writeBatch, addDoc, updateDoc, deleteDoc, getCountFromServer, limit, orderBy, startAfter, DocumentSnapshot
} from 'firebase/firestore';
import { auth, db } from './firebase';
import {
  UserProfile, Product, ProductVariant, CartItem, Order, AppNotification, ShopInfo, Payment, ProductReturn,
  Promotion, Expense, ActivityLog, AdminMessage, Supplier, PurchaseInvoice, SupplierPayment, ProfileUpdateRequest
} from './types';
import { canAccessAdmin } from './utils/permissions';
import { getStaffSession, saveStaffSession, clearStaffSession } from './utils/staffAuth';
import { Language, getTranslation } from './translations';
import { getStoredProducts, setStoredProducts } from './utils/localProductStorage';
import { trackVisitorHeartbeat, trackVisitorProductView } from './utils/visitorAnalytics';

// Sub components — eagerly loaded (always needed)
import Header from './components/Header';
import Footer from './components/Footer';
import BrowseView from './components/BrowseView';
import ProductCard from './components/ProductCard';
import SplashIntro from './components/SplashIntro';
import { AppDialogProvider, showAlert, showToast } from './context/AppDialogContext';

// Heavy secondary components — lazy loaded to split bundle chunks
const CartView = lazy(() => import('./components/CartView'));
const AuthView = lazy(() => import('./components/AuthView'));
const DoctorDashboard = lazy(() => import('./components/DoctorDashboard'));
const AdminDashboard = lazy(() => import('./components/AdminDashboard'));
const ProductDetailModal = lazy(() => import('./components/ProductDetailModal'));
const InvoicePrintView = lazy(() => import('./components/InvoicePrintView'));
const BarcodeScanner = lazy(() => import('./components/BarcodeScanner'));
const BarcodePrintView = lazy(() => import('./components/BarcodePrintView'));
const OrderVerificationModal = lazy(() => import('./components/OrderVerificationModal'));
const InvoiceVerificationView = lazy(() => import('./components/InvoiceVerificationView'));


// Icons
import { Heart, Bell, Trash2, Eye, ShieldAlert, Sparkles, UserCheck, Stethoscope } from 'lucide-react';

export default function App() {
  const [lang, setLang] = useState<Language>('fr');
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    return (localStorage.getItem('justsmile_theme') as 'light' | 'dark') || 'light';
  });
  const [activeTab, setActiveTab] = useState<'browse' | 'routine_clinic' | 'most_requested' | 'cart' | 'dashboard' | 'admin' | 'auth' | 'favorites' | 'notifications'>('browse');
  const [showSplash, setShowSplash] = useState<boolean>(() => {
    try {
      return !sessionStorage.getItem('justsmile_intro_seen');
    } catch {
      return false;
    }
  });

  // Ensure scroll to top on initial page load / refresh and on tab changes
  useEffect(() => {
    if ('scrollRestoration' in window.history) {
      window.history.scrollRestoration = 'manual';
    }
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
  }, [activeTab]);

  useEffect(() => {
    if (theme === 'dark') {
      document.documentElement.classList.add('dark');
      document.body.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
      document.body.classList.remove('dark');
    }
    localStorage.setItem('justsmile_theme', theme);
  }, [theme]);

  const [products, setProducts] = useState<Product[]>([]);
  const [lastProductDoc, setLastProductDoc] = useState<DocumentSnapshot | null>(null);
  const [hasMoreProducts, setHasMoreProducts] = useState<boolean>(true);
  const [isLoadingMoreProducts, setIsLoadingMoreProducts] = useState<boolean>(false);
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [userOrders, setUserOrders] = useState<Order[]>([]);
  const [favorites, setFavorites] = useState<string[]>([]); // Array of favorited product IDs
  const [recentlyViewed, setRecentlyViewed] = useState<string[]>([]); // Array of viewed product IDs
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [favoriteProducts, setFavoriteProducts] = useState<Product[]>([]);
  const [recentlyViewedProducts, setRecentlyViewedProducts] = useState<Product[]>([]);
  const [categoryCounts, setCategoryCounts] = useState<Record<string, number>>({
    all: 0,
    'Équipements': 0,
    'Consommables': 0,
    'Instruments': 0,
    'Orthodontie': 0,
    'Hygiène & Stérilisation': 0,
    'Prothèse dentaire': 0
  });

  // Admin sync lists
  const [usersList, setUsersList] = useState<UserProfile[]>([]);
  const [ordersList, setOrdersList] = useState<Order[]>([]);
  const [paymentsList, setPaymentsList] = useState<Payment[]>([]);
  const [returnsList, setReturnsList] = useState<ProductReturn[]>([]);
  const [promotionsList, setPromotionsList] = useState<Promotion[]>([]);
  const [expensesList, setExpensesList] = useState<Expense[]>([]);
  const [activityLogsList, setActivityLogsList] = useState<ActivityLog[]>([]);
  const [adminMessagesList, setAdminMessagesList] = useState<AdminMessage[]>([]);
  const [suppliersList, setSuppliersList] = useState<Supplier[]>([]);
  const [purchasesList, setPurchasesList] = useState<PurchaseInvoice[]>([]);
  const [supplierPaymentsList, setSupplierPaymentsList] = useState<SupplierPayment[]>([]);
  const [profileUpdateRequestsList, setProfileUpdateRequestsList] = useState<ProfileUpdateRequest[]>([]);
  const [showBarcodeScanner, setShowBarcodeScanner] = useState(false);
  const [showBarcodePrint, setShowBarcodePrint] = useState(false);
  const [productToPrint, setProductToPrint] = useState<Product | null>(null);

  // Shop Info (persisted in Firestore settings/shop_info with instant local cache)
  const defaultShopInfo: ShopInfo = {
    companyName: 'JUST SMILE',
    activity: 'Vente de consommables et matériel dentaire',
    phone: '0770821021',
    email: 'justsmile0169@gmail.com',
    address: 'Algeria, Djelfa',
    nrc: '16/00-098544B',
    nif: '001916019028835',
    nis: '00195614098835',
    tvaRate: 19,
    logoUrl: '/logo.png'
  };
  const [shopInfo, setShopInfo] = useState<ShopInfo>(() => {
    try {
      const cached = localStorage.getItem('just_smile_shop_info');
      if (cached) return JSON.parse(cached);
    } catch {}
    return defaultShopInfo;
  });

  // Local state UI modifiers
  const [cart, setCart] = useState<CartItem[]>([]);
  const [selectedDetailProduct, setSelectedDetailProduct] = useState<Product | null>(null);
  const [selectedInvoiceOrder, setSelectedInvoiceOrder] = useState<Order | null>(null);
  const [verificationOrderId, setVerificationOrderId] = useState<string | null>(() => {
    return new URLSearchParams(window.location.search).get('verifyOrder');
  });
  const [loadingUser, setLoadingUser] = useState(true);
  const [selectedCategory, setSelectedCategory] = useState<string>('all');

  const isRtl = lang === 'ar';

  // --- History & Mobile Back Button Navigation Management ---
  const isPopStateRef = useRef<boolean>(false);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;

  const selectedDetailProductRef = useRef(selectedDetailProduct);
  selectedDetailProductRef.current = selectedDetailProduct;

  const selectedInvoiceOrderRef = useRef(selectedInvoiceOrder);
  selectedInvoiceOrderRef.current = selectedInvoiceOrder;

  const showBarcodeScannerRef = useRef(showBarcodeScanner);
  showBarcodeScannerRef.current = showBarcodeScanner;

  const showBarcodePrintRef = useRef(showBarcodePrint);
  showBarcodePrintRef.current = showBarcodePrint;

  const verificationOrderIdRef = useRef(verificationOrderId);
  verificationOrderIdRef.current = verificationOrderId;

  // Initialize root history state on initial load
  useEffect(() => {
    if (!window.history.state || !window.history.state.isAppInitialized) {
      window.history.replaceState(
        { tab: activeTab || 'browse', isAppRoot: true, isAppInitialized: true },
        '',
        window.location.pathname + window.location.search
      );
    }
  }, []);

  // Listen to browser / phone back & forward button events
  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      isPopStateRef.current = true;
      const state = event.state;

      // Close any open modals first
      const hadProductModal = !!selectedDetailProductRef.current;
      const hadInvoiceModal = !!selectedInvoiceOrderRef.current;
      const hadScannerModal = !!showBarcodeScannerRef.current;
      const hadPrintModal = !!showBarcodePrintRef.current;
      const hadVerification = !!verificationOrderIdRef.current;

      if (hadProductModal) setSelectedDetailProduct(null);
      if (hadInvoiceModal) setSelectedInvoiceOrder(null);
      if (hadScannerModal) setShowBarcodeScanner(false);
      if (hadPrintModal) {
        setShowBarcodePrint(false);
        setProductToPrint(null);
      }
      if (hadVerification) setVerificationOrderId(null);

      // Restore specific modal state if user navigated forward/back directly to it
      if (state && state.modal === 'product_detail' && state.productId) {
        const found = products.find(p => p.id === state.productId);
        if (found) setSelectedDetailProduct(found);
      } else if (state && state.modal === 'invoice' && state.orderId) {
        const found = (ordersList.length > 0 ? ordersList : userOrders).find(o => o.id === state.orderId);
        if (found) setSelectedInvoiceOrder(found);
      } else if (state && state.modal === 'barcode_scanner') {
        setShowBarcodeScanner(true);
      } else if (state && state.modal === 'barcode_print' && state.productId) {
        const found = products.find(p => p.id === state.productId);
        if (found) {
          setProductToPrint(found);
          setShowBarcodePrint(true);
        }
      }

      // Synchronize active tab
      const targetTab = (state && state.tab) ? state.tab : 'browse';
      if (targetTab !== activeTabRef.current) {
        setActiveTab(targetTab);
      }

      setTimeout(() => {
        isPopStateRef.current = false;
      }, 60);
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [products, ordersList, userOrders]);

  // --- 1. Load cart and recently viewed from localStorage ---
  useEffect(() => {
    const savedCart = localStorage.getItem('just_smile_cart');
    if (savedCart) {
      try {
        setCart(JSON.parse(savedCart));
      } catch (e) {
        console.error(e);
      }
    }

    const savedRecent = localStorage.getItem('just_smile_recent_viewed');
    if (savedRecent) {
      try {
        setRecentlyViewed(JSON.parse(savedRecent));
      } catch (e) {
        console.error(e);
      }
    }
  }, []);

  // Save cart changes
  const saveCart = (newCart: CartItem[]) => {
    setCart(newCart);
    localStorage.setItem('just_smile_cart', JSON.stringify(newCart));
    const totalCount = newCart.reduce((acc, it) => acc + it.quantity, 0);
    trackVisitorHeartbeat(currentUser, { cartItemsCount: totalCount, forceSync: true });
  };

  // --- 1b. Visitor & Engagement Heartbeat ---
  useEffect(() => {
    const cartCount = cart.reduce((acc, it) => acc + it.quantity, 0);
    trackVisitorHeartbeat(currentUser, { incrementPageView: true, cartItemsCount: cartCount });

    const interval = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        const currentCartCount = cart.reduce((acc, it) => acc + it.quantity, 0);
        trackVisitorHeartbeat(currentUser, { cartItemsCount: currentCartCount, forceSync: true });
      }
    }, 150_000); // every 2.5 minutes

    return () => clearInterval(interval);
  }, [activeTab, currentUser?.uid]);

  // --- 2. Initialize Firebase authentication state listener ---
  useEffect(() => {
    let unsubscribeDoc: (() => void) | null = null;

    const unsubscribeAuth = onAuthStateChanged(auth, async (firebaseUser) => {
      if (unsubscribeDoc) {
        unsubscribeDoc();
        unsubscribeDoc = null;
      }

      setLoadingUser(true);
      if (firebaseUser) {
        // Resolve linked primary doctor UID if this Firebase Auth session is an Admin-reset auth alias
        let resolvedProfileUid = firebaseUser.uid;
        try {
          const linkSnap = await getDoc(doc(db, 'doctor_auth_links', firebaseUser.uid));
          if (linkSnap.exists() && linkSnap.data()?.primaryUid) {
            resolvedProfileUid = linkSnap.data().primaryUid;
          }
        } catch {
          // Standard account without alias link
        }

        // Subscribe to real-time updates for the user profile document
        unsubscribeDoc = onSnapshot(doc(db, 'users', resolvedProfileUid), async (docSnap) => {
          if (docSnap.exists()) {
            const rawProfile = docSnap.data() as UserProfile;
            const profile: UserProfile = { ...rawProfile, uid: rawProfile.uid || resolvedProfileUid };

            // If doctor has NOT completed profile details (for Google signups)
            if (profile.role === 'doctor' && profile.isProfileComplete === false) {
              setCurrentUser(profile);
              setActiveTab('auth');
              setLoadingUser(false);
              return;
            }

            // If the doctor is pending, auto-approve them (as per client request for automatic confirmation)
            if (profile.role === 'doctor' && profile.status === 'pending') {
              profile.status = 'active';
              await updateDoc(doc(db, 'users', resolvedProfileUid), { status: 'active' }).catch(console.error);
            }

            // Block pending/rejected doctors — sign them out immediately
            // so they stay on the auth page and see the pending message.
            if (profile.role === 'doctor' && (profile.status === 'pending' || profile.status === 'rejected')) {
              if (profile.status === 'pending') {
                sessionStorage.setItem('pending_doctor_login', 'true');
              } else {
                sessionStorage.setItem('rejected_doctor_login', 'true');
              }
              if (unsubscribeDoc) {
                unsubscribeDoc();
                unsubscribeDoc = null;
              }
              await signOut(auth);
              setCurrentUser(null);
              setActiveTab('auth');
              setLoadingUser(false);
              return;
            }

            // Switch to admin tab if user is staff (either initial load or upgraded from doctor stub)
            setCurrentUser((prev) => {
              const isStaffRole =
                profile.role === 'admin' ||
                profile.role === 'manager' ||
                profile.role === 'cashier' ||
                profile.role === 'accountant' ||
                profile.role === 'commercial';
              if (!prev) {
                setActiveTab(isStaffRole ? 'admin' : 'browse');
              } else if (isStaffRole && prev.role === 'doctor') {
                setActiveTab('admin');
              }
              return profile;
            });
            setLoadingUser(false);
          } else {
            // Wait briefly before auto-creating a default profile to avoid racing with AuthView / StaffManager setDoc
            setTimeout(async () => {
              try {
                const recheckSnap = await getDoc(doc(db, 'users', firebaseUser.uid));
                if (recheckSnap.exists()) {
                  setLoadingUser(false);
                  return;
                }
                const defaultDoctorProfile: UserProfile = {
                  uid: firebaseUser.uid,
                  name: firebaseUser.displayName || firebaseUser.email?.split('@')[0] || 'طبيب',
                  email: firebaseUser.email || '',
                  role: 'doctor',
                  clinicName: 'عيادة طب الأسنان',
                  phone: '',
                  location: '',
                  allowCreditPayment: true,
                  status: 'active',
                  createdAt: new Date().toISOString()
                };
                await setDoc(doc(db, 'users', firebaseUser.uid), defaultDoctorProfile);
                setCurrentUser(defaultDoctorProfile);
              } catch (createErr) {
                console.warn('Could not auto-create Firestore user profile:', createErr);
              } finally {
                setLoadingUser(false);
              }
            }, 1200);
          }
        }, (error) => {
          console.error('Error listening to user document:', error);
          setLoadingUser(false);
        });
      } else {
        const staffSession = getStaffSession();
        if (staffSession) {
          setCurrentUser((prev) => {
            if (!prev) {
              setActiveTab('admin');
            }
            return staffSession;
          });
          unsubscribeDoc = onSnapshot(doc(db, 'users', staffSession.uid), (docSnap) => {
            if (docSnap.exists()) {
              const updated = docSnap.data() as UserProfile;
              setCurrentUser(updated);
              saveStaffSession(updated);
            }
          }, (err) => {
            console.warn('Staff profile listener notice:', err);
          });
        } else {
          setCurrentUser(null);
        }
        setLoadingUser(false);
      }
    });

    return () => {
      unsubscribeAuth();
      if (unsubscribeDoc) unsubscribeDoc();
    };
  }, []);

  // --- 3. Load Shop Settings from Firestore with LocalStorage cache ---
  useEffect(() => {
    const loadShopInfo = async () => {
      try {
        const settingsRef = doc(db, 'settings', 'shop_info');
        const snap = await getDoc(settingsRef).catch(() => null);
        if (snap && snap.exists()) {
          const data = snap.data() as ShopInfo;
          setShopInfo(data);
          try {
            localStorage.setItem('just_smile_shop_info', JSON.stringify(data));
          } catch {}
        }
      } catch {
        // Silent fallback for offline mode
      }
    };
    loadShopInfo();
  }, []);

  // --- 4. High-Performance Product Sync: Instant 30-Batch + Silent Progressive Background Hydration ---
  useEffect(() => {
    let isMounted = true;
    let bgTimeout: NodeJS.Timeout | null = null;
    let isBackgroundSyncing = false;

    // 1. FAST LOCAL LOAD: Read from IndexedDB instantly (<15ms)
    getStoredProducts()
      .then((cached) => {
        if (isMounted && Array.isArray(cached) && cached.length > 0) {
          setProducts((current) => (current.length === 0 ? cached : current));
        }
      })
      .catch(() => {});

    // Helper: Progressively fetch remaining products in background chunks silently
    const fetchRemainingInBackground = async (startDoc: DocumentSnapshot) => {
      if (isBackgroundSyncing || !isMounted) return;
      isBackgroundSyncing = true;
      let currentCursor: DocumentSnapshot | null = startDoc;

      while (currentCursor && isMounted) {
        try {
          // Subtle idle delay (500ms) to ensure zero impact on user interaction/scrolling
          await new Promise((resolve) => setTimeout(resolve, 500));
          if (!isMounted) break;

          const nextQuery = query(
            collection(db, 'products'),
            startAfter(currentCursor),
            limit(30)
          );
          const snapshot = await getDocs(nextQuery);

          if (snapshot.empty) {
            break;
          }

          const nextBatch: Product[] = [];
          snapshot.forEach((docSnap) => {
            const p = { ...(docSnap.data() as Product), id: docSnap.id };
            if (!p.isDeleted) nextBatch.push(p);
          });

          currentCursor = snapshot.docs[snapshot.docs.length - 1];

          if (nextBatch.length > 0 && isMounted) {
            setProducts((prev) => {
              const seen = new Set(prev.map((p) => p.id));
              const merged = [...prev, ...nextBatch.filter((p) => !seen.has(p.id))];
              setStoredProducts(merged);
              return merged;
            });
          }

          if (snapshot.docs.length < 30) {
            break; // All products in database are fully fetched
          }
        } catch (err) {
          console.warn('Silent background chunk notice:', err);
          break;
        }
      }
      isBackgroundSyncing = false;
    };

    // 2. FIRESTORE INITIAL STREAM:
    const productsCol = collection(db, 'products');
    const productsQuery = activeTab === 'admin'
      ? productsCol
      : query(productsCol, limit(30));

    const unsubscribe = onSnapshot(
      productsQuery,
      { includeMetadataChanges: false },
      (snapshot) => {
        if (!isMounted) return;
        const items: Product[] = [];
        snapshot.forEach((docSnap) => {
          const product = { ...(docSnap.data() as Product), id: docSnap.id };
          if (!product.isDeleted) {
            items.push(product);
          }
        });

        if (snapshot.docs.length > 0) {
          setLastProductDoc(snapshot.docs[snapshot.docs.length - 1]);
        }
        setHasMoreProducts(snapshot.docs.length >= 30);

        if (items.length > 0) {
          setProducts((prev) => {
            if (prev.length === 0) {
              setStoredProducts(items);
              return items;
            }
            // Merge initial 30 items updating any changed details
            const updatedMap = new Map<string, Product>(prev.map((p) => [p.id, p]));
            for (const item of items) {
              updatedMap.set(item.id, item);
            }
            const merged: Product[] = Array.from(updatedMap.values());
            setStoredProducts(merged);
            return merged;
          });
        }

        // Trigger silent background fetching for the rest of the catalog after initial 30 items are rendered
        if (activeTab !== 'admin' && snapshot.docs.length >= 30) {
          const lastDoc = snapshot.docs[snapshot.docs.length - 1];
          if (bgTimeout) clearTimeout(bgTimeout);
          bgTimeout = setTimeout(() => {
            fetchRemainingInBackground(lastDoc);
          }, 1000);
        }
      },
      (err) => {
        console.warn('Products sync notice:', err);
      }
    );

    return () => {
      isMounted = false;
      if (bgTimeout) clearTimeout(bgTimeout);
      unsubscribe();
    };
  }, [activeTab]);

  // Handle manual/infinite on-demand loading fallback
  const handleLoadMoreProducts = async () => {
    if (isLoadingMoreProducts || !hasMoreProducts || !lastProductDoc) return;
    setIsLoadingMoreProducts(true);
    try {
      const nextQuery = query(collection(db, 'products'), startAfter(lastProductDoc), limit(30));
      const snapshot = await getDocs(nextQuery);
      if (!snapshot.empty) {
        const nextItems: Product[] = [];
        snapshot.forEach((docSnap) => {
          const product = { ...(docSnap.data() as Product), id: docSnap.id };
          if (!product.isDeleted) {
            nextItems.push(product);
          }
        });

        setLastProductDoc(snapshot.docs[snapshot.docs.length - 1]);
        setHasMoreProducts(snapshot.docs.length >= 30);

        setProducts((prev) => {
          const seen = new Set(prev.map((p) => p.id));
          const combined = [...prev, ...nextItems.filter((p) => !seen.has(p.id))];
          setStoredProducts(combined);
          return combined;
        });
      } else {
        setHasMoreProducts(false);
      }
    } catch (err) {
      console.warn('Error loading more products:', err);
    } finally {
      setIsLoadingMoreProducts(false);
    }
  };

  // Protective routing redirect for unauthenticated or unauthorized users to prevent blank screen
  useEffect(() => {
    if (!currentUser) {
      if (['routine_clinic', 'most_requested', 'dashboard', 'admin', 'favorites'].includes(activeTab)) {
        setActiveTab('browse');
      }
    } else {
      if (activeTab === 'admin' && !canAccessAdmin(currentUser)) {
        setActiveTab('browse');
      }
      if (activeTab === 'dashboard' && currentUser.role !== 'doctor') {
        setActiveTab('admin');
      }
    }
  }, [currentUser, activeTab]);

  // --- 4.1 Calculate product counts by category from loaded products ---
  useEffect(() => {
    if (products.length === 0) return;

    // Calculate counts from the loaded products array (works for staff, doctors, and guests)
    const counts: Record<string, number> = {
      all: products.length,
      'Équipements': products.filter(p => p.category === 'Équipements').length,
      'Consommables': products.filter(p => p.category === 'Consommables').length,
      'Instruments': products.filter(p => p.category === 'Instruments').length,
      'Orthodontie': products.filter(p => p.category === 'Orthodontie').length,
      'Hygiène & Stérilisation': products.filter(p => p.category === 'Hygiène & Stérilisation').length,
      'Prothèse dentaire': products.filter(p => p.category === 'Prothèse dentaire').length
    };
    setCategoryCounts(counts);
  }, [products]);

  // Sync favorites details from Firestore
  useEffect(() => {
    if (!currentUser || favorites.length === 0) {
      setFavoriteProducts([]);
      return;
    }

    const fetchFavs = async () => {
      try {
        const promises = favorites.map(async (id) => {
          const docRef = doc(db, 'products', id);
          const snap = await getDoc(docRef);
          if (snap.exists()) {
            const data = snap.data() as Product;
            if (!data.isDeleted) {
              return { ...data, id: snap.id } as Product;
            }
          }
          return null;
        });
        const results = await Promise.all(promises);
        const validFavs = results.filter((p): p is Product => p !== null);
        validFavs.sort((a, b) => {
          const inStockA = Number(a.stock || 0) > 0 ? 1 : 0;
          const inStockB = Number(b.stock || 0) > 0 ? 1 : 0;
          return inStockB - inStockA;
        });
        setFavoriteProducts(validFavs);
      } catch (err) {
        console.error("Error fetching favorite products details:", err);
      }
    };

    fetchFavs();
  }, [favorites, currentUser]);

  // Sync recently viewed details from Firestore
  useEffect(() => {
    if (recentlyViewed.length === 0) {
      setRecentlyViewedProducts([]);
      return;
    }

    const fetchRecent = async () => {
      try {
        const promises = recentlyViewed.map(async (id) => {
          const docRef = doc(db, 'products', id);
          const snap = await getDoc(docRef);
          if (snap.exists()) {
            const data = snap.data() as Product;
            if (!data.isDeleted) {
              return { ...data, id: snap.id } as Product;
            }
          }
          return null;
        });
        const results = await Promise.all(promises);
        setRecentlyViewedProducts(results.filter((p): p is Product => p !== null));
      } catch (err) {
        console.error("Error fetching recently viewed products details:", err);
      }
    };

    fetchRecent();
  }, [recentlyViewed]);

  // Helper: Seed Default Products (only callable by admin/manager)
  const seedDefaultProducts = async () => {
    if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'manager')) {
      console.error('Only admin or manager can seed products');
      return;
    }

    const defaultData: Omit<Product, 'id'>[] = [
      {
        name: 'Autoclave Médical de Classe B 23L - ProSmile',
        price: 285000,
        stock: 3,
        description: 'Stérilisateur autoclave dentaire de classe B à vide fractionné de 23 litres. Cycle rapide, écran tactile LCD, imprimante intégrée et traçabilité USB USB.',
        category: 'Équipements',
        technicalSheet: 'Volume: 23 Litres; Classe: B standard; Puissance: 2200W; Poids: 52 kg',
        expiryDate: undefined,
        lowStockAlert: 2,
        discountPercent: 0,
        image: 'https://images.unsplash.com/photo-1512223792601-592a9809eed4?auto=format&fit=crop&q=80&w=300'
      },
      {
        name: 'Composite Universel Seringues Kit (8x4g) - Esprit Dentaire',
        price: 16500,
        stock: 45,
        description: 'Kit de restauration composite photopolymérisable micro-hybride. Contient 8 seringues de teintes assorties (A1, A2, A3, B2...), adhésif de 5ml, gel de mordançage et applicateurs.',
        category: 'Consommables',
        technicalSheet: 'Teintes: A1, A2, A3, A3.5, B2; Polymérisation: 20 sec; Résistance: 120 MPa',
        expiryDate: '2028-06-30',
        lowStockAlert: 10,
        discountPercent: 10, // Per-product custom discount 10%
        image: 'https://images.unsplash.com/photo-1588776814546-1ffcf47267a5?auto=format&fit=crop&q=80&w=300'
      },
      {
        name: 'Désinfectant de Surfaces Ultra 5 Litres - HygiSmile',
        price: 4300,
        stock: 4, // Seed low stock alert!
        description: 'Solution détergente et désinfectante hautement efficace pour toutes les surfaces de cabinets dentaires et dispositifs médicaux non-immergeables. Sans aldéhyde.',
        category: 'Hygiène & Stérilisation',
        technicalSheet: 'Volume: 5 Litres; Temps de contact: 5 min; Spectre: Bactéricide, Fongicide, Virucide',
        expiryDate: '2027-10-31',
        lowStockAlert: 5,
        discountPercent: 0,
        image: 'https://images.unsplash.com/photo-1607613009820-a29f7bb81c04?auto=format&fit=crop&q=80&w=300'
      },
      {
        name: 'Pince à Extraire Universelle n°150 - Premium Instruments',
        price: 6800,
        stock: 15,
        description: 'Pince davier à extraire n°150 universelle pour prémolaires et incisives supérieures. En acier inoxydable chirurgical allemand à double articulation.',
        category: 'Instruments',
        technicalSheet: 'Matériau: Acier Inox Chirurgical; Pays: Allemagne; Autoclavable: Oui 134°C',
        expiryDate: undefined,
        lowStockAlert: 3,
        discountPercent: 5,
        image: 'https://images.unsplash.com/photo-1579684389782-64d84b5e9053?auto=format&fit=crop&q=80&w=300'
      },
      {
        name: 'Brackets Céramiques Roth .022 Kit (20pcs) - OrthoPlus',
        price: 18000,
        stock: 12,
        description: 'Attaches esthétiques orthodontiques transparentes en saphir synthétique polycristallin. Excellente rétention mécanique et translucidité optimale.',
        category: 'Orthodontie',
        technicalSheet: 'Système: Roth; Gorge: .022; Contenu: Kit de 20 brackets (3-3 haut/bas)',
        expiryDate: undefined,
        lowStockAlert: 5,
        discountPercent: 0,
        image: 'https://images.unsplash.com/photo-1513412583491-0d3994c50f7f?auto=format&fit=crop&q=80&w=300'
      },
      {
        name: 'Alginate de Prise Rapide Aromatisé Menthe 500g - ProDent',
        price: 1950,
        stock: 35,
        description: 'Poudre d\'alginate sans poussière à prise rapide pour empreintes dentaires précises. Arôme agréable de menthe verte et changement de couleur chromatologique.',
        category: 'Consommables',
        technicalSheet: 'Poids: 500g; Temps de prise: 2min 10s; Couleur finale: Vert d\'eau',
        expiryDate: '2026-08-30', // Expiring soon warning!
        lowStockAlert: 15,
        discountPercent: 0,
        image: 'https://images.unsplash.com/photo-1598256989800-fe5f95da9787?auto=format&fit=crop&q=80&w=300'
      }
    ];

    try {
      const batch = writeBatch(db);
      defaultData.forEach((item) => {
        const docRef = doc(collection(db, 'products'));
        const cleanedItem = Object.fromEntries(
          Object.entries(item).filter(([_, v]) => v !== undefined)
        );
        batch.set(docRef, {
          ...cleanedItem,
          id: docRef.id
        });
      });
      await batch.commit();
      localStorage.setItem('justsmile_catalog_seeded', '1');
      console.log('Successfully seeded 6 dental products into Firestore catalog!');
      showToast(lang === 'fr' ? 'Produits par défaut ajoutés avec succès!' : 'تمت إضافة المنتجات الافتراضية بنجاح!', 'success');
    } catch (err) {
      console.error('Error seeding default products:', err);
      showAlert(lang === 'fr' ? 'Erreur lors de l\'ajout des produits par défaut.' : 'خطأ في إضافة المنتجات الافتراضية.', 'error');
    }
  };

  // --- 4. User-Specific Dynamic Subscriptions ---
  useEffect(() => {
    if (!currentUser) {
      setUserOrders([]);
      setPaymentsList([]);
      setReturnsList([]);
      setNotifications([]);
      setFavorites([]);
      return;
    }

    let unsubscribeOrders = () => { };
    let unsubscribeDoctorPayments = () => { };
    let unsubscribeDoctorReturns = () => { };
    let unsubscribeNotifications = () => { };
    let unsubscribeFavorites = () => { };

    if (currentUser.role === 'doctor') {
      // Sync doctor orders
      const ordersQuery = query(collection(db, 'orders'), where('userId', '==', currentUser.uid));
      unsubscribeOrders = onSnapshot(ordersQuery, (snapshot) => {
        const items: Order[] = [];
        snapshot.forEach((docSnap) => {
          items.push({ ...(docSnap.data() as Order), id: docSnap.id });
        });
        setUserOrders(items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
      }, (err) => {
        console.error("Error syncing doctor orders:", err);
      });

      // Sync doctor payments so financial totals & statements stay in sync with ClientSituationView
      const doctorPaymentsQuery = query(collection(db, 'payments'), where('userId', '==', currentUser.uid));
      unsubscribeDoctorPayments = onSnapshot(doctorPaymentsQuery, (snapshot) => {
        const items: Payment[] = [];
        snapshot.forEach((docSnap) => {
          items.push({ id: docSnap.id, ...(docSnap.data() as Omit<Payment, 'id'>) });
        });
        setPaymentsList(items.sort((a, b) => (b.paymentDate || '').localeCompare(a.paymentDate || '')));
      }, (err) => {
        console.error("Error syncing doctor payments:", err);
      });

      // Sync doctor returns so financial totals & statements stay in sync with ClientSituationView
      const doctorReturnsQuery = query(collection(db, 'returns'), where('userId', '==', currentUser.uid));
      unsubscribeDoctorReturns = onSnapshot(doctorReturnsQuery, (snapshot) => {
        const items: ProductReturn[] = [];
        snapshot.forEach((docSnap) => {
          items.push({ id: docSnap.id, ...(docSnap.data() as Omit<ProductReturn, 'id'>) });
        });
        setReturnsList(items.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')));
      }, (err) => {
        console.error("Error syncing doctor returns:", err);
      });

      // Sync doctor notifications
      const notifsQuery = query(collection(db, 'notifications'), where('userId', '==', currentUser.uid));
      unsubscribeNotifications = onSnapshot(notifsQuery, (snapshot) => {
        const items: AppNotification[] = [];
        snapshot.forEach((doc) => {
          items.push({ id: doc.id, ...doc.data() } as AppNotification);
        });
        setNotifications(items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
      }, (err) => {
        console.error("Error syncing doctor notifications:", err);
      });

      // Sync doctor favorites list
      const favsQuery = query(collection(db, 'favorites'), where('userId', '==', currentUser.uid));
      unsubscribeFavorites = onSnapshot(favsQuery, (snapshot) => {
        const items: string[] = [];
        snapshot.forEach((doc) => {
          items.push(doc.data().productId);
        });
        setFavorites(items);
      }, (err) => {
        console.error("Error syncing doctor favorites:", err);
      });
    } else if (currentUser.role !== 'doctor') {
      // Staff: admin, manager, cashier, accountant
      const usersQuery = collection(db, 'users');
      const unsubscribeUsers = onSnapshot(usersQuery, (snapshot) => {
        const items: UserProfile[] = [];
        snapshot.forEach((docSnap) => {
          const data = docSnap.data() as UserProfile;
          items.push({ ...data, uid: data.uid || docSnap.id });
        });
        setUsersList(items);
      }, (err) => {
        console.error("Error syncing users list for admin:", err);
      });

      // Sync admin all orders list with real-time instant notification chime
      let isInitialLoad = true;
      const allOrdersQuery = collection(db, 'orders');
      unsubscribeOrders = onSnapshot(allOrdersQuery, (snapshot) => {
        const items: Order[] = [];
        snapshot.forEach((docSnap) => {
          items.push({ ...(docSnap.data() as Order), id: docSnap.id });
        });

        if (!isInitialLoad) {
          snapshot.docChanges().forEach((change) => {
            if (change.type === 'added') {
              const newOrd = change.doc.data() as Order;
              // Safe notification chime
              try {
                const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
                if (AudioContextClass) {
                  const ctx = new AudioContextClass();
                  if (ctx.state === 'running') {
                    const now = ctx.currentTime;
                    const osc1 = ctx.createOscillator();
                    const gain1 = ctx.createGain();
                    osc1.type = 'sine';
                    osc1.frequency.setValueAtTime(659.25, now);
                    gain1.gain.setValueAtTime(0.2, now);
                    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.3);
                    osc1.connect(gain1);
                    gain1.connect(ctx.destination);
                    osc1.start(now);
                    osc1.stop(now + 0.3);

                    const osc2 = ctx.createOscillator();
                    const gain2 = ctx.createGain();
                    osc2.type = 'sine';
                    osc2.frequency.setValueAtTime(987.77, now + 0.15);
                    gain2.gain.setValueAtTime(0.25, now + 0.15);
                    gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.55);
                    osc2.connect(gain2);
                    gain2.connect(ctx.destination);
                    osc2.start(now + 0.15);
                    osc2.stop(now + 0.55);

                    // Clean up audio context after playing to release hardware resources
                    setTimeout(() => {
                      ctx.close().catch(() => {});
                    }, 650);
                  } else {
                    ctx.close().catch(() => {});
                  }
                }
              } catch (_) {
                // Ignore audio context autoplay limitations silently
              }

              showToast(
                lang === 'fr'
                  ? `🚨 Nouvelle commande reçue de Dr. ${newOrd.doctorName || ''} !`
                  : `🚨 طلب جديد وصول الآن من د. ${newOrd.doctorName || ''}!`,
                'info'
              );
            }
          });
        }
        isInitialLoad = false;

        setOrdersList(items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
      }, (err) => {
        console.error("Error syncing all orders for admin:", err);
      });

      const promotionsQuery = collection(db, 'promotions');
      const unsubscribePromotions = onSnapshot(promotionsQuery, (snapshot) => {
        const items: Promotion[] = [];
        snapshot.forEach((docSnap) => {
          items.push({ id: docSnap.id, ...(docSnap.data() as Omit<Promotion, 'id'>) });
        });
        setPromotionsList(items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
      });

      // Sync admin notifications
      const notifsQuery = query(collection(db, 'notifications'), where('userId', '==', 'admin'));
      unsubscribeNotifications = onSnapshot(notifsQuery, (snapshot) => {
        const items: AppNotification[] = [];
        snapshot.forEach((doc) => {
          items.push({ id: doc.id, ...doc.data() } as AppNotification);
        });
        setNotifications(items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
      }, (err) => {
        console.error("Error syncing admin notifications:", err);
      });

      // Heavy Admin Sub-collections (Synced on-demand when activeTab === 'admin' to save RAM & bandwidth)
      let unsubscribePayments = () => {};
      let unsubscribeReturns = () => {};
      let unsubscribeExpenses = () => {};
      let unsubscribeLogs = () => {};
      let unsubscribeSuppliers = () => {};
      let unsubscribePurchases = () => {};
      let unsubscribeSupplierPayments = () => {};
      let unsubscribeProfileRequests = () => {};
      let unsubscribeMessages = () => {};

      if (activeTab === 'admin') {
        const paymentsQuery = collection(db, 'payments');
        unsubscribePayments = onSnapshot(paymentsQuery, (snapshot) => {
          const items: Payment[] = [];
          snapshot.forEach((docSnap) => {
            items.push({ id: docSnap.id, ...(docSnap.data() as Omit<Payment, 'id'>) });
          });
          setPaymentsList(items.sort((a, b) => b.paymentDate.localeCompare(a.paymentDate)));
        }, (err) => {
          console.error("Error syncing payments for admin:", err);
        });

        const returnsQuery = collection(db, 'returns');
        unsubscribeReturns = onSnapshot(returnsQuery, (snapshot) => {
          const items: ProductReturn[] = [];
          snapshot.forEach((docSnap) => {
            items.push({ id: docSnap.id, ...(docSnap.data() as Omit<ProductReturn, 'id'>) });
          });
          setReturnsList(items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
        });

        const expensesQuery = collection(db, 'expenses');
        unsubscribeExpenses = onSnapshot(expensesQuery, (snapshot) => {
          const items: Expense[] = [];
          snapshot.forEach((docSnap) => {
            items.push({ id: docSnap.id, ...(docSnap.data() as Omit<Expense, 'id'>) });
          });
          setExpensesList(items.sort((a, b) => b.date.localeCompare(a.date)));
        });

        // Limit activity logs to newest 150 items to prevent huge RAM consumption
        const logsQuery = query(collection(db, 'activity_logs'), orderBy('createdAt', 'desc'), limit(150));
        unsubscribeLogs = onSnapshot(logsQuery, (snapshot) => {
          const items: ActivityLog[] = [];
          snapshot.forEach((docSnap) => {
            items.push({ id: docSnap.id, ...(docSnap.data() as Omit<ActivityLog, 'id'>) });
          });
          setActivityLogsList(items);
        });

        const suppliersQuery = collection(db, 'suppliers');
        unsubscribeSuppliers = onSnapshot(suppliersQuery, (snapshot) => {
          const items: Supplier[] = [];
          snapshot.forEach((docSnap) => {
            items.push({ id: docSnap.id, ...(docSnap.data() as Omit<Supplier, 'id'>) });
          });
          setSuppliersList(items.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')));
        });

        const purchasesQuery = collection(db, 'purchases');
        unsubscribePurchases = onSnapshot(purchasesQuery, (snapshot) => {
          const items: PurchaseInvoice[] = [];
          snapshot.forEach((docSnap) => {
            items.push({ id: docSnap.id, ...(docSnap.data() as Omit<PurchaseInvoice, 'id'>) });
          });
          setPurchasesList(items.sort((a, b) => b.date.localeCompare(a.date)));
        });

        const supplierPaymentsQuery = collection(db, 'supplier_payments');
        unsubscribeSupplierPayments = onSnapshot(supplierPaymentsQuery, (snapshot) => {
          const items: SupplierPayment[] = [];
          snapshot.forEach((docSnap) => {
            items.push({ id: docSnap.id, ...(docSnap.data() as Omit<SupplierPayment, 'id'>) });
          });
          setSupplierPaymentsList(items.sort((a, b) => b.paymentDate.localeCompare(a.paymentDate)));
        });

        const profileRequestsQuery = collection(db, 'profile_update_requests');
        unsubscribeProfileRequests = onSnapshot(profileRequestsQuery, (snapshot) => {
          const items: ProfileUpdateRequest[] = [];
          snapshot.forEach((docSnap) => {
            items.push({ id: docSnap.id, ...(docSnap.data() as Omit<ProfileUpdateRequest, 'id'>) });
          });
          setProfileUpdateRequestsList(items.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')));
        });

        if (currentUser.role === 'admin') {
          const messagesQuery = collection(db, 'admin_messages');
          unsubscribeMessages = onSnapshot(messagesQuery, (snapshot) => {
            const items: AdminMessage[] = [];
            snapshot.forEach((docSnap) => {
              items.push({ id: docSnap.id, ...(docSnap.data() as Omit<AdminMessage, 'id'>) });
            });
            setAdminMessagesList(items.sort((a, b) => {
              const dateA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
              const dateB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
              return dateB - dateA;
            }));
          });
        }
      }

      return () => {
        unsubscribeUsers();
        unsubscribeOrders();
        unsubscribePayments();
        unsubscribeReturns();
        unsubscribePromotions();
        unsubscribeExpenses();
        unsubscribeLogs();
        unsubscribeSuppliers();
        unsubscribePurchases();
        unsubscribeSupplierPayments();
        unsubscribeProfileRequests();
        unsubscribeMessages();
        unsubscribeNotifications();
      };
    }

    return () => {
      unsubscribeOrders();
      unsubscribeDoctorPayments();
      unsubscribeDoctorReturns();
      unsubscribeNotifications();
      unsubscribeFavorites();
    };
  }, [currentUser, activeTab]);

  // Auto-check for debt payment reminders (1 day before 15-day deadline)
  useEffect(() => {
    if (!userOrders || userOrders.length === 0) return;

    const checkDebtReminders = async () => {
      const today = new Date();

      for (const order of userOrders) {
        if (order.remainingBalance <= 0 || order.paymentMethod === 'cash') continue;
        if (!order.deadlineDate) continue;

        const deadline = new Date(order.deadlineDate);
        const extraDays = currentUser?.extraGraceDays || 0;
        if (extraDays > 0) {
          deadline.setDate(deadline.getDate() + extraDays);
        }
        const diffMs = deadline.getTime() - today.getTime();
        const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

        // Trigger notification 1 day before due date
        if (diffDays === 1) {
          const reminderKey = `debt_reminder_sent_${order.id}`;
          if (localStorage.getItem(reminderKey)) continue;

          try {
            const shortId = order.id ? order.id.slice(-6).toUpperCase() : 'DEBT';
            // Send notification to Doctor
            await addDoc(collection(db, 'notifications'), {
              userId: order.userId,
              titleFr: 'Rappel d\'échéance de crédit (J-1)',
              titleAr: 'تنبيه: اقتراب موعد استحقاق الدين (بقي يوم واحد)',
              messageFr: `Rappel: La date d'échéance de votre facture n° #${shortId} d'un montant de ${order.remainingBalance} DA est prévue demain.`,
              messageAr: `تذكير: باقي يوم واحد فقط على موعد استحقاق الدين الخاص بالفاتورة رقم #${shortId} بمبلغ ${order.remainingBalance} دج.`,
              type: 'payment_reminder',
              isRead: false,
              createdAt: new Date().toISOString()
            });

            // Send notification to Admin
            await addDoc(collection(db, 'notifications'), {
              userId: 'admin',
              titleFr: 'Alerte Échéance Crédit Client (J-1)',
              titleAr: 'تنبيه: اقتراب موعد دين طبيب (بقي يوم واحد)',
              messageFr: `L'échéance du crédit du Dr. ${order.doctorName} (Facture #${shortId}, Reste: ${order.remainingBalance} DA) arrive à terme demain.`,
              messageAr: `باقي يوم واحد على موعد استحقاق دين الطبيب ${order.doctorName} للفاتورة رقم #${shortId} بمبلغ باقي ${order.remainingBalance} دج.`,
              type: 'payment_reminder',
              isRead: false,
              createdAt: new Date().toISOString()
            });

            localStorage.setItem(reminderKey, '1');
          } catch (err) {
            console.error("Error creating debt reminder notifications:", err);
          }
        }
      }
    };

    checkDebtReminders();
  }, [userOrders]);

  // --- 5. Cart Handlers ---
  const handleAddToCart = (product: Product, selectedVariant?: ProductVariant) => {
    const maxStock = selectedVariant ? selectedVariant.stock : product.stock;
    const existing = cart.find((item) =>
      item.product.id === product.id &&
      (selectedVariant ? item.selectedVariant?.id === selectedVariant.id : !item.selectedVariant)
    );
    if (existing) {
      if (existing.quantity >= maxStock) {
        showAlert(lang === 'fr' ? 'Stock insuffisant.' : 'الكمية المطلوبة تتجاوز المخزون المتوفر.', 'error');
        return;
      }
      const updated = cart.map((item) =>
        item.product.id === product.id && (selectedVariant ? item.selectedVariant?.id === selectedVariant.id : !item.selectedVariant)
          ? { ...item, quantity: item.quantity + 1 }
          : item
      );
      saveCart(updated);
    } else {
      saveCart([...cart, { product, quantity: 1, selectedVariant }]);
    }

    const itemName = selectedVariant ? `${product.name} (${selectedVariant.name})` : product.name;
    showToast(getTranslation(lang, 'cartAdded') + ` : ${itemName}`, 'success');
  };

  const handleUpdateQuantity = (productId: string, qty: number) => {
    if (qty <= 0) {
      handleRemoveItem(productId);
      return;
    }
    const updated = cart.map((item) =>
      item.product.id === productId ? { ...item, quantity: qty } : item
    );
    saveCart(updated);
  };

  const handleRemoveItem = (productId: string) => {
    const updated = cart.filter((item) => item.product.id !== productId);
    saveCart(updated);
  };

  const handleClearCart = () => {
    saveCart([]);
  };

  // --- 6. Favorites Toggle Handlers ---
  const handleToggleFavorite = async (product: Product) => {
    if (!currentUser) return;
    const favDocId = `${currentUser.uid}_${product.id}`;

    try {
      if (favorites.includes(product.id)) {
        await deleteDoc(doc(db, 'favorites', favDocId));
      } else {
        await setDoc(doc(db, 'favorites', favDocId), {
          id: favDocId,
          userId: currentUser.uid,
          productId: product.id
        });
      }
    } catch (err) {
      console.error(err);
    }
  };

  // --- 7. Tab & Modal Navigation Handlers (With Mobile Back Button & History Integration) ---
  const navigateToTab = (newTab: typeof activeTab) => {
    if (activeTab === newTab && !selectedDetailProduct && !selectedInvoiceOrder && !showBarcodeScanner && !showBarcodePrint) {
      return;
    }

    if (selectedDetailProduct) setSelectedDetailProduct(null);
    if (selectedInvoiceOrder) setSelectedInvoiceOrder(null);
    if (showBarcodeScanner) setShowBarcodeScanner(false);
    if (showBarcodePrint) {
      setShowBarcodePrint(false);
      setProductToPrint(null);
    }

    if (!isPopStateRef.current) {
      window.history.pushState({ tab: newTab, isAppInitialized: true }, '', '');
    }
    setActiveTab(newTab);
  };

  const handleViewProductDetails = (product: Product) => {
    if (!isPopStateRef.current) {
      window.history.pushState(
        { tab: activeTab, modal: 'product_detail', productId: product.id, isAppInitialized: true },
        '',
        ''
      );
    }
    setSelectedDetailProduct(product);

    // Save/append to recently viewed array
    let updated = [product.id, ...recentlyViewed.filter((id) => id !== product.id)].slice(0, 8);
    setRecentlyViewed(updated);
    localStorage.setItem('just_smile_recent_viewed', JSON.stringify(updated));

    // Track product view in visitor analytics
    const currentCartCount = cart.reduce((acc, it) => acc + it.quantity, 0);
    trackVisitorProductView(product, currentUser, currentCartCount);
  };

  const handleCloseProductDetails = () => {
    if (window.history.state && window.history.state.modal === 'product_detail') {
      window.history.back();
    } else {
      setSelectedDetailProduct(null);
    }
  };

  const handleOpenInvoice = (order: Order) => {
    if (!isPopStateRef.current) {
      window.history.pushState(
        { tab: activeTab, modal: 'invoice', orderId: order.id, isAppInitialized: true },
        '',
        ''
      );
    }
    setSelectedInvoiceOrder(order);
  };

  const handleCloseInvoice = () => {
    if (window.history.state && window.history.state.modal === 'invoice') {
      window.history.back();
    } else {
      setSelectedInvoiceOrder(null);
    }
  };

  const handleOpenBarcodeScanner = () => {
    if (!isPopStateRef.current) {
      window.history.pushState(
        { tab: activeTab, modal: 'barcode_scanner', isAppInitialized: true },
        '',
        ''
      );
    }
    setShowBarcodeScanner(true);
  };

  const handleCloseBarcodeScanner = () => {
    if (window.history.state && window.history.state.modal === 'barcode_scanner') {
      window.history.back();
    } else {
      setShowBarcodeScanner(false);
    }
  };

  const handleOpenBarcodePrint = (product: Product) => {
    if (!isPopStateRef.current) {
      window.history.pushState(
        { tab: activeTab, modal: 'barcode_print', productId: product.id, isAppInitialized: true },
        '',
        ''
      );
    }
    setProductToPrint(product);
    setShowBarcodePrint(true);
  };

  const handleCloseBarcodePrint = () => {
    if (window.history.state && window.history.state.modal === 'barcode_print') {
      window.history.back();
    } else {
      setShowBarcodePrint(false);
      setProductToPrint(null);
    }
  };

  // --- 8. Quick Reorder Handler ---
  const handleQuickReorder = async (items: { productId: string; quantity: number }[]) => {
    // Attempt to match and add items to cart
    const newCartItems: CartItem[] = [...cart];
    let addedCount = 0;

    for (const reorderItem of items) {
      let match = products.find((p) => p.id === reorderItem.productId);
      if (!match) {
        try {
          const docRef = doc(db, 'products', reorderItem.productId);
          const docSnap = await getDoc(docRef);
          if (docSnap.exists()) {
            const data = docSnap.data() as Product;
            if (!data.isDeleted) {
              match = { ...data, id: docSnap.id };
            }
          }
        } catch (err) {
          console.error("Error fetching product for reorder:", err);
        }
      }

      if (match && match.stock > 0) {
        const qtyToAdd = Math.min(reorderItem.quantity, match.stock);
        const existingIdx = newCartItems.findIndex((ci) => ci.product.id === match.id);

        if (existingIdx > -1) {
          newCartItems[existingIdx].quantity = Math.min(newCartItems[existingIdx].quantity + qtyToAdd, match.stock);
        } else {
          newCartItems.push({ product: match, quantity: qtyToAdd });
        }
        addedCount++;
      }
    }

    if (addedCount > 0) {
      saveCart(newCartItems);
      showToast(
        lang === 'fr'
          ? 'Articles de la commande ajoutés à votre panier !'
          : 'تم إضافة مواد الفاتورة إلى سلتك بنجاح!',
        'success'
      );
      setActiveTab('cart');
    } else {
      showAlert(
        lang === 'fr'
          ? 'Aucun article disponible pour la re-commande.'
          : 'عذراً، المواد المطلوبة غير متوفرة حالياً في المخزون.',
        'info'
      );
    }
  };

  // Mark all notifications as read (chunked to prevent Firestore 500 mutation limit)
  const handleMarkAllRead = async () => {
    if (!currentUser) return;
    try {
      const unread = notifications.filter((notif) => !notif.isRead);
      if (unread.length === 0) return;

      const BATCH_SIZE = 400;
      for (let i = 0; i < unread.length; i += BATCH_SIZE) {
        const chunk = unread.slice(i, i + BATCH_SIZE);
        const batch = writeBatch(db);
        chunk.forEach((notif) => {
          batch.update(doc(db, 'notifications', notif.id), { isRead: true });
        });
        await batch.commit();
      }
    } catch (err) {
      console.error('Error marking notifications read:', err);
    }
  };

  // Logout routine
  const handleLogout = async () => {
    try {
      clearStaffSession();
      // Try to sign out from Firebase Auth (for doctors)
      await signOut(auth).catch(() => {
        // Ignore error if not signed in (staff users don't have Firebase Auth)
      });
      setCurrentUser(null);
      setActiveTab('browse');
    } catch (err) {
      console.error(err);
    }
  };

  // Barcode scanner handlers
  const handleScannerAddToCart = (product: Product, quantity: number) => {
    for (let i = 0; i < quantity; i++) {
      handleAddToCart(product);
    }
  };

  const handleScannerPrintBarcode = (product: Product) => {
    setProductToPrint(product);
    setShowBarcodePrint(true);
    setShowBarcodeScanner(false);
  };

  const handleScannerCreateProduct = (barcode: string) => {
    // Navigate to admin inventory tab with barcode pre-filled
    setActiveTab('admin');
    // Store barcode in localStorage for the admin form to pick up
    localStorage.setItem('justsmile_new_product_barcode', barcode);
  };

  // --- SANDBOX DEMO ACCOUNTS HELPER (FOR EASY TESTING) ---
  const handleQuickLogin = async (role: 'admin' | 'doctor') => {
    try {
      if (role === 'admin') {
        // Create an Admin user inside firebase profile if not exists, and sign in
        const demoAdminEmail = 'admin@justsmile.com';
        const demoPass = 'admin123';

        try {
          await signInWithEmailAndPassword(auth, demoAdminEmail, demoPass);
        } catch (e) {
          // If not exists, create it
          const adminProfile: UserProfile = {
            uid: 'admin_demo_uid',
            name: 'Directeur Général (Admin)',
            phone: '0550 00 11 22',
            email: demoAdminEmail,
            clinicName: 'JUST SMILE Siège',
            location: 'Bab Ezzouar, Alger',
            role: 'admin',
            status: 'approved',
            createdAt: new Date().toISOString()
          };
          // Initialize in firestore first, then ask users to log in or simulate
          showAlert(
            lang === 'fr'
              ? 'Pour vous connecter en Admin:\nEmail: admin@justsmile.com\nMot de passe: admin123\n\n(Veuillez d\'abord le créer en vous inscrivant s\'il n\'existe pas encore.)'
              : 'لتسجيل الدخول كمسؤول:\nالبريد: admin@justsmile.com\nالسر: admin123',
            'info'
          );
        }
      }
    } catch (err) {
      console.error(err);
    }
  };

  const unreadNotifsCount = notifications.filter((n) => !n.isRead).length;

  return (
    <AppDialogProvider lang={lang}>
      {/* Animated Splash Screen on First Entry */}
      {showSplash && (
        <SplashIntro
          lang={lang}
          onComplete={() => {
            try {
              sessionStorage.setItem('justsmile_intro_seen', '1');
            } catch {
              // ignore storage errors
            }
            setShowSplash(false);
          }}
        />
      )}

      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-100 flex flex-col font-sans transition-colors duration-300" dir={isRtl ? 'rtl' : 'ltr'}>

        {/* Main layout container (hidden when printing invoice overlay) */}
        <div className={selectedInvoiceOrder ? 'no-print flex-1 flex flex-col' : 'flex-1 flex flex-col'}>
          {/* Header component */}
          <Header
            lang={lang}
            onLanguageChange={setLang}
            activeTab={activeTab}
            setActiveTab={navigateToTab}
            cartCount={cart.reduce((sum, item) => sum + item.quantity, 0)}
            favoritesCount={favorites.length}
            unreadNotificationsCount={unreadNotifsCount}
            user={currentUser}
            onLogout={handleLogout}
            theme={theme}
            onToggleTheme={() => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))}
            logoUrl={shopInfo.logoUrl}
            companyName={shopInfo.companyName}
          />

          {/* Main Container Content */}
          <main className="flex-1 w-full mx-auto px-3 sm:px-4 md:px-6 py-4 sm:py-6 md:py-10 max-w-7xl">
            {loadingUser && (activeTab === 'admin' || activeTab === 'dashboard') ? (
              <div className="flex flex-col items-center justify-center min-h-[50vh] space-y-3">
                <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-brand-cyan"></div>
                <p className="text-xs text-slate-400 font-bold uppercase tracking-wider">
                  {lang === 'fr' ? 'Chargement de JUST SMILE...' : 'جاري التحميل...'}
                </p>
              </div>
            ) : (
              <Suspense fallback={
                <div className="flex flex-col items-center justify-center min-h-[40vh] space-y-3">
                  <div className="animate-spin rounded-full h-9 w-9 border-b-2 border-brand-cyan"></div>
                  <p className="text-xs text-slate-400 font-bold uppercase tracking-wider">
                    {lang === 'fr' ? 'Chargement...' : 'جاري التحميل...'}
                  </p>
                </div>
              }>
                {/* Render appropriate views based on active tab state */}
                {(activeTab === 'browse' || !['routine_clinic', 'most_requested', 'cart', 'auth', 'dashboard', 'admin', 'favorites', 'notifications'].includes(activeTab)) && (
                  <BrowseView
                    mode="catalog"
                    products={products}
                    favorites={favorites}
                    lang={lang}
                    onAddToCart={handleAddToCart}
                    onToggleFavorite={handleToggleFavorite}
                    onViewProduct={handleViewProductDetails}
                    user={currentUser}
                    currentUser={currentUser}
                    selectedCategory={selectedCategory}
                    onSelectCategory={setSelectedCategory}
                    onOpenBarcodeScanner={handleOpenBarcodeScanner}
                    onLoadMoreProducts={handleLoadMoreProducts}
                    hasMoreProducts={hasMoreProducts}
                    isLoadingMore={isLoadingMoreProducts}
                  />
                )}

                {activeTab === 'routine_clinic' && currentUser && (
                  <BrowseView
                    mode="routine_clinic"
                    products={products}
                    favorites={favorites}
                    lang={lang}
                    onAddToCart={handleAddToCart}
                    onToggleFavorite={handleToggleFavorite}
                    onViewProduct={handleViewProductDetails}
                    user={currentUser}
                    currentUser={currentUser}
                    selectedCategory={selectedCategory}
                    onSelectCategory={setSelectedCategory}
                    onOpenBarcodeScanner={handleOpenBarcodeScanner}
                    onLoadMoreProducts={handleLoadMoreProducts}
                    hasMoreProducts={hasMoreProducts}
                    isLoadingMore={isLoadingMoreProducts}
                  />
                )}

                {activeTab === 'most_requested' && currentUser && (
                  <BrowseView
                    mode="most_requested"
                    products={products}
                    favorites={favorites}
                    lang={lang}
                    onAddToCart={handleAddToCart}
                    onToggleFavorite={handleToggleFavorite}
                    onViewProduct={handleViewProductDetails}
                    user={currentUser}
                    currentUser={currentUser}
                    selectedCategory={selectedCategory}
                    onSelectCategory={setSelectedCategory}
                    onOpenBarcodeScanner={handleOpenBarcodeScanner}
                    onLoadMoreProducts={handleLoadMoreProducts}
                    hasMoreProducts={hasMoreProducts}
                    isLoadingMore={isLoadingMoreProducts}
                  />
                )}

                {activeTab === 'cart' && (
                  <CartView
                    cart={cart}
                    user={currentUser}
                    currentUser={currentUser}
                    userOrders={userOrders}
                    allProducts={products}
                    onAddToCart={handleAddToCart}
                    lang={lang}
                    promotions={promotionsList}
                    onUpdateQuantity={handleUpdateQuantity}
                    onRemoveItem={handleRemoveItem}
                    onClearCart={handleClearCart}
                    onCheckoutSuccess={() => navigateToTab('browse')}
                    setActiveTab={navigateToTab}
                  />
                )}

                {activeTab === 'auth' && (
                  <AuthView
                    lang={lang}
                    currentUser={currentUser}
                    onAuthSuccess={(profile) => {
                      setCurrentUser(profile);
                      if (profile.role !== 'doctor') {
                        navigateToTab('admin');
                      } else {
                        navigateToTab('browse');
                      }
                    }}
                  />
                )}

                {activeTab === 'dashboard' && currentUser && currentUser.role === 'doctor' && (
                  <DoctorDashboard
                    user={currentUser}
                    orders={userOrders}
                    allProducts={products}
                    favorites={favorites}
                    recentlyViewed={recentlyViewed}
                    paymentsList={paymentsList}
                    returnsList={returnsList}
                    lang={lang}
                    categoryCounts={categoryCounts}
                    onAddToCart={handleAddToCart}
                    onToggleFavorite={handleToggleFavorite}
                    onViewProduct={handleViewProductDetails}
                    onQuickReorder={handleQuickReorder}
                    onPrintInvoice={handleOpenInvoice}
                    onSelectCategory={(category) => {
                      setSelectedCategory(category);
                      navigateToTab('browse');
                    }}
                  />
                )}

                {activeTab === 'admin' && currentUser && canAccessAdmin(currentUser) && (
                  <AdminDashboard
                    lang={lang}
                    currentUser={currentUser}
                    usersList={usersList}
                    ordersList={ordersList}
                    paymentsList={paymentsList}
                    returnsList={returnsList}
                    promotionsList={promotionsList}
                    expensesList={expensesList}
                    activityLogsList={activityLogsList}
                    productsList={products}
                    adminMessagesList={adminMessagesList}
                    suppliersList={suppliersList}
                    purchasesList={purchasesList}
                    supplierPaymentsList={supplierPaymentsList}
                    profileUpdateRequestsList={profileUpdateRequestsList}
                    shopInfo={shopInfo}
                    onShopInfoChange={setShopInfo}
                    onRefreshData={() => { }}
                    onPrintInvoice={handleOpenInvoice}
                    onPrintBarcode={handleOpenBarcodePrint}
                  />
                )}

                {/* 5. Favorites List (Fallback tab display) */}
                {activeTab === 'favorites' && currentUser && (
                  <div className="space-y-6">
                    <div className="flex items-center gap-2 border-b border-slate-100 pb-4">
                      <Heart size={24} className="text-red-500" fill="currentColor" />
                      <h2 className="text-2xl font-black text-slate-900">
                        {getTranslation(lang, 'favorites')} ({favoriteProducts.length})
                      </h2>
                    </div>

                    {favoriteProducts.length === 0 ? (
                      <div className="text-center py-16 bg-white border border-slate-100 rounded-3xl p-8 space-y-4">
                        <Heart className="mx-auto text-slate-300" size={48} />
                        <h3 className="font-bold text-slate-700 text-sm">{lang === 'fr' ? 'Aucun favori enregistré.' : 'لم تقم بحفظ أي منتجات في المفضلة بعد.'}</h3>
                        <button
                          onClick={() => navigateToTab('browse')}
                          className="bg-brand-cyan text-white font-extrabold text-xs md:text-sm px-6 py-2.5 rounded-xl hover:bg-brand-cyan/90 transition-colors"
                        >
                          {getTranslation(lang, 'browse')}
                        </button>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-6">
                        {favoriteProducts.map((p) => (
                          <ProductCard
                            key={p.id}
                            product={p}
                            lang={lang}
                            onAddToCart={handleAddToCart}
                            isFavorite={true}
                            onToggleFavorite={handleToggleFavorite}
                            onViewDetails={handleViewProductDetails}
                            user={currentUser}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* 6. Notifications List */}
                {activeTab === 'notifications' && currentUser && (
                  <div className="space-y-6 max-w-2xl mx-auto">
                    <div className="flex items-center justify-between gap-4 border-b border-slate-100 pb-4">
                      <div className="flex items-center gap-2">
                        <Bell size={24} className="text-brand-cyan" />
                        <h2 className="text-2xl font-black text-slate-900">
                          {getTranslation(lang, 'notifications')}
                        </h2>
                      </div>
                      {unreadNotifsCount > 0 && (
                        <button
                          onClick={handleMarkAllRead}
                          className="text-xs font-bold text-brand-cyan hover:text-brand-dark transition-colors"
                        >
                          {getTranslation(lang, 'markAllRead')}
                        </button>
                      )}
                    </div>

                    {notifications.length === 0 ? (
                      <div className="text-center py-16 bg-white border border-slate-100 rounded-3xl p-8 space-y-2">
                        <Bell className="mx-auto text-slate-300" size={40} />
                        <h4 className="font-bold text-slate-700 text-sm">{getTranslation(lang, 'noNotifications')}</h4>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {notifications.map((notif) => (
                          <div
                            key={notif.id}
                            className={`p-5 rounded-2xl border transition-all flex items-start gap-3.5 relative ${notif.isRead
                                ? 'bg-white border-slate-100'
                                : 'bg-brand-cyan/5 border-brand-cyan/20 shadow-xs'
                              }`}
                          >
                            {!notif.isRead && (
                              <span className={`absolute top-5 ${isRtl ? 'left-5' : 'right-5'} w-2.5 h-2.5 bg-brand-cyan rounded-full`} />
                            )}
                            <div className="p-2 rounded-xl bg-slate-50 border border-slate-100 text-slate-500 shrink-0">
                              <Bell size={16} />
                            </div>
                            <div className="space-y-1 pr-4">
                              <h4 className="font-bold text-slate-900 text-sm">
                                {isRtl ? notif.titleAr : notif.titleFr}
                              </h4>
                              <p className="text-xs text-slate-500 leading-relaxed">
                                {isRtl ? notif.messageAr : notif.messageFr}
                              </p>
                              <p className="text-[10px] text-slate-400 font-medium">
                                {new Date(notif.createdAt).toLocaleDateString(lang === 'fr' ? 'fr-FR' : 'ar-DZ')} {new Date(notif.createdAt).toLocaleTimeString(lang === 'fr' ? 'fr-FR' : 'ar-DZ', { hour: '2-digit', minute: '2-digit' })}
                              </p>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </Suspense>
            )}
          </main>

          <Footer lang={lang} shopInfo={shopInfo} />

          {/* --- OVERLAYS --- */}
          <Suspense fallback={null}>
            {showBarcodeScanner && (
              <BarcodeScanner
                lang={lang}
                products={products}
                user={currentUser}
                onAddToCart={handleScannerAddToCart}
                onPrintBarcode={handleScannerPrintBarcode}
                onCreateProduct={handleScannerCreateProduct}
                onClose={handleCloseBarcodeScanner}
              />
            )}

            {/* Product Detail Modal */}
            {selectedDetailProduct && (
              <ProductDetailModal
                product={selectedDetailProduct}
                lang={lang}
                onClose={handleCloseProductDetails}
                onAddToCart={handleAddToCart}
              />
            )}

            {/* Barcode Print View */}
            {showBarcodePrint && productToPrint && (
              <BarcodePrintView
                product={productToPrint}
                lang={lang}
                onClose={handleCloseBarcodePrint}
              />
            )}
          </Suspense>
        </div>

        {/* Invoice Printable PDF View */}
        {selectedInvoiceOrder && (
          <InvoicePrintView
            order={selectedInvoiceOrder}
            doctor={usersList.find(u => u.uid === selectedInvoiceOrder.userId || u.id === selectedInvoiceOrder.userId) || currentUser}
            lang={lang}
            shopInfo={shopInfo}
            onClose={handleCloseInvoice}
          />
        )}

        {/* Dedicated Digital Invoice Verification Page */}
        {verificationOrderId && (
          <div className="fixed inset-0 z-[100] bg-slate-900 overflow-y-auto no-print">
            <InvoiceVerificationView
              orderId={verificationOrderId}
              lang={lang}
              shopInfo={shopInfo}
              existingOrders={ordersList.length > 0 ? ordersList : userOrders}
              onGoToShop={() => {
                setVerificationOrderId(null);
                window.history.replaceState({}, '', window.location.pathname);
              }}
              onPrintInvoice={handleOpenInvoice}
            />
          </div>
        )}

      </div>
    </AppDialogProvider>
  );
}
