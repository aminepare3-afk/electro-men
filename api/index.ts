import express from "express";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import webpush from "web-push";

const app = express();
app.use(express.json({ limit: "50mb" }));

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim();
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "Electron").trim();

// Clés des notifications push : UNIQUEMENT via les variables d'environnement Vercel
// (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY). Jamais écrites dans le code : le dépôt GitHub est public.
const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || "").trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || "").trim();
const pushConfigured = !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (pushConfigured) {
  try {
    webpush.setVapidDetails("mailto:contact@electro-men.com", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  } catch (e) {
    console.error("[VAPID] Clés invalides:", e);
  }
}

/** Envoie une notification push à tous les admins abonnés. Ignore silencieusement les échecs. */
async function notifyAdminsOfNewOrder(order: any): Promise<void> {
  if (!supabase || !pushConfigured) return;
  try {
    const { data: subs } = await supabase.from("push_subscriptions").select("id, data");
    if (!subs || subs.length === 0) return;
    const payload = JSON.stringify({
      title: "🛒 Nouvelle commande ELECTRO MEN",
      body: `${order.customerName} — ${Number(order.totalFcfa).toLocaleString("fr-FR")} FCFA (${order.orderNumber})`,
      url: "/?admin=1",
    });
    await Promise.all(
      subs.map(async (row: any) => {
        try {
          await webpush.sendNotification(row.data, payload);
        } catch (err: any) {
          // Abonnement expiré ou invalide (410/404) -> on le supprime pour ne plus réessayer.
          if (err?.statusCode === 410 || err?.statusCode === 404) {
            await supabase!.from("push_subscriptions").delete().eq("id", row.id);
          }
        }
      })
    );
  } catch (e) {
    console.error("[Push Notify]", e);
  }
}

let supabase: SupabaseClient | null = null;
let supabaseInitError: string | null = null;

if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
  try {
    supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  } catch (e: any) {
    supabaseInitError = e?.message || "Erreur d'initialisation Supabase inconnue.";
    console.error("[Supabase Init Error]", supabaseInitError);
    supabase = null;
  }
}

/**
 * IMPORTANT : `signInWithPassword` (et toute fonction Auth qui retourne une session)
 * remplace silencieusement l'Authorization du client par le token de l'utilisateur
 * connecté — si on appelle ça sur le client `supabase` partagé ci-dessus, TOUTES les
 * requêtes suivantes qui réutilisent cette même instance serveur (fréquent sur Vercel)
 * perdent les droits service_role et se retrouvent bloquées par les policies RLS.
 * On utilise donc toujours un client jetable, séparé, pour ce type d'appel précis.
 * Voir : https://supabase.com/docs/guides/troubleshooting/why-is-my-service-role-key-client-getting-rls-errors-or-not-returning-data-7_1K9z
 */
function createScopedAuthClient(): SupabaseClient | null {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return null;
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
}

const STORAGE_BUCKET = "product-images";
let bucketEnsured = false;

const DOCUMENTS_BUCKET = "documents";
let documentsBucketEnsured = false;

async function ensureDocumentsBucket(): Promise<void> {
  if (!supabase || documentsBucketEnsured) return;
  try {
    const { data: buckets } = await supabase.storage.listBuckets();
    const existing = (buckets || []).find((b) => b.name === DOCUMENTS_BUCKET);
    if (!existing) {
      const { error: createError } = await supabase.storage.createBucket(DOCUMENTS_BUCKET, {
        public: false, // privé : accès uniquement via URL signée générée par le backend
        fileSizeLimit: "10MB",
      });
      if (createError) {
        console.error("[Documents Bucket Create]", createError.message);
        return;
      }
    }
    documentsBucketEnsured = true;
  } catch (e) {
    console.error("[Documents Bucket Init]", e);
  }
}

async function ensureStorageBucket(): Promise<void> {
  if (!supabase || bucketEnsured) return;
  try {
    const { data: buckets } = await supabase.storage.listBuckets();
    const existing = (buckets || []).find((b) => b.name === STORAGE_BUCKET);

    if (!existing) {
      const { error: createError } = await supabase.storage.createBucket(STORAGE_BUCKET, {
        public: true,
        fileSizeLimit: "5MB",
      });
      if (createError) {
        console.error("[Storage Bucket Create]", createError.message);
        return; // ne marque pas comme "ensured" : on réessaiera au prochain appel
      }
    } else if (!existing.public) {
      // Le bucket existait déjà mais pas en public (ex: créé avant ce correctif) —
      // c'est ce qui rendait les nouvelles photos inaccessibles malgré un upload "réussi".
      const { error: updateError } = await supabase.storage.updateBucket(STORAGE_BUCKET, {
        public: true,
        fileSizeLimit: "5MB",
      });
      if (updateError) {
        console.error("[Storage Bucket Update]", updateError.message);
        return;
      }
    }

    bucketEnsured = true;
  } catch (e) {
    console.error("[Storage Bucket Init]", e);
  }
}

/**
 * Accepte DEUX méthodes d'authentification admin, en parallèle, sans rien casser :
 *  1) L'ancien mot de passe partagé (x-admin-password) — toujours valide.
 *  2) Un compte admin individuel réel (Supabase Auth + table admin_roles), via un
 *     token Bearer — nouvelle méthode, à privilégier progressivement.
 */
async function requireAdmin(req: express.Request, res: express.Response): Promise<boolean> {
  const providedPassword = req.body?.adminPassword || req.headers["x-admin-password"];
  if (providedPassword === ADMIN_PASSWORD) {
    return true;
  }

  const authHeader = req.headers["authorization"] || "";
  const token = authHeader.toString().replace(/^Bearer\s+/i, "");
  if (token && supabase) {
    const { data, error } = await supabase.auth.getUser(token);
    if (!error && data?.user) {
      const { data: roleRow } = await supabase.from("admin_roles").select("role").eq("id", data.user.id).single();
      if (roleRow) {
        (req as any).adminRole = roleRow.role;
        (req as any).adminUserId = data.user.id;
        return true;
      }
    }
  }

  res.status(401).json({ success: false, error: "Authentification administrateur invalide." });
  return false;
}

function requireDb(res: express.Response): boolean {
  if (!supabase) {
    res.status(500).json({
      success: false,
      error: supabaseInitError
        ? `Configuration Supabase invalide : ${supabaseInitError}`
        : "Base de données non configurée. Ajoutez SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY dans les variables d'environnement Vercel.",
      data: [],
    });
    return false;
  }
  return true;
}

// =====================================================================
// PROTECTION CONTRE LA FORCE BRUTE — limite les tentatives de connexion par IP.
// En mémoire (best-effort) : réinitialisé si le serveur redémarre, mais ralentit
// significativement un attaquant qui teste des mots de passe en boucle.
// =====================================================================
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const loginAttempts = new Map<string, { count: number; firstAttemptAt: number }>();

function getClientIp(req: express.Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") return forwarded.split(",")[0].trim();
  return req.socket?.remoteAddress || "unknown";
}

/** Retourne true si la requête est autorisée, false (+ réponse 429 déjà envoyée) sinon. */
function checkLoginRateLimit(req: express.Request, res: express.Response, routeKey: string): boolean {
  const ip = getClientIp(req);
  const key = `${routeKey}:${ip}`;
  const now = Date.now();
  const entry = loginAttempts.get(key);

  if (entry && now - entry.firstAttemptAt > LOGIN_WINDOW_MS) {
    loginAttempts.delete(key); // fenêtre expirée, on repart à zéro
  }

  const current = loginAttempts.get(key);
  if (current && current.count >= LOGIN_MAX_ATTEMPTS) {
    const remainingMs = LOGIN_WINDOW_MS - (now - current.firstAttemptAt);
    const remainingMin = Math.max(1, Math.ceil(remainingMs / 60000));
    res.status(429).json({
      success: false,
      error: `Trop de tentatives. Réessaie dans ${remainingMin} minute(s).`,
    });
    return false;
  }
  return true;
}

function recordFailedLogin(req: express.Request, routeKey: string): void {
  const ip = getClientIp(req);
  const key = `${routeKey}:${ip}`;
  const now = Date.now();
  const existing = loginAttempts.get(key);
  if (existing && now - existing.firstAttemptAt <= LOGIN_WINDOW_MS) {
    existing.count += 1;
  } else {
    loginAttempts.set(key, { count: 1, firstAttemptAt: now });
  }
}

function clearLoginAttempts(req: express.Request, routeKey: string): void {
  loginAttempts.delete(`${routeKey}:${getClientIp(req)}`);
}

// Admin login — verifies the password server-side only (never shipped to the client bundle)
app.post("/api/admin-login", (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!checkLoginRateLimit(req, res, "admin-login")) return;
  if (req.body?.password === ADMIN_PASSWORD) {
    clearLoginAttempts(req, "admin-login");
    return res.status(200).json({ success: true });
  }
  recordFailedLogin(req, "admin-login");
  return res.status(401).json({ success: false });
});

// ---- Comptes admin individuels (progressivement, en plus du mot de passe partagé) ----

