/**
 * FIXTUREIQ ALERTS JOB
 *
 * Runs on GitHub Actions. Checks the Premier League scores (official FPL
 * data) and sends push notifications for kick-off, goals, red cards and
 * full-time to every phone that has that match as a favourite or has a
 * prediction on it, even when FixtureIQ is closed.
 *
 * GitHub's schedule is best effort: for this repo the "every 5 minutes"
 * schedule has been starting a run only every few hours. So a run doesn't
 * just check once. While a match is live, or one kicks off within
 * LOOKAHEAD_HOURS, it keeps checking (every minute during play) for up to
 * WATCH_MINUTES, then starts the next run itself so a match day is covered
 * end to end. With nothing on, it checks once and stops.
 *
 * Needs one secret: FIREBASE_SERVICE_ACCOUNT (the Firebase admin key, JSON).
 * Uses only Node 20+ built-ins (fetch, crypto); no npm install needed.
 *
 * Local test without sending anything:  DRY_RUN=1 node send-alerts.js
 * (add WATCH_MINUTES=10 to try the watch loop)
 */
const crypto = require('crypto');
const fs = require('fs');

const DRY_RUN = process.env.DRY_RUN === '1';
const PROJECT_ID = 'fixtureiq';
const DB = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const STATE_DOC = 'alertState/current';
const LOCAL_STATE_FILE = __dirname + '/.state.json'; // dry runs only

// Watch loop (see top of file). 0 = check once and exit (the old behaviour).
const WATCH_MINUTES = Number(process.env.WATCH_MINUTES || 0);
const LOOKAHEAD_HOURS = Number(process.env.LOOKAHEAD_HOURS || 6);
const LIVE_POLL_SECONDS = 60; // while a match is being played
const IDLE_POLL_SECONDS = 300; // while only waiting for a kick-off
const HT_STILL_MIN = 5; // minutes stuck at 45+ before calling it half-time (covers stoppage time)
const PHONES_REFRESH_MS = 10 * 60e3; // pick up newly favourited matches
const TOKEN_REFRESH_MS = 45 * 60e3; // Google tokens last an hour

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Don't let one slow request stall the whole run
const fetchT = (url, opts = {}) => fetch(url, { ...opts, signal: AbortSignal.timeout(30000) });

// ==================== GOOGLE SIGN-IN (service account) ====================
async function getAccessToken() {
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
  const res = await fetchT('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${unsigned}.${signature}`,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Google sign-in failed: ${JSON.stringify(data)}`);
  return data.access_token;
}

// ==================== FIRESTORE ====================
function fromValue(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromValue);
  if ('mapValue' in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, fromValue(x)]));
  return null;
}

async function db(token, method, path, body) {
  const res = await fetchT(`${DB}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Firestore ${method} ${path} failed: ${JSON.stringify(data)}`);
  return data;
}

async function loadPhones(token) {
  const phones = [];
  let pageToken = '';
  do {
    const data = await db(token, 'GET', `pushTokens?pageSize=300${pageToken ? `&pageToken=${pageToken}` : ''}`);
    for (const d of data?.documents || []) {
      const f = Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, fromValue(v)]));
      if (f.token && f.liveAlerts !== false) phones.push({ uid: d.name.split('/').pop(), ...f });
    }
    pageToken = data?.nextPageToken || '';
  } while (pageToken);
  return phones;
}

async function loadState(token) {
  if (DRY_RUN) return fs.existsSync(LOCAL_STATE_FILE) ? JSON.parse(fs.readFileSync(LOCAL_STATE_FILE, 'utf8')) : null;
  const doc = await db(token, 'GET', STATE_DOC);
  return doc ? JSON.parse(fromValue(doc.fields.json) || 'null') : null;
}

async function saveState(token, state) {
  if (DRY_RUN) return fs.writeFileSync(LOCAL_STATE_FILE, JSON.stringify(state));
  await db(token, 'PATCH', STATE_DOC, { fields: { json: { stringValue: JSON.stringify(state) } } });
}

