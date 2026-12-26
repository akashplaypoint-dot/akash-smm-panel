'use strict';
/*
 * AKASH SMM Panel — backend
 * - BD SMM Panel API key lives ONLY in server env (BDSMM_API_KEY), never sent to browser.
 * - Supabase service_role key also server-only. Browser only gets URL + anon key.
 * - Balance changes are atomic via Postgres functions (setup.sql).
 */
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const PORT = process.env.PORT || 3000;
const BDSMM_API_KEY = process.env.BDSMM_API_KEY || '';
const BDSMM_API_URL = process.env.BDSMM_API_URL || 'https://bdsmmpanel.com/api/v2';
const MARKUP_PERCENT = parseFloat(process.env.MARKUP_PERCENT || '20');
const USD_BDT_RATE = parseFloat(process.env.USD_BDT_RATE || '120');
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/rest\/v1\/?$/, '').replace(/\/$/, '');
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const BKASH_NUMBER = process.env.BKASH_NUMBER || '01719411980';
// Firebase Auth (public web config — safe to send to browser)
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'akash-smm-panel-8e1e3';
const FIREBASE_CONFIG = {
  apiKey: process.env.FIREBASE_API_KEY || 'AIzaSyAx4zSOUEs0OnebwNmKbnGzCaKQimgIsOc',
  authDomain: process.env.FIREBASE_AUTH_DOMAIN || 'akash-smm-panel-8e1e3.firebaseapp.com',
  projectId: FIREBASE_PROJECT_ID,
  appId: process.env.FIREBASE_APP_ID || '1:928269923384:web:ef5ef7b405610fe073a2cd',
};

let supabaseAdmin = null;
if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
  const { createClient } = require('@supabase/supabase-js');
  supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });
}

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: true, limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const round2 = (n) => Math.round(n * 100) / 100;
const round4 = (n) => Math.round(n * 10000) / 10000;
// Tiny upstream rates must never display/charge as ৳0
const rateBdt = (n) => Math.max(0.01, round4(parseFloat(n) || 0));
// ---- DB-backed settings + per-service overrides (Admin Panel controls all) ----
// smm_settings / smm_service_overrides in Supabase (settings.sql), 30s cache.
// Falls back to env values if tables don't exist yet.
const ENV_SETTINGS = {
  markup_percent: MARKUP_PERCENT, usd_bdt_rate: USD_BDT_RATE,
  bkash_number: BKASH_NUMBER, min_deposit: parseFloat(process.env.MIN_DEPOSIT || '10'),
};
let settingsCache = { at: 0, data: null };
async function getSettings() {
  if (settingsCache.data && Date.now() - settingsCache.at < 30 * 1000) return settingsCache.data;
  const data = { ...ENV_SETTINGS, overrides: {}, source: 'env' };
  if (supabaseAdmin) {
    try {
      const [setRes, ovRes] = await Promise.all([
        supabaseAdmin.from('smm_settings').select('key,value'),
        supabaseAdmin.from('smm_service_overrides').select('*'),
      ]);
      if (!setRes.error && Array.isArray(setRes.data)) {
        for (const row of setRes.data) {
          if (row.key in ENV_SETTINGS && row.value !== null && row.value !== '') data[row.key] = row.value;
        }
        data.source = 'db';
      }
      if (!ovRes.error && Array.isArray(ovRes.data)) {
        for (const o of ovRes.data) data.overrides[String(o.service_id)] = o;
      }
    } catch (_) { /* tables missing -> env fallback */ }
  }
  data.markup_percent = parseFloat(data.markup_percent) || 0;
  data.usd_bdt_rate = parseFloat(data.usd_bdt_rate) || USD_BDT_RATE;
  data.min_deposit = parseFloat(data.min_deposit) || 10;
  data.bkash_number = String(data.bkash_number || BKASH_NUMBER);
  settingsCache = { at: Date.now(), data };
  return data;
}
// Upstream rate is USD per 1000. Auto selling price in BDT per 1000:
const sellRateBdt = (rateUsd, st) =>
  rateBdt(parseFloat(rateUsd) * (1 + st.markup_percent / 100) * st.usd_bdt_rate);

