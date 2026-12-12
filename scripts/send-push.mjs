/**
 * Sender for car-office-app push notifications.
 * Runs on a GitHub Actions schedule. Reads app_data through the push_rpc
 * Supabase function (secret-checked), computes what is due, sends Web Push
 * with VAPID, and stores its own dedupe state back through the same RPC.
 */
import webpush from 'web-push';

const SB = process.env.SB_URL || 'https://djcplrbggktbskpkydgl.supabase.co';
const SB_KEY = 'sb_publishable_EtZSQCnTGjhDOT_K6pYrkA_oXtV4Sn-';
const SECRET = process.env.PUSH_SECRET || '';
const TEST = String(process.env.TEST || 'false').toLowerCase() === 'true';
const DRY = String(process.env.DRY || 'false').toLowerCase() === 'true';
const TZ = 'Africa/Cairo';

if (!SECRET) { console.error('missing PUSH_SECRET'); process.exit(1); }

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' });
const today = dayFmt.format(new Date());
const hour = Number(hourFmt.format(new Date()));
const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const diffDays = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);
/** Same day one calendar month earlier, clamped to the last day of a shorter month. */
const minusMonth = (iso) => {
  const p = String(iso || '').split('-').map(Number);
  if (p.length !== 3 || !p[0] || !p[1] || !p[2]) return iso;
  const y = p[1] === 1 ? p[0] - 1 : p[0], m = p[1] === 1 ? 12 : p[1] - 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return y + '-' + String(m).padStart(2, '0') + '-' + String(Math.min(p[2], last)).padStart(2, '0');
};
const tomorrow = addDays(today, 1);

const num = v => Number(v) || 0;
const cDays = c => Math.max(1, diffDays(c.start, c.end));
const cTotal = c => cDays(c) * num(c.rate) - num(c.discount) + num(c.extra);
const cPaid = c => (c.payments || []).reduce((s, p) => s + num(p.amount), 0);
const cRem = c => cTotal(c) - cPaid(c);

async function rpc(action, payload) {
  const r = await fetch(SB + '/rest/v1/rpc/push_rpc', {
    method: 'POST',
    headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_secret: SECRET, p_action: action, p_payload: payload || null }),
  });
  const t = await r.text();
  if (!r.ok) throw new Error('rpc ' + action + ' ' + r.status + ': ' + t.slice(0, 300));
  return JSON.parse(t);
}

function helpers(data) {
  const clients = data.clients || [];
  const cars = [...(data.cars || []), ...(data.extcars || [])];
  const cur = (data.settings && data.settings.currency) || 'ج.م';
  return {
    name: id => (clients.find(x => x.id === id) || {}).name || 'عميل',
    car: id => { const c = cars.find(x => x.id === id); return c ? ((c.brand || '') + ' ' + (c.model || '')).trim() || 'سيارة' : 'سيارة'; },
    money: n => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 0 }) + ' ' + cur,
  };
}

/** One morning digest: returns {title, body, tag} or null. */
function buildDaily(data) {
  const h = helpers(data);
  const cs = (data.contracts || []).filter(c => !c.demo && c.status !== 'cancelled');
  const active = cs.filter(c => c.status === 'active');
  const overdue = active.filter(c => c.end && c.end < today).sort((a, b) => a.end.localeCompare(b.end));
  const dueToday = active.filter(c => c.end === today);
  const dueTomorrow = active.filter(c => c.end === tomorrow);
  const outToday = active.filter(c => c.start === today);
  const owed = cs.filter(c => cRem(c) > 0.5);
  const owedTotal = owed.reduce((s, c) => s + Math.max(0, cRem(c)), 0);

  const list = (arr, f) => {
    const shown = arr.slice(0, 2).map(f).join('، ');
    return arr.length > 2 ? shown + ' و' + (arr.length - 2) + ' كمان' : shown;
  };
  const lines = [];
  if (overdue.length) lines.push('متأخر عن التسليم: ' + list(overdue, c => 'عقد #' + c.no + ' (' + h.name(c.clientId) + ')'));
  if (dueToday.length) lines.push('بينتهي النهارده: ' + list(dueToday, c => 'عقد #' + c.no + ' (' + h.name(c.clientId) + ')'));
  if (dueTomorrow.length) lines.push('بينتهي بكرة: ' + list(dueTomorrow, c => 'عقد #' + c.no));
  if (outToday.length) lines.push('بيخرج النهارده: ' + list(outToday, c => h.car(c.carId) + ' — عقد #' + c.no));
  if (owedTotal > 0.5) lines.push('متبقي على العملاء ' + h.money(owedTotal));
  if (!lines.length) return null;
  let body = lines.join(' • ');
  if (body.length > 230) body = body.slice(0, 227) + '…';
  return { title: 'مكتب تأجير السيارات — النهارده', body, tag: 'daily-' + today, url: './' };
}