// ==================== FPL DATA ====================
// FPL goes offline for updates (often overnight and between gameweeks).
// Errors from here are marked so the run can end quietly instead of failing.
class FplUnavailable extends Error {}
async function loadFpl() {
  let boot, fixtures;
  try {
    [boot, fixtures] = await Promise.all([
      fetchT('https://fantasy.premierleague.com/api/bootstrap-static/').then((r) => r.json()),
      fetchT('https://fantasy.premierleague.com/api/fixtures/').then((r) => r.json()),
    ]);
    if (!boot?.teams || !Array.isArray(fixtures)) throw new Error('unexpected reply');
  } catch (e) {
    throw new FplUnavailable(`FPL unavailable: ${e?.message || e}`);
  }
  const teams = Object.fromEntries(boot.teams.map((t) => [t.id, t.name]));
  const players = Object.fromEntries(boot.elements.map((p) => [p.id, p.web_name]));
  return { teams, players, fixtures };
}

// Goal scorers so far: { elementId: goals } for each side (own goals count for the other side)
function scorers(f) {
  const out = { h: {}, a: {} };
  const add = (side, el, n) => { out[side][el] = (out[side][el] || 0) + n; };
  for (const s of f.stats || []) {
    if (s.identifier === 'goals_scored') {
      s.h.forEach((x) => add('h', x.element, x.value));
      s.a.forEach((x) => add('a', x.element, x.value));
    }
    if (s.identifier === 'own_goals') {
      s.h.forEach((x) => add('a', `og${x.element}`, x.value));
      s.a.forEach((x) => add('h', `og${x.element}`, x.value));
    }
  }
  return out;
}

// Red cards so far: { elementId: count } for each side
function redCards(f) {
  const out = { h: {}, a: {} };
  const s = (f.stats || []).find((x) => x.identifier === 'red_cards');
  if (s) {
    s.h.forEach((x) => { out.h[x.element] = x.value; });
    s.a.forEach((x) => { out.a[x.element] = x.value; });
  }
  return out;
}

// What changed in one fixture since the last check -> list of alerts.
// `late` = the last check was long ago, so in-play alerts would be stale.
function eventsFor(f, before, teams, players, late = false, snap = null, nowMs = Date.now()) {
  const home = teams[f.team_h];
  const away = teams[f.team_a];
  const h = f.team_h_score ?? 0;
  const a = f.team_a_score ?? 0;
  const score = `${home} ${h}-${a} ${away}`;
  const events = [];
  const name = (el) => String(el).startsWith('og') ? `${players[String(el).slice(2)] || 'Unknown'} (own goal)` : (players[el] || null);

  if (f.started && !before.started && !late) {
    events.push({ key: 'ko', title: 'Kick-off', body: `${home} v ${away} is underway.` });
  }

  if (f.started && !late) {
    const reds = redCards(f);
    for (const [side, team] of [['h', home], ['a', away]]) {
      for (const [el, n] of Object.entries(reds[side])) {
        if (n > (before.reds?.[side]?.[el] || 0)) {
          events.push({
            key: `r${side}${el}`,
            title: `Red card for ${team}`,
            body: `${players[el] || 'A player'} is sent off. ${score}`,
          });
        }
      }
    }
  }

  if (f.started && !late) {
    const now = scorers(f);
    for (const [side, team, count, prev] of [['h', home, h, before.h ?? 0], ['a', away, a, before.a ?? 0]]) {
      if (count > prev) {
        // Name the new scorer(s) when FPL has them already
        const newNames = [];
        for (const [el, n] of Object.entries(now[side])) {
          const was = before.scorers?.[side]?.[el] || 0;
          for (let i = was; i < n; i++) { const nm = name(el); if (nm) newNames.push(nm); }
        }
        const goals = count - prev;
        events.push({
          key: `g${side}${count}`,
          title: goals > 1 ? `${goals} goals for ${team}` : `Goal for ${team}`,
          body: `${score}${newNames.length ? ` (${newNames.join(', ')})` : ''}`,
        });
      }
    }
  }

  // FPL marks a game finished_provisional at the whistle, finished once confirmed
  const ended = f.finished_provisional || f.finished;

  // Half-time and second half. FPL has no half-time flag, only the minutes
  // played (which stop at 45 for the break). So: half-time once the minutes
  // have sat at 45+ for HT_STILL_MIN, at least 47 min after kick-off; second
  // half once they move on again. `snap` carries what was sent to next time.
  if (snap && f.started && !ended) {
    const mins = f.minutes || 0;
    const sinceKo = nowMs - new Date(f.kickoff_time).getTime();
    if (late) {
      // Missed it: just catch the flags up quietly
      if (mins >= 45) snap.ht = true;
      if (mins > 45) snap.sh = true;
    } else if (!snap.ht && mins >= 45 && nowMs - snap.mSince >= HT_STILL_MIN * 60e3 && sinceKo >= 47 * 60e3) {
      events.push({ key: 'ht', title: 'Half-time', body: score });
      snap.ht = true;
      snap.htMin = mins;
    } else if (snap.ht && !snap.sh && mins > (snap.htMin ?? 45)) {
      events.push({ key: 'sh', title: 'Second half underway', body: score });
      snap.sh = true;
    } else if (!snap.ht && mins >= 60) {
      // Half-time came and went unseen (job wasn't running): skip both
      snap.ht = true;
      snap.sh = true;
    }
  }

  if (ended && !before.ended) {
    events.push({ key: 'ft', title: 'Full-time', body: `${score}. Open FixtureIQ to see how your prediction did.` });
  }
  return events;
}

