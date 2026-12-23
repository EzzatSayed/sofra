const ALLOW = ['https://ezzatsayed.github.io','https://sofra-7jd.pages.dev','http://localhost:8899'];
function cors(req){
  const o = req.headers.get('Origin') || '';
  const h = {'Access-Control-Allow-Headers':'content-type,authorization','Access-Control-Allow-Methods':'GET,POST,PUT,PATCH,DELETE,OPTIONS','Access-Control-Max-Age':'86400','Vary':'Origin'};
  if (ALLOW.includes(o)) h['Access-Control-Allow-Origin'] = o;
  return h;
}
const J = (o, st, req) => new Response(JSON.stringify(o), {status: st||200, headers: {'content-type':'application/json;charset=utf-8','cache-control':'no-store', ...cors(req)}});
const hexToBuf = h => new Uint8Array(h.match(/.{2}/g).map(x=>parseInt(x,16)));
const bufToHex = b => [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('');
let THROTTLE_READY = false;
async function ensureThrottle(db){
  if (THROTTLE_READY) return;
  await db.prepare('CREATE TABLE IF NOT EXISTS auth_throttle(k TEXT PRIMARY KEY, fails INTEGER NOT NULL DEFAULT 0, first_ts INTEGER NOT NULL DEFAULT 0, until INTEGER NOT NULL DEFAULT 0, strikes INTEGER NOT NULL DEFAULT 0)').run();
  THROTTLE_READY = true;
}
/* an order carries how it was paid: which provider, which account, which payment. Same pattern:
   the columns are added once per cold start and an older database keeps working */
let PAYCOLS_READY = false;
async function ensurePayCols(db){
  if (PAYCOLS_READY) return;
  for (const c of ['pay_provider TEXT', 'pay_ref TEXT', 'pay_id TEXT']){
    try { await db.prepare('ALTER TABLE orders ADD COLUMN ' + c).run(); } catch(e){}
  }
  /* a saved key is not proof the account can take a card or Apple Pay: each method carries its own
     flag, and only a captured charge on that method, on live keys, sets it */
  try { await db.prepare("CREATE TABLE IF NOT EXISTS pay_providers(rest TEXT, provider TEXT, mode TEXT, key_id TEXT, nonce TEXT, cipher TEXT, at INTEGER, PRIMARY KEY(rest,provider))").run(); } catch(e){}
  for (const c of ['card_ok INTEGER NOT NULL DEFAULT 0', 'apple_ok INTEGER NOT NULL DEFAULT 0', 'test_status TEXT', 'test_at INTEGER']){
    try { await db.prepare('ALTER TABLE pay_providers ADD COLUMN ' + c).run(); } catch(e){}
  }
  PAYCOLS_READY = true;
}
/* an order says whether it is a delivery or a pickup. The column is added once per cold start;
   an older database answers with an error and keeps working */
let FULFIL_READY = false;
async function ensureFulfil(db){
  if (FULFIL_READY) return;
  try { await db.prepare('ALTER TABLE orders ADD COLUMN fulfil TEXT').run(); } catch(e){}
  FULFIL_READY = true;
}
async function pbkdf2(code, saltHex, iters){
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveBits']);
  return bufToHex(await crypto.subtle.deriveBits({name:'PBKDF2', salt:hexToBuf(saltHex), iterations:iters, hash:'SHA-256'}, k, 256));
}
const rnd = n => bufToHex(crypto.getRandomValues(new Uint8Array(n)));
const STATUS = ['new','preparing','ready','onway','delivered','canceled'];
const CURDP = {USD:2,EUR:2,AED:2,SAR:2,QAR:2,KWD:3,BHD:3,OMR:3,JOD:2,EGP:2,IQD:0,SYP:0,MAD:2,TND:3,DZD:2,LYD:2,YER:0,ILS:2,GBP:2,LBP:0};
/* one currency per country: the restaurant's country decides its money */
const CCY = {LB:'LBP',SA:'SAR',AE:'AED',QA:'QAR',KW:'KWD',BH:'BHD',OM:'OMR',JO:'JOD',EG:'EGP',IQ:'IQD',SY:'SYP',
  MA:'MAD',TN:'TND',DZ:'DZD',LY:'LYD',YE:'YER',PS:'ILS',TR:'TRY',FR:'EUR',DE:'EUR',ES:'EUR',IT:'EUR',NL:'EUR',
  BE:'EUR',AT:'EUR',PT:'EUR',IE:'EUR',GR:'EUR',FI:'EUR',GB:'GBP',US:'USD',CA:'CAD',AU:'AUD',SE:'SEK',NO:'NOK',
  DK:'DKK',CH:'CHF',PL:'PLN',RU:'RUB',IN:'INR',PK:'PKR',CN:'CNY',JP:'JPY',KR:'KRW',BR:'BRL',MX:'MXN',ZA:'ZAR',
  NG:'NGN',KE:'KES',CI:'XOF',SN:'XOF',ML:'XOF',BF:'XOF',CM:'XAF',GA:'XAF',TD:'XAF',CG:'XAF',AO:'AOA',GH:'GHS'};
const moneyCode = (country, fallback) => CCY[String(country||'').toUpperCase()] || fallback || 'USD';
const COUNTRY_TZ_C = {LB:'Asia/Beirut',SA:'Asia/Riyadh',AE:'Asia/Dubai',QA:'Asia/Qatar',KW:'Asia/Kuwait',BH:'Asia/Bahrain',
  OM:'Asia/Muscat',JO:'Asia/Amman',EG:'Africa/Cairo',IQ:'Asia/Baghdad',SY:'Asia/Damascus',PS:'Asia/Hebron',TR:'Europe/Istanbul',
  FR:'Europe/Paris',DE:'Europe/Berlin',ES:'Europe/Madrid',IT:'Europe/Rome',NL:'Europe/Amsterdam',BE:'Europe/Brussels',
  AT:'Europe/Vienna',PT:'Europe/Lisbon',IE:'Europe/Dublin',GR:'Europe/Athens',FI:'Europe/Helsinki',GB:'Europe/London',
  US:'America/New_York',CA:'America/Toronto',AU:'Australia/Sydney',SE:'Europe/Stockholm',NO:'Europe/Oslo',DK:'Europe/Copenhagen',
  CH:'Europe/Zurich',PL:'Europe/Warsaw',RU:'Europe/Moscow',IN:'Asia/Kolkata',PK:'Asia/Karachi',CN:'Asia/Shanghai',
  JP:'Asia/Tokyo',KR:'Asia/Seoul',BR:'America/Sao_Paulo',MX:'America/Mexico_City',ZA:'Africa/Johannesburg',NG:'Africa/Lagos',
  KE:'Africa/Nairobi',CI:'Africa/Abidjan',SN:'Africa/Dakar',ML:'Africa/Bamako',BF:'Africa/Ouagadougou',CM:'Africa/Douala',
  GA:'Africa/Libreville',TD:'Africa/Ndjamena',CG:'Africa/Brazzaville',AO:'Africa/Luanda',GH:'Africa/Accra',MA:'Africa/Casablanca',
  TN:'Africa/Tunis',DZ:'Africa/Algiers',LY:'Africa/Tripoli',YE:'Asia/Aden'};
/* merge a money patch into the stored money object: pin, follow, own rate, clear */
function mergeMoney(prev, country, patch){
  const mm = Object.assign({}, prev||{});
  patch = patch || {};
  if (patch.follow){ delete mm.pinned; mm.code = moneyCode(country, mm.code); }
  if (patch.code){ mm.code = String(patch.code).toUpperCase().slice(0,6); if (patch.pin !== false) mm.pinned = true; }
  if (patch.clear || patch.auto){ delete mm.rate; delete mm.src; delete mm.at; }
  else if (patch.rate !== undefined && patch.rate !== null && String(patch.rate) !== ''){
    const rr = Number(patch.rate);
    if (!(rr > 0)) return null;
    mm.rate = rr; mm.src = 'owner'; mm.at = Date.now();
  }
  if (!mm.pinned) mm.code = moneyCode(country, mm.code);
  return mm;
}
const dpOfCode = c => (CURDP[c] != null ? CURDP[c] : 2);

/* units of a currency per 1 USD, cached in D1, refreshed daily, last good rate kept */
async function rateOf(db, code){
  code = String(code||'USD').toUpperCase();
  if (code === 'USD') return {code:'USD', rate:1, src:'fixed', at:Date.now(), auto:1};
  const row = await db.prepare('SELECT code,rate,at,auto FROM rates WHERE code=?').bind(code).first();
  const fresh = row && Number(row.at) > Date.now() - 24*3600*1000 && Number(row.rate) > 0;
  if (fresh) return {code, rate:Number(row.rate), src:'auto', at:Number(row.at), auto:Number(row.auto)||0};
  let live = 0;
  try {
    const ctl = new AbortController();
    const t = setTimeout(()=>{ try{ctl.abort()}catch(e){} }, 3500);
    const r = await fetch('https://open.er-api.com/v6/latest/USD', {signal: ctl.signal});
    clearTimeout(t);
    if (r.ok){
      const j = await r.json();
      const v = j && j.rates && j.rates[code];
      if (v && Number(v) > 0) live = Number(v);
    }
  } catch(e){}
  if (live > 0){
    await db.prepare('INSERT INTO rates(code,rate,at,auto) VALUES(?,?,?,1) ON CONFLICT(code) DO UPDATE SET rate=excluded.rate, at=excluded.at, auto=1')
      .bind(code, live, Date.now()).run();
    return {code, rate:live, src:'auto', at:Date.now(), auto:1};
  }
  /* fetch failed: keep serving the last good rate rather than blanking prices */
  if (row && Number(row.rate) > 0) return {code, rate:Number(row.rate), src:'stale', at:Number(row.at), auto:Number(row.auto)||0};
  return {code, rate:1, src:'none', at:0, auto:0};
}

/* the restaurant's display money: its own override wins, otherwise the daily rate */
async function moneyFor(db, menu){
  const country = String(menu.country||'').toUpperCase();
  const stored = menu.money && typeof menu.money === 'object' ? menu.money : {};
  const code = String(stored.pinned && stored.code ? stored.code : moneyCode(country, stored.code || (menu.currency&&menu.currency.code) || 'USD')).toUpperCase();
  const pinned = !!(stored.pinned && stored.code);
  const auto = await rateOf(db, code);
  const own = Number(stored.rate) > 0 && stored.src === 'owner';
  return {
    country: country || '',
    pinned,
    countryCode: moneyCode(country, 'USD'),
    code,
    dp: dpOfCode(code),
    rate: own ? Number(stored.rate) : auto.rate,
    src: own ? 'owner' : auto.src,
    at: own ? Number(stored.at)||0 : auto.at,
    autoRate: auto.rate,
    autoAt: auto.at,
    autoSrc: auto.src,
    base: (menu.currency && menu.currency.code) || 'USD',
    baseDp: (menu.currency && menu.currency.dp != null) ? menu.currency.dp : dpOfCode((menu.currency&&menu.currency.code)||'USD')
  };
}

/* the lines column holds the order's own snapshot: {v:2, lines, snap}. Older orders hold a bare
   array, and both shapes are read the same way here. */
function unpackLines(raw){
  let v = null;
  try{ v = JSON.parse(raw) }catch(e){ return { lines: [], snap: null } }
  if (Array.isArray(v)) return { lines: v, snap: null };
  if (v && Array.isArray(v.lines)) return { lines: v.lines, snap: v.snap || null };
  return { lines: [], snap: null };
}

function dpOf(menu){ const c = (menu && menu.currency && menu.currency.code) || 'USD'; return CURDP[c] != null ? CURDP[c] : 2; }
function money(v, dp){ const p = Math.pow(10, dp); return Math.round((Number(v)||0) * p) / p; }
function roundMenu(menu){
  const dp = dpOf(menu);
  (menu.items || []).forEach(i => { i.price = money(i.price, dp); });
  if (menu.delivery) {
    if (menu.delivery.fee != null) menu.delivery.fee = money(menu.delivery.fee, dp);
    /* the restaurant's minimum order value is real data now, not a field to strip */
    if (menu.delivery.min != null) menu.delivery.min = Math.max(0, money(Number(menu.delivery.min)||0, dp));
    else menu.delivery.min = 0;
  }
  return menu;
}


/* ---- delivery areas: every area carries an Arabic and an English name ---- */
const AREA_EN = {'طرابلس':'Tripoli','الميناء':'El Mina','أبو سمرا':'Abou Samra','القبة':'Qobbeh','التل':'Zahriyeh'};
function areaList(v){
  const arr = Array.isArray(v) ? v : String(v == null ? '' : v).split(/[،,\/]/);
  const out = [];
  arr.forEach(a => {
    let ar = '', en = '';
    if (a && typeof a === 'object'){ ar = String(a.ar || '').trim(); en = String(a.en || '').trim(); }
    else {
      const s = String(a == null ? '' : a).trim();
      const i = s.indexOf('=');
      if (i > 0){ ar = s.slice(0, i).trim(); en = s.slice(i + 1).trim(); }
      else { ar = s; }
    }
    if (!ar && !en) return;                 /* at least one name is enough */
    out.push({ ar, en });
  });
  return out;
}
/* an English name that is already stored is never blanked by a later save */
function mergeAreaNames(next, prev){
  const before = (prev || []).map(a => typeof a === 'string' ? { ar: a, en: '' } : { ar: (a && a.ar) || '', en: (a && a.en) || '' });
  return areaList(next).map(a => {
    const p = before.find(x => (a.ar && x.ar === a.ar) || (!a.ar && a.en && x.en === a.en));
    let ar = a.ar, en = a.en;
    if (!ar && p && p.ar) ar = p.ar;      /* a save never blanks a name that was already stored */
    if (!en && p && p.en) en = p.en;
    return { ar, en };
  });
}

async function authStaff(db, req){
  const h = req.headers.get('authorization') || '';
  const tok = h.replace(/^Bearer\s+/i,'').trim();
  if (!tok) return null;
  const r = await db.prepare('SELECT rest,role,exp FROM sessions WHERE tok=?').bind(tok).first();
  if (!r) return null;
  if (r.exp < Date.now()) { await db.prepare('DELETE FROM sessions WHERE tok=?').bind(tok).run(); return null; }
  return r;
}

/* ================= web push (VAPID + aes128gcm) ================= */
const b64uDec = s => { s=String(s).replace(/-/g,'+').replace(/_/g,'/'); const pad='='.repeat((4-s.length%4)%4); const bin=atob(s+pad); const u=new Uint8Array(bin.length); for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i); return u; };
const b64uEnc = b => { const u=new Uint8Array(b); let s=''; for(let i=0;i<u.length;i++)s+=String.fromCharCode(u[i]); return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); };
async function hkdfBits(salt, ikm, info, len){
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({name:'HKDF', hash:'SHA-256', salt, info}, key, len*8));
}
async function vapidKeys(db){
  try{
    const r = await db.prepare("SELECT key,val FROM platform_meta WHERE key IN ('vapid_public','vapid_private','vapid_subject')").all();
    const o = {}; for(const x of (r.results||[])) o[x.key] = x.val;
    return {publicKey:o.vapid_public||'', privateKey:o.vapid_private||'', subject:o.vapid_subject||'mailto:ezzat.ssayed@gmail.com'};
  }catch(e){ return {publicKey:'',privateKey:'',subject:''} }
}
async function vapidAuth(endpoint, keys){
  const pub = b64uDec(keys.publicKey);
  const jwk = {kty:'EC', crv:'P-256', d:keys.privateKey, x:b64uEnc(pub.slice(1,33)), y:b64uEnc(pub.slice(33,65))};
  const key = await crypto.subtle.importKey('jwk', jwk, {name:'ECDSA', namedCurve:'P-256'}, false, ['sign']);
  const enc = new TextEncoder();
  const head = b64uEnc(enc.encode(JSON.stringify({typ:'JWT', alg:'ES256'})));
  const body = b64uEnc(enc.encode(JSON.stringify({aud:new URL(endpoint).origin, exp:Math.floor(Date.now()/1000)+43200, sub:keys.subject})));
  const sig = new Uint8Array(await crypto.subtle.sign({name:'ECDSA', hash:'SHA-256'}, key, enc.encode(head+'.'+body)));
  return 'vapid t='+head+'.'+body+'.'+b64uEnc(sig)+', k='+keys.publicKey;
}
async function encryptPush(obj, p256dh, auth){
  const enc = new TextEncoder();
  const clientPub = b64uDec(p256dh), authSecret = b64uDec(auth);
  const eph = await crypto.subtle.generateKey({name:'ECDH', namedCurve:'P-256'}, true, ['deriveBits']);
  const ephPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const ck = await crypto.subtle.importKey('raw', clientPub, {name:'ECDH', namedCurve:'P-256'}, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({name:'ECDH', public:ck}, eph.privateKey, 256));
  const info = new Uint8Array([...enc.encode('WebPush: info\u0000'), ...clientPub, ...ephPub]);
  const ikm = await hkdfBits(authSecret, secret, info, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cekRaw = await hkdfBits(salt, ikm, enc.encode('Content-Encoding: aes128gcm\u0000'), 16);
  const nonce = await hkdfBits(salt, ikm, enc.encode('Content-Encoding: nonce\u0000'), 12);
  const cek = await crypto.subtle.importKey('raw', cekRaw, 'AES-GCM', false, ['encrypt']);
  const pt = new Uint8Array([...enc.encode(JSON.stringify(obj)), 2]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM', iv:nonce}, cek, pt));
  const rs = new Uint8Array([0,0,16,0]);
  return new Uint8Array([...salt, ...rs, 65, ...ephPub, ...ct]);
}
async function sendPush(keys, sub, data){
  try{
    if(!keys.privateKey || !keys.publicKey) return 0;
    const body = await encryptPush(data, sub.p256dh, sub.auth);
    const auth = await vapidAuth(sub.endpoint, keys);
    const r = await fetch(sub.endpoint, {method:'POST', headers:{'Authorization':auth, 'Content-Encoding':'aes128gcm', 'Content-Type':'application/octet-stream', 'TTL':'86400', 'Urgency':'high'}, body});
    if(r.status>=400){ try{ lastPushError = r.status+' '+String(await r.text()).slice(0,300) }catch(e){ lastPushError = String(r.status) } }
    return r.status;
  }catch(e){ lastPushError = 'exception: '+String(e&&e.message||e); return -1 }
}
let lastPushError = '';
async function pushToRest(db, keys, rest, data){
  const rows = await db.prepare("SELECT s.endpoint,s.p256dh,s.auth FROM push_subs s JOIN users u ON u.id=s.user_id WHERE s.rest=? AND u.active=1").bind(rest).all();
  const list = rows.results||[];
  const gone = [];
  for(const sub of list){
    const st = await sendPush(keys, sub, data);
    if(st===404 || st===410) gone.push(sub.endpoint);
  }
  for(const ep of gone){ await db.prepare('DELETE FROM push_subs WHERE endpoint=?').bind(ep).run(); }
  return {sent:list.length, gone:gone.length, err:lastPushError};
}


/* ---------- secrets at rest ----------
   a payment secret is never stored in the clear: PAY_KEY (a Worker secret, 32 bytes base64) wraps
   it with AES-GCM and a fresh nonce per row. The key never leaves the Worker, and a missing key
   fails closed rather than falling back to plaintext. */
function b64bytes(str){
  const bin = atob(String(str||''));
  const out = new Uint8Array(bin.length);
  for (let i=0;i<bin.length;i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesB64(bytes){
  let bin = '';
  const arr = new Uint8Array(bytes);
  for (let i=0;i<arr.length;i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin);
}
async function payKey(env){
  const raw = env && env.PAY_KEY ? String(env.PAY_KEY) : '';
  if (!raw) return null;
  try{
    const k = b64bytes(raw);
    if (k.length !== 32) return null;
    return await crypto.subtle.importKey('raw', k, {name:'AES-GCM'}, false, ['encrypt','decrypt']);
  }catch(e){ return null; }
}
async function sealSecret(env, plain){
  const key = await payKey(env);
  if (!key) return null;
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({name:'AES-GCM', iv:nonce}, key, new TextEncoder().encode(String(plain)));
  return {nonce: bytesB64(nonce), cipher: bytesB64(ct)};
}
async function openSecret(env, nonceB64, cipherB64){
  const key = await payKey(env);
  if (!key) return null;
  try{
    const pt = await crypto.subtle.decrypt({name:'AES-GCM', iv:b64bytes(nonceB64)}, key, b64bytes(cipherB64));
    return new TextDecoder().decode(pt);
  }catch(e){ return null; }
}

async function handle(req, env){
  const u = new URL(req.url), p = u.pathname.replace(/\/+$/,''), m = req.method, db = env.DB;
  if (m === 'OPTIONS') return new Response(null, {status:204, headers: cors(req)});

  if (p === '/health') return J({ok:true, at:Date.now()}, 200, req);

  /* ================= accounts: users, sessions, setup, platform ================= */
  const PBK_ITER = 100000;
  const hashPw = async pw => { const salt = rnd(16); return 'pbkdf2$'+PBK_ITER+'$'+salt+'$'+await pbkdf2(String(pw), salt, PBK_ITER); };
  const checkPw = async (pw, stored) => { const q = String(stored||'').split('$'); if (q.length!==4 || q[0]!=='pbkdf2') return false; return (await pbkdf2(String(pw), q[2], Number(q[1])||PBK_ITER)) === q[3]; };
  const sessUser = async (req) => {
    const h = req.headers.get('authorization') || '';
    const tok = h.replace(/^Bearer\s+/i,'').trim();
    if (!tok) return null;
    const r = await db.prepare('SELECT tok,rest,role,exp,user_id,imp FROM sessions WHERE tok=?').bind(tok).first();
    if (!r) return null;
    if (r.exp < Date.now()) { await db.prepare('DELETE FROM sessions WHERE tok=?').bind(tok).run(); return null; }
    return r;
  };
  const setupOpen = async () => { const c = await db.prepare("SELECT COUNT(*) AS c FROM users WHERE role='platform'").first(); return !(c && c.c); };
  /* ---------- sign-in throttling ----------
     a four-digit code is ten thousand guesses; these numbers make guessing
     slower than asking. All of it lives in D1, so a reload changes nothing. */
  const TH_WINDOW = 15*60*1000;                 /* failures older than this stop counting */
  const TH_MAX = 5;                             /* failures inside the window before a lock */
  const TH_STEPS = [60,120,240,480,960,1920,3600];  /* seconds: 1m, 2m, 4m, 8m, 16m, 32m, 1h */
  const TH_FORGET = 24*3600*1000;               /* a quiet day wipes the strike history */
  const thCheck = async keys => {
    for (const k of keys){
      const r = await db.prepare('SELECT until FROM auth_throttle WHERE k=?').bind(k).first();
      const until = r ? Number(r.until)||0 : 0;
      if (until > Date.now()) return {locked:true, retry_after:Math.ceil((until-Date.now())/1000)};
    }
    return null;
  };
  const thFail = async keys => {
    const now = Date.now();
    let retry = 0;
    for (const k of keys){
      const r = await db.prepare('SELECT fails,first_ts,until,strikes FROM auth_throttle WHERE k=?').bind(k).first();
      let fails = 1, first = now, strikes = 0;
      if (r){
        const lastUntil = Number(r.until)||0;
        const quiet = lastUntil && (now - lastUntil) > TH_FORGET;
        const fresh = !quiet && (now - Number(r.first_ts)) < TH_WINDOW;
        strikes = quiet ? 0 : (Number(r.strikes)||0);
        fails = fresh ? (Number(r.fails)||0)+1 : 1;
        first = fresh ? Number(r.first_ts) : now;
      }
      let until = 0;
      if (fails >= TH_MAX){
        strikes += 1;
        const wait = TH_STEPS[Math.min(strikes-1, TH_STEPS.length-1)];
        until = now + wait*1000;
        retry = Math.max(retry, wait);
        fails = 0; first = now;
      }
      await db.prepare('INSERT INTO auth_throttle(k,fails,first_ts,until,strikes) VALUES(?,?,?,?,?) ON CONFLICT(k) DO UPDATE SET fails=excluded.fails, first_ts=excluded.first_ts, until=excluded.until, strikes=excluded.strikes')
        .bind(k, fails, first, until, strikes).run();
    }
    return retry;
  };
  const thClear = async keys => { for (const k of keys) await db.prepare('DELETE FROM auth_throttle WHERE k=?').bind(k).run(); };

  const loginLimited = async (ip, un) => {
    const since = Date.now() - 15*60*1000;
    const a = await db.prepare('SELECT COUNT(*) AS c FROM login_attempts WHERE username=? AND ts>?').bind(un, since).first();
    if (((a&&a.c)||0) >= 5) return true;
    const b = await db.prepare('SELECT COUNT(*) AS c FROM login_attempts WHERE ip=? AND ts>?').bind(ip, since).first();
    return ((b&&b.c)||0) >= 20;
  };

  if (p === '/setup/status' && m === 'GET') return J({open: await setupOpen()}, 200, req);

  /* ---- one-time password reset link: the token alone decides, nothing reveals a username ---- */
  if (p === '/reset/check' && m === 'GET'){
    const tok = String(u.searchParams.get('token')||'').trim();
    const row = tok ? await db.prepare('SELECT user_id,exp,used FROM resets WHERE tok=?').bind(tok).first() : null;
    const ok = !!(row && !row.used && Number(row.exp) > Date.now());
    return J({ok}, ok ? 200 : 404, req);
  }
  if (p === '/reset' && m === 'POST'){
    const b = await req.json().catch(()=>null) || {};
    const tok = String(b.token||'').trim(), pw = String(b.password||'');
    const row = tok ? await db.prepare('SELECT user_id,exp,used FROM resets WHERE tok=?').bind(tok).first() : null;
    if (!row || row.used || Number(row.exp) <= Date.now()) return J({error:'token'}, 400, req);
    if (pw.length < 10) return J({error:'password'}, 400, req);
    const usr = await db.prepare('SELECT id,rest,role,username,active FROM users WHERE id=?').bind(row.user_id).first();
    if (!usr || !usr.active) return J({error:'token'}, 400, req);
    await db.prepare('UPDATE users SET pw=? WHERE id=?').bind(await hashPw(pw), usr.id).run();
    await db.prepare('DELETE FROM resets WHERE tok=?').bind(tok).run();
    await db.prepare('DELETE FROM resets WHERE user_id=?').bind(usr.id).run();
    await db.prepare('DELETE FROM sessions WHERE user_id=?').bind(usr.id).run();
    const stok = rnd(24), exp = Date.now() + 12*3600*1000;
    await db.prepare('INSERT INTO sessions(tok,rest,role,exp,user_id) VALUES(?,?,?,?,?)').bind(stok, usr.rest||'', usr.role, exp, usr.id).run();
    return J({ok:true, token:stok, role:usr.role, rest:usr.rest||null, exp}, 200, req);
  }

  if (p === '/setup' && m === 'POST'){
    if (!(await setupOpen())) return J({error:'closed'}, 404, req);
    const b = await req.json().catch(()=>null) || {};
    const un = String(b.username||'').trim(), pw = String(b.password||'');
    if (!/^[a-z0-9._-]{3,32}$/i.test(un)) return J({error:'username'}, 400, req);
    if (pw.length < 10) return J({error:'password'}, 400, req);
    const id = 'u' + rnd(8);
    await db.prepare("INSERT INTO users(id,rest,role,username,pw,active,created) VALUES(?,NULL,'platform',?,?,1,?)").bind(id, un, await hashPw(pw), Date.now()).run();
    await db.prepare("INSERT INTO platform_meta(key,val) VALUES('setup_complete','1') ON CONFLICT(key) DO UPDATE SET val='1'").run();
    return J({ok:true}, 200, req);
  }

  if (p === '/auth/login' && m === 'POST'){
    const b = await req.json().catch(()=>null) || {};
    const un = String(b.username||'').trim(), pw = String(b.password||'');
    const ip = req.headers.get('cf-connecting-ip') || '0';
    if (await loginLimited(ip, un)) return J({error:'rate'}, 429, req);
    const u = await db.prepare('SELECT * FROM users WHERE username=?').bind(un).first();
    const ok = !!(u && u.active && await checkPw(pw, u.pw));
    if (!ok){
      await db.prepare('INSERT INTO login_attempts(ip,username,ts) VALUES(?,?,?)').bind(ip, un, Date.now()).run();
      return J({error:'bad'}, 401, req);
    }
    await db.prepare('DELETE FROM login_attempts WHERE username=?').bind(un).run();
    const tok = rnd(24), exp = Date.now() + 12*3600*1000;
    await db.prepare('INSERT INTO sessions(tok,rest,role,exp,user_id) VALUES(?,?,?,?,?)').bind(tok, u.rest||'', u.role, exp, u.id).run();
    return J({token:tok, role:u.role, rest:u.rest||null, exp:exp, username:u.username}, 200, req);
  }

  /* ---- the one-tap owner link: a key in a URL that buys one session, once, before it expires ---- */
  if (p === '/ownerlink' && m === 'POST'){
    const s = await authStaff(db, req); if (!s) return J({error:'auth'}, 401, req);
    if (s.role !== 'owner') return J({error:'forbidden'}, 403, req);
    const b = await req.json().catch(()=>null) || {};
    const mins = Math.max(5, Math.min(1440, Number(b.minutes)||120));
    await db.prepare('CREATE TABLE IF NOT EXISTS owner_links(id TEXT PRIMARY KEY, rest TEXT, key TEXT UNIQUE, exp INTEGER, used INTEGER NOT NULL DEFAULT 0, used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0, at INTEGER)').run();
    const key = rnd(32), exp = Date.now() + mins*60000;
    const id = 'ol' + Date.now().toString(36) + rnd(3);
    await db.prepare('INSERT INTO owner_links(id,rest,key,exp,used,revoked,at) VALUES(?,?,?,?,0,0,?)').bind(id, s.rest, key, exp, Date.now()).run();
    return J({id, key, exp, minutes:mins, rest:s.rest}, 200, req);
  }
  if (p === '/ownerlink/redeem' && m === 'POST'){
    const b = await req.json().catch(()=>null) || {};
    const key = String(b.key||'').trim().slice(0,120);
    if (!key) return J({error:'bad'}, 400, req);
    const row = await db.prepare('SELECT * FROM owner_links WHERE key=?').bind(key).first();
    if (!row) return J({error:'nokey'}, 404, req);
    if (row.revoked) return J({error:'revoked'}, 410, req);
    if (row.exp < Date.now()) return J({error:'expired'}, 410, req);
    /* one use, decided by the database: the second caller of the same key changes no row */
    const upd = await db.prepare('UPDATE owner_links SET used=1, used_at=? WHERE key=? AND used=0 AND revoked=0').bind(Date.now(), key).run();
    if (!upd || !upd.meta || upd.meta.changes !== 1) return J({error:'used'}, 409, req);
    const tok = rnd(24), exp = Date.now() + 12*3600*1000;
    await db.prepare('INSERT INTO sessions(tok,rest,role,exp) VALUES(?,?,?,?)').bind(tok, row.rest, 'owner', exp).run();
    return J({token:tok, role:'owner', rest:row.rest, exp}, 200, req);
  }
  if (p === '/ownerlinks' && m === 'GET'){
    const s = await authStaff(db, req); if (!s) return J({error:'auth'}, 401, req);
    if (s.role !== 'owner') return J({error:'forbidden'}, 403, req);
    const rows = await db.prepare('SELECT id, exp, used, used_at, revoked, at FROM owner_links WHERE rest=? ORDER BY at DESC LIMIT 20').bind(s.rest).all();
    return J({links:(rows.results||[]).map(r=>({id:r.id, exp:r.exp, used:!!r.used, used_at:r.used_at||null, revoked:!!r.revoked, at:r.at}))}, 200, req);
  }
  if (p.indexOf('/ownerlink/') === 0 && m === 'DELETE'){
    const s = await authStaff(db, req); if (!s) return J({error:'auth'}, 401, req);
    if (s.role !== 'owner') return J({error:'forbidden'}, 403, req);
    const id = p.slice('/ownerlink/'.length);
    await db.prepare('UPDATE owner_links SET revoked=1 WHERE id=? AND rest=?').bind(id, s.rest).run();
    return J({ok:true, id}, 200, req);
  }
  if (p === '/auth/me' && m === 'GET'){
    const s = await sessUser(req); if (!s) return J({error:'auth'}, 401, req);
    return J({role:s.role, rest:s.rest, imp:s.imp||null}, 200, req);
  }

  if (p === '/rate' && m === 'GET'){
    const code = String(u.searchParams.get('c') || 'USD').toUpperCase().slice(0,6);
    const r = await rateOf(db, code);
    return J({code:r.code, rate:r.rate, src:r.src, at:r.at, dp:dpOfCode(code)}, 200, req);
  }
  if (p === '/push/key' && m === 'GET'){
    const k = await vapidKeys(db);
    return J({key: k.publicKey || ''}, 200, req);
  }
  if (p === '/push/subscribe' && m === 'POST'){
    const s = await sessUser(req); if (!s) return J({error:'auth'}, 401, req);
    const b = await req.json().catch(()=>null) || {};
    const sub = b.subscription || {};
    const endpoint = String(sub.endpoint||''), keys = sub.keys || {};
    if (!endpoint || !keys.p256dh || !keys.auth) return J({error:'bad'}, 400, req);
    await db.prepare('INSERT INTO push_subs(endpoint,rest,user_id,p256dh,auth,at) VALUES(?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET rest=excluded.rest, user_id=excluded.user_id, p256dh=excluded.p256dh, auth=excluded.auth, at=excluded.at')
      .bind(endpoint, s.rest||'', s.user_id||'', String(keys.p256dh), String(keys.auth), Date.now()).run();
    return J({ok:true}, 200, req);
  }
  if (p === '/push/unsubscribe' && m === 'POST'){
    const s = await sessUser(req); if (!s) return J({error:'auth'}, 401, req);
    const b = await req.json().catch(()=>null) || {};
    if (b.endpoint) await db.prepare('DELETE FROM push_subs WHERE endpoint=?').bind(String(b.endpoint)).run();
    return J({ok:true}, 200, req);
  }
  if (p === '/auth/logout' && m === 'POST'){
    const h = req.headers.get('authorization') || '';
    const tok = h.replace(/^Bearer\s+/i,'').trim();
    if (tok) await db.prepare('DELETE FROM sessions WHERE tok=?').bind(tok).run();
    return J({ok:true}, 200, req);
  }

  if (p === '/restaurants' && m === 'GET'){
    const rows = await db.prepare('SELECT rest, json FROM menus').all();
    const out = (rows.results||[]).map(row=>{ let j={}; try{ j=JSON.parse(row.json) }catch(e){}
      return {slug:row.rest, name_ar:j.name_ar||'', name_en:j.name_en||'', logo:j.logo||'', cover:j.cover||'', active:j.active!==false}; });
    return J({restaurants: out}, 200, req);
  }

  if (p === '/admin/restaurants' && m === 'POST'){
    const s = await sessUser(req); if (!s || s.role!=='platform') return J({error:'forbidden'}, 403, req);
    const b = await req.json().catch(()=>null) || {};
    const slug = String(b.slug||'').trim().toLowerCase();
    if (!/^[a-z0-9-]{2,32}$/.test(slug)) return J({error:'slug'}, 400, req);
    const nmAr = String(b.name_ar||'').trim(), nmEn = String(b.name_en||'').trim();
    if (!nmAr && !nmEn) return J({error:'name'}, 400, req);
    const exists = await db.prepare('SELECT rest FROM menus WHERE rest=?').bind(slug).first();
    if (exists) return J({error:'taken'}, 409, req);
    /* the country decides the money: no separate currency picker on the create form */
    const cur = String(b.cur_base || moneyCode(String(b.country||'LB'), 'LBP')).toUpperCase().slice(0,6);
    const cur2 = String(b.cur_display || (cur==='USD' ? 'LBP' : 'USD')).toUpperCase().slice(0,6);
    const fee = Math.max(0, Number(b.fee)||0);
    const now = Date.now();
    const menu = {slug, name_ar:nmAr||nmEn, name_en:nmEn||nmAr, tagline_ar:'', tagline_en:'',
      area_ar:'', area_en:'', phone:String(b.phone||''), openHour:10, closeHour:23,
      hours_ar:'', hours_en:'', currency:{code:cur,dp:(CURDP[cur]!=null?CURDP[cur]:2)}, secondary:{code:cur2,dp:(CURDP[cur2]!=null?CURDP[cur2]:2)},
      priceModel:'own',
      delivery:{fee:fee, time_ar:'', time_en:'', zone_ar:'', zone_en:''},
      payment_ar:'', payment_en:'', orderPrefix:slug.slice(0,2).toUpperCase(),
      country: String(b.country||'LB').toUpperCase().slice(0,2),
      money: { code: moneyCode(String(b.country||'LB'), cur2) },
      areas: (areaList(b.areas).length ? areaList(b.areas)
              : areaList(['طرابلس','الميناء','أبو سمرا','القبة','التل'])),
      categories:[{id:'c1', ar:'الأصناف', en:'Items', emoji:''}],
      items:[], hero:0, tz:(COUNTRY_TZ_C[String(b.country||'LB').toUpperCase()]||'Asia/Beirut'), country:String(b.country||'LB').toUpperCase().slice(0,2),
      logo:String(b.logo||''), cover:String(b.cover||''), active:true, at:now};
    await db.prepare('INSERT INTO menus(rest,at,json) VALUES(?,?,?)').bind(slug, now, JSON.stringify(menu)).run();
    let owner=null;
    const un = String(b.username||'').trim(), pw = String(b.password||'');
    if (un || pw){
      if (!/^[a-z0-9._-]{3,32}$/i.test(un)) return J({error:'username'}, 400, req);
      if (pw.length < 8) return J({error:'password'}, 400, req);
      const dup = await db.prepare('SELECT id FROM users WHERE username=?').bind(un).first();
      if (dup) return J({error:'taken'}, 409, req);
      const id = 'u' + rnd(8);
      await db.prepare("INSERT INTO users(id,rest,role,username,pw,active,created) VALUES(?,?,'owner',?,?,1,?)").bind(id, slug, un, await hashPw(pw), now).run();
      owner = {username: un};
    }
    return J({ok:true, slug, url:'/?r='+slug, owner}, 200, req);
  }

  const arest = p.match(/^\/admin\/restaurants\/([a-z0-9-]+)$/);
  if (arest && m === 'PATCH'){
    const s = await sessUser(req); if (!s || s.role!=='platform') return J({error:'forbidden'}, 403, req);
    const b = await req.json().catch(()=>null) || {};
    const row = await db.prepare('SELECT json FROM menus WHERE rest=?').bind(arest[1]).first();
    if (!row) return J({error:'notfound'}, 404, req);
    let j={}; try{ j=JSON.parse(row.json) }catch(e){}
    ['name_ar','name_en','phone','logo','cover','tagline_ar','tagline_en','area_ar','area_en'].forEach(k=>{ if(b[k]!==undefined) j[k]=String(b[k]); });
    if (b.active!==undefined) j.active = !!b.active;
    if (b.areas!==undefined){ j.areas = mergeAreaNames(b.areas, j.areas); }
    if (b.fee!==undefined){ j.delivery = j.delivery||{}; j.delivery.fee = Math.max(0, Number(b.fee)||0); }
    if (b.country!==undefined) j.country = String(b.country||'').toUpperCase().slice(0,2);
    if (b.country!==undefined || b.money!==undefined){
      const mm = mergeMoney(j.money, j.country, (b.money && typeof b.money==='object') ? b.money : {});
      if (!mm) return J({error:'rate'}, 400, req);
      j.money = mm;
    }
    j.at = Date.now();
    await db.prepare('UPDATE menus SET json=?, at=? WHERE rest=?').bind(JSON.stringify(j), j.at, arest[1]).run();
    return J({ok:true, menu:j}, 200, req);
  }
  if (arest && m === 'DELETE'){
    const s = await sessUser(req); if (!s || s.role!=='platform') return J({error:'forbidden'}, 403, req);
    const slug = arest[1];
    const bb = await req.json().catch(()=>null) || {};
    const b_force = !!bb.force;
    const oc = await db.prepare('SELECT COUNT(*) AS n FROM orders WHERE rest=?').bind(slug).first();
    const uc = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE rest=?').bind(slug).first();
    const orders = (oc&&oc.n)||0, users=(uc&&uc.n)||0;
    if ((orders||users) && !b_force) return J({error:'in-use', orders, users}, 409, req);
    await db.prepare('DELETE FROM users WHERE rest=?').bind(slug).run();
    await db.prepare('DELETE FROM menus WHERE rest=?').bind(slug).run();
    return J({ok:true, deleted:{slug, orders, users}}, 200, req);
  }

  if (p === '/admin/orders' && m === 'GET'){
    const s = await sessUser(req); if (!s || s.role!=='platform') return J({error:'forbidden'}, 403, req);
    const rows = await db.prepare('SELECT id,rest,no,day,at,status,name,phone,area,total,cur FROM orders ORDER BY at DESC LIMIT 120').all();
    const names = {}, baseRate = {}, dispRate = {}, dispCode = {};
    const mr = await db.prepare('SELECT rest, json FROM menus').all();
    for (const row of (mr.results||[])){
      let j={};
      try{ j=JSON.parse(row.json) }catch(e){ names[row.rest]=row.rest; continue }
      names[row.rest]=j.name_ar||j.name_en||row.rest;
      /* units of the stored base per USD */
      const bc=(j.currency&&j.currency.code)||'USD';
      if (bc==='USD') baseRate[row.rest]=1;
      else if (j.secondary && j.secondary.enabled && j.secondary.code==='USD' && Number(j.secondary.rate)>0) baseRate[row.rest]=1/Number(j.secondary.rate);
      else baseRate[row.rest]=1;
      try{ const mny = await moneyFor(db, j); dispRate[row.rest]=Number(mny.rate)>0?Number(mny.rate):1; dispCode[row.rest]=mny.code; }
      catch(e){ dispRate[row.rest]=1; dispCode[row.rest]=bc; }
    }
    return J({orders:(rows.results||[]).map(o=>{
      const br=baseRate[o.rest]||1, dr=dispRate[o.rest]||1;
      const usd = (Number(o.total)||0) / br;
      return Object.assign({}, o, {
        rest_name: names[o.rest]||o.rest,
        cur_disp: dispCode[o.rest]||o.cur||'USD',
        total_disp: Math.round(usd*dr*100)/100,
        usd: Math.round(usd*100)/100
      });
    })}, 200, req);
  }
  if (p === '/admin/password' && m === 'POST'){
    const s = await sessUser(req); if (!s || s.role!=='platform') return J({error:'forbidden'}, 403, req);
    const b = await req.json().catch(()=>null) || {};
    const cur = String(b.current||''), pw = String(b.password||'');
    if (!cur) return J({error:'current'}, 400, req);
    if (pw.length < 10) return J({error:'password'}, 400, req);
    const row = s.user_id
      ? await db.prepare("SELECT id,pw FROM users WHERE id=?").bind(s.user_id).first()
      : await db.prepare("SELECT id,pw FROM users WHERE role='platform' ORDER BY created LIMIT 1").first();
    if (!row) return J({error:'nouser'}, 404, req);
    const q = String(row.pw||'').split('$');
    const okCur = q.length===4 && (await pbkdf2(cur, q[2], Number(q[1])||PBK_ITER)) === q[3];
    if (!okCur) return J({error:'wrong_current'}, 403, req);
    await db.prepare('UPDATE users SET pw=? WHERE id=?').bind(await hashPw(pw), row.id).run();
    const h = req.headers.get('Authorization')||''; const tok = h.replace(/^Bearer\s+/i,'').trim();
    await db.prepare('DELETE FROM sessions WHERE user_id=? AND tok<>?').bind(row.id, tok).run();
    return J({ok:true}, 200, req);
  }
  if (p === '/admin/logout-all' && m === 'POST'){
    const s = await sessUser(req); if (!s || s.role!=='platform') return J({error:'forbidden'}, 403, req);
    const uid = s.user_id || ((await db.prepare("SELECT id FROM users WHERE role='platform' ORDER BY created LIMIT 1").first())||{}).id;
    if (uid) await db.prepare('DELETE FROM sessions WHERE user_id=?').bind(uid).run();
    return J({ok:true, deleted_for: uid||null}, 200, req);
  }

  if (p === '/admin/restaurants' && m === 'GET'){
    const s = await sessUser(req); if (!s || s.role!=='platform') return J({error:'forbidden'}, 403, req);
    const rows = await db.prepare('SELECT rest, json FROM menus').all();
    const out = [];
    for (const row of (rows.results||[])){
      const c = await db.prepare('SELECT COUNT(*) AS n FROM orders WHERE rest=?').bind(row.rest).first();
      let nm = row.rest, lg = '', act = true, nmEn = '', ph = '', fee = 0, cb = '', cd = '';
      try { const j = JSON.parse(row.json); nm = j.name_ar || j.name_en || row.rest; nmEn = j.name_en||''; lg = j.logo||''; act = j.active!==false;
        ph = j.phone||''; fee = (j.delivery&&j.delivery.fee)||0; cb = (j.currency&&j.currency.code)||''; cd = (j.secondary&&j.secondary.code)||''; } catch(e){}
      out.push({slug: row.rest, name: nm, name_en: nmEn, logo: lg, active: act, orders: (c&&c.n)||0, phone: ph, fee: fee, cur_base: cb, cur_display: cd});
    }
    out.sort((a,b)=>a.slug<b.slug?-1:1);
    return J({restaurants: out}, 200, req);
  }

  if (p === '/admin/users' && m === 'POST'){
    const s = await sessUser(req); if (!s || s.role!=='platform') return J({error:'forbidden'}, 403, req);
    const b = await req.json().catch(()=>null) || {};
    const role = String(b.role||''), un = String(b.username||'').trim(), pw = String(b.password||''), rest = b.rest?String(b.rest):null;
    if (role!=='owner' && role!=='cashier') return J({error:'role'}, 400, req);
    if (!rest) return J({error:'rest'}, 400, req);
    if (!/^[a-z0-9._-]{3,32}$/i.test(un)) return J({error:'username'}, 400, req);
    if (pw.length < 8) return J({error:'password'}, 400, req);
    const dup = await db.prepare('SELECT id FROM users WHERE username=?').bind(un).first();
    if (dup) return J({error:'taken'}, 409, req);
    const id = 'u' + rnd(8);
    await db.prepare('INSERT INTO users(id,rest,role,username,pw,active,created) VALUES(?,?,?,?,?,1,?)').bind(id, rest, role, un, await hashPw(pw), Date.now()).run();
    return J({ok:true, id:id, username:un, role:role, rest:rest}, 200, req);
  }

  if (p === '/admin/users' && m === 'GET'){
    const s = await sessUser(req); if (!s || s.role!=='platform') return J({error:'forbidden'}, 403, req);
    const r = await db.prepare("SELECT id,rest,role,username,active,created FROM users WHERE role IN ('owner','cashier') ORDER BY rest, role, created DESC").all();
    return J({users:(r.results||[]).map(x=>({id:x.id, rest:x.rest, role:x.role, username:x.username, active:!!x.active, created:x.created}))}, 200, req);
  }

  const aum = p.match(/^\/admin\/users\/([A-Za-z0-9]+)$/);
  if (aum && m === 'PATCH'){
    const s = await sessUser(req); if (!s || s.role!=='platform') return J({error:'forbidden'}, 403, req);
    const b = await req.json().catch(()=>null) || {};
    if (b.password){ await db.prepare('UPDATE users SET pw=? WHERE id=?').bind(await hashPw(String(b.password)), aum[1]).run(); }
    if (b.active !== undefined){ await db.prepare('UPDATE users SET active=? WHERE id=?').bind(b.active?1:0, aum[1]).run(); }
    return J({ok:true}, 200, req);
  }

  if (p === '/admin/impersonate' && m === 'POST'){
    const s = await sessUser(req); if (!s || s.role!=='platform') return J({error:'forbidden'}, 403, req);
    const b = await req.json().catch(()=>null) || {};
    const rest = String(b.rest||'');
    if (!rest) return J({error:'rest'}, 400, req);
    const tok = rnd(24), exp = Date.now() + 60*60*1000;
    await db.prepare('INSERT INTO sessions(tok,rest,role,exp,user_id,imp) VALUES(?,?,?,?,?,?)').bind(tok, rest, 'owner', exp, s.user_id||null, 'platform:'+(s.user_id||'')).run();
    return J({token:tok, role:'owner', rest:rest, exp:exp, imp:true}, 200, req);
  }

  if (p === '/users' && m === 'GET'){
    const s = await sessUser(req); if (!s || s.role!=='owner') return J({error:'forbidden'}, 403, req);
    const r = await db.prepare("SELECT id,username,active,created FROM users WHERE rest=? AND role='cashier' ORDER BY created DESC").bind(s.rest).all();
    return J({users:(r.results||[]).map(x=>({id:x.id, username:x.username, active:!!x.active, created:x.created}))}, 200, req);
  }

  if (p === '/users' && m === 'POST'){
    const s = await sessUser(req); if (!s || s.role!=='owner') return J({error:'forbidden'}, 403, req);
    const b = await req.json().catch(()=>null) || {};
    const un = String(b.username||'').trim(), pw = String(b.password||'');
    if (!/^[a-z0-9._-]{3,32}$/i.test(un)) return J({error:'username'}, 400, req);
    if (pw.length < 8) return J({error:'password'}, 400, req);
    const dup = await db.prepare('SELECT id FROM users WHERE username=?').bind(un).first();
    if (dup) return J({error:'taken'}, 409, req);
    const id = 'u' + rnd(8);
    await db.prepare("INSERT INTO users(id,rest,role,username,pw,active,created) VALUES(?,?,'cashier',?,?,1,?)").bind(id, s.rest, un, await hashPw(pw), Date.now()).run();
    return J({ok:true, id:id, username:un}, 200, req);
  }

  const oum = p.match(/^\/users\/([A-Za-z0-9]+)$/);
  if (oum && m === 'PATCH'){
    const s = await sessUser(req); if (!s || s.role!=='owner') return J({error:'forbidden'}, 403, req);
    const b = await req.json().catch(()=>null) || {};
    const t = await db.prepare("SELECT id FROM users WHERE id=? AND rest=? AND role='cashier'").bind(oum[1], s.rest).first();
    if (!t) return J({error:'notfound'}, 404, req);
    if (b.password){ await db.prepare('UPDATE users SET pw=? WHERE id=?').bind(await hashPw(String(b.password)), oum[1]).run(); }
    if (b.active !== undefined){ await db.prepare('UPDATE users SET active=? WHERE id=?').bind(b.active?1:0, oum[1]).run(); }
    return J({ok:true}, 200, req);
  }


  /* one place decides what a coupon is worth: the preview at checkout and the order itself
     both call it, so the number on the screen and the number stored are the same number. */
  const couponTerms = async (rest, menu, code, sub) => {
    const want = String(code||'').trim().toUpperCase().slice(0,24);
    if (!want) return {ok:false, why:'unknown'};
    const list = Array.isArray(menu.coupons) ? menu.coupons : [];
    const cp = list.find(x=>String(x&&x.code||'').trim().toUpperCase()===want);
    if (!cp) return {ok:false, why:'unknown'};
    if (cp.active === false) return {ok:false, why:'off'};
    if (cp.until && Date.now() > Number(cp.until)) return {ok:false, why:'expired'};
    const dp = dpOf(menu);
    const mn = Number(cp.min)||0;
    if (mn > 0 && sub < mn) return {ok:false, why:'min', min:money(mn,dp)};
    const max = Math.max(0, Number(cp.max)||0);
    let used = 0;
    if (max > 0){
      const u = await db.prepare("SELECT COUNT(*) AS c FROM orders WHERE rest=? AND coupon=? AND status<>'canceled'").bind(rest, want).first();
      used = (u && Number(u.c)) || 0;
      if (used >= max) return {ok:false, why:'max', used, max};
    }
    const val = Math.max(0, Number(cp.value)||0);
    const raw = (cp.kind === 'amount') ? val : sub*Math.min(100,val)/100;
    return {ok:true, code:want, discount:money(Math.min(sub, raw), dp), used, max};
  };
  if (p === '/coupon' && m === 'GET'){
    const rest = String(u.searchParams.get('rest')||'').slice(0,60);
    const code = String(u.searchParams.get('code')||'');
    const sub = Math.max(0, Number(u.searchParams.get('sub'))||0);
    const r = await db.prepare('SELECT json FROM menus WHERE rest=?').bind(rest).first();
    if (!r) return J({ok:false, why:'unknown'}, 404, req);
    const t = await couponTerms(rest, JSON.parse(r.json), code, money(sub, dpOf(JSON.parse(r.json))));
    return J(t, 200, req);
  }
  if (p === '/menu' && m === 'GET'){
    const rest = u.searchParams.get('rest') || '';
    const r = await db.prepare('SELECT json,at FROM menus WHERE rest=?').bind(rest).first();
    if (!r) return J({menu:null}, 404, req);
    const menu = JSON.parse(r.json);
    let money = null;
    try { money = await moneyFor(db, menu); } catch(e){}
    /* coupon codes are not public: a stranger reading the menu JSON must not get the list */
    let staff = null;
    try { staff = await authStaff(db, req); } catch(e){}
    if (!staff || staff.rest !== rest){
      /* one offer is shown publicly - the code and what it does - never the list */
      let promo = null;
      try{
        const list = Array.isArray(menu.coupons) ? menu.coupons : [];
        const c = list.find(x=>x && x.active !== false && String(x.code||'').trim());
        if (c) promo = { code: String(c.code||'').trim().slice(0,24), kind: (c.kind==='percent'?'percent':'amount'), value: Number(c.value)||0, min: Number(c.min)||0 };
      }catch(e){}
      delete menu.coupons;
      if (promo) menu.promo = promo;
    }
    let tapReady = false, tapMode = null, cardOk = false, appleOk = false, testSt = '';
    try{ await ensurePayCols(db); }catch(e){}
    try{ const pr = await db.prepare("SELECT mode,key_id,cipher FROM pay_providers WHERE rest=? AND provider='tap'").bind(rest).first();
      tapReady = !!(pr && pr.key_id && pr.cipher); tapMode = pr ? (pr.mode||'test') : null; }catch(e){}
    try{ const pf = await db.prepare("SELECT card_ok,apple_ok,test_status FROM pay_providers WHERE rest=? AND provider='tap'").bind(rest).first();
      cardOk = !!(pf && pf.card_ok); appleOk = !!(pf && pf.apple_ok); testSt = pf ? String(pf.test_status||'') : ''; }catch(e){}
    let fees = {}, hours = [];
    try{ const fr = await db.prepare('SELECT area,fee,min FROM delivery_fees WHERE rest=?').bind(rest).all();
      /* -1 is the stored "use the global number": the columns are NOT NULL, so an empty box on the
         owner's screen is written as -1 and read back as null here */
      (fr.results||[]).forEach(x=>{ fees[x.area]={fee:(x.fee==null||Number(x.fee)<0?null:Number(x.fee)),min:(x.min==null||Number(x.min)<0?null:Number(x.min))} }); }catch(e){}
    try{ const hr = await db.prepare('SELECT dow,open,close,closed FROM hours WHERE rest=? ORDER BY dow').bind(rest).all();
      hours = hr.results||[]; }catch(e){}
    return J({menu, at: r.at, money, fees, hours, provider:{tap:tapReady, tapMode, card:cardOk, apple:appleOk, test:testSt}}, 200, req);
  }
  if (p === '/payprovider' && (m === 'PUT' || m === 'GET' || m === 'POST')){
    const s = await authStaff(db, req); if (!s) return J({error:'auth'}, 401, req);
    if (s.role !== 'owner') return J({error:'forbidden'}, 403, req);
    await ensurePayCols(db);
    if (m === 'GET'){
      const r = await db.prepare("SELECT mode,key_id,cipher,card_ok,apple_ok,test_status FROM pay_providers WHERE rest=? AND provider='tap'").bind(s.rest).first();
      return J({provider:'tap', mode:r?(r.mode||'test'):'test', keyId:r?(r.key_id||''):'', hasKey:!!(r&&r.key_id), hasSecret:!!(r&&r.cipher), sealed:true,
                card:!!(r&&r.card_ok), apple:!!(r&&r.apple_ok), testStatus:r?String(r.test_status||''):''}, 200, req);
    }
    const b = await req.json().catch(()=>null) || {};
    if (m === 'PUT'){
      const mode = (b.mode === 'live') ? 'live' : 'test';
      const keyId = String(b.keyId||'').trim().slice(0,120);
      const secret = String(b.secretKey||'').trim().slice(0,200);
      if (!keyId || !secret) return J({error:'keys'}, 400, req);
      const sealed = await sealSecret(env, secret);
      /* no encryption key on the Worker means nothing is stored: never plaintext */
      if (!sealed) return J({error:'nokey'}, 503, req);
      await db.prepare("INSERT INTO pay_providers(rest,provider,mode,key_id,nonce,cipher,at) VALUES(?, 'tap', ?, ?, ?, ?, ?) ON CONFLICT(rest,provider) DO UPDATE SET mode=excluded.mode, key_id=excluded.key_id, nonce=excluded.nonce, cipher=excluded.cipher, at=excluded.at, card_ok=0, apple_ok=0, test_status=NULL")
        .bind(s.rest, mode, keyId, sealed.nonce, sealed.cipher, Date.now()).run();
      /* new keys have proved nothing yet: both methods go back to hidden until a charge comes back */
      return J({ok:true, provider:'tap', mode, hasKey:true, sealed:true, card:false, apple:false}, 200, req);
    }
    const r = await db.prepare("SELECT mode,key_id,nonce,cipher FROM pay_providers WHERE rest=? AND provider='tap'").bind(s.rest).first();
    if (!r || !r.key_id || !r.cipher) return J({ok:false, why:'nokey'}, 200, req);
    /* decrypted in memory only, for the length of this request */
    const secret = await openSecret(env, r.nonce, r.cipher);
    if (!secret) return J({ok:false, why:'unseal'}, 200, req);
    /* the owner can prove a saved secret comes back identical without it ever leaving the server */
    const expect = (typeof b.expect === 'string' && b.expect) ? b.expect : null;
    const url = (r.mode === 'live') ? 'https://api.tap.company/v2/business/' : 'https://api-sandbox.tap.company/v2/business/';
    try{
      const resp = await fetch(url, {method:'GET', headers:{authorization:'Bearer '+secret, accept:'application/json'}});
      const txt = await resp.text();
      const out = {ok: resp.status >= 200 && resp.status < 300, status: resp.status, mode: r.mode, sample: String(txt).slice(0,200)};
      if (expect !== null) out.match = (secret === expect);
      return J(out, 200, req);
    }catch(e){
      return J({ok:false, why:'network', mode:r.mode}, 200, req);
    }
  }
  if (p === '/hours' && m === 'PUT'){
    const s = await authStaff(db, req); if (!s) return J({error:'auth'}, 401, req);
    if (s.role !== 'owner') return J({error:'forbidden'}, 403, req);
    const b = await req.json().catch(()=>null) || {};
    const days = Array.isArray(b.days) ? b.days : [];
    const okTime = v => /^\d{1,2}:\d{2}$/.test(String(v||''));
    await db.prepare('DELETE FROM hours WHERE rest=?').bind(s.rest).run();
    for (const d of days){
      const dow = Math.max(0, Math.min(6, Math.round(Number(d.dow)||0)));
      const open = okTime(d.open) ? String(d.open) : '00:00';
      const close = okTime(d.close) ? String(d.close) : '23:59';
      await db.prepare('INSERT INTO hours(rest,dow,open,close,closed) VALUES(?,?,?,?,?)').bind(s.rest, dow, open, close, d.closed ? 1 : 0).run();
    }
    /* the master switch lives on the menu so the page and the server read the same flag */
    const row = await db.prepare('SELECT json FROM menus WHERE rest=?').bind(s.rest).first();
    if (row){
      let mj = {}; try{ mj = JSON.parse(row.json) }catch(e){}
      mj.closed = b.closed === true;
      await db.prepare('UPDATE menus SET json=? WHERE rest=?').bind(JSON.stringify(mj), s.rest).run();
    }
    return J({ok:true, closed:b.closed===true, days:days.length}, 200, req);
  }
  if (p === '/menu' && m === 'PUT'){
    const s = await authStaff(db, req); if (!s) return J({error:'auth'}, 401, req);
    if (s.role !== 'owner') return J({error:'forbidden'}, 403, req);
    const b = await req.json().catch(()=>null);
    if (!b || !b.menu) return J({error:'bad'}, 400, req);
    /* never let a token write another restaurant's menu */
    if (b.rest != null && String(b.rest) !== String(s.rest)) return J({error:'rest_mismatch', token_rest:s.rest}, 400, req);
    if (b.menu.slug != null && String(b.menu.slug) !== String(s.rest)) return J({error:'slug_mismatch', token_rest:s.rest}, 400, req);
    const prevRow = await db.prepare('SELECT json FROM menus WHERE rest=?').bind(s.rest).first();
    if (prevRow){
      let prevItems = 0;
      try { prevItems = (JSON.parse(prevRow.json).items||[]).length } catch(e){}
      const nextItems = (b.menu.items||[]).length;
      if (prevItems > 0 && nextItems === 0 && !(b.force === true)) return J({error:'empty', prevItems}, 409, req);
    }
    const clean = roundMenu(b.menu);
    if (prevRow){
      let pj = {}; try{ pj = JSON.parse(prevRow.json) }catch(e){}
      {
        /* only an explicit money_op changes money; a round-tripped menu never pins or re-rates */
        const patch = (b.menu.money_op && typeof b.menu.money_op==='object') ? b.menu.money_op : {};
        const country = String(b.menu.country || pj.country || '').toUpperCase().slice(0,2);
        const mm = mergeMoney(pj.money, country, patch);
        if (!mm) return J({error:'rate'}, 400, req);
        clean.country = country; clean.money = mm; delete clean.money_op;
      }
    }
    if (prevRow && b.menu.areas !== undefined){
      let prevAreas = [];
      try{ prevAreas = (JSON.parse(prevRow.json).areas) || []; } catch(e){}
      clean.areas = mergeAreaNames(clean.areas, prevAreas);
    }
    /* coupon codes are stripped from a menu read by anyone who is not staff, so a page that saves
       a menu it read without them must not wipe the restaurant's codes */
    if (prevRow && b.menu.coupons === undefined){
      let prevCoupons = null;
      try { prevCoupons = JSON.parse(prevRow.json).coupons } catch(e){}
      if (Array.isArray(prevCoupons) && prevCoupons.length) clean.coupons = prevCoupons;
    }
    /* the per-area fees travel with the save that names the areas, so the table can never hold a
       row for an area the page no longer offers. An empty box is stored as NULL, which reads as
       "use the global number" on both sides. */
    let feeRows = null;
    if (Array.isArray(b.fees)){
      const fdp = dpOf(clean);
      const seen = {};
      feeRows = [];
      /* the table's columns are NOT NULL: an empty box is stored as -1, which both readers treat
         as "this area takes the restaurant's global number" */
      const num = v => (v === null || v === undefined || v === '') ? -1 : money(Math.max(0, Number(v)||0), fdp);
      b.fees.slice(0,120).forEach(f=>{
        if (!f || typeof f !== 'object') return;
        const area = String(f.area||'').trim().slice(0,80);
        if (!area || seen[area]) return;
        seen[area] = 1;
        feeRows.push({ area: area, fee: num(f.fee), min: num(f.min) });
      });
    }
    const stamp = Date.now();
    clean.at = stamp;
    const menuStmt = db.prepare('INSERT INTO menus(rest,at,json) VALUES(?,?,?) ON CONFLICT(rest) DO UPDATE SET at=excluded.at, json=excluded.json')
      .bind(s.rest, stamp, JSON.stringify(clean));
    if (feeRows){
      /* one batch: the menu and its fee table change together or not at all */
      const stmts = [db.prepare('DELETE FROM delivery_fees WHERE rest=?').bind(s.rest)];
      feeRows.forEach(r=>stmts.push(db.prepare('INSERT INTO delivery_fees(rest,area,fee,min) VALUES(?,?,?,?)').bind(s.rest, r.area, r.fee, r.min)));
      stmts.push(menuStmt);
      await db.batch(stmts);
    } else {
      await menuStmt.run();
    }
    return J({ok:true, at:stamp, menu:clean}, 200, req);
  }
  if (p === '/staff/login' && m === 'POST'){
    const b = await req.json().catch(()=>null);
    if (!b || !b.rest) return J({error:'bad'}, 400, req);
    const rest = String(b.rest).slice(0,60);
    const secret = typeof b.secret === 'string' ? b.secret : '';
    const code = typeof b.code === 'string' ? b.code.trim() : '';
    if (!secret && !code) return J({error:'bad'}, 400, req);
    await ensureThrottle(db);
    const ip = req.headers.get('cf-connecting-ip') || '0';
    const keys = ['rest:'+rest, 'ip:'+ip];
    const lock = await thCheck(keys);
    if (lock) return J({error:'locked', retry_after:lock.retry_after}, 429, req);
    const rows = await db.prepare('SELECT role,salt,hash,iters FROM staff WHERE rest=?').bind(rest).all();
    const list = rows.results||[];
    const ownPw = list.find(r=>r.role==='ownerpw');
    let role = '', retired = false;
    if (secret){
      if (ownPw && await pbkdf2(String(secret), ownPw.salt, ownPw.iters) === ownPw.hash) role = 'owner';
    } else {
      for (const r of list){
        if (r.role === 'ownerpw') continue;
        if (await pbkdf2(code, r.salt, r.iters) !== r.hash) continue;
        /* once the owner has set his own secret, the four-digit owner code is retired */
        if (r.role === 'owner' && ownPw){ retired = true; break; }
        role = r.role; break;
      }
    }
    if (!role){
      const wait = await thFail(keys);
      if (retired) return J({error:'ownerpw'}, 403, req);
      return J({error:'code', retry_after:wait||0}, 401, req);
    }
    await thClear(keys);
    const tok = rnd(24), exp = Date.now() + 12*3600*1000;
    await db.prepare('INSERT INTO sessions(tok,rest,role,exp) VALUES(?,?,?,?)').bind(tok, rest, role, exp).run();
    return J({token:tok, role, exp}, 200, req);
  }
  if (p === '/staff/mode' && m === 'GET'){
    await ensureThrottle(db);
    const rest = String(u.searchParams.get('rest')||'').slice(0,60);
    const r = await db.prepare("SELECT role FROM staff WHERE rest=? AND role='ownerpw'").bind(rest).first();
    return J({ownerpw: !!r}, 200, req);
  }
  if (p === '/staff/secret' && m === 'POST'){
    const s = await authStaff(db, req);
    if (!s || s.role !== 'owner') return J({error:'auth'}, 403, req);
    const b = await req.json().catch(()=>null) || {};
    const pw = String(b.secret||'');
    if (pw.length < 10) return J({error:'short'}, 400, req);
    if (/^\d+$/.test(pw)) return J({error:'digits'}, 400, req);
    const salt = rnd(16), iters = 100000;
    const hash = await pbkdf2(pw, salt, iters);
    await db.prepare('INSERT INTO staff(rest,role,salt,hash,iters) VALUES(?,?,?,?,?) ON CONFLICT(rest,role) DO UPDATE SET salt=excluded.salt, hash=excluded.hash, iters=excluded.iters')
      .bind(s.rest,'ownerpw',salt,hash,iters).run();
    return J({ok:true}, 200, req);
  }
  if (p === '/orders' && m === 'GET'){
    const s = await authStaff(db, req); if (!s) return J({error:'auth'}, 401, req);
    let rows;
    try { rows = await db.prepare('SELECT id,no,day,at,status,tok,name,phone,area,addr,notes,lines,total,cur,pay,paid,paid_by,paid_at,cancel_reason,coupon,discount,when_at,when_asap,pay_method,pay_status,pay_amount,pay_currency,fee,fulfil,pay_provider,pay_ref,pay_id FROM orders WHERE rest=? ORDER BY at DESC LIMIT 200').bind(s.rest).all(); }
    catch(e){ rows = await db.prepare('SELECT id,no,day,at,status,tok,name,phone,area,addr,notes,lines,total,cur,pay,paid,paid_by,paid_at,cancel_reason,coupon,discount,when_at,when_asap,pay_method,pay_status,pay_amount,pay_currency,fee,pay_provider,pay_ref,pay_id FROM orders WHERE rest=? ORDER BY at DESC LIMIT 200').bind(s.rest).all(); }
    return J({orders:(rows.results||[]).map(o=>{ const u=unpackLines(o.lines); return {...o, lines:u.lines, snap:u.snap} })}, 200, req);
  }
  if (p === '/orders' && m === 'POST'){
    const b = await req.json().catch(()=>null);
    if (!b || !b.rest || !Array.isArray(b.lines) || !b.lines.length) return J({error:'bad'}, 400, req);
    try { await ensureFulfil(db); } catch(e){}
    try { await ensurePayCols(db); } catch(e){}
    const pickup = String(b.fulfil||'') === 'pickup';
    const mr = await db.prepare('SELECT json FROM menus WHERE rest=?').bind(b.rest).first();
    if (!mr) return J({error:'nomenu'}, 409, req);
    const menu = JSON.parse(mr.json), byId = {};
    /* a closed restaurant takes no orders, whatever the page believes */
    try{
      let closedNow = menu.closed === true;
      if (!closedNow){
        const tz = menu.tz || 'Asia/Beirut';
        const wd = new Intl.DateTimeFormat('en-US',{timeZone:tz,weekday:'short'}).format(new Date());
        const dow = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(wd);
        const hr = await db.prepare('SELECT open,close,closed FROM hours WHERE rest=? AND dow=?').bind(b.rest, dow<0?0:dow).first();
        if (hr){
          if (Number(hr.closed)) closedNow = true;
          else {
            const hm = v => { const m2 = String(v||'').match(/^(\d{1,2}):(\d{2})/); return m2 ? Number(m2[1])*60 + Number(m2[2]) : null; };
            const nowStr = new Intl.DateTimeFormat('en-GB',{timeZone:tz,hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date());
            const o = hm(hr.open), c = hm(hr.close), n = hm(nowStr);
            if (o != null && c != null && n != null) closedNow = (o < c) ? !(n >= o && n < c) : !(n >= o || n < c);
          }
        }
      }
      if (closedNow) return J({error:'closed'}, 409, req);
    }catch(e){}
    const dp = dpOf(menu);
    /* the restaurant owns its payment methods: cash on by default, pay-by-link when it pasted a link */
    const pc = (menu.pay && typeof menu.pay === 'object') ? menu.pay : {};
    const linkUrl = (typeof pc.link === 'string' && /^https:\/\//i.test(pc.link.trim())) ? pc.link.trim() : '';
    const whishNum = (typeof pc.whish === 'string' && /^\+961\d{7}$/.test(pc.whish.trim())) ? pc.whish.trim() : '';
    const wantPay = String(b.pay || 'cash');
    /* an online method exists only after the restaurant's own account captured a charge on it: the
       server refuses it too, so a page left open before a key changed cannot create an order the
       restaurant cannot collect */
    let onlineCard = false, onlineApple = false;
    try{
      await ensurePayCols(db);
      const op = await db.prepare("SELECT mode,card_ok,apple_ok FROM pay_providers WHERE rest=? AND provider='tap'").bind(b.rest).first();
      if (op && (op.mode||'test') === 'live'){ onlineCard = !!op.card_ok; onlineApple = !!op.apple_ok; }
    }catch(e){}
    const pay = (wantPay === 'cash' && pc.cash !== false) ? 'cash'
              : (wantPay === 'card_delivery' && pc.card_delivery !== false) ? 'card_delivery'
              : (wantPay === 'link' && linkUrl) ? 'link'
              : (wantPay === 'whish' && whishNum) ? 'whish'
              : (wantPay === 'card' && onlineCard && pc.card) ? 'card'
              : (wantPay === 'apple' && onlineApple && pc.apple) ? 'apple' : '';
    if (!pay) return J({error:'pay'}, 409, req);
    (menu.items||[]).forEach(i=>{ byId[i.id]=i });
    const lines = []; let sub = 0;
    for (const l of b.lines){
      const it = byId[l.id];
      if (!it) return J({error:'item', id:String(l.id)}, 409, req);
      if (it.available === false) return J({error:'unavailable', id:it.id}, 409, req);
      const qty = Math.max(1, Math.min(20, Math.round(Number(l.qty)||1)));
      /* priced option groups: the price is rebuilt from the menu, never taken from the client,
         and a required group that was not answered refuses the line before anything is stored */
      const want = Array.isArray(l.mods) ? l.mods : [];
      const chosen = []; let addOn = 0;
      for (const g of (Array.isArray(it.groups) ? it.groups : [])){
        const picks = want.filter(x => x && String(x.gid) === String(g.id));
        const need = g.required ? Math.max(1, Number(g.min)||1) : Math.max(0, Number(g.min)||0);
        const most = Math.max(1, Number(g.max) || (g.multi ? 99 : 1));
        if (picks.length < need) return J({error:'mods', gid:g.id, need}, 409, req);
        if (picks.length > most) return J({error:'mods', gid:g.id, most}, 409, req);
        for (const p of picks){
          const o = (g.opts||[]).find(x => String(x.id) === String(p.oid));
          if (!o) return J({error:'mods', gid:g.id, oid:String(p.oid)}, 409, req);
          const extra = money(Number(o.price)||0, dp);
          addOn = money(addOn + extra, dp);
          chosen.push({gid:g.id, gar:g.ar||'', gen:g.en||'', oid:o.id, ar:o.ar||'', en:o.en||'', price:extra});
        }
      }
      const unit = money(Number(it.price) + addOn, dp);
      lines.push({id:it.id, ar:it.ar, en:(it.en||it.fr||''), fr:it.fr, price:unit, qty, note:String(l.note||'').slice(0,140), mods:chosen});
      sub += unit*qty;
    }
    const feeRaw = menu.delivery ? menu.delivery.fee : null;
    /* nothing is delivered on a pickup order, so nothing is charged for delivery */
    let fee = pickup ? 0 : ((feeRaw == null || feeRaw === '') ? 0 : money(Number(feeRaw), dp));
    /* the area's own fee and minimum win when the restaurant has set them */
    /* the restaurant's own minimum always applies; an area can only raise it */
    let areaMin = Number((menu.delivery&&menu.delivery.min)||0);
    try{
      const wantArea = String(b.area||'');
      let fr = await db.prepare('SELECT fee,min FROM delivery_fees WHERE rest=? AND area=?').bind(b.rest, wantArea).first();
      /* a customer whose page was in English can send the English name; the fee row is
         stored under the restaurant's own name for that area, so match the pair */
      if (!fr && wantArea){
        const pairs = Array.isArray(menu.areas) ? menu.areas : [];
        const hit = pairs.find(a=>{
          const ar = (typeof a === 'string') ? a : (a.ar||'');
          const en = (typeof a === 'string') ? '' : (a.en||'');
          return (en && en === wantArea && ar) || (ar === wantArea);
        });
        const alt = hit ? ((typeof hit === 'string') ? hit : (hit.ar||'')) : '';
        if (alt && alt !== wantArea) fr = await db.prepare('SELECT fee,min FROM delivery_fees WHERE rest=? AND area=?').bind(b.rest, alt).first();
      }
      /* a row can carry only a fee, only a minimum, or both: the empty half is the global number */
      if (fr){
        if (fr.fee != null && Number(fr.fee) >= 0) fee = money(Number(fr.fee)||0, dp);
        if (fr.min != null && Number(fr.min) >= 0) areaMin = Math.max(areaMin, Number(fr.min)||0);
      }
    }catch(e){}
    /* a basket that drops under the minimum is refused here, not only in the cart:
       the customer may have edited it in another tab, or removed the last item after the page loaded */
    /* the minimum is the restaurant's basket rule either way; a pickup order just has no fee */
    /* nothing is delivered on a pickup order: the area row cannot add a fee back on */
    if (pickup) fee = 0;
    if (areaMin > 0 && sub < areaMin) return J({error:'min', min:areaMin, subtotal:sub}, 409, req);
    sub = money(sub, dp);
    /* the same function the checkout preview used, so both agree to the cent */
    let discount = 0, coupon = '';
    const wantCoupon = String(b.coupon||'').trim().toUpperCase().slice(0,24);
    if (wantCoupon){
      const t = await couponTerms(b.rest, menu, wantCoupon, sub);
      if (!t.ok) return J({error:'coupon', why:t.why, min:t.min, used:t.used, max:t.max}, 409, req);
      discount = t.discount; coupon = t.code;
    }
    const total = money(sub + fee - discount, dp);
    /* the order keeps its own copy of everything a later screen prints: the dish names, each chosen
       option with its surcharge, the unit price, every number, and the restaurant's own name and
       currency. Renaming, repricing or deleting a dish or an option must never rewrite an old order. */
    const snap = {
      v: 2,
      rest: { ar: String(menu.name_ar||''), en: String(menu.name_en||menu.name_ar||''),
              area_ar: String(menu.area_ar||''), area_en: String(menu.area_en||''), phone: String(menu.phone||'') },
      cur: (menu.currency&&menu.currency.code)||'USD',
      dp: dp,
      sub: sub, fee: money(fee, dp), discount: money(discount, dp), total: total,
      lines: lines.map(l=>({ id:l.id, ar:l.ar, en:l.en, qty:l.qty, unit:l.price, total:money((Number(l.price)||0)*(Number(l.qty)||0), dp),
        mods:(l.mods||[]).map(x=>({ gid:x.gid, oid:x.oid, ar:x.ar, en:x.en, price:money(Number(x.price)||0, dp) })) }))
    };
    const tz = menu.tz || 'Asia/Beirut';
    const day = new Intl.DateTimeFormat('en-CA',{timeZone:tz, year:'numeric', month:'2-digit', day:'2-digit'}).format(new Date());
    const id = 'o'+rnd(8), tok = rnd(12), at = Date.now();
    /* the order number is one atomic per-restaurant per-day sequence, taken in a single statement.
       A unique index on (rest,day,no) makes a collision an error instead of a second order with
       the same number, so a lost race retries and takes the next number. */
    let no = 0, inserted = false, lastErr = null;
    for (let attempt = 0; attempt < 4 && !inserted; attempt++){
      try{
        const sq = await db.prepare('INSERT INTO order_seq(rest,day,n) VALUES(?,?,1) ON CONFLICT(rest,day) DO UPDATE SET n=n+1 RETURNING n').bind(b.rest, day).first();
        no = (sq && Number(sq.n)) || 0;
        if (!no) throw new Error('seq');
      }catch(e){
        const mx = await db.prepare('SELECT COALESCE(MAX(no),0) AS m FROM orders WHERE rest=? AND day=?').bind(b.rest, day).first();
        no = ((mx && mx.m) || 0) + 1;
      }
      try{
        const cur = (menu.currency&&menu.currency.code)||'USD';
        await db.prepare('INSERT INTO orders(id,rest,no,day,at,status,tok,name,phone,area,addr,notes,lines,total,cur,pay,paid,coupon,discount,when_at,when_asap,pay_method,pay_status,pay_amount,pay_currency,fee,fulfil) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .bind(id, b.rest, no, day, at, 'new', tok, String(b.name||'').slice(0,80), String(b.phone||'').slice(0,40),
                pickup?'':String(b.area||'').slice(0,80), pickup?'':String(b.addr||'').slice(0,300), String(b.notes||'').slice(0,200),
                JSON.stringify({ v:2, lines: lines, snap: snap }), total, cur, pay, 0, coupon, discount,
                Number(b.when_at)||0, b.when_asap===false?0:1, String(pay||'cash'),
                'unpaid', total, cur, money(fee, dp), pickup?'pickup':'delivery').run();
        inserted = true;
      }catch(e){ lastErr = e; }
    }
    if (!inserted) return J({error:'busy', detail:String(lastErr && lastErr.message || '').slice(0,120)}, 503, req);
    let pr = null;
    try{
      const vk = await vapidKeys(db);
      pr = await pushToRest(db, vk, b.rest, {
        title: 'طلب جديد #'+no,
        body: (String(b.name||'')||'زبون')+' · '+lines.reduce((a,l)=>a+l.qty,0)+' صنف · '+total+' '+((menu.currency&&menu.currency.code)||''),
        no: no, id: id, url: '/?r='+encodeURIComponent(b.rest)+'&v=admin&tab=orders'
      });
    }catch(e){}
    return J({ok:true, id, tok, no, at, total, day, pay, paid:0, coupon, discount, sub, fee, push: pr}, 200, req);
  }
  const om = p.match(/^\/orders\/([a-z0-9]{4,40})$/);
  if (om && m === 'DELETE'){
    const s = await authStaff(db, req); if (!s) return J({error:'auth'}, 401, req);
    const r = await db.prepare('DELETE FROM orders WHERE id=? AND rest=?').bind(om[1], s.rest).run();
    if (!r.meta || !r.meta.changes) return J({error:'notfound'}, 404, req);
    return J({ok:true, id:om[1], deleted:true}, 200, req);
  }
  if (om && m === 'PATCH'){
    const s = await authStaff(db, req); if (!s) return J({error:'auth'}, 401, req);
    const b = await req.json().catch(()=>null);
    if (b && b.paid !== undefined){
      const paid = b.paid ? 1 : 0;
      const at = Date.now(), by = paid ? String(s.role || 'staff') : '';
      const r2 = await db.prepare('UPDATE orders SET paid=?, paid_by=?, paid_at=? WHERE id=? AND rest=?')
        .bind(paid, by, paid ? at : null, om[1], s.rest).run();
      if (!r2.meta || !r2.meta.changes) return J({error:'notfound'}, 404, req);
      return J({ok:true, id:om[1], paid, paid_by:by, paid_at:paid ? at : null, at}, 200, req);
    }
    const st = b && b.status;
    if (!STATUS.includes(st)) return J({error:'status'}, 400, req);
    const reason = st === 'canceled' ? String((b && b.reason) || '').slice(0, 160) : null;
    let r;
    try {
      r = await db.prepare('UPDATE orders SET status=?, cancel_reason=? WHERE id=? AND rest=?')
        .bind(st, reason, om[1], s.rest).run();
    } catch (e) {
      r = await db.prepare('UPDATE orders SET status=? WHERE id=? AND rest=?').bind(st, om[1], s.rest).run();
    }
    if (!r.meta || !r.meta.changes) return J({error:'notfound'}, 404, req);
    return J({ok:true, id:om[1], status:st, at:Date.now()}, 200, req);
  }
  if (om && m === 'GET'){
    const tok = u.searchParams.get('tok') || '';
    if (!tok) return J({error:'auth'}, 401, req);
    let r;
    try { r = await db.prepare('SELECT id,rest,no,day,at,status,total,cur,pay,paid,lines,coupon,discount,when_at,when_asap,pay_method,pay_status,pay_amount,pay_currency,fee,fulfil,pay_provider,pay_ref,pay_id FROM orders WHERE id=? AND tok=?').bind(om[1], tok).first(); }
    catch(e){ r = await db.prepare('SELECT id,rest,no,day,at,status,total,cur,pay,paid,lines,coupon,discount,when_at,when_asap,pay_method,pay_status,pay_amount,pay_currency,fee,pay_provider,pay_ref,pay_id FROM orders WHERE id=? AND tok=?').bind(om[1], tok).first(); }
    if (!r) return J({error:'auth'}, 401, req);
    /* the customer sees what they ordered; never the phone, the address or the note */
    { const u=unpackLines(r.lines); r.lines=u.lines; r.snap=u.snap }
    /* the tracking page prints the same three numbers the receipt does: the lines added up,
       the menu's delivery fee, and the discount stored with the order */
    /* what was charged is read from the order itself: the menu can change after the order,
       and an old order must never show a total it never cost */
    const sub = Math.round((r.lines||[]).reduce((a,l)=>a+(Number(l.price)||0)*(Number(l.qty)||0),0)*100)/100;
    r.sub = sub; r.fee = Number(r.fee)||0; r.discount = Number(r.discount)||0;
    return J({order:r}, 200, req);
  }
  /* ---- an owner proves a payment method before a customer can pick it ----
     card and Apple Pay stay hidden until a charge on that method came back captured on the
     restaurant's own account. A verification charge is one unit of the restaurant's currency, paid
     by the owner with their own card and refundable from the provider's dashboard. The sandbox run
     is the same call on test credentials: it never sets a flag, never touches an order, and never
     reaches a customer. */
  if (p === '/payprovider/verify' && m === 'POST'){
    const s = await authStaff(db, req); if (!s) return J({error:'auth'}, 401, req);
    if (s.role !== 'owner') return J({error:'forbidden'}, 403, req);
    await ensurePayCols(db);
    const b = await req.json().catch(()=>null) || {};
    const sandbox = !!b.sandbox;
    const method = (String(b.method||'') === 'apple') ? 'apple' : 'card';
    const prov = await db.prepare("SELECT mode,key_id,nonce,cipher FROM pay_providers WHERE rest=? AND provider='tap'").bind(s.rest).first();
    if (!prov || !prov.key_id || !prov.cipher) return J({error:'nokey'}, 409, req);
    const live = (prov.mode||'test') === 'live';
    /* test credentials prove the wiring, live credentials prove the account: never mixed */
    if (sandbox && live) return J({error:'livekey'}, 409, req);
    if (!sandbox && !live) return J({error:'testkey'}, 409, req);
    const secret = await openSecret(env, prov.nonce, prov.cipher);
    if (!secret) return J({error:'unseal'}, 503, req);
    let cur = '';
    try{ const mr = await db.prepare('SELECT json FROM menus WHERE rest=?').bind(s.rest).first();
      const mj = mr ? JSON.parse(mr.json) : {}; cur = String((mj.currency && mj.currency.code) || '').toUpperCase(); }catch(e){}
    if (!cur) return J({error:'currency'}, 409, req);
    const origin = new URL(req.url).origin;
    const payload = {
      amount: 1,
      currency: cur,
      customer_initiated: true,
      threeDSecure: true,
      save_card: false,
      description: sandbox ? 'Sofra test checkout' : ('Sofra verification - ' + method),
      reference: {order: sandbox ? 'test' : 'verify'},
      metadata: {rest: String(s.rest), verify: sandbox ? 'sandbox' : method},
      source: {id: 'src_all'},
      redirect: {url: origin + '/?v=admin&payverify=' + (sandbox ? 'sandbox' : method)},
      post: {url: origin + '/api/payments/webhook/tap?rest=' + encodeURIComponent(s.rest)}
    };
    const base = (env && env.TAP_BASE) ? String(env.TAP_BASE) : (live ? 'https://api.tap.company' : 'https://api-sandbox.tap.company');
    let resp = null, txt = '';
    try {
      resp = await fetch(base + '/v2/charges/', {method:'POST', headers:{authorization:'Bearer '+secret, 'content-type':'application/json', accept:'application/json', lang_code:'ar'}, body: JSON.stringify(payload)});
      txt = await resp.text();
    } catch(e){ return J({error:'network'}, 502, req); }
    let chg = {}; try { chg = JSON.parse(txt) } catch(e){}
    const redirect = chg && chg.transaction && chg.transaction.url;
    if (!(resp.status >= 200 && resp.status < 300) || !chg.id || !redirect){
      return J({error:'provider', status: resp.status, sample: String(txt).slice(0,240)}, 200, req);
    }
    return J({ok:true, url:String(redirect), id:String(chg.id), amount:1, currency:cur, sandbox:sandbox, method:method}, 200, req);
  }
  /* ---- a customer pays online: the restaurant's own account takes the money, never Sofra ---- */
  if (p === '/payments/start' && m === 'POST'){
    const b = await req.json().catch(()=>null) || {};
    const id = String(b.id||''), tok = String(b.tok||'');
    if (!id || !tok) return J({error:'bad'}, 400, req);
    await ensurePayCols(db);
    const o = await db.prepare('SELECT id,rest,no,status,total,cur,pay,pay_method,paid,pay_status FROM orders WHERE id=? AND tok=?').bind(id, tok).first().catch(()=>null);
    if (!o) return J({error:'auth'}, 401, req);
    if (o.paid) return J({error:'paid'}, 409, req);
    if (o.status === 'canceled') return J({error:'canceled'}, 409, req);
    const prov = await db.prepare("SELECT mode,key_id,nonce,cipher,card_ok,apple_ok FROM pay_providers WHERE rest=? AND provider='tap'").bind(o.rest).first().catch(()=>null);
    if (!prov || !prov.cipher || !prov.key_id) return J({error:'noprovider'}, 409, req);
    /* a test key never takes a customer's money, so it never starts a charge either */
    if ((prov.mode||'test') !== 'live') return J({error:'testmode'}, 409, req);
    const method = String(o.pay_method || o.pay || '');
    if (method !== 'card' && method !== 'apple') return J({error:'method'}, 409, req);
    /* a method the provider has not proved stays off, whatever the page had cached */
    if (!(method === 'apple' ? prov.apple_ok : prov.card_ok)) return J({error:'unverified'}, 409, req);
    const secret = await openSecret(env, prov.nonce, prov.cipher);
    if (!secret) return J({error:'unseal'}, 503, req);
    /* charge in the order's own currency, at that currency's decimals, and only if the account can take it */
    const cur = String(o.cur||'').toUpperCase();
    if (!cur) return J({error:'currency'}, 409, req);
    const dp = CURDP[cur] != null ? CURDP[cur] : 2;
    const amount = Math.round(Number(o.total||0) * Math.pow(10,dp)) / Math.pow(10,dp);
    const origin = new URL(req.url).origin;
    const payload = {
      amount: amount,
      currency: cur,
      customer_initiated: true,
      threeDSecure: true,
      save_card: false,
      description: 'Sofra order #' + String(o.no||''),
      reference: {order: String(o.id)},
      metadata: {rest: String(o.rest), order: String(o.id)},
      /* the hosted page shows what the restaurant's own account has enabled, Apple Pay included */
      source: {id: 'src_all'},
      redirect: {url: origin + '/?r=' + encodeURIComponent(o.rest) + '&o=' + encodeURIComponent(o.id) + '&t=' + encodeURIComponent(tok) + '&pay=return'},
      post: {url: origin + '/api/payments/webhook/tap?rest=' + encodeURIComponent(o.rest)}
    };
    const base = (env && env.TAP_BASE) ? String(env.TAP_BASE) : 'https://api.tap.company';
    let resp = null, txt = '';
    try {
      resp = await fetch(base + '/v2/charges/', {method:'POST', headers:{authorization:'Bearer '+secret, 'content-type':'application/json', accept:'application/json', lang_code:'ar'}, body: JSON.stringify(payload)});
      txt = await resp.text();
    } catch(e){ return J({error:'network'}, 502, req); }
    let chg = {}; try { chg = JSON.parse(txt) } catch(e){}
    const redirect = chg && chg.transaction && chg.transaction.url;
    if (!(resp.status >= 200 && resp.status < 300) || !chg.id || !redirect){
      return J({error:'provider', status: resp.status, sample: String(txt).slice(0,240)}, 200, req);
    }
    /* the account reference is Tap's merchant id when it answers with one, else its gateway reference */
    const accountRef = String((chg.merchant && chg.merchant.id) || (chg.reference && chg.reference.gateway) || '');
    await db.prepare("UPDATE orders SET pay_provider='tap', pay_ref=?, pay_id=?, pay_method=?, pay_status='pending', pay_amount=?, pay_currency=? WHERE id=? AND tok=?")
      .bind(accountRef, String(chg.id), method, amount, cur, o.id, tok).run();
    return J({ok:true, url:String(redirect), id:String(chg.id), amount:amount, currency:cur}, 200, req);
  }
  /* ---- the provider tells us the money arrived. Signed, idempotent, and it never trusts the caller ---- */
  if (p === '/payments/webhook/tap' && m === 'POST'){
    const rest = String(new URL(req.url).searchParams.get('rest') || '');
    const raw = await req.text();
    const got = String(req.headers.get('hashstring') || '');
    if (!rest || !got) return J({error:'unsigned'}, 401, req);
    let body = {}; try { body = JSON.parse(raw) } catch(e){ return J({error:'json'}, 400, req); }
    await ensurePayCols(db);
    const prov = await db.prepare("SELECT mode,key_id,nonce,cipher FROM pay_providers WHERE rest=? AND provider='tap'").bind(rest).first().catch(()=>null);
    if (!prov || !prov.cipher) return J({error:'noprovider'}, 401, req);
    const secret = await openSecret(env, prov.nonce, prov.cipher);
    if (!secret) return J({error:'unseal'}, 503, req);
    const chgId = String(body.id||'');
    const cur = String(body.currency||'').toUpperCase();
    const dp = CURDP[cur] != null ? CURDP[cur] : 2;
    const gwRef = String((body.reference && body.reference.gateway) || '');
    const payRef = String((body.reference && body.reference.payment) || '');
    const status = String(body.status||'');
    const created = String((body.transaction && body.transaction.created) || '');
    const hkey = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
    const sign = async v => bufToHex(await crypto.subtle.sign('HMAC', hkey, new TextEncoder().encode(v)));
    /* Tap hashes the amount as it sends it; the same charge can arrive with 38 or 38.00, so both forms are checked */
    const forms = [String(body.amount == null ? '' : body.amount), (Number(body.amount)||0).toFixed(dp)];
    let valid = false;
    for (const amt of forms){
      const candidate = await sign('x_id'+chgId+'x_amount'+amt+'x_currency'+cur+'x_gateway_reference'+gwRef+'x_payment_reference'+payRef+'x_status'+status+'x_created'+created);
      if (candidate.length === got.length && candidate === got) { valid = true; break; }
    }
    if (!valid) return J({error:'signature'}, 401, req);
    /* a verification or sandbox charge is not an order: it only decides whether a method may be offered */
    const meta = (body.metadata && typeof body.metadata === 'object') ? body.metadata : {};
    if (meta.verify){
      const st = String(body.status||'').toUpperCase();
      const viaApple = /apple/i.test(String((body.source && (body.source.payment_type || body.source.id)) || ''));
      if (meta.verify === 'sandbox'){
        await db.prepare("UPDATE pay_providers SET test_status=?, test_at=? WHERE rest=? AND provider='tap'").bind(st ? st.toLowerCase() : 'unknown', Date.now(), rest).run();
        return J({ok:true, sandbox:true, status:st}, 200, req);
      }
      /* only a captured charge on live keys turns a method on, and only for the method that paid */
      if (st !== 'CAPTURED') return J({ok:false, why:'notcaptured', status:st}, 200, req);
      if ((prov.mode||'test') !== 'live') return J({ok:false, why:'testkey'}, 200, req);
      await db.prepare("UPDATE pay_providers SET " + (viaApple ? 'apple_ok' : 'card_ok') + "=1 WHERE rest=? AND provider='tap'").bind(rest).run();
      return J({ok:true, verified: viaApple ? 'apple' : 'card', status:st}, 200, req);
    }
    const orderId = String((body.metadata && body.metadata.order) || '');
    const row = await db.prepare('SELECT id,rest,total,cur,paid,pay_status,pay_id FROM orders WHERE id=? AND rest=?').bind(orderId, rest).first().catch(()=>null);
    if (!row) return J({error:'order'}, 404, req);
    /* the same call twice changes nothing, and a settled order is never rewritten by another charge */
    if (row.paid) return J({ok:true, paid:true, dup:true}, 200, req);
    const paidNow = (status === 'CAPTURED');
    /* what arrived has to be what the order costs: a signed call for another amount is recorded, never settled */
    const sameMoney = (String(row.cur||'').toUpperCase() === cur) && (Number(Number(body.amount).toFixed(dp)) === Number(Number(row.total||0).toFixed(dp)));
    const payMethod = /apple/i.test(String((body.source && (body.source.payment_type || body.source.id)) || '')) ? 'apple' : 'card';
    if (paidNow && !sameMoney){
      await db.prepare("UPDATE orders SET pay_provider='tap', pay_id=?, pay_status='mismatch', pay_amount=?, pay_currency=? WHERE id=?")
        .bind(chgId, Number(body.amount)||0, cur, row.id).run();
      return J({ok:false, why:'amount', order:String(row.id)}, 200, req);
    }
    await db.prepare("UPDATE orders SET pay_provider='tap', pay_id=?, pay_ref=?, pay_method=?, pay_status=?, pay_amount=?, pay_currency=?, paid=?, paid_at=?, paid_by=? WHERE id=?")
      .bind(chgId, gwRef, payMethod, paidNow ? 'paid' : (status === 'AUTHORIZED' ? 'authorized' : (status === 'DECLINED' || status === 'FAILED' || status === 'CANCELLED' ? 'failed' : 'pending')),
            Number(body.amount)||0, cur, paidNow ? 1 : 0, paidNow ? Date.now() : null, paidNow ? 'tap' : null, row.id).run();
    return J({ok:true, paid:paidNow, order:String(row.id), status:status}, 200, req);
  }
  return J({error:'notfound'}, 404, req);
}

export { handle, J, cors };