app.post("/api/admin/accounts/login", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!checkLoginRateLimit(req, res, "admin-account-login")) return;
  if (!requireDb(res)) return;
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ success: false, error: "Email et mot de passe requis." });
  const authClient = createScopedAuthClient();
  const { data, error } = await authClient!.auth.signInWithPassword({ email, password });
  if (error || !data.session) {
    recordFailedLogin(req, "admin-account-login");
    return res.status(401).json({ success: false, error: "Email ou mot de passe incorrect." });
  }
  const { data: roleRow } = await supabase!.from("admin_roles").select("role").eq("id", data.user!.id).single();
  if (!roleRow) return res.status(403).json({ success: false, error: "Ce compte n'a pas d'accès administrateur." });
  clearLoginAttempts(req, "admin-account-login");
  await logAudit(data.user!.id, email, "login", "admin_roles");
  return res.status(200).json({ success: true, accessToken: data.session.access_token, role: roleRow.role });
});

// Crée le tout premier compte "owner" — protégé par l'ancien mot de passe partagé,
// pour prouver qu'on a déjà un accès admin légitime avant de migrer vers des comptes réels.
// Se bloque tout seul dès qu'un owner existe déjà (bootstrap unique).
app.post("/api/admin/accounts/bootstrap-owner", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;
  const providedPassword = req.body?.adminPassword;
  if (providedPassword !== ADMIN_PASSWORD) {
    return res.status(401).json({ success: false, error: "Mot de passe administrateur incorrect." });
  }
  const { count } = await supabase!.from("admin_roles").select("id", { count: "exact", head: true }).eq("role", "owner");
  if (count && count > 0) {
    return res.status(400).json({ success: false, error: "Un compte owner existe déjà." });
  }
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ success: false, error: "Email et mot de passe requis." });
  const { data, error } = await supabase!.auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) return res.status(400).json({ success: false, error: error?.message || "Création impossible." });
  const { error: roleError } = await supabase!.from("admin_roles").insert({ id: data.user.id, role: "owner" });
  if (roleError) return res.status(500).json({ success: false, error: roleError.message });
  await logAudit(data.user.id, email, "create", "admin_roles/owner");
  return res.status(200).json({ success: true });
});

app.get("/api/admin/accounts", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { data: roles, error } = await supabase!.from("admin_roles").select("id, role, created_at");
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  // Récupère l'email de chaque compte via l'API Auth admin (pas stocké en clair côté DB).
  const withEmails = [];
  for (const r of roles || []) {
    const { data: userData } = await supabase!.auth.admin.getUserById(r.id);
    withEmails.push({ id: r.id, role: r.role, created_at: r.created_at, email: userData?.user?.email || "—" });
  }
  return res.status(200).json({ success: true, data: withEmails });
});

app.post("/api/admin/accounts", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { email, password, role } = req.body || {};
  if (!email || !password || !["owner", "admin", "manager", "employee"].includes(role)) {
    return res.status(400).json({ success: false, error: "Email, mot de passe et rôle valide requis." });
  }
  const { data, error } = await supabase!.auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) return res.status(400).json({ success: false, error: error?.message || "Création impossible." });
  const { error: roleError } = await supabase!.from("admin_roles").insert({ id: data.user.id, role });
  if (roleError) return res.status(500).json({ success: false, error: roleError.message });
  await logAudit((req as any).adminUserId || null, "Admin", "create", `admin_roles/${data.user.id}`, undefined, role);
  return res.status(200).json({ success: true });
});

app.delete("/api/admin/accounts/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { error } = await supabase!.from("admin_roles").delete().eq("id", req.params.id);
  if (error) return res.status(500).json({ success: false, error: error.message });
  await logAudit((req as any).adminUserId || null, "Admin", "delete", `admin_roles/${req.params.id}`);
  return res.status(200).json({ success: true });
});

// GET all products (public read) — cached at the CDN edge for fast repeat loads
app.get("/api/products", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;
  try {
    const { data, error } = await supabase!
      .from("products")
      .select("data")
      .order("created_at", { ascending: false });
    if (error) {
      return res.status(500).json({ success: false, error: error.message, data: [] });
    }
    // Edge/browser cache: fast for someone in a hurry, still refreshes quickly after a change
    res.setHeader("Cache-Control", "public, max-age=30, s-maxage=30, stale-while-revalidate=300");
    return res.status(200).json({ success: true, data: (data || []).map((row: any) => row.data) });
  } catch (e: any) {
    console.error("[GET /api/products]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur.", data: [] });
  }
});