/** Contracts saved today that were not announced yet. */
function buildNewContracts(data, seen) {
  const h = helpers(data);
  const fresh = (data.contracts || []).filter(c => !c.demo && c.created === today && !seen.includes(c.id));
  return fresh.slice(0, 3).map(c => ({
    id: c.id,
    payload: {
      title: 'عقد جديد #' + c.no,
      body: h.car(c.carId) + ' — ' + h.name(c.clientId) + ' — ' + h.money(cTotal(c)) + (c.start ? ' — من ' + c.start + ' لـ ' + c.end : ''),
      tag: 'contract-' + c.id,
      url: './',
    },
  }));
}

const isOil = t => /زيت/.test(String(t || ''));

/** Latest oil-change record per car that carries a next odometer. */
function oilNextByCar(data) {
  const out = {};
  for (const m of (data.maint || [])) {
    if (!isOil(m.type) || !(num(m.nextKm) > 0)) continue;
    const cur = out[m.carId];
    if (!cur || String(m.date || '') > String(cur.date || '')) out[m.carId] = m;
  }
  return out;
}

/** Oil change 1,000 km before the next change, plus license and insurance one month before expiry. */
function buildUpkeep(data, sent) {
  const h = helpers(data);
  const jobs = [];
  const oil = oilNextByCar(data);
  const add = (tag, title, body) => { if (!sent.includes(tag)) jobs.push({ tag, title, body, url: './' }); };
  const nf = n => Number(n || 0).toLocaleString('en-US');
  for (const c of (data.cars || [])) {
    const label = h.car(c.id) + (c.plate ? ' (' + c.plate + ')' : '');
    const o = oil[c.id];
    if (o) {
      const km = num(c.km), next = num(o.nextKm), left = next - km;
      if (km > 0 && left <= 1000) {
        add('oil-' + c.id + '-' + next,
          left <= 0 ? 'تغيير الزيت فات ميعاده' : 'تغيير الزيت قرب',
          label + ' — العداد ' + nf(km) + ' كم، والتغيير عند ' + nf(next) + ' كم' +
          (left <= 0 ? ' (فات ' + nf(Math.abs(left)) + ' كم)' : ' (فاضل ' + nf(left) + ' كم)'));
      }
    }
    for (const pair of [['licenseExpiry', 'رخصة السيارة', 'قربت تنتهي', 'انتهت'], ['insuranceExpiry', 'التأمين', 'قرب ينتهي', 'انتهى']]) {
      const k = pair[0], name = pair[1], d = c[k];
      if (!d) continue;
      const left = diffDays(today, d);
      if (today >= minusMonth(d)) {
        add('exp-' + c.id + '-' + k + '-' + d,
          name + ' ' + (left < 0 ? pair[3] : pair[2]),
          label + ' — ' + (left < 0 ? 'انتهت في ' : 'تنتهي في ') + d + (left >= 0 ? ' (فاضل ' + left + ' يوم)' : ''));
      }
    }
  }
  return jobs;
}

