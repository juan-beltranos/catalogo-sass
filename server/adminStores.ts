import { createClient } from "@supabase/supabase-js";
import WebSocket from "ws";
import { createHash } from "node:crypto";
import { SUPER_ADMIN_EMAIL } from "../lib/superAdmin.js";

type Env = Record<string, string | undefined>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const plans = ["trial", "basic", "pro", "premium", "subscription"];
// Configuración privada: este módulo solo se ejecuta en el servidor.
const activationUrl = "https://catalogo-sass.vercel.app/api/activate-subscription";
const activationSecret = "sbsecretdlocalgo";
const subscriptionColumns = "plan, registration_type, subscription_status, subscription_end_at, updated_at";
const checked = <T extends { error: any }>(result: T): T => {
  if (result.error) throw new Error(result.error.message);
  return result;
};

export async function adminStoresAction(input: any, authorization?: string, env: Env = process.env) {
  const token = authorization?.replace(/^Bearer\s+/i, "").trim();
  if (!token) return { ok: false, status: 401, error: "Sesión requerida." };
  const url = env.VITE_PUBLIC_SUPABASE_URL || env.VITE_SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Falta configuración de Supabase para administración.");
  const admin = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: WebSocket as any },
  });
  // La autorización se valida en Auth, nunca con datos enviados por el navegador.
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) return { ok: false, status: 401, error: "La sesión expiró." };
  if (data.user.email?.trim().toLowerCase() !== SUPER_ADMIN_EMAIL || !data.user.email_confirmed_at)
    return { ok: false, status: 403, error: "Acceso restringido." };
  const action = input.action || "list";
  if (!["list", "update-status", "update-plan"].includes(action))
    return { ok: false, status: 400, error: "Acción inválida." };

  if (action !== "list") {
    if (!uuid.test(String(input.storeId || ""))) return { ok: false, status: 400, error: "Tienda inválida." };
    if (action === "update-plan") {
      if (!plans.includes(input.plan)) return { ok: false, status: 400, error: "Plan inválido." };
      const current = await admin.from("subscriptions").select(subscriptionColumns).eq("store_id", input.storeId).maybeSingle();
      if (current.error) return { ok: false, status: 400, error: current.error.message };
      if (!current.data) return { ok: false, status: 404, error: "La tienda no tiene una suscripción registrada." };
      // Guardar dos veces la misma versión no debe registrar otro pago ni extender la vigencia.
      if (current.data.plan === input.plan && (input.plan === "subscription"
        ? current.data.registration_type === "paid" && current.data.subscription_status === "active" && Date.parse(current.data.subscription_end_at) > Date.now()
        : current.data.registration_type === (input.plan === "trial" ? "trial" : "token")))
        return { ok: true, status: 200, subscription: current.data };

      if (input.plan === "subscription") {
        const store = await admin.from("stores").select("id, contact_email").eq("id", input.storeId).maybeSingle();
        if (store.error) return { ok: false, status: 400, error: store.error.message };
        if (!store.data) return { ok: false, status: 404, error: "Tienda no encontrada." };
        const email = String(store.data.contact_email || "").trim().toLowerCase();
        if (!email) return { ok: false, status: 400, error: "La tienda necesita un correo de contacto para activar la suscripción." };
        // La API identifica por correo. Evita activar otra tienda si hay correos compartidos.
        const matches = await admin.from("stores").select("id").ilike("contact_email", email.replace(/[%_\\]/g, "\\$&")).limit(2);
        if (matches.error) return { ok: false, status: 400, error: matches.error.message };
        if (matches.data?.length !== 1 || matches.data[0].id !== input.storeId)
          return { ok: false, status: 409, error: "El correo de contacto debe identificar únicamente a esta tienda. Revisa su correo antes de activar la suscripción." };
        try {
          const response = await fetch(activationUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${activationSecret}` },
            // Un ID único por transición permite deduplicar solicitudes simultáneas y reintentos.
            body: JSON.stringify({ event_id: `admin-${createHash("sha256").update(JSON.stringify([input.storeId, current.data])).digest("hex")}`, email, store_id: input.storeId, amount: 15, currency: "USD" }),
            signal: AbortSignal.timeout(20000),
          });
          const activation = await response.json().catch(() => null);
          if (!response.ok || !activation?.ok || activation.store_id !== input.storeId)
            return { ok: false, status: 502, error: "La API no confirmó la activación de esta tienda. Actualiza los datos antes de reintentar." };
        } catch {
          return { ok: false, status: 502, error: "No se pudo confirmar la activación. Actualiza los datos para comprobar el estado antes de reintentar." };
        }
        const activated = await admin.from("subscriptions").select(subscriptionColumns).eq("store_id", input.storeId).maybeSingle();
        if (activated.error || !activated.data || activated.data.plan !== "subscription" || activated.data.registration_type !== "paid" || activated.data.subscription_status !== "active" || !(Date.parse(activated.data.subscription_end_at) > Date.now()))
          return { ok: false, status: 502, error: "No se pudo verificar la suscripción activada. Actualiza los datos antes de reintentar." };
        return { ok: true, status: 200, subscription: activated.data };
      }

      const now = new Date();
      const isTrial = input.plan === "trial";
      // Restablece los permisos de la versión elegida, sin borrar el historial de pagos.
      const result = await admin.from("subscriptions").update({
        plan: input.plan,
        registration_type: isTrial ? "trial" : "token",
        subscription_status: isTrial ? "trial" : "active",
        subscription_end_at: isTrial ? new Date(now.getTime() + 7 * 86400000).toISOString() : "9999-12-31T23:59:59.999Z",
        ...(isTrial ? { trial_start_at: now.toISOString() } : {}),
        updated_at: now.toISOString(),
      }).eq("store_id", input.storeId).select(subscriptionColumns).maybeSingle();
      if (result.error) return { ok: false, status: 400, error: result.error.message };
      if (!result.data) return { ok: false, status: 404, error: "La tienda no tiene una suscripción registrada." };
      return { ok: true, status: 200, subscription: result.data };
    }
    if (typeof input.isActive !== "boolean") return { ok: false, status: 400, error: "Estado inválido." };
    const result = await admin.from("stores").update({ status: input.isActive ? "active" : "inactive", updated_at: new Date().toISOString() })
      .eq("id", input.storeId).select("id, status").maybeSingle();
    if (result.error) return { ok: false, status: 400, error: result.error.message };
    if (!result.data) return { ok: false, status: 404, error: "Tienda no encontrada." };
    return { ok: true, status: 200, store: result.data };
  }

  const page = Number(input.page ?? 1), pageSize = Number(input.pageSize ?? 12);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50)
    return { ok: false, status: 400, error: "Paginación inválida." };
  const search = String(input.search || "").trim().slice(0, 120).replace(/[^\p{L}\p{N}@+ ._-]/gu, "");
  const plan = String(input.plan || "all"), status = String(input.status || "all");
  if ((plan !== "all" && !plans.includes(plan)) || !["all", "active", "inactive"].includes(status))
    return { ok: false, status: 400, error: "Filtro inválido." };
  const from = (page - 1) * pageSize;
  let query = admin.from("stores").select("*, subscriptions!inner(*)", { count: "exact" });
  // La relación no es obligatoria salvo al filtrar por versión.
  if (plan === "all") query = admin.from("stores").select("*, subscriptions(*)", { count: "exact" });
  else query = query.eq("subscriptions.plan", plan);
  if (status !== "all") query = query.eq("status", status);
  if (search) query = query.or(["name", "slug", "contact_email", "whatsapp", "city"].map(column => `${column}.ilike.%${search}%`).join(","));
  const countQuery = (table: string) => admin.from(table).select("id", { count: "exact", head: true });
  const results = await Promise.all([
    query.order("created_at", { ascending: false }).order("id").range(from, from + pageSize - 1),
    countQuery("stores"), countQuery("stores").eq("status", "active"),
    countQuery("orders"), countQuery("products"), countQuery("clients"),
    countQuery("subscriptions").eq("subscription_status", "active").eq("registration_type", "paid").gt("subscription_end_at", new Date().toISOString()),
    countQuery("subscriptions").eq("registration_type", "paid"),
  ]);
  results.forEach(checked);
  const stores = results[0].data || [];
  const rows = await Promise.all(stores.map(async (store: any) => {
    const counts = await Promise.all(["orders", "products", "clients", "categories"].map(table => countQuery(table).eq("store_id", store.id)));
    counts.forEach(checked);
    const recent = checked(await admin.from("orders").select("created_at").eq("store_id", store.id).order("created_at", { ascending: false }).limit(1));
    const sub = Array.isArray(store.subscriptions) ? store.subscriptions[0] : store.subscriptions;
    return {
      id: store.id, name: store.name || "Sin nombre", slug: store.slug || "", logoUrl: store.logo_url || "",
      ownerUid: store.owner_id || "", ownerEmail: store.owner_email || store.contact_email || "",
      whatsapp: store.whatsapp || "", address: store.address || "", city: store.city || "",
      businessType: store.business_type || "", source: store.source || "", isActive: store.status !== "inactive",
      createdAt: store.created_at, updatedAt: store.updated_at, plan: sub?.plan || null,
      registrationType: sub?.registration_type || null, subscriptionStatus: sub?.subscription_status || "inactive",
      endAt: sub?.subscription_end_at || null,
      hasActiveSubscription: sub?.subscription_status === "active" && sub?.registration_type === "paid" && Date.parse(sub?.subscription_end_at) > Date.now(),
      orders: counts[0].count || 0, products: counts[1].count || 0, clients: counts[2].count || 0, categories: counts[3].count || 0,
      lastOrderAt: recent.data?.[0]?.created_at || null,
    };
  }));
  const total = results[0].count || 0;
  return { ok: true, status: 200, stores: rows, total, hasNext: from + rows.length < total,
    summary: { stores: results[1].count, active: results[2].count, orders: results[3].count, products: results[4].count, clients: results[5].count, paid: results[7].count, paidActive: results[6].count } };
}
