/* Background worker: saves Reddit videos for the content scripts (they can't call chrome.downloads),
   and runs settings sync (sync.js). */
'use strict';
if (typeof importScripts === 'function') {
  try { importScripts('settings.js', 'sync.js'); } catch (e) { console.error('Reddit Flex: settings sync did not load', e); }
}

// Only Reddit's own media hosts, over https. Anything else a page could slip into a message is refused.
const HOSTS = ['packaged-media.redd.it', 'v.redd.it'];
const IMAGE_HOSTS = ['i.redd.it', 'preview.redd.it', 'external-preview.redd.it'];
const EXTS = ['mp4', 'jpg', 'jpeg', 'png', 'gif', 'webp'];
const PAGES = ['www.reddit.com', 'reddit.com', 'sh.reddit.com'];

function videoUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  return url.protocol === 'https:' && HOSTS.includes(url.hostname) && !url.port && !url.username && !url.password ? url.href : null;
}

function mediaUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  const allowed = HOSTS.includes(url.hostname) || IMAGE_HOSTS.includes(url.hostname);
  return url.protocol === 'https:' && allowed && !url.port && !url.username && !url.password ? url.href : null;
}

// Windows forbids <>:"/\|?* and control characters, trailing dots or spaces, and device names like
// CON; Chrome refuses a name starting with a dot. Keep it short (whole characters, not half an emoji).
function safeName(raw, ext = 'mp4') {
  const e = EXTS.includes(String(ext || '').toLowerCase()) ? String(ext).toLowerCase() : 'mp4';
  let name = String(raw || '').normalize('NFC')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
  const strip = new RegExp(`\\.${e}$`, 'i');
  name = Array.from(name).slice(0, 120).join('').replace(strip, '').replace(/^[. ]+|[. ]+$/g, '');
  // "NUL.clip" is as reserved as "NUL".
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `reddit ${name}`;
  return `${name || (e === 'mp4' ? 'reddit video' : 'reddit image')}.${e}`;
}

function fromReddit(sender) {
  if (sender.id !== chrome.runtime.id || !sender.tab?.url) return false;
  try { return PAGES.includes(new URL(sender.tab.url).hostname); } catch { return false; }
}

// Returns true when the reply comes later (chrome.runtime.onMessage's contract).
function onMessage(msg, sender, reply, downloads = chrome.downloads) {
  if (msg?.type !== 'rf-download') return false;
  const url = mediaUrl(msg.url);
  if (!fromReddit(sender) || !url) { reply({ok: false, error: 'Not a Reddit video'}); return false; }
  const parsed = new URL(url);
  const urlExt = parsed.pathname.match(/\.(jpe?g|png|gif|webp|mp4)$/i)?.[1]?.toLowerCase();
  const ext = EXTS.includes(String(msg.ext || '').toLowerCase()) ? String(msg.ext).toLowerCase()
    : IMAGE_HOSTS.includes(parsed.hostname) ? (urlExt || 'jpg') : 'mp4';
  downloads.download({url, filename: safeName(msg.filename, ext), conflictAction: 'uniquify'})
    .then(id => reply({ok: true, id}), e => reply({ok: false, error: e?.message || 'Download failed'}));
  return true;
}

// Downloads here; settings saves and sync on/off to sync.js (when it started: without it, pages
// get no answer and save on their own).
function route(msg, sender, reply, settingsSync, downloads) {
  if (msg?.type === 'rf-download') return onMessage(msg, sender, reply, downloads);
  return settingsSync ? settingsSync.onMessage(msg, sender, reply) : false;
}

if (globalThis.chrome?.runtime?.onMessage) {
  let settingsSync = null;
  try { settingsSync = globalThis.RedditFlexSync.start(chrome); } catch (e) { console.error('Reddit Flex: settings sync did not start', e); }
  chrome.runtime.onMessage.addListener((msg, sender, reply) => route(msg, sender, reply, settingsSync));
}

globalThis.RedditFlexBackground = {videoUrl, mediaUrl, safeName, fromReddit, onMessage, route}; // for the test harness