// Upload a compressed image to Supabase Storage (admin only) — returns a lightweight public URL
// instead of storing the full base64 blob inline in the products table (which slows every catalogue load).
app.post("/api/upload-image", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;

  const imageBase64: string | undefined = req.body?.imageBase64;
  if (!imageBase64 || !imageBase64.startsWith("data:image/")) {
    return res.status(400).json({ success: false, error: "Image invalide." });
  }

  try {
    await ensureStorageBucket();

    const matches = imageBase64.match(/^data:image\/(\w+);base64,(.+)$/);
    if (!matches) {
      return res.status(400).json({ success: false, error: "Format d'image invalide." });
    }
    const ext = matches[1] === "jpeg" ? "jpg" : matches[1];
    const buffer = Buffer.from(matches[2], "base64");
    const fileName = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}.${ext}`;

    const { error: uploadError } = await supabase!.storage
      .from(STORAGE_BUCKET)
      .upload(fileName, buffer, { contentType: `image/${matches[1]}`, upsert: false });

    if (uploadError) {
      return res.status(500).json({ success: false, error: uploadError.message });
    }

    const { data: publicUrlData } = supabase!.storage.from(STORAGE_BUCKET).getPublicUrl(fileName);
    return res.status(200).json({ success: true, url: publicUrlData.publicUrl });
  } catch (e: any) {
    console.error("[POST /api/upload-image]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// BULK IMPORT products (admin only) — upsert en une seule requête (CSV/Excel import)
app.post("/api/products/bulk-import", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;

  const products = req.body?.products;
  if (!Array.isArray(products) || products.length === 0) {
    return res.status(400).json({ success: false, error: "Aucun produit à importer." });
  }
  if (products.length > 500) {
    return res.status(400).json({ success: false, error: "Trop de produits en une seule fois (500 maximum)." });
  }

  try {
    const rows = products
      .filter((p: any) => p && p.id && p.name && p.mpn)
      .map((p: any) => ({ id: p.id, data: p }));

    if (rows.length === 0) {
      return res.status(400).json({ success: false, error: "Aucun produit valide à importer." });
    }

    const { error } = await supabase!.from("products").upsert(rows, { onConflict: "id" });
    if (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
    return res.status(200).json({ success: true, imported: rows.length });
  } catch (e: any) {
    console.error("[POST /api/products/bulk-import]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// CREATE product (admin only)
app.post("/api/products", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const product = req.body?.product;
  if (!product?.id) {
    return res.status(400).json({ success: false, error: "Produit invalide." });
  }
  try {
    const { error } = await supabase!.from("products").insert({ id: product.id, data: product });
    if (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
    return res.status(200).json({ success: true });
  } catch (e: any) {
    console.error("[POST /api/products]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// UPDATE product (admin only)
app.put("/api/products", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const product = req.body?.product;
  if (!product?.id) {
    return res.status(400).json({ success: false, error: "Produit invalide." });
  }
  try {
    const { error } = await supabase!.from("products").update({ data: product }).eq("id", product.id);
    if (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
    return res.status(200).json({ success: true });
  } catch (e: any) {
    console.error("[PUT /api/products]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// DELETE one product, or clear the whole catalogue (admin only)
app.delete("/api/products", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;

  try {
    if (req.body?.clearAll) {
      const { error } = await supabase!.from("products").delete().neq("id", "__never_matches__");
      if (error) return res.status(500).json({ success: false, error: error.message });
      return res.status(200).json({ success: true });
    }

    const id = req.body?.id;
    if (!id) {
      return res.status(400).json({ success: false, error: "ID manquant." });
    }
    const { error } = await supabase!.from("products").delete().eq("id", id);
    if (error) return res.status(500).json({ success: false, error: error.message });
    return res.status(200).json({ success: true });
  } catch (e: any) {
    console.error("[DELETE /api/products]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// ---- Validation / nettoyage des données envoyées par le navigateur ----
// Règle d'or : le serveur ne fait JAMAIS confiance à ce que le client envoie (prix, quantités, textes).

/** Texte brut sûr : sans balises HTML, sans caractères de contrôle, longueur limitée. */
function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** Numéro de téléphone : chiffres/espaces/+/()-. uniquement, entre 8 et 15 chiffres. */
function cleanPhone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const kept = value.replace(/[^\d+\s().-]/g, "").trim().slice(0, 25);
  const digits = kept.replace(/\D/g, "");
  return digits.length >= 8 && digits.length <= 15 ? kept : null;
}

/** Email simple et strict (pas de caractères permettant d'injecter des paramètres dans un lien mailto:). */
function cleanEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const e = value.trim().slice(0, 120);
  return /^[^\s@<>"',;:()[\]\\?&=]+@[^\s@<>"',;:()[\]\\?&=]+\.[^\s@<>"',;:()[\]\\?&=]{2,}$/.test(e) ? e : null;
}

function cleanCoord(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

// Limite par adresse IP (en plus de la limite par téléphone) : 8 commandes / heure.
// "Best effort" : la mémoire est propre à chaque instance serverless, mais freine déjà les envois en rafale.
const ORDER_IP_WINDOW_MS = 60 * 60 * 1000;
const ORDER_IP_MAX = 8;
const orderAttemptsByIp = new Map<string, number[]>();
function orderIpAllowed(req: express.Request): boolean {
  const ip = getClientIp(req);
  const now = Date.now();
  const recent = (orderAttemptsByIp.get(ip) || []).filter((t) => now - t < ORDER_IP_WINDOW_MS);
  if (recent.length >= ORDER_IP_MAX) {
    orderAttemptsByIp.set(ip, recent);
    return false;
  }
  recent.push(now);
  orderAttemptsByIp.set(ip, recent);
  return true;
}

// CREATE order (public — placed by customers at checkout, no admin password needed)
app.post("/api/orders", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;

  const raw = req.body?.order;

  // Honeypot anti-bot: a hidden field real customers never fill. If it's filled, silently
  // pretend success (so the bot doesn't learn to adapt) without ever touching the database.
  if (raw?.website) {
    return res.status(200).json({ success: true, id: "noop", orderNumber: "CMD-000000" });
  }

  if (!orderIpAllowed(req)) {
    return res.status(429).json({
      success: false,
      error: "Trop de commandes envoyées depuis cet appareil. Réessayez plus tard ou contactez-nous directement.",
    });
  }

  const customerName = cleanText(raw?.customerName, 80);
  const phone = cleanPhone(raw?.phone);
  if (!customerName || !phone) {
    return res.status(400).json({ success: false, error: "Un nom et un numéro de téléphone valides sont requis." });
  }

  const rawItems: any[] = Array.isArray(raw?.items) ? raw.items.slice(0, 50) : [];
  if (rawItems.length === 0) {
    return res.status(400).json({ success: false, error: "Commande invalide (panier vide)." });
  }

  try {
    // Limite par téléphone : 3 commandes max en 10 minutes.
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const { count: recentCount } = await supabase!
      .from("orders")
      .select("id", { count: "exact", head: true })
      .eq("data->>phone", phone)
      .gte("created_at", tenMinutesAgo);
    if ((recentCount || 0) >= 3) {
      return res.status(429).json({
        success: false,
        error: "Trop de commandes envoyées en peu de temps avec ce numéro. Merci de patienter quelques minutes ou de nous contacter directement.",
      });
    }

    // Les articles, prix et totaux sont RECALCULÉS ici à partir du catalogue réel :
    // un client ne peut ni changer un prix, ni inventer un produit, ni envoyer une quantité aberrante.
    const productIds = [
      ...new Set(rawItems.map((it) => (typeof it?.productId === "string" ? it.productId : "")).filter(Boolean)),
    ];
    const { data: productRows } = await supabase!.from("products").select("id, data").in("id", productIds);
    const productsById = new Map<string, any>((productRows || []).map((r: any) => [r.id, r.data]));

    const items: any[] = [];
    const qtyByProduct = new Map<string, number>();
    let subtotal = 0;
    for (const it of rawItems) {
      const p = productsById.get(it?.productId);
      if (!p) {
        return res.status(400).json({
          success: false,
          error: "Un produit de votre panier n'est plus disponible. Rechargez la page puis réessayez.",
        });
      }
      if (p.status === "OUT_OF_STOCK") {
        return res.status(400).json({ success: false, error: `« ${cleanText(p.name, 80)} » est épuisé.` });
      }
      const quantity = Math.min(99, Math.max(1, Math.floor(Number(it?.quantity) || 1)));
      const discount = Number(p.discountPercent) > 0 && Number(p.discountPercent) < 100 ? Number(p.discountPercent) : 0;
      const unitPrice = Math.max(0, Math.round(Number(p.priceFcfa) * (1 - discount / 100)));
      items.push({
        productId: it.productId,
        name: cleanText(p.name, 200),
        mpn: cleanText(p.mpn, 80),
        quantity,
        unitPrice,
        discountPercent: discount || undefined,
      });
      qtyByProduct.set(it.productId, (qtyByProduct.get(it.productId) || 0) + quantity);
      subtotal += unitPrice * quantity;
    }

    // Frais de livraison : acceptés uniquement s'ils correspondent à une zone réellement configurée par l'admin.
    const deliveryMethod = raw?.deliveryMethod === "Retrait en boutique" ? "Retrait en boutique" : "Livraison à domicile";
    const city = cleanText(raw?.city, 60);
    let deliveryFee = 0;
    const claimedFee = Number(raw?.deliveryFee);
    if (deliveryMethod !== "Retrait en boutique" && Number.isFinite(claimedFee) && claimedFee > 0) {
      const { data: settingsRow } = await supabase!.from("settings").select("data").eq("id", "general").maybeSingle();
      const zones: any[] = Array.isArray(settingsRow?.data?.deliveryZones) ? settingsRow!.data.deliveryZones : [];
      if (zones.some((z) => z?.city === city && Number(z?.feeFcfa) === claimedFee)) {
        deliveryFee = claimedFee;
      }
    }

    const paymentMethod = ["cash", "orange_money", "moov_money"].includes(raw?.paymentMethod) ? raw.paymentMethod : "cash";

    const id = `order-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const orderNumber = `CMD-${Math.floor(100000 + Math.random() * 900000)}`;
    // Liste blanche : seuls ces champs, nettoyés, sont enregistrés (rien d'autre venant du navigateur).
    const record = {
      id,
      orderNumber,
      items,
      subtotalFcfa: subtotal,
      deliveryFee,
      totalFcfa: subtotal + deliveryFee,
      customerName,
      phone,
      email: cleanEmail(raw?.email) || undefined,
      city,
      neighborhood: cleanText(raw?.neighborhood, 120),
      deliveryMethod,
      notes: cleanText(raw?.notes, 500),
      latitude: cleanCoord(raw?.latitude, -90, 90),
      longitude: cleanCoord(raw?.longitude, -180, 180),
      addressText: cleanText(raw?.addressText, 300) || undefined,
      paymentMethod,
      paymentReference: cleanText(raw?.paymentReference, 60) || undefined,
      status: "new",
      createdAt: new Date().toISOString(),
    };

    const { error } = await supabase!.from("orders").insert({ id, data: record });
    if (error) {
      return res.status(500).json({ success: false, error: error.message });
    }

    // Décrément du stock — uniquement pour les produits « En stock » (un produit « Sur commande »
    // ne doit jamais passer en « Épuisé » parce qu'on le commande). Ne fait jamais échouer la commande.
    for (const [productId, qty] of qtyByProduct) {
      try {
        const p = productsById.get(productId);
        if (p && p.status === "IN_STOCK") {
          const newStock = Math.max(0, (Number(p.stock) || 0) - qty);
          await supabase!
            .from("products")
            .update({ data: { ...p, stock: newStock, status: newStock === 0 ? "OUT_OF_STOCK" : p.status } })
            .eq("id", productId);
        }
      } catch (stockErr) {
        console.error("[Stock decrement]", productId, stockErr);
      }
    }

    // Les commandes arrivent désormais directement sur WhatsApp de la boutique :
    // plus de notification push "nouvelle commande" à l'admin.
    // (Pour réactiver l'ancien comportement, décommenter la ligne ci-dessous.)
    // notifyAdminsOfNewOrder(record).catch((e) => console.error("[Push Notify]", e));

    return res.status(200).json({ success: true, id, orderNumber });
  } catch (e: any) {
    console.error("[POST /api/orders]", e);
    return res.status(500).json({ success: false, error: "Erreur serveur. Réessayez dans un instant." });
  }
});