async function upstream(params) {
  if (!BDSMM_API_KEY) {
    const e = new Error('BDSMM_API_KEY is not set on the server');
    e.code = 'NO_API_KEY';
    throw e;
  }
  const body = new URLSearchParams({ key: BDSMM_API_KEY, ...params });
  const res = await fetch(BDSMM_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = await res.json().catch(() => null);
  if (!data) throw new Error('Upstream API returned an unreadable response');
  if (data.error) throw new Error(String(data.error));
  return data;
}

// ---- service list cache (upstream 5 min; settings/overrides applied fresh) ----
let servicesCache = { at: 0, list: null };
async function getRawServices() {
  if (servicesCache.list && Date.now() - servicesCache.at < 5 * 60 * 1000) return servicesCache.list;
  const raw = await upstream({ action: 'services' });
  const list = (Array.isArray(raw) ? raw : []).map((s) => ({
    service: s.service,
    name: s.name,
    category: s.category || 'Other',
    type: s.type || 'Default',
    min: parseInt(s.min, 10) || 1,
    max: parseInt(s.max, 10) || 0,
    refill: !!s.refill,
    cancel: !!s.cancel,
    _rate_usd: parseFloat(s.rate), // server-side only, stripped before sending
  }));
  servicesCache = { at: Date.now(), list };
  return list;
}
async function getServices() {
  const [raw, st] = await Promise.all([getRawServices(), getSettings()]);
  return raw
    .filter((s) => { const o = st.overrides[String(s.service)]; return !o || o.enabled !== false; })
    .map((s) => {
      const o = st.overrides[String(s.service)];
      const auto = sellRateBdt(s._rate_usd, st);
      return {
        ...s,
        name: (o && o.custom_name) ? o.custom_name : s.name,
        rate_bdt_per_1000: (o && o.price_bdt_per_1000 !== null && o.price_bdt_per_1000 !== undefined)
          ? rateBdt(o.price_bdt_per_1000) : auto,
      };
    });
}

// ---- auth: Firebase ID token (Google / email-link), Supabase token fallback ----
let jwksCache = { at: 0, keys: null };
async function firebaseKeys() {
  if (jwksCache.keys && Date.now() - jwksCache.at < 60 * 60 * 1000) return jwksCache.keys;
  const res = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  const data = await res.json();
  jwksCache = { at: Date.now(), keys: data.keys || [] };
  return jwksCache.keys;
}
const b64url = (x) => Buffer.from(x.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
async function verifyFirebaseToken(token) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('bad token');
  const header = JSON.parse(b64url(parts[0]).toString());
  const payload = JSON.parse(b64url(parts[1]).toString());
  if (header.alg !== 'RS256') throw new Error('bad alg');
  if (payload.aud !== FIREBASE_PROJECT_ID) throw new Error('bad aud');
  if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) throw new Error('bad iss');
  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < now || !payload.sub) throw new Error('expired');
  const jwk = (await firebaseKeys()).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('unknown kid');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, b64url(parts[2]));
  if (!ok) throw new Error('bad signature');
  if (!payload.email) throw new Error('no email');
  return { uid: payload.sub, email: String(payload.email).toLowerCase() };
}

async function requireUser(req, res, next) {
  try {
    if (!supabaseAdmin) return res.status(503).json({ error: 'Server is not configured yet (Supabase env missing)' });
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Login required' });
    let email = null, firebaseUid = null, supabaseId = null;
    try {
      const fb = await verifyFirebaseToken(token);
      email = fb.email; firebaseUid = fb.uid;
    } catch (_) {
      const { data, error } = await supabaseAdmin.auth.getUser(token);
      if (error || !data.user) return res.status(401).json({ error: 'Session expired, login again' });
      email = (data.user.email || '').toLowerCase(); supabaseId = data.user.id;
    }
    const isAdmin = ADMIN_EMAILS.includes(email);
    // Map to profile by email (Firebase users have no auth.users row)
    let { data: profile } = await supabaseAdmin.from('smm_profiles').select('*').eq('email', email).maybeSingle();
    if (!profile) {
      const row = { email, is_admin: isAdmin };
      if (supabaseId) row.id = supabaseId;
      if (firebaseUid) row.firebase_uid = firebaseUid;
      const ins = await supabaseAdmin.from('smm_profiles').insert(row).select().single();
      if (ins.error) {
        // firebase_uid column may not exist before migration — retry without it
        delete row.firebase_uid;
        const retry = await supabaseAdmin.from('smm_profiles').insert(row).select().single();
        if (retry.error) throw retry.error;
        profile = retry.data;
      } else profile = ins.data;
    } else if (firebaseUid && !profile.firebase_uid) {
      await supabaseAdmin.from('smm_profiles').update({ firebase_uid: firebaseUid }).eq('id', profile.id).then(() => {}, () => {});
    }
    req.user = { id: profile.id, email };
    req.profile = profile;
    req.isAdmin = isAdmin || profile.is_admin;
    next();
  } catch (err) {
    console.error('auth error', err.message);
    res.status(500).json({ error: 'Auth check failed: ' + err.message });
  }
}
function requireAdmin(req, res, next) {
  if (!req.isAdmin) return res.status(403).json({ error: 'Admin only' });
  next();
}

