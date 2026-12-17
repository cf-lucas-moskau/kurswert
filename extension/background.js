// Posts what content.js read to the Kurswert server over Tailscale and shows
// on the toolbar badge how many listings the server saved today.
const SERVER = 'http://100.75.11.36:8090';

function show(today) {
  chrome.action.setBadgeBackgroundColor({ color: '#2f6f4f' });
  chrome.action.setBadgeText({ text: String(today) });
  chrome.action.setTitle({ title: `Kurswert: ${today} mobile.de listings saved today` });
}

function fail(message) {
  chrome.action.setBadgeBackgroundColor({ color: '#b3261e' });
  chrome.action.setBadgeText({ text: '!' });
  chrome.action.setTitle({ title: `Kurswert: not saved (${message})` });
}

async function call(method, body) {
  const res = await fetch(`${SERVER}/api/capture`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const reply = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(reply.error || `HTTP ${res.status}`);
  return reply;
}

chrome.runtime.onMessage.addListener((capture) => {
  call('POST', capture).then((r) => show(r.today), (e) => fail(e.message));
});

const refresh = () => call('GET').then((r) => show(r.today), (e) => fail(e.message));
chrome.runtime.onStartup.addListener(refresh);
chrome.runtime.onInstalled.addListener(refresh);