// ==================== EXPO PUSH ====================
async function sendPush(messages) {
  const results = [];
  for (let i = 0; i < messages.length; i += 100) {
    const batch = messages.slice(i, i + 100);
    const res = await fetchT('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(batch),
    });
    const data = await res.json();
    (data.data || []).forEach((r, j) => results.push({ ...r, to: batch[j].to }));
  }
  return results;
}

// ==================== ONE CHECK ====================
// Compares FPL now with the saved state, sends what changed, saves the new
// state. Returns how busy things are, so the watch loop knows how long to wait.
async function checkOnce(ctx) {
  const { token, phones } = ctx;
  const [{ teams, players, fixtures }, state] = await Promise.all([loadFpl(), loadState(token)]);

  // Only fixtures from the last day or the next few hours matter
  const nowMs = Date.now();
  const pastHours = Number(process.env.PAST_HOURS || 36); // override for testing
  const relevant = fixtures.filter((f) => {
    const t = new Date(f.kickoff_time || 0).getTime();
    return t && t > nowMs - pastHours * 3600e3 && t < nowMs + LOOKAHEAD_HOURS * 3600e3;
  });

  // If the last check was long ago (GitHub skipped runs), goals and cards
  // from then are old news: just catch up quietly. Full-time still goes out.
  const late = !!state?.checkedAt && nowMs - state.checkedAt > 20 * 60e3;
  if (late) console.log(`last check was ${Math.round((nowMs - state.checkedAt) / 60e3)} min ago: skipping stale in-play alerts`);

  const newState = { checkedAt: nowMs, fixtures: {} };
  const alerts = []; // { fixtureId, title, body }
  for (const f of relevant) {
    const snap = {
      started: !!f.started,
      ended: !!(f.finished_provisional || f.finished),
      h: f.team_h_score ?? 0,
      a: f.team_a_score ?? 0,
      scorers: scorers(f),
      reds: redCards(f),
    };
    newState.fixtures[f.id] = snap;
    const before = state?.fixtures?.[f.id];

    // Minutes played, when they last changed, and half-time flags carry over
    const mins = f.minutes || 0;
    snap.m = mins;
    snap.mSince = before && before.m === mins && before.mSince ? before.mSince : nowMs;
    if (before && 'ht' in before) {
      snap.ht = !!before.ht;
      snap.sh = !!before.sh;
      if (before.htMin != null) snap.htMin = before.htMin;
    } else {
      // First sight (or state from before this feature): don't announce
      // a half-time that may already be over
      snap.ht = mins >= 45;
      snap.sh = mins > 45;
    }

    // First time we see a fixture (or the very first run): just remember it
    if (!state || !before) continue;
    for (const e of eventsFor(f, before, teams, players, late, snap, nowMs)) alerts.push({ fixtureId: f.id, ...e });
  }

  const messages = [];
  for (const alert of alerts) {
    for (const p of phones) {
      if (!(p.matchIds || []).includes(alert.fixtureId)) continue;
      messages.push({
        to: p.token,
        title: alert.title,
        body: alert.body,
        sound: 'default',
        priority: 'high',
        channelId: 'live-matches',
        data: { type: 'live', matchId: `match_${alert.fixtureId}` },
      });
    }
  }

  const stamp = new Date(nowMs).toISOString().slice(11, 16);
  console.log(`${stamp} ${relevant.length} fixtures checked, ${alerts.length} events, ${phones.length} phones, ${messages.length} notifications`);
  alerts.forEach((a) => console.log(` - [${a.fixtureId}] ${a.title}: ${a.body}`));

  if (messages.length && !DRY_RUN) {
    const results = await sendPush(messages);
    const errors = results.filter((r) => r.status === 'error');
    console.log(`sent ${results.length - errors.length}, failed ${errors.length}`);
    // Phones that uninstalled the app: forget their token
    for (const r of errors) {
      console.log('  error:', r.message, r.details?.error || '');
      if (r.details?.error === 'DeviceNotRegistered') {
        const phone = phones.find((p) => p.token === r.to);
        if (phone) await db(token, 'DELETE', `pushTokens/${phone.uid}`).catch(() => {});
      }
    }
  }

  await saveState(token, newState);

  const live = relevant.some((f) => f.started && !(f.finished_provisional || f.finished));
  const upcoming = relevant.some((f) => !f.started && new Date(f.kickoff_time).getTime() > nowMs - 30 * 60e3);
  return { live, upcoming };
}