// ---- public ----
app.get('/api/health', async (req, res) => {
  const st = await getSettings();
  res.json({
    ok: true,
    service: 'akash-smm-panel',
    configured: {
      bdsmmpanel_api_key: !!BDSMM_API_KEY,
      supabase: !!supabaseAdmin,
    },
    markup_percent: st.markup_percent,
    settings_source: st.source,
  });
});

app.get('/api/config', async (req, res) => {
  const st = await getSettings();
  res.json({
    firebase: FIREBASE_CONFIG,
    bkash_number: st.bkash_number,
    min_deposit: st.min_deposit,
    currency: 'BDT',
  });
});

app.get('/api/services', async (req, res) => {
  try {
    const list = await getServices();
    res.json({ services: list.map(({ _rate_usd, ...rest }) => rest) });
  } catch (err) {
    const status = err.code === 'NO_API_KEY' ? 503 : 502;
    res.status(status).json({ error: err.code === 'NO_API_KEY' ? 'Panel API key not configured yet' : err.message });
  }
});

// ---- user ----
const affiliateCode = (profile) =>
  'SKY' + crypto.createHash('sha256').update(String(profile.id)).digest('hex').slice(0, 8).toUpperCase();
app.get('/api/me', requireUser, (req, res) => {
  res.json({ email: req.profile.email, balance: Number(req.profile.balance), is_admin: req.isAdmin,
    affiliate_code: affiliateCode(req.profile), created_at: req.profile.created_at });
});

async function placeOrder(profile, serviceIdRaw, linkRaw, quantityRaw) {
  const serviceId = parseInt(serviceIdRaw, 10);
  const quantity = parseInt(quantityRaw, 10);
  const link = String(linkRaw || '').trim();
  if (!serviceId || !quantity || !/^https?:\/\/.+/i.test(link)) {
    const e = new Error('Service, quantity and a valid link are required'); e.status = 400; throw e;
  }
  const service = (await getServices()).find((x) => Number(x.service) === serviceId);
  if (!service) { const e = new Error('Service not found'); e.status = 400; throw e; }
  if (quantity < service.min || (service.max && quantity > service.max)) {
    const e = new Error(`Quantity must be between ${service.min} and ${service.max}`); e.status = 400; throw e;
  }
  const charge = Math.max(0.01, round2((service.rate_bdt_per_1000 * quantity) / 1000));
  // fresh balance (profile may be stale in mass/API flows)
  const { data: fresh } = await supabaseAdmin.from('smm_profiles').select('balance').eq('id', profile.id).single();
  const bal = fresh ? Number(fresh.balance) : Number(profile.balance);
  if (bal < charge) {
    const e = new Error(`Insufficient balance. Need ৳${charge}, you have ৳${bal}. Add funds first.`); e.status = 402; throw e;
  }
  const { data: newBalance, error: dErr } = await supabaseAdmin.rpc('smm_deduct_balance', {
    p_user: profile.id, p_amount: charge,
  });
  if (dErr) throw dErr;
  if (newBalance === null) { const e = new Error('Insufficient balance'); e.status = 402; throw e; }
  let upstreamOrder;
  try {
    const out = await upstream({ action: 'add', service: serviceId, link, quantity });
    upstreamOrder = out.order;
    if (!upstreamOrder) throw new Error('Upstream did not return an order id');
  } catch (err) {
    await supabaseAdmin.rpc('smm_add_balance', { p_user: profile.id, p_amount: charge });
    const e = new Error(`Order failed upstream, balance refunded: ${err.message}`); e.status = 502; throw e;
  }
  const { data: order, error: oErr } = await supabaseAdmin
    .from('smm_orders')
    .insert({ user_id: profile.id, upstream_order_id: upstreamOrder, service_id: serviceId,
      service_name: service.name, link, quantity, charge_bdt: charge, status: 'Pending' })
    .select().single();
  if (oErr) console.error('order insert failed (upstream order exists)', upstreamOrder, oErr.message);
  return { ok: true, order_id: order ? order.id : null, order: order ? order.id : upstreamOrder,
    upstream_order_id: upstreamOrder, charge_bdt: charge, charge, balance: Number(newBalance) };
}