async function sendOne(sub, payload, vapid) {
  try {
    const res = await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: sub.keys },
      JSON.stringify(payload),
      { TTL: 86400, urgency: 'normal', vapidDetails: vapid }
    );
    return { ok: true, status: res.statusCode, endpoint: sub.endpoint };
  } catch (e) {
    const status = e && e.statusCode;
    return { ok: false, status, endpoint: sub.endpoint, err: (e && (e.body || e.message)) ? String(e.body || e.message).slice(0, 200) : 'error' };
  }
}

const main = async () => {
  console.log('run ' + new Date().toISOString() + ' | Cairo today=' + today + ' hour=' + hour + (TEST ? ' | TEST MODE' : ''));
  const bundle = await rpc('pull', null);
  const vapid = { subject: bundle.vapid.subject, publicKey: bundle.vapid.public, privateKey: bundle.vapid.private };
  const users = bundle.users || [];
  console.log('users with subscriptions: ' + users.length);
  if (!users.length) { console.log('nothing to do'); return; }

  for (const u of users) {
    const data = u.data || {};
    const subs = Array.isArray(data.pushsubs) ? data.pushsubs.filter(s => s && s.endpoint && s.keys) : [];
    if (!subs.length && !DRY) continue;
    const state = data.pushstate && typeof data.pushstate === 'object' ? data.pushstate : {};
    const seen = Array.isArray(state.seen) ? state.seen : [];
    const sentTags = Array.isArray(state.sent) ? state.sent : [];
    const jobs = [];

    if (TEST) {
      jobs.push({ title: 'إشعار تجريبي ✓', body: 'الإشعارات شغالة على الجهاز ده. أول تنبيه حقيقي هيوصلك ٧ الصبح.', tag: 'test-' + Date.now(), url: './' });
    } else {
      const daily = buildDaily(data);
      if (daily && hour >= 7 && state.lastDaily !== today) jobs.push(daily);
      for (const n of buildNewContracts(data, seen)) jobs.push(n.payload);
      if (hour >= 8) for (const j of buildUpkeep(data, sentTags)) jobs.push(j);
    }

    if (!jobs.length) { console.log('user ' + u.user_id + ': no notifications due'); continue; }
    if (DRY) { console.log('DRY user ' + u.user_id + ' subs=' + subs.length + ' jobs=' + JSON.stringify(jobs, null, 1)); continue; }

    const dead = [];
    let sent = 0;
    for (const job of jobs) {
      for (const sub of subs) {
        const r = await sendOne(sub, job, vapid);
        if (r.ok) { sent++; console.log('sent "' + job.title + '" -> ' + String(sub.endpoint).slice(0, 55) + '… status ' + r.status); }
        else {
          console.log('failed "' + job.title + '" status ' + r.status + ' ' + (r.err || ''));
          if (r.status === 404 || r.status === 410) dead.push(sub.endpoint);
        }
      }
    }

    if (!TEST) {
      const upkeepTags = jobs.filter(j => j.tag && (j.tag.indexOf('oil-') === 0 || j.tag.indexOf('exp-') === 0)).map(j => j.tag);
      const newState = {
        lastDaily: jobs.some(j => j.tag === 'daily-' + today) ? today : (state.lastDaily || null),
        seen: [...new Set([...seen, ...(data.contracts || []).filter(c => !c.demo && c.created === today).map(c => c.id)])].slice(-200),
        sent: [...new Set([...sentTags, ...upkeepTags])].slice(-400),
        updatedAt: new Date().toISOString(),
      };
      await rpc('mark', { user_id: u.user_id, state: newState, dead: [...new Set(dead)] });
    }
    console.log('user ' + u.user_id + ': jobs=' + jobs.length + ' delivered=' + sent + ' dead=' + dead.length);
  }
};

main().catch(e => { console.error('FATAL ' + (e && e.stack || e)); process.exit(1); });
