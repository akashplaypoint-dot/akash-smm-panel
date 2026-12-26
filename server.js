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
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const round2 = (n) => Math.round(n * 100) / 100;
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
  round2(parseFloat(rateUsd) * (1 + st.markup_percent / 100) * st.usd_bdt_rate);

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
          ? round2(parseFloat(o.price_bdt_per_1000)) : auto,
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
app.get('/api/me', requireUser, (req, res) => {
  res.json({ email: req.profile.email, balance: Number(req.profile.balance), is_admin: req.isAdmin });
});

app.post('/api/order', requireUser, async (req, res) => {
  try {
    const serviceId = parseInt(req.body.service, 10);
    const quantity = parseInt(req.body.quantity, 10);
    const link = String(req.body.link || '').trim();
    if (!serviceId || !quantity || !/^https?:\/\/.+/i.test(link)) {
      return res.status(400).json({ error: 'Service, quantity and a valid link are required' });
    }
    const service = (await getServices()).find((s) => Number(s.service) === serviceId);
    if (!service) return res.status(400).json({ error: 'Service not found' });
    if (quantity < service.min || (service.max && quantity > service.max)) {
      return res.status(400).json({ error: `Quantity must be between ${service.min} and ${service.max}` });
    }
    const charge = round2((service.rate_bdt_per_1000 * quantity) / 1000); // override-aware price
    if (Number(req.profile.balance) < charge) {
      return res.status(402).json({ error: `Insufficient balance. Need ৳${charge}, you have ৳${req.profile.balance}. Add funds first.` });
    }
    // Deduct first (atomic), refund if upstream rejects.
    const { data: newBalance, error: dErr } = await supabaseAdmin.rpc('smm_deduct_balance', {
      p_user: req.user.id, p_amount: charge,
    });
    if (dErr) throw dErr;
    if (newBalance === null) return res.status(402).json({ error: 'Insufficient balance' });

    let upstreamOrder;
    try {
      const out = await upstream({ action: 'add', service: serviceId, link, quantity });
      upstreamOrder = out.order;
      if (!upstreamOrder) throw new Error('Upstream did not return an order id');
    } catch (err) {
      await supabaseAdmin.rpc('smm_add_balance', { p_user: req.user.id, p_amount: charge });
      return res.status(502).json({ error: `Order failed upstream, balance refunded: ${err.message}` });
    }

    const { data: order, error: oErr } = await supabaseAdmin
      .from('smm_orders')
      .insert({
        user_id: req.user.id,
        upstream_order_id: upstreamOrder,
        service_id: serviceId,
        service_name: service.name,
        link, quantity, charge_bdt: charge, status: 'Pending',
      })
      .select().single();
    if (oErr) console.error('order insert failed (upstream order exists)', upstreamOrder, oErr.message);
    res.json({ ok: true, order_id: order ? order.id : null, upstream_order_id: upstreamOrder, charge_bdt: charge, balance: Number(newBalance) });
  } catch (err) {
    console.error('order error', err.message);
    res.status(500).json({ error: err.message });
  }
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