app.post('/api/order', requireUser, async (req, res) => {
  try {
    res.json(await placeOrder(req.profile, req.body.service, req.body.link, req.body.quantity));
  } catch (err) {
    console.error('order error', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Mass order: sequential, one result per line
app.post('/api/mass-order', requireUser, async (req, res) => {
  const lines = Array.isArray(req.body.lines) ? req.body.lines.slice(0, 50) : [];
  if (!lines.length) return res.status(400).json({ error: 'No lines. Format: service|link|quantity' });
  const results = [];
  for (const [i, l] of lines.entries()) {
    try {
      const r = await placeOrder(req.profile, l.service, l.link, l.quantity);
      results.push({ line: i + 1, ok: true, order_id: r.order_id, charge_bdt: r.charge_bdt });
    } catch (err) {
      results.push({ line: i + 1, ok: false, error: err.message });
    }
  }
  const { data: fresh } = await supabaseAdmin.from('smm_profiles').select('balance').eq('id', req.user.id).single();
  res.json({ results, balance: fresh ? Number(fresh.balance) : null });
});

// Refill / cancel own order (upstream permitting)
app.post('/api/orders/:id/:action', requireUser, async (req, res) => {
  const action = req.params.action;
  if (!['refill', 'cancel'].includes(action)) return res.status(400).json({ error: 'Unknown action' });
  const { data: order } = await supabaseAdmin.from('smm_orders').select('*')
    .eq('id', parseInt(req.params.id, 10)).eq('user_id', req.user.id).maybeSingle();
  if (!order || !order.upstream_order_id) return res.status(404).json({ error: 'Order not found' });
  try {
    const out = await upstream(action === 'refill'
      ? { action: 'refill', order: order.upstream_order_id }
      : { action: 'cancel', orders: order.upstream_order_id });
    res.json({ ok: true, result: out });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.get('/api/orders', requireUser, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('smm_orders').select('*').eq('user_id', req.user.id)
    .order('created_at', { ascending: false }).limit(100);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ orders: data });
});

// Refresh statuses of my unfinished orders from upstream
app.post('/api/orders/refresh', requireUser, async (req, res) => {
  try {
    const { data: mine } = await supabaseAdmin
      .from('smm_orders').select('*').eq('user_id', req.user.id)
      .not('status', 'in', '("Completed","Canceled","Cancelled")')
      .not('upstream_order_id', 'is', null).limit(100);
    if (!mine || !mine.length) return res.json({ updated: 0 });
    const ids = mine.map((o) => o.upstream_order_id).join(',');
    const statuses = await upstream({ action: 'status', orders: ids });
    let updated = 0;
    for (const o of mine) {
      const st = statuses[String(o.upstream_order_id)];
      if (!st || st.error) continue;
      await supabaseAdmin.from('smm_orders').update({
        status: st.status || o.status,
        start_count: st.start_count != null ? parseInt(st.start_count, 10) : o.start_count,
        remains: st.remains != null ? parseInt(st.remains, 10) : o.remains,
        updated_at: new Date().toISOString(),
      }).eq('id', o.id);
      updated++;
    }
    res.json({ updated });
  } catch (err) {
    res.status(err.code === 'NO_API_KEY' ? 503 : 502).json({ error: err.message });
  }
});

app.post('/api/deposit', requireUser, async (req, res) => {
  const st = await getSettings();
  const amount = round2(parseFloat(req.body.amount));
  const sender = String(req.body.sender_number || '').trim();
  const trx = String(req.body.trx_id || '').trim().toUpperCase();
  if (!amount || amount < st.min_deposit) return res.status(400).json({ error: `Minimum deposit ৳${st.min_deposit}` });
  if (!/^01[3-9]\d{8}$/.test(sender)) return res.status(400).json({ error: 'Enter your bKash sender number (01XXXXXXXXX)' });
  if (!/^[A-Z0-9]{6,20}$/.test(trx)) return res.status(400).json({ error: 'Enter the bKash Transaction ID (TrxID)' });
  const { data, error } = await supabaseAdmin
    .from('smm_deposits')
    .insert({ user_id: req.user.id, amount_bdt: amount, sender_number: sender, trx_id: trx })
    .select().single();
  if (error) {
    if (String(error.message).includes('duplicate')) return res.status(409).json({ error: 'This TrxID was already submitted' });
    return res.status(500).json({ error: error.message });
  }
  res.json({ ok: true, deposit: data, message: 'Deposit request received. Balance will be added after admin approval.' });
});

app.get('/api/deposits', requireUser, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('smm_deposits').select('*').eq('user_id', req.user.id)
    .order('created_at', { ascending: false }).limit(50);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ deposits: data });
});


// ---- tickets / support ----
const tableMissing = (error) => error && (error.code === '42P01' || error.code === 'PGRST205' ||
  /smm_tickets|smm_api_keys|schema cache|does not exist/i.test(error.message || ''));
app.get('/api/tickets', requireUser, async (req, res) => {
  const { data, error } = await supabaseAdmin.from('smm_tickets').select('*')
    .eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(50);
  if (error) {
    if (tableMissing(error)) return res.json({ tickets: [], table_missing: true });
    return res.status(500).json({ error: error.message });
  }
  res.json({ tickets: data });
});
app.post('/api/tickets', requireUser, async (req, res) => {
  const subject = String(req.body.subject || '').trim().slice(0, 200);
  const message = String(req.body.message || '').trim().slice(0, 4000);
  if (!subject || !message) return res.status(400).json({ error: 'Subject and message are required' });
  const { data, error } = await supabaseAdmin.from('smm_tickets')
    .insert({ user_id: req.user.id, subject, message, status: 'open' }).select().single();
  if (error) {
    if (tableMissing(error)) return res.status(503).json({ error: 'Support table not set up yet (run tickets.sql)', table_missing: true });
    return res.status(500).json({ error: error.message });
  }
  res.json({ ok: true, ticket: data });
});
app.post('/api/tickets/:id/reply', requireUser, async (req, res) => {
  const message = String(req.body.message || '').trim().slice(0, 4000);
  if (!message) return res.status(400).json({ error: 'Message required' });
  const { data: t } = await supabaseAdmin.from('smm_tickets').select('*')
    .eq('id', parseInt(req.params.id, 10)).eq('user_id', req.user.id).maybeSingle();
  if (!t) return res.status(404).json({ error: 'Ticket not found' });
  const replies = Array.isArray(t.replies) ? t.replies : [];
  replies.push({ from: 'user', message, at: new Date().toISOString() });
  const { data, error } = await supabaseAdmin.from('smm_tickets')
    .update({ replies, status: 'open', updated_at: new Date().toISOString() }).eq('id', t.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true, ticket: data });
});