// Start the next run of this workflow (GitHub allows a run to dispatch another)
async function startNextRun() {
  const repo = process.env.GITHUB_REPOSITORY;
  const ghToken = process.env.GITHUB_TOKEN;
  if (!repo || !ghToken || DRY_RUN) return console.log('(would start the next run now)');
  const res = await fetchT(`https://api.github.com/repos/${repo}/actions/workflows/alerts.yml/dispatches`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json' },
    body: JSON.stringify({ ref: process.env.GITHUB_REF_NAME || 'main' }),
  });
  console.log(res.ok ? 'started the next run to keep watching' : `could not start the next run: ${res.status} ${await res.text()}`);
}

// ==================== MAIN ====================
(async () => {
  const started = Date.now();
  const deadline = started + WATCH_MINUTES * 60e3;
  const ctx = { token: null, phones: [], tokenAt: 0, phonesAt: 0 };
  let failures = 0;

  for (;;) {
    let busy = { live: false, upcoming: false };
    try {
      if (!DRY_RUN && Date.now() - ctx.tokenAt > TOKEN_REFRESH_MS) {
        ctx.token = await getAccessToken();
        ctx.tokenAt = Date.now();
      }
      if (!DRY_RUN && Date.now() - ctx.phonesAt > PHONES_REFRESH_MS) {
        ctx.phones = await loadPhones(ctx.token);
        ctx.phonesAt = Date.now();
      }
      busy = await checkOnce(ctx);
      failures = 0;
    } catch (e) {
      // One bad check (FPL down, network blip) shouldn't end a match-day watch
      console.error('check failed:', e?.message || e);
      if (!WATCH_MINUTES || ++failures >= 10) {
        // FPL itself down: not our fault, and the next run (15 min) tries
        // again with the saved state, so end without a failure email
        if (e instanceof FplUnavailable) {
          console.log(`::warning::${e.message}. Stopping this run; the next one will carry on.`);
          break;
        }
        throw e;
      }
      busy = { live: true, upcoming: true };
    }

    if (!WATCH_MINUTES || !(busy.live || busy.upcoming)) break;

    const wait = (busy.live ? LIVE_POLL_SECONDS : IDLE_POLL_SECONDS) * 1000;
    if (Date.now() + wait > deadline) {
      // Out of time for this run but there's still football: hand over
      await startNextRun();
      break;
    }
    await sleep(wait);
  }
  console.log(`done after ${Math.round((Date.now() - started) / 60e3)} min`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