// PUBLIC VAPID key — needed by the browser to create a push subscription
app.get("/api/push/vapid-public-key", (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!pushConfigured) {
    return res.status(503).json({
      publicKey: null,
      error: "Les notifications push ne sont pas encore configurées sur le serveur (clés VAPID manquantes dans Vercel).",
    });
  }
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

// Save a push subscription (admin only — only the admin's browser subscribes to order alerts)
app.post("/api/push/subscribe", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const subscription = req.body?.subscription;
  if (!subscription?.endpoint) {
    return res.status(400).json({ success: false, error: "Abonnement invalide." });
  }
  try {
    const { error } = await supabase!
      .from("push_subscriptions")
      .upsert({ id: subscription.endpoint, data: subscription }, { onConflict: "id" });
    if (error) return res.status(500).json({ success: false, error: error.message });
    return res.status(200).json({ success: true });
  } catch (e: any) {
    console.error("[POST /api/push/subscribe]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// Remove a push subscription (admin only)
app.post("/api/push/unsubscribe", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const endpoint = req.body?.endpoint;
  if (!endpoint) {
    return res.status(400).json({ success: false, error: "Endpoint requis." });
  }
  try {
    await supabase!.from("push_subscriptions").delete().eq("id", endpoint);
    return res.status(200).json({ success: true });
  } catch (e: any) {
    console.error("[POST /api/push/unsubscribe]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// TRACK an order (public — scoped by order number + phone match, so a customer can check their
// own order status without needing admin access, but can't browse other people's orders).
app.get("/api/orders/track", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;
  const orderNumber = String(req.query.orderNumber || "").trim();
  const phone = String(req.query.phone || "").trim();
  if (!orderNumber || !phone) {
    return res.status(400).json({ success: false, error: "Numéro de commande et téléphone requis." });
  }
  try {
    const { data, error } = await supabase!
      .from("orders")
      .select("data")
      .eq("data->>orderNumber", orderNumber)
      .maybeSingle();
    if (error || !data?.data) {
      return res.status(404).json({ success: false, error: "Commande introuvable. Vérifiez le numéro de commande." });
    }
    const normalize = (s: string) => String(s || "").replace(/[^\d]/g, "");
    if (normalize(data.data.phone) !== normalize(phone)) {
      return res.status(403).json({ success: false, error: "Le numéro de téléphone ne correspond pas à cette commande." });
    }
    return res.status(200).json({ success: true, order: data.data });
  } catch (e: any) {
    console.error("[GET /api/orders/track]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// LIST orders (admin only — private customer data)
app.get("/api/orders", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  try {
    const { data, error } = await supabase!
      .from("orders")
      .select("data")
      .order("created_at", { ascending: false })
      .limit(300);
    if (error) {
      return res.status(500).json({ success: false, error: error.message, data: [] });
    }
    return res.status(200).json({ success: true, data: (data || []).map((row: any) => row.data) });
  } catch (e: any) {
    console.error("[GET /api/orders]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur.", data: [] });
  }
});

// UPDATE order — status change or contact info added later (admin only)
app.patch("/api/orders", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { id, updates } = req.body || {};
  if (!id || !updates) {
    return res.status(400).json({ success: false, error: "Requête invalide." });
  }
  try {
    const { data: existing, error: fetchError } = await supabase!.from("orders").select("data").eq("id", id).single();
    if (fetchError || !existing) {
      return res.status(404).json({ success: false, error: "Commande introuvable." });
    }
    const merged = { ...existing.data, ...updates };
    const { error } = await supabase!.from("orders").update({ data: merged }).eq("id", id);
    if (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
    return res.status(200).json({ success: true });
  } catch (e: any) {
    console.error("[PATCH /api/orders]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// DELETE an order (admin only)
app.delete("/api/orders", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { id } = req.body || {};
  if (!id) {
    return res.status(400).json({ success: false, error: "ID manquant." });
  }
  try {
    const { error } = await supabase!.from("orders").delete().eq("id", id);
    if (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
    return res.status(200).json({ success: true });
  } catch (e: any) {
    console.error("[DELETE /api/orders]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// Adds contact info (email) to an order after checkout — public, but scoped to one order ID the
// customer already received, so it cannot be used to browse or edit other people's orders.
app.post("/api/orders/contact", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;
  const id = typeof req.body?.id === "string" ? req.body.id : "";
  const email = cleanEmail(req.body?.email);
  if (!id || !email) {
    return res.status(400).json({ success: false, error: "Un email valide est requis." });
  }
  try {
    const { data: existing, error: fetchError } = await supabase!.from("orders").select("data").eq("id", id).single();
    if (fetchError || !existing) {
      return res.status(404).json({ success: false, error: "Commande introuvable." });
    }
    const merged = { ...existing.data, email };
    const { error } = await supabase!.from("orders").update({ data: merged }).eq("id", id);
    if (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
    return res.status(200).json({ success: true });
  } catch (e: any) {
    console.error("[POST /api/orders/contact]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// Shareable product preview page — social apps (WhatsApp, Facebook, etc.) read the Open Graph
// tags here when a product link is shared, then real visitors are redirected to the actual site.
app.get("/share/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  const siteUrl = `${req.protocol}://${req.get("host")}`;
  const redirectUrl = `${siteUrl}/?produit=${encodeURIComponent(req.params.id)}`;

  const escapeHtml = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  let title = "ELECTRO MEN - Composants Électroniques & Sourcing";
  let description = "Vente de composants électroniques et service de sourcing sur-mesure au Burkina Faso.";
  let image = `${siteUrl}/icon-512.png`;

  if (supabase) {
    try {
      const { data } = await supabase.from("products").select("data").eq("id", req.params.id).single();
      if (data?.data) {
        const p = data.data;
        title = `${p.name} — ${Number(p.priceFcfa).toLocaleString("fr-FR")} FCFA | ELECTRO MEN`;
        description = (p.description || "").slice(0, 160) || description;
        if (p.images?.[0]) image = p.images[0];
        else if (p.thumbnails?.[0]) image = p.thumbnails[0];
      }
    } catch (e) {
      // Repli silencieux sur les valeurs par défaut du site si le produit est introuvable.
    }
  }

  res.status(200).send(`<!doctype html>
<html lang="fr">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}" />
<meta property="og:type" content="product" />
<meta property="og:title" content="${escapeHtml(title)}" />
<meta property="og:description" content="${escapeHtml(description)}" />
<meta property="og:image" content="${escapeHtml(image)}" />
<meta property="og:url" content="${escapeHtml(redirectUrl)}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${escapeHtml(title)}" />
<meta name="twitter:description" content="${escapeHtml(description)}" />
<meta name="twitter:image" content="${escapeHtml(image)}" />
<meta http-equiv="refresh" content="0; url=${escapeHtml(redirectUrl)}" />
</head>
<body>
<p>Redirection vers <a href="${escapeHtml(redirectUrl)}">${escapeHtml(title)}</a>...</p>
<script>window.location.replace(${JSON.stringify(redirectUrl)});</script>
</body>
</html>`);
});

// GET store settings (public read — needed at checkout to compute delivery fees)
app.get("/api/settings", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;
  try {
    const { data, error } = await supabase!.from("settings").select("data").eq("id", "general").maybeSingle();
    if (error) {
      return res.status(500).json({ success: false, error: error.message, data: {} });
    }
    return res.status(200).json({ success: true, data: data?.data || {} });
  } catch (e: any) {
    console.error("[GET /api/settings]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur.", data: {} });
  }
});

// UPDATE store settings (admin only)
app.put("/api/settings", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const settings = req.body?.settings;
  if (!settings || typeof settings !== "object") {
    return res.status(400).json({ success: false, error: "Paramètres invalides." });
  }
  try {
    const { error } = await supabase!.from("settings").upsert({ id: "general", data: settings }, { onConflict: "id" });
    if (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
    return res.status(200).json({ success: true });
  } catch (e: any) {
    console.error("[PUT /api/settings]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// Health API
app.get("/api/health", async (req: express.Request, res: express.Response) => {
  res.setHeader('Content-Type', 'application/json');
  let storageStatus: string = "not_configured";
  if (supabase) {
    try {
      const { data: buckets, error } = await supabase.storage.listBuckets();
      if (error) {
        storageStatus = `error: ${error.message}`;
      } else {
        const bucket = (buckets || []).find((b) => b.name === STORAGE_BUCKET);
        storageStatus = !bucket ? "bucket_missing" : bucket.public ? "public_ok" : "PRIVATE_BUG";
      }
    } catch (e: any) {
      storageStatus = `error: ${e?.message || "inconnue"}`;
    }
  }
  res.json({
    status: "ok",
    app: "ELECTRO MEN Backend",
    database: supabase ? "connected" : "not_configured",
    databaseError: supabaseInitError || undefined,
    storageBucket: storageStatus,
  });
});

// Statut de sécurité — réservé aux admins connectés (surtout pas public : ça renseignerait un attaquant).
app.get("/api/admin/security-status", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  res.json({
    success: true,
    adminPasswordWeak: ADMIN_PASSWORD === "Electron" || ADMIN_PASSWORD.length < 12,
    pushConfigured,
  });
});

// =====================================================================
// FINANCEMENT PARTICIPATIF — Authentification participant + Opérations/Importations
// =====================================================================
// Convention conservée : le frontend ne parle jamais directement à Supabase,
// tout passe par ce backend (clé service_role), comme pour products/orders.

/** Vérifie le token Bearer d'un participant et attache son id à req. */
async function requireParticipant(req: express.Request, res: express.Response): Promise<string | null> {
  if (!supabase) {
    res.status(500).json({ success: false, error: "Base de données non configurée." });
    return null;
  }
  const authHeader = req.headers["authorization"] || "";
  const token = authHeader.toString().replace(/^Bearer\s+/i, "");
  if (!token) {
    res.status(401).json({ success: false, error: "Non authentifié." });
    return null;
  }
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) {
    res.status(401).json({ success: false, error: "Session invalide ou expirée." });
    return null;
  }
  return data.user.id;
}

/** Identifie soit un admin (mot de passe partagé ou compte), soit un participant connecté. */
async function identifyAnyAuthor(
  req: express.Request
): Promise<{ role: "admin" | "participant"; id: string | null; name: string } | null> {
  const providedPassword = req.body?.adminPassword || req.headers["x-admin-password"];
  if (providedPassword === ADMIN_PASSWORD) {
    return { role: "admin", id: null, name: "Admin ELECTRO MEN" };
  }
  const authHeader = req.headers["authorization"] || "";
  const token = authHeader.toString().replace(/^Bearer\s+/i, "");
  if (token && supabase) {
    const { data, error } = await supabase.auth.getUser(token);
    if (!error && data?.user) {
      const { data: roleRow } = await supabase.from("admin_roles").select("role").eq("id", data.user.id).single();
      if (roleRow) {
        return { role: "admin", id: data.user.id, name: "Admin ELECTRO MEN" };
      }
      const { data: profile } = await supabase.from("participant_profiles").select("full_name").eq("id", data.user.id).single();
      if (profile) {
        return { role: "participant", id: data.user.id, name: profile.full_name };
      }
    }
  }
  return null;
}

async function logAudit(
  actorId: string | null,
  actorName: string,
  action: "create" | "update" | "delete" | "approve" | "reject" | "login",
  resource: string,
  previousValue?: string,
  newValue?: string
): Promise<void> {
  if (!supabase) return;
  try {
    await supabase.from("audit_log").insert({
      actor_id: actorId,
      actor_name: actorName,
      action,
      resource,
      previous_value: previousValue,
      new_value: newValue,
    });
  } catch (e) {
    console.error("[Audit Log]", e);
  }
}

// ---- Auth participant ----

app.post("/api/investor/signup", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!checkLoginRateLimit(req, res, "investor-signup")) return;
  if (!requireDb(res)) return;
  // Compte chaque tentative (succès ou échec) contre la limite, pour éviter la
  // création massive de faux comptes — différent de la logique de connexion.
  recordFailedLogin(req, "investor-signup");
  const { email, password, fullName, phone } = req.body || {};
  if (!email || !password || !fullName) {
    return res.status(400).json({ success: false, error: "Email, mot de passe et nom complet sont requis." });
  }
  try {
    const { data, error } = await supabase!.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (error || !data.user) {
      // Message clair si le compte existe déjà, plutôt que l'erreur brute de Supabase.
      const alreadyExists = error?.message?.toLowerCase().includes("already") || error?.message?.toLowerCase().includes("registered");
      return res.status(400).json({
        success: false,
        error: alreadyExists
          ? "Un compte existe déjà avec cet email. Essaie de te connecter, ou contacte-nous si tu as oublié ton mot de passe."
          : error?.message || "Création du compte impossible.",
      });
    }
    const { error: profileError } = await supabase!.from("participant_profiles").insert({
      id: data.user.id,
      full_name: fullName,
      phone: phone || null,
    });
    if (profileError) {
      // Le compte Auth a été créé mais le profil a échoué : on annule tout pour éviter
      // un compte "orphelin" à moitié créé qui bloquerait toute nouvelle tentative.
      await supabase!.auth.admin.deleteUser(data.user.id);
      return res.status(500).json({ success: false, error: profileError.message });
    }
    await logAudit(data.user.id, fullName, "create", "participant_profiles");
    return res.status(200).json({ success: true });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

app.post("/api/investor/login", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!checkLoginRateLimit(req, res, "investor-login")) return;
  if (!requireDb(res)) return;
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ success: false, error: "Email et mot de passe requis." });
  }
  try {
    const authClient = createScopedAuthClient();
    const { data, error } = await authClient!.auth.signInWithPassword({ email, password });
    if (error || !data.session) {
      recordFailedLogin(req, "investor-login");
      return res.status(401).json({ success: false, error: "Email ou mot de passe incorrect." });
    }
    clearLoginAttempts(req, "investor-login");
    return res.status(200).json({
      success: true,
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
    });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

// Demande de réinitialisation du mot de passe (côté investisseur, sans auth).
app.post("/api/investor/forgot-password", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;
  const { email } = req.body || {};
  if (!email || typeof email !== "string" || !email.includes("@")) {
    return res.status(400).json({ success: false, error: "Email invalide." });
  }
  try {
    const { error } = await supabase!.auth.admin.inviteUserByEmail(email.trim(), {
      redirectTo: process.env.APP_URL ? `${process.env.APP_URL}/investor` : undefined,
    });
    // L'API admin Supabase ne renvoie pas d'erreur spécifique si l'email est inconnu :
    // le message reste volontairement générique pour ne pas révéler si l'email
    // existe ou non (prévention contre l'énumération de comptes).
    if (error && !error.message?.toLowerCase().includes("email not found") && !error.message?.toLowerCase().includes("not found")) {
      return res.status(500).json({ success: false, error: error.message });
    }
    return res.status(200).json({ success: true, message: `Si un compte existe pour ${email.trim()}, un email de réinitialisation vient d'être envoyé.` });
  } catch (e: any) {
    console.error("[forgot-password]", e);
    return res.status(500).json({ success: false, error: "Erreur serveur." });
  }
});

app.get("/api/investor/me", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  const userId = await requireParticipant(req, res);
  if (!userId) return;
  try {
    const [{ data: profile, error }, wallet] = await Promise.all([
      supabase!.from("participant_profiles").select("*").eq("id", userId).single(),
      computeParticipantWallet(userId),
    ]);
    if (error || !profile) {
      return res.status(404).json({ success: false, error: "Profil participant introuvable." });
    }
    // Wallet inclus directement ici pour éviter un aller-retour réseau supplémentaire
    // au chargement initial de l'espace participant (optimisation de vitesse).
    return res.status(200).json({ success: true, data: { ...profile, wallet } });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// ---- Opérations (lecture publique, écriture admin) ----

app.get("/api/operations", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;
  const { data, error } = await supabase!
    .from("operations_with_stats")
    .select("*")
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

app.post("/api/operations", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { title, description, targetAmountFcfa, startDate, endDate, productCategory, estimatedQuantity, resaleChannel, riskNotes, estimatedDurationDays, sharePriceFcfa } = req.body || {};
  if (!title || !targetAmountFcfa) {
    return res.status(400).json({ success: false, error: "Titre et montant cible requis." });
  }
  const reference = `OP-${new Date().getFullYear()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const { data, error } = await supabase!
    .from("operations")
    .insert({
      reference,
      title,
      description: description || null,
      target_amount_fcfa: targetAmountFcfa,
      start_date: startDate || new Date().toISOString().slice(0, 10),
      end_date: endDate || null,
      product_category: productCategory || null,
      estimated_quantity: estimatedQuantity || null,
      resale_channel: resaleChannel || null,
      risk_notes: riskNotes || null,
      estimated_duration_days: estimatedDurationDays || null,
      share_price_fcfa: sharePriceFcfa || null,
    })
    .select()
    .single();
  if (error) return res.status(500).json({ success: false, error: error.message });
  await logAudit(null, "Admin", "create", `operations/${data.id}`);
  return res.status(200).json({ success: true, data });
});

app.patch("/api/operations/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { status, description, productCategory, estimatedQuantity, resaleChannel, riskNotes, estimatedDurationDays } = req.body || {};
  const patch: any = { updated_at: new Date().toISOString() };
  if (status !== undefined) patch.status = status;
  if (description !== undefined) patch.description = description;
  if (productCategory !== undefined) patch.product_category = productCategory;
  if (estimatedQuantity !== undefined) patch.estimated_quantity = estimatedQuantity;
  if (resaleChannel !== undefined) patch.resale_channel = resaleChannel;
  if (riskNotes !== undefined) patch.risk_notes = riskNotes;
  if (estimatedDurationDays !== undefined) patch.estimated_duration_days = estimatedDurationDays;
  const { error } = await supabase!.from("operations").update(patch).eq("id", req.params.id);
  if (error) return res.status(500).json({ success: false, error: error.message });
  await logAudit(null, "Admin", "update", `operations/${req.params.id}`, undefined, status || "détails modifiés");
  return res.status(200).json({ success: true });
});

// Supprime une opération ET tout ce qui s'y rattache (participations, écritures du grand
// livre, distributions). Destructif et irréversible — vérifie qu'il n'y a pas de participation
// déjà confirmée (argent réel reçu) avant de supprimer, pour éviter de perdre un historique réel.
app.delete("/api/operations/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const operationId = req.params.id;
  try {
    const { count: activeCount } = await supabase!
      .from("participations")
      .select("id", { count: "exact", head: true })
      .eq("operation_id", operationId)
      .eq("status", "active");
    if (activeCount && activeCount > 0 && req.query.force !== "true") {
      return res.status(400).json({
        success: false,
        error: `${activeCount} participation(s) confirmée(s) (argent réel) sont liées à cette opération. Supprimer quand même effacera cet historique — recommence avec confirmation explicite si tu es sûr.`,
        needsForce: true,
      });
    }
    const { data: distributions } = await supabase!.from("distributions").select("id").eq("operation_id", operationId);
    for (const d of distributions || []) {
      await supabase!.from("distribution_lines").delete().eq("distribution_id", d.id);
    }
    await supabase!.from("distributions").delete().eq("operation_id", operationId);
    await supabase!.from("ledger_entries").delete().eq("operation_id", operationId);
    await supabase!.from("participations").delete().eq("operation_id", operationId);
    // import_orders garde une référence nullable (ON DELETE SET NULL) — pas besoin d'y toucher.
    const { error } = await supabase!.from("operations").delete().eq("id", operationId);
    if (error) return res.status(500).json({ success: false, error: error.message });
    await logAudit((req as any).adminUserId || null, "Admin", "delete", `operations/${operationId}`);
    return res.status(200).json({ success: true });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e?.message || "Erreur lors de la suppression." });
  }
});

// ---- Commandes d'importation ----

app.get("/api/import-orders", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;
  const { data, error } = await supabase!.from("import_orders").select("*").order("created_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

app.post("/api/import-orders", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const b = req.body || {};
  if (!b.supplierName || !b.productDescription || !b.quantity || !b.purchasePriceFcfa) {
    return res.status(400).json({ success: false, error: "Champs obligatoires manquants." });
  }
  const reference = `IMP-${new Date().getFullYear()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const { data, error } = await supabase!
    .from("import_orders")
    .insert({
      reference,
      operation_id: b.operationId || null,
      supplier_name: b.supplierName,
      product_description: b.productDescription,
      quantity: b.quantity,
      purchase_price_fcfa: b.purchasePriceFcfa,
      transport_fee_fcfa: b.transportFeeFcfa || 0,
      customs_fee_fcfa: b.customsFeeFcfa || 0,
      tax_fee_fcfa: b.taxFeeFcfa || 0,
      other_fees_fcfa: b.otherFeesFcfa || 0,
      order_date: b.orderDate || new Date().toISOString().slice(0, 10),
      expected_reception_date: b.expectedReceptionDate || null,
    })
    .select()
    .single();
  if (error) return res.status(500).json({ success: false, error: error.message });
  await logAudit(null, "Admin", "create", `import_orders/${data.id}`);
  return res.status(200).json({ success: true, data });
});

app.patch("/api/import-orders/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { status } = req.body || {};
  const patch: any = { status };
  if (status === "received") patch.received_date = new Date().toISOString();
  const { error } = await supabase!.from("import_orders").update(patch).eq("id", req.params.id);
  if (error) return res.status(500).json({ success: false, error: error.message });
  await logAudit(null, "Admin", "update", `import_orders/${req.params.id}`, undefined, status);
  return res.status(200).json({ success: true });
});

app.delete("/api/import-orders/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { error } = await supabase!.from("import_orders").delete().eq("id", req.params.id);
  if (error) return res.status(500).json({ success: false, error: error.message });
  await logAudit(null, "Admin", "delete", `import_orders/${req.params.id}`);
  return res.status(200).json({ success: true });
});

// ---- Espace participant : opérations ouvertes + demandes de participation ----

app.get("/api/investor/operations", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;
  const { data, error } = await supabase!
    .from("operations_with_stats")
    .select("*")
    .in("status", ["open", "funded", "in_progress"])
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

app.post("/api/investor/participate", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  const userId = await requireParticipant(req, res);
  if (!userId) return;
  const { operationId, amountFcfa, paymentMethod, paymentReference, riskAccepted } = req.body || {};
  if (!operationId || !amountFcfa || amountFcfa <= 0 || !paymentMethod) {
    return res.status(400).json({ success: false, error: "Opération, montant et moyen de paiement requis." });
  }
  if (!riskAccepted) {
    return res.status(400).json({ success: false, error: "Tu dois confirmer avoir compris le risque de perte avant de participer." });
  }
  // Vérifie que l'opération existe et est bien ouverte au financement.
  const { data: op, error: opError } = await supabase!.from("operations").select("id, status, share_price_fcfa").eq("id", operationId).single();
  if (opError || !op) return res.status(404).json({ success: false, error: "Opération introuvable." });
  if (!["open", "funded"].includes(op.status)) {
    return res.status(400).json({ success: false, error: "Cette opération n'accepte plus de nouvelles participations." });
  }
  // Si un prix de part est défini, le montant doit être un multiple entier de ce prix.
  if (op.share_price_fcfa) {
    if (amountFcfa % op.share_price_fcfa !== 0) {
      return res.status(400).json({
        success: false,
        error: `Le montant doit être un multiple du prix d'une part (${op.share_price_fcfa.toLocaleString("fr-FR")} FCFA).`,
      });
    }
  }
  const { data, error } = await supabase!
    .from("participations")
    .insert({
      operation_id: operationId,
      participant_id: userId,
      amount_fcfa: amountFcfa,
      status: "pending", // reste hors des stats collectées tant que l'admin n'a pas confirmé le paiement réel
      payment_method: paymentMethod,
      payment_reference: paymentReference || null,
      risk_acknowledged_at: new Date().toISOString(),
    })
    .select()
    .single();
  if (error) return res.status(500).json({ success: false, error: error.message });
  await logAudit(userId, "Participant", "create", `participations/${data.id}`);
  return res.status(200).json({ success: true, data });
});

app.get("/api/investor/participations", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  const userId = await requireParticipant(req, res);
  if (!userId) return;
  const { data, error } = await supabase!
    .from("participations")
    .select("*, operations(reference, title)")
    .eq("participant_id", userId)
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

// ---- Admin : gestion des comptes participants et validation des participations ----

app.get("/api/admin/participants", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { data, error } = await supabase!.from("participant_profiles").select("*").order("created_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

// Supprime définitivement un compte investisseur ET tout ce qui s'y rattache (participations,
// écritures du grand livre, retraits, documents). Destructif et irréversible — pensé pour
// nettoyer des comptes de test, pas pour un vrai investisseur avec de l'argent réel engagé.
app.delete("/api/admin/participants/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const participantId = req.params.id;
  try {
    await supabase!.from("documents").delete().eq("participant_id", participantId);
    await supabase!.from("distribution_lines").delete().eq("participant_id", participantId);
    await supabase!.from("withdrawals").delete().eq("participant_id", participantId);
    await supabase!.from("ledger_entries").delete().eq("participant_id", participantId);
    await supabase!.from("participations").delete().eq("participant_id", participantId);
    await supabase!.from("participant_profiles").delete().eq("id", participantId);
    await supabase!.auth.admin.deleteUser(participantId);
    await logAudit((req as any).adminUserId || null, "Admin", "delete", `participant_profiles/${participantId}`);
    return res.status(200).json({ success: true });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e?.message || "Erreur lors de la suppression." });
  }
});

// Réinitialise le mot de passe d'un investisseur : Supabase Auth lui envoie un
// email avec un lien de réinitialisation. L'admin ne voit JAMAIS le mot de passe
// (il n'est stocké en clair nulle part, il est haché en base).
app.post("/api/admin/participants/:id/reset-password", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const participantId = req.params.id;
  try {
    const { data: userRow, error: fetchError } = await supabase!.auth.admin.getUserById(participantId);
    if (fetchError || !userRow) {
      return res.status(404).json({ success: false, error: "Investisseur introuvable." });
    }
    const email = userRow.user.email;
    if (!email) {
      return res.status(400).json({ success: false, error: "Cet investisseur n'a pas d'email enregistré. Demandez-lui de re-créer son compte." });
    }
    const { error: sendError } = await supabase!.auth.admin.inviteUserByEmail(email, {
      redirectTo: process.env.APP_URL ? `${process.env.APP_URL}/investor` : undefined,
    });
    if (sendError) return res.status(500).json({ success: false, error: sendError.message });
    await logAudit((req as any).adminUserId || null, "Admin", "update", `participant_profiles/${participantId}/password-reset`);
    return res.status(200).json({ success: true, message: `Un email de réinitialisation vient d'être envoyé à ${email}.` });
  } catch (e: any) {
    console.error("[Reset participant password]", e);
    return res.status(500).json({ success: false, error: e?.message || "Erreur lors de la réinitialisation." });
  }
});

app.get("/api/admin/participations", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { data, error } = await supabase!
    .from("participations")
    .select("*, operations(reference, title), participant_profiles(full_name, phone)")
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

// Confirme (paiement réellement reçu, vérifié manuellement par l'admin) ou rejette une participation.
app.patch("/api/admin/participations/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { decision } = req.body || {}; // 'confirm' | 'reject'
  if (!["confirm", "reject"].includes(decision)) {
    return res.status(400).json({ success: false, error: "Décision invalide." });
  }
  const { data: participation, error: fetchError } = await supabase!
    .from("participations")
    .select("*")
    .eq("id", req.params.id)
    .single();
  if (fetchError || !participation) return res.status(404).json({ success: false, error: "Participation introuvable." });
  if (participation.status !== "pending") {
    return res.status(400).json({ success: false, error: "Cette participation a déjà été traitée." });
  }

  const newStatus = decision === "confirm" ? "active" : "cancelled";
  const { error: updateError } = await supabase!
    .from("participations")
    .update({ status: newStatus, reviewed_at: new Date().toISOString() })
    .eq("id", req.params.id);
  if (updateError) return res.status(500).json({ success: false, error: updateError.message });

  // Écriture au grand livre uniquement quand le paiement est réellement confirmé.
  if (decision === "confirm") {
    const { data: op } = await supabase!.from("operations").select("reference").eq("id", participation.operation_id).single();
    await supabase!.from("ledger_entries").insert({
      participant_id: participation.participant_id,
      operation_id: participation.operation_id,
      type: "participation",
      amount_fcfa: participation.amount_fcfa,
      reference: op?.reference || participation.operation_id,
      note: "Participation confirmée par l'admin après vérification du paiement.",
    });
  }

  await logAudit(null, "Admin", decision === "confirm" ? "approve" : "reject", `participations/${req.params.id}`, "pending", newStatus);
  return res.status(200).json({ success: true });
});

// ---- Espace participant : wallet, transactions, retraits ----

/** Calcule le solde réel d'un participant à partir du grand livre + participations actives. */
async function computeParticipantWallet(participantId: string) {
  const [{ data: entries, error: ledgerError }, { data: activeParticipations, error: partError }] = await Promise.all([
    supabase!.from("ledger_entries").select("type, amount_fcfa").eq("participant_id", participantId),
    supabase!.from("participations").select("amount_fcfa").eq("participant_id", participantId).eq("status", "active"),
  ]);
  if (ledgerError) throw new Error(ledgerError.message);
  if (partError) throw new Error(partError.message);

  let availableBalanceFcfa = 0;
  let totalProfitFcfa = 0;
  let totalLossFcfa = 0;
  for (const e of entries || []) {
    if (e.type === "profit") totalProfitFcfa += e.amount_fcfa;
    if (e.type === "loss") totalLossFcfa += Math.abs(e.amount_fcfa);
    // Seuls les gains reversés, remboursements, ajustements et retraits affectent le
    // solde disponible — une participation active reste "engagée", pas disponible.
    if (["profit", "refund", "adjustment", "withdrawal"].includes(e.type)) {
      availableBalanceFcfa += e.amount_fcfa;
    }
  }
  const engagedAmountFcfa = (activeParticipations || []).reduce((sum, p) => sum + p.amount_fcfa, 0);

  return { availableBalanceFcfa, engagedAmountFcfa, totalProfitFcfa, totalLossFcfa };
}

app.get("/api/investor/wallet", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  const userId = await requireParticipant(req, res);
  if (!userId) return;
  try {
    const wallet = await computeParticipantWallet(userId);
    return res.status(200).json({ success: true, data: wallet });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/api/investor/transactions", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  const userId = await requireParticipant(req, res);
  if (!userId) return;
  const { data, error } = await supabase!
    .from("ledger_entries")
    .select("*")
    .eq("participant_id", userId)
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

app.get("/api/investor/withdrawals", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  const userId = await requireParticipant(req, res);
  if (!userId) return;
  const { data, error } = await supabase!
    .from("withdrawals")
    .select("*")
    .eq("participant_id", userId)
    .order("requested_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

app.post("/api/investor/withdrawals", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  const userId = await requireParticipant(req, res);
  if (!userId) return;
  const { amountFcfa, method } = req.body || {};
  if (!amountFcfa || amountFcfa <= 0 || !method) {
    return res.status(400).json({ success: false, error: "Montant et moyen de retrait requis." });
  }
  try {
    // Vérification serveur du solde disponible — jamais fait côté client.
    const wallet = await computeParticipantWallet(userId);
    const { data: pendingWithdrawals } = await supabase!
      .from("withdrawals")
      .select("amount_fcfa")
      .eq("participant_id", userId)
      .in("status", ["pending", "processing", "approved"]);
    const alreadyRequested = (pendingWithdrawals || []).reduce((s, w) => s + w.amount_fcfa, 0);
    const remaining = wallet.availableBalanceFcfa - alreadyRequested;
    if (amountFcfa > remaining) {
      return res.status(400).json({
        success: false,
        error: `Solde disponible insuffisant (${remaining.toLocaleString("fr-FR")} FCFA disponible après demandes en cours).`,
      });
    }
    const { data, error } = await supabase!
      .from("withdrawals")
      .insert({ participant_id: userId, amount_fcfa: amountFcfa, method, status: "pending" })
      .select()
      .single();
    if (error) return res.status(500).json({ success: false, error: error.message });
    await logAudit(userId, "Participant", "create", `withdrawals/${data.id}`);
    return res.status(200).json({ success: true, data });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// ---- Admin : grand livre global + gestion des retraits ----

app.get("/api/admin/ledger", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { data, error } = await supabase!
    .from("ledger_entries")
    .select("*, participant_profiles(full_name)")
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

app.get("/api/admin/withdrawals", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { data, error } = await supabase!
    .from("withdrawals")
    .select("*, participant_profiles(full_name)")
    .order("requested_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

app.patch("/api/admin/withdrawals/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { decision } = req.body || {}; // 'confirm' | 'reject'
  if (!["confirm", "reject"].includes(decision)) {
    return res.status(400).json({ success: false, error: "Décision invalide." });
  }
  const { data: withdrawal, error: fetchError } = await supabase!
    .from("withdrawals")
    .select("*")
    .eq("id", req.params.id)
    .single();
  if (fetchError || !withdrawal) return res.status(404).json({ success: false, error: "Retrait introuvable." });
  if (withdrawal.status !== "pending") {
    return res.status(400).json({ success: false, error: "Ce retrait a déjà été traité." });
  }

  const newStatus = decision === "confirm" ? "completed" : "rejected";
  const { error: updateError } = await supabase!
    .from("withdrawals")
    .update({ status: newStatus, processed_at: new Date().toISOString() })
    .eq("id", req.params.id);
  if (updateError) return res.status(500).json({ success: false, error: updateError.message });

  // Écriture au grand livre uniquement une fois le retrait réellement effectué.
  if (decision === "confirm") {
    await supabase!.from("ledger_entries").insert({
      participant_id: withdrawal.participant_id,
      type: "withdrawal",
      amount_fcfa: -Math.abs(withdrawal.amount_fcfa),
      reference: `WD-${withdrawal.id.slice(0, 8).toUpperCase()}`,
      note: `Retrait via ${withdrawal.method}, confirmé par l'admin.`,
    });
  }

  await logAudit(null, "Admin", decision === "confirm" ? "approve" : "reject", `withdrawals/${req.params.id}`, "pending", newStatus);
  return res.status(200).json({ success: true });
});

// ---- Admin : distributions (répartition d'un résultat d'opération) ----

// Résumé de ce qui reste à distribuer sur une opération (pour l'UI).
app.get("/api/admin/operations/:id/distributions-summary", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const operationId = req.params.id;
  try {
    const { data: operation, error: opError } = await supabase!.from("operations").select("*").eq("id", operationId).single();
    if (opError || !operation) return res.status(404).json({ success: false, error: "Opération introuvable." });
    const { data: participations } = await supabase!
      .from("participations")
      .select("id, participant_id, amount_fcfa, distributed_amount_fcfa, status")
      .eq("operation_id", operationId)
      .eq("status", "active");
    const totalCollected = participations?.reduce((s, p) => s + p.amount_fcfa, 0) || 0;
    const totalDistributed = participations?.reduce((s, p) => s + (p.distributed_amount_fcfa || 0), 0) || 0;
    const { data: distributions } = await supabase!
      .from("distributions")
      .select("id, total_amount_fcfa, status, created_at")
      .eq("operation_id", operationId)
      .order("created_at", { ascending: false });
    return res.status(200).json({
      success: true,
      data: {
        totalCollected,
        totalDistributed,
        remaining: totalCollected - totalDistributed,
        distributions: distributions || [],
      },
    });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e?.message || "Erreur." });
  }
  });

app.get("/api/admin/distributions", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { data, error } = await supabase!
    .from("distributions")
    .select("*, operations(reference, title, status, target_amount_fcfa), distribution_lines(id)")
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

app.get("/api/admin/distributions/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { data: distribution, error } = await supabase!
    .from("distributions")
    .select("*, operations(reference, title)")
    .eq("id", req.params.id)
    .single();
  if (error || !distribution) return res.status(404).json({ success: false, error: "Distribution introuvable." });
  const { data: lines, error: linesError } = await supabase!
    .from("distribution_lines")
    .select("*, participant_profiles(full_name)")
    .eq("distribution_id", req.params.id);
  if (linesError) return res.status(500).json({ success: false, error: linesError.message });
  return res.status(200).json({ success: true, data: { ...distribution, lines } });
});

// Prépare une distribution : calcule la part de chaque participant au prorata de sa
// participation active réelle, SANS dépasser ce qu'il a réellement engagé. On peut
// distribuer plusieurs fois le même lot (ex. tranches successives), tant que le total
// distribué restant ne dépasse pas le total perçu.
app.post("/api/admin/distributions", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { operationId, totalResultFcfa } = req.body || {};
  if (!operationId || totalResultFcfa === undefined || totalResultFcfa === 0) {
    return res.status(400).json({ success: false, error: "Opération et montant (non nul) requis." });
  }
  const { data: operation, error: opError } = await supabase!.from("operations").select("*").eq("id", operationId).single();
  if (opError || !operation) return res.status(404).json({ success: false, error: "Opération introuvable." });
  if (operation.status === "cancelled") {
    return res.status(400).json({ success: false, error: "Une opération annulée ne peut plus recevoir de distribution." });
  }
  const { data: participations, error: partError } = await supabase!
    .from("participations")
    .select("id, participant_id, amount_fcfa, distributed_amount_fcfa")
    .eq("operation_id", operationId)
    .eq("status", "active");
  if (partError) return res.status(500).json({ success: false, error: partError.message });
  if (!participations || participations.length === 0) {
    return res.status(400).json({ success: false, error: "Aucune participation active sur cette opération." });
  }

  // Total perçu et déjà distribué sur cette opération.
  const totalCollected = participations.reduce((s, p) => s + p.amount_fcfa, 0);
  const totalAlreadyDistributed = participations.reduce((s, p) => s + (p.distributed_amount_fcfa || 0), 0);
  const distributable = totalCollected - totalAlreadyDistributed;
  if (distributable <= 0) {
    return res.status(400).json({ success: false, error: "Tout a déjà été distribué sur cette opération. Il ne reste rien à répartir." });
  }
  // Le montant distribué ne peut pas dépasser ce qui reste à distribuer (ni le perçu total).
  if (totalResultFcfa > distributable) {
    return res.status(400).json({ success: false, error: `Le montant (${totalResultFcfa} FCFA) dépasse le total encore distribuable (${distributable} FCFA).` });
  }

  const { data: distribution, error: distError } = await supabase!
    .from("distributions")
    .insert({ operation_id: operationId, total_amount_fcfa: totalResultFcfa, status: "draft" })
    .select()
    .single();
  if (distError) return res.status(500).json({ success: false, error: distError.message });

  // Pro-rata sur la base du montant réellement engagé par chacun.
  const lines = participations.map((p) => ({
    distribution_id: distribution.id,
    participant_id: p.participant_id,
    amount_fcfa: Math.round((totalResultFcfa * p.amount_fcfa) / totalCollected),
  }));
  const { error: linesError } = await supabase!.from("distribution_lines").insert(lines);
  if (linesError) return res.status(500).json({ success: false, error: linesError.message });

  await logAudit(null, "Admin", "create", `distributions/${distribution.id}`);
  return res.status(200).json({ success: true, data: distribution, remainingAfter: distributable - totalResultFcfa });
});

app.patch("/api/admin/distributions/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { action } = req.body || {}; // 'validate' | 'confirm' | 'cancel'
  if (!["validate", "confirm", "cancel"].includes(action)) {
    return res.status(400).json({ success: false, error: "Action invalide." });
  }
  const { data: distribution, error: fetchError } = await supabase!
    .from("distributions")
    .select("*")
    .eq("id", req.params.id)
    .single();
  if (fetchError || !distribution) return res.status(404).json({ success: false, error: "Distribution introuvable." });

  if (action === "validate") {
    if (distribution.status !== "draft") return res.status(400).json({ success: false, error: "Déjà traitée." });
    await supabase!.from("distributions").update({ status: "validated" }).eq("id", req.params.id);
    await logAudit(null, "Admin", "update", `distributions/${req.params.id}`, "draft", "validated");
    return res.status(200).json({ success: true });
  }

  if (action === "cancel") {
    if (distribution.status === "confirmed") return res.status(400).json({ success: false, error: "Une distribution confirmée ne peut plus être annulée." });
    await supabase!.from("distribution_lines").delete().eq("distribution_id", req.params.id);
    await supabase!.from("distributions").delete().eq("id", req.params.id);
    await logAudit(null, "Admin", "delete", `distributions/${req.params.id}`);
    return res.status(200).json({ success: true });
  }

  // action === 'confirm' — opération irréversible : écrit le grand livre pour de vrai.
  if (distribution.status !== "validated") {
    return res.status(400).json({ success: false, error: "La distribution doit être validée avant confirmation." });
  }
  const { data: lines, error: linesError } = await supabase!
    .from("distribution_lines")
    .select("*")
    .eq("distribution_id", req.params.id);
  if (linesError) return res.status(500).json({ success: false, error: linesError.message });

  // Vérification sécurité : on ne peut pas distribuer plus que ce qui reste.
  const { data: participations } = await supabase!
    .from("participations")
    .select("id, participant_id, amount_fcfa, distributed_amount_fcfa")
    .eq("operation_id", distribution.operation_id)
    .eq("status", "active");
  const totalCollected = participations?.reduce((s, p) => s + p.amount_fcfa, 0) || 0;
  const totalAlready = participations?.reduce((s, p) => s + (p.distributed_amount_fcfa || 0), 0) || 0;
  const distributable = totalCollected - totalAlready;
  if (distribution.total_amount_fcfa > distributable) {
    return res.status(400).json({ success: false, error: `Cette distribution (${distribution.total_amount_fcfa} FCFA) dépasse le montant restant à distribuer (${distributable} FCFA).` });
  }

  const { data: operation } = await supabase!.from("operations").select("reference").eq("id", distribution.operation_id).single();

  for (const line of lines || []) {
    await supabase!.from("ledger_entries").insert({
      participant_id: line.participant_id,
      operation_id: distribution.operation_id,
      type: line.amount_fcfa >= 0 ? "profit" : "loss",
      amount_fcfa: line.amount_fcfa,
      reference: operation?.reference || distribution.operation_id,
      note: "Distribution confirmée par l'admin.",
    });
    // On met à jour le montant déjà distribué pour cette participation.
    const { data: partRow } = await supabase!
      .from("participations")
      .select("id, distributed_amount_fcfa")
      .eq("participant_id", line.participant_id)
      .eq("operation_id", distribution.operation_id)
      .eq("status", "active")
      .maybeSingle();
    if (partRow) {
      await supabase!
        .from("participations")
        .update({ distributed_amount_fcfa: partRow.distributed_amount_fcfa + line.amount_fcfa })
        .eq("id", partRow.id);
    }
  }

  // On ne change plus le statut de l'opération (on peut en faire plusieurs).
  await supabase!.from("distributions").update({ status: "confirmed", confirmed_at: new Date().toISOString() }).eq("id", req.params.id);
  await logAudit(null, "Admin", "approve", `distributions/${req.params.id}`, "validated", "confirmed");
  return res.status(200).json({ success: true });
});

// ---- Documents (factures, justificatifs) — stockage privé, URLs signées à la demande ----

app.post("/api/admin/documents", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { label, fileBase64, fileName, operationId, importOrderId, participantId } = req.body || {};
  if (!label || !fileBase64 || !fileName) {
    return res.status(400).json({ success: false, error: "Libellé et fichier requis." });
  }
  try {
    await ensureDocumentsBucket();
    const matches = fileBase64.match(/^data:([\w/+-]+);base64,(.+)$/);
    if (!matches) return res.status(400).json({ success: false, error: "Fichier invalide." });
    const buffer = Buffer.from(matches[2], "base64");
    const storagePath = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}-${fileName}`;

    const { error: uploadError } = await supabase!.storage
      .from(DOCUMENTS_BUCKET)
      .upload(storagePath, buffer, { contentType: matches[1], upsert: false });
    if (uploadError) return res.status(500).json({ success: false, error: uploadError.message });

    const { data, error } = await supabase!
      .from("documents")
      .insert({
        label,
        storage_path: storagePath,
        operation_id: operationId || null,
        import_order_id: importOrderId || null,
        participant_id: participantId || null,
      })
      .select()
      .single();
    if (error) return res.status(500).json({ success: false, error: error.message });
    await logAudit(null, "Admin", "create", `documents/${data.id}`);
    return res.status(200).json({ success: true, data });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e?.message || "Erreur serveur." });
  }
});

async function signDocumentUrls(rows: any[]): Promise<any[]> {
  const withUrls = [];
  for (const row of rows) {
    const { data } = await supabase!.storage.from(DOCUMENTS_BUCKET).createSignedUrl(row.storage_path, 3600);
    withUrls.push({ ...row, signed_url: data?.signedUrl || null });
  }
  return withUrls;
}

app.get("/api/admin/documents", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { data, error } = await supabase!
    .from("documents")
    .select("*, operations(reference, title), participant_profiles(full_name)")
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  const withUrls = await signDocumentUrls(data || []);
  return res.status(200).json({ success: true, data: withUrls });
});

app.delete("/api/admin/documents/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { data: doc } = await supabase!.from("documents").select("storage_path").eq("id", req.params.id).single();
  if (doc) await supabase!.storage.from(DOCUMENTS_BUCKET).remove([doc.storage_path]);
  const { error } = await supabase!.from("documents").delete().eq("id", req.params.id);
  if (error) return res.status(500).json({ success: false, error: error.message });
  await logAudit(null, "Admin", "delete", `documents/${req.params.id}`);
  return res.status(200).json({ success: true });
});

app.get("/api/investor/documents", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  const userId = await requireParticipant(req, res);
  if (!userId) return;
  const { data, error } = await supabase!
    .from("documents")
    .select("*, operations(reference, title)")
    .eq("participant_id", userId)
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  const withUrls = await signDocumentUrls(data || []);
  return res.status(200).json({ success: true, data: withUrls });
});

// ---- Communiqués (admin) + discussion commune (tout le monde) ----

app.get("/api/community/posts", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;
  const author = await identifyAnyAuthor(req);
  if (!author) return res.status(401).json({ success: false, error: "Connecte-toi pour voir les communiqués." });
  const { data, error } = await supabase!
    .from("community_posts")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

app.post("/api/community/posts", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!requireDb(res)) return;
  const author = await identifyAnyAuthor(req);
  if (!author) return res.status(401).json({ success: false, error: "Connecte-toi pour publier un message." });
  const { content } = req.body || {};
  if (!content || !content.trim()) return res.status(400).json({ success: false, error: "Message vide." });
  const postType = author.role === "admin" ? "announcement" : "discussion";
  const { data, error } = await supabase!
    .from("community_posts")
    .insert({
      author_id: author.id,
      author_name: author.name,
      author_role: author.role,
      post_type: postType,
      content: content.trim(),
    })
    .select()
    .single();
  if (error) return res.status(500).json({ success: false, error: error.message });
  await logAudit(author.id, author.name, "create", `community_posts/${data.id}`);
  return res.status(200).json({ success: true, data });
});

// Modération : seul l'admin peut supprimer un message (spam, contenu inapproprié).
app.delete("/api/admin/community/posts/:id", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { error } = await supabase!.from("community_posts").delete().eq("id", req.params.id);
  if (error) return res.status(500).json({ success: false, error: error.message });
  await logAudit((req as any).adminUserId || null, "Admin", "delete", `community_posts/${req.params.id}`);
  return res.status(200).json({ success: true });
});

// ---- Journal d'audit (lecture) ----
app.get("/api/admin/audit-log", async (req: express.Request, res: express.Response) => {
  res.setHeader("Content-Type", "application/json");
  if (!(await requireAdmin(req, res))) return;
  if (!requireDb(res)) return;
  const { data, error } = await supabase!
    .from("audit_log")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) return res.status(500).json({ success: false, error: error.message, data: [] });
  return res.status(200).json({ success: true, data });
});

// Global safety net: never let an unexpected crash return an opaque 500 with no info
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error("[Unhandled API Error]", err);
  res.setHeader('Content-Type', 'application/json');
  res.status(500).json({ success: false, error: err?.message || "Erreur serveur inattendue." });
});

export default app;