// ---- statistics + updates/notifications (own real data only) ----
app.get('/api/stats', requireUser, async (req, res) => {
  try {
    const [{ data: mine }, { data: completed }] = await Promise.all([
      supabaseAdmin.from('smm_orders').select('*').eq('user_id', req.user.id),
      supabaseAdmin.from('smm_orders').select('service_name,quantity,updated_at')
        .ilike('status', 'completed').order('updated_at', { ascending: false }).limit(20),
    ]);
    const orders = mine || [];
    res.json({
      total_orders: orders.length,
      total_spend: round2(orders.reduce((a, o) => a + Number(o.charge_bdt || 0), 0)),
      completed: orders.filter((o) => /complet/i.test(o.status)).length,
      pending: orders.filter((o) => !/complet|cancel/i.test(o.status)).length,
      balance: Number(req.profile.balance),
      recent_completed: completed || [],
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/updates', requireUser, async (req, res) => {
  const items = [];
  try {
    const [{ data: deps }, { data: ords }] = await Promise.all([
      supabaseAdmin.from('smm_deposits').select('*').eq('user_id', req.user.id)
        .order('created_at', { ascending: false }).limit(10),
      supabaseAdmin.from('smm_orders').select('*').eq('user_id', req.user.id)
        .order('created_at', { ascending: false }).limit(10),
    ]);
    for (const d of deps || []) items.push({ at: d.reviewed_at || d.created_at, icon: 'card',
      text: `Deposit ৳${d.amount_bdt} — ${d.status}` });
    for (const o of ords || []) items.push({ at: o.updated_at || o.created_at, icon: 'package',
      text: `Order #${o.id} (${o.service_name}) — ${o.status}` });
    const { data: tickets } = await supabaseAdmin.from('smm_tickets').select('*')
      .eq('user_id', req.user.id).order('updated_at', { ascending: false }).limit(10);
    for (const t of tickets || []) items.push({ at: t.updated_at || t.created_at, icon: 'headset',
      text: `Support ticket #${t.id}: ${t.subject} — ${t.status}` });
  } catch (_) { /* partial */ }
  items.sort((a, b) => new Date(b.at) - new Date(a.at));
  res.json({ updates: items.slice(0, 30) });
});

// ---- own API key (hashed at rest, shown once) ----
const hashKey = (k) => crypto.createHash('sha256').update(k).digest('hex');
app.get('/api/apikey', requireUser, async (req, res) => {
  const { data, error } = await supabaseAdmin.from('smm_api_keys')
    .select('key_prefix,created_at,last_used_at').eq('user_id', req.user.id).maybeSingle();
  if (error) {
    if (tableMissing(error)) return res.json({ has_key: false, table_missing: true });
    return res.status(500).json({ error: error.message });
  }
  res.json({ has_key: !!data, key_prefix: data ? data.key_prefix : null,
    created_at: data ? data.created_at : null, last_used_at: data ? data.last_used_at : null });
});
app.post('/api/apikey', requireUser, async (req, res) => {
  const key = 'sky_' + crypto.randomBytes(24).toString('hex');
  const { error } = await supabaseAdmin.from('smm_api_keys').upsert({
    user_id: req.user.id, key_hash: hashKey(key), key_prefix: key.slice(0, 12) + '…',
    created_at: new Date().toISOString(), last_used_at: null,
  }, { onConflict: 'user_id' });
  if (error) {
    if (tableMissing(error)) return res.status(503).json({ error: 'API key table not set up yet (run tickets.sql)', table_missing: true });
    return res.status(500).json({ error: error.message });
  }
  res.json({ ok: true, api_key: key, note: 'Copy it now — it will not be shown again.' });
});
app.delete('/api/apikey', requireUser, async (req, res) => {
  const { error } = await supabaseAdmin.from('smm_api_keys').delete().eq('user_id', req.user.id);
  if (error && !tableMissing(error)) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// ---- public reseller API: POST /api/v2  key + action ----
app.post('/api/v2', async (req, res) => {
  try {
    if (!supabaseAdmin) return res.status(503).json({ error: 'Server not configured' });
    const key = String(req.body.key || '').trim();
    const action = String(req.body.action || '').trim();
    if (!key) return res.json({ error: 'API key required' });
    const { data: keyRow, error } = await supabaseAdmin.from('smm_api_keys')
      .select('user_id').eq('key_hash', hashKey(key)).maybeSingle();
    if (error) return res.json({ error: tableMissing(error) ? 'API not set up yet' : error.message });
    if (!keyRow) return res.json({ error: 'Invalid API key' });
    const { data: profile } = await supabaseAdmin.from('smm_profiles').select('*')
      .eq('id', keyRow.user_id).single();
    if (!profile) return res.json({ error: 'Account not found' });
    supabaseAdmin.from('smm_api_keys').update({ last_used_at: new Date().toISOString() })
      .eq('user_id', profile.id).then(() => {}, () => {});

    if (action === 'services') {
      const list = await getServices();
      return res.json(list.map(({ _rate_usd, rate_bdt_per_1000, ...rest }) =>
        ({ ...rest, rate: rate_bdt_per_1000, currency: 'BDT' })));
    }
    if (action === 'balance') {
      return res.json({ balance: Number(profile.balance).toFixed(2), currency: 'BDT' });
    }
    if (action === 'add') {
      const r = await placeOrder(profile, req.body.service, req.body.link, req.body.quantity);
      return res.json({ order: r.order_id });
    }
    if (action === 'status') {
      const ids = String(req.body.orders || req.body.order || '').split(',').map((x) => parseInt(x, 10)).filter(Boolean);
      if (!ids.length) return res.json({ error: 'order required' });
      const { data: rows } = await supabaseAdmin.from('smm_orders').select('*')
        .eq('user_id', profile.id).in('id', ids);
      const fmt = (o) => ({ charge: Number(o.charge_bdt).toFixed(2), start_count: o.start_count,
        status: o.status, remains: o.remains, currency: 'BDT' });
      if (ids.length === 1) {
        const o = (rows || [])[0];
        return res.json(o ? fmt(o) : { error: 'Order not found' });
      }
      const out = {};
      for (const id of ids) { const o = (rows || []).find((x) => x.id === id); out[id] = o ? fmt(o) : { error: 'Order not found' }; }
      return res.json(out);
    }
    if (action === 'refill' || action === 'cancel') {
      const { data: o } = await supabaseAdmin.from('smm_orders').select('*')
        .eq('user_id', profile.id).eq('id', parseInt(req.body.order, 10)).maybeSingle();
      if (!o || !o.upstream_order_id) return res.json({ error: 'Order not found' });
      const out = await upstream(action === 'refill'
        ? { action: 'refill', order: o.upstream_order_id }
        : { action: 'cancel', orders: o.upstream_order_id });
      return res.json(out);
    }
    return res.json({ error: 'Unknown action. Use services, add, status, balance, refill, cancel' });
  } catch (err) {
    res.json({ error: err.message });
  }
});

// ---- admin ----
app.get('/api/admin/deposits', requireUser, requireAdmin, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('smm_deposits')
    .select('*, smm_profiles(email)')
    .order('created_at', { ascending: false }).limit(100);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ deposits: data });
});

app.post('/api/admin/deposits/:id/:action', requireUser, requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const action = req.params.action;
  if (!['approve', 'reject'].includes(action)) return res.status(400).json({ error: 'Unknown action' });
  const { data: dep, error } = await supabaseAdmin.from('smm_deposits').select('*').eq('id', id).single();
  if (error || !dep) return res.status(404).json({ error: 'Deposit not found' });
  if (dep.status !== 'pending') return res.status(409).json({ error: `Already ${dep.status}` });
  const newStatus = action === 'approve' ? 'approved' : 'rejected';
  // Claim it first so double-clicks can't credit twice
  const { data: claimed, error: cErr } = await supabaseAdmin
    .from('smm_deposits')
    .update({ status: newStatus, reviewed_by: req.profile.email, reviewed_at: new Date().toISOString() })
    .eq('id', id).eq('status', 'pending').select().single();
  if (cErr || !claimed) return res.status(409).json({ error: 'Already reviewed' });
  if (action === 'approve') {
    const { error: bErr } = await supabaseAdmin.rpc('smm_add_balance', {
      p_user: dep.user_id, p_amount: dep.amount_bdt,
    });
    if (bErr) return res.status(500).json({ error: `Approved but balance credit failed: ${bErr.message}` });
  }
  res.json({ ok: true, deposit: claimed });
});

app.get('/api/admin/overview', requireUser, requireAdmin, async (req, res) => {
  try {
    let upstreamBalance = null;
    try { upstreamBalance = await upstream({ action: 'balance' }); } catch (_) { /* show null */ }
    const [{ count: users }, { count: orders }, { count: pending }] = await Promise.all([
      supabaseAdmin.from('smm_profiles').select('*', { count: 'exact', head: true }),
      supabaseAdmin.from('smm_orders').select('*', { count: 'exact', head: true }),
      supabaseAdmin.from('smm_deposits').select('*', { count: 'exact', head: true }).eq('status', 'pending'),
    ]);
    res.json({ users, orders, pending_deposits: pending, upstream_balance: upstreamBalance });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log(`AKASH SMM Panel running on port ${PORT}`));
