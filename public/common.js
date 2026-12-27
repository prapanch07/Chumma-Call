// Shared by the dashboard pages.
// The call server (Cloudflare Worker). On the Pages copy of the site the API is cross-origin;
// on the Worker's own address (and `wrangler dev`) it is same-origin.
const WORKER_URL = 'https://chummacall.prapanchappuse789.workers.dev';
const API = /\.pages\.dev$/.test(location.hostname) ? WORKER_URL : '';

const $ = (id) => document.getElementById(id);

const store = {
  get(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

/** Authorization header for the optional access password (DASHBOARD_TOKEN). */
function authHeaders(token) {
  return token ? { Authorization: 'Bearer ' + token } : {};
}

/** Show a message in the page's #status line ('ok', 'err' or plain). */
function setStatus(text, kind) {
  $('status').textContent = text;
  $('status').className = kind || '';
}

/** 83 → "1 min 23 s". */
function formatDuration(sec) {
  const m = Math.floor(sec / 60), s = sec % 60;
  return m ? `${m} min ${s} s` : `${s} s`;
}

/** Wire a password field's Show/Hide button. */
function wireToggle(inputId, buttonId) {
  $(buttonId).addEventListener('click', () => {
    const t = $(inputId); const show = t.type === 'password';
    t.type = show ? 'text' : 'password';
    $(buttonId).textContent = show ? 'Hide' : 'Show';
  });
}
