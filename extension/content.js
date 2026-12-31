// Runs inside each AI site's iframe. The viewer page posts a prompt; this fills the
// site's input box, presses send and reports back.
const VIEWER_ORIGIN = `chrome-extension://${chrome.runtime.id}`;

// detail: a longer explanation, shown in full under the pane's title bar.
const report = (text, kind, detail) => window.parent.postMessage({ type: 'aiviewer-status', text, kind, detail }, VIEWER_ORIGIN);
const visible = el => el && el.getClientRects().length > 0;
const find = sels => {
  for (const s of sels) for (const el of document.querySelectorAll(s)) if (visible(el)) return el;
  return null;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SEND_LABEL = /^(send|submit|send message|send prompt|전송|보내기|메시지 보내기|제출)$/i;

// When the configured selectors miss (sites rename buttons), look for a send-like button in the
// composer around the input: the nearest ancestor that contains one, last match wins.
function findSendNear(input) {
  for (let el = input.parentElement, depth = 0; el && depth < 12; el = el.parentElement, depth++) {
    const buttons = [...el.querySelectorAll('button, [role="button"]')].filter(b =>
      visible(b) && SEND_LABEL.test((b.getAttribute('aria-label') || b.title || '').trim()));
    if (buttons.length) return buttons.at(-1);
  }
  return null;
}

function typeText(input, text) {
  if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  } else {
    document.execCommand('selectAll', false, null);
    if (!document.execCommand('insertText', false, text)) {
      input.textContent = text;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }
  }
}

const findInput = inSel => find(inSel) || find(['textarea', "div[contenteditable='true']"]);
const inputText = input => (input.value ?? input.innerText).trim();

function clearInput(input) {
  if ('value' in input) { typeText(input, ''); return; }
  input.focus();
  document.execCommand('selectAll', false, null);
  document.execCommand('delete', false, null);
}

// Whether a file input's accept list (e.g. "image/*,.pdf") takes this file.
const accepts = (fileInput, file) => !fileInput.accept || fileInput.accept.split(',').some(a => {
  a = a.trim().toLowerCase();
  return a === '*/*' || (a && a === file.type) || (a.endsWith('/*') && file.type.startsWith(a.slice(0, -1))) ||
    (a.startsWith('.') && file.name.toLowerCase().endsWith(a));
});
const fileInputs = () => [...document.querySelectorAll('input[type=file]')];

// Files this site is known not to take: listed under "reject" in sites.json, or missing from the
// extension list the site itself puts on its file inputs (which follows the user's plan and any site
// updates). Without such a list (e.g. only an image picker is on the page) nothing is ruled out here;
// sendPrompt checks what happened after attaching instead.
function unsupportedFiles(files, reject = []) {
  const inputs = fileInputs();
  const hasList = inputs.some(el => /(^|,)\s*\./.test(el.accept));
  return files.filter(f => reject.some(ext => f.name.toLowerCase().endsWith(ext)) ||
    (hasList && !inputs.some(el => accepts(el, f))));
}

// Paste the files into the editor as if the user pressed Ctrl+V; an editor that takes the paste
// cancels the event. Otherwise hand each file to a file input of the site that accepts it.
// Returns the files that had nowhere to go.
async function attachFiles(input, files) {
  const pack = list => {
    const data = new DataTransfer();
    list.forEach(f => data.items.add(f));
    return data;
  };
  const paste = new ClipboardEvent('paste', { clipboardData: pack(files), bubbles: true, cancelable: true });
  input.dispatchEvent(paste);
  if (paste.defaultPrevented) return [];
  let left = files;
  while (left.length) {
    // Looked up again each round: sites may re-render their inputs after taking files.
    const fileInput = fileInputs().find(el => accepts(el, left[0]));
    if (!fileInput) return left;
    const batch = fileInput.multiple ? left.filter(f => accepts(fileInput, f)) : [left[0]];
    fileInput.files = pack(batch).files;
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    left = left.filter(f => !batch.includes(f));
    if (left.length) await sleep(300);
  }
  return [];
}

// Some sites drop a file silently or only show a short-lived error, so watch what they add to the
// page after attaching: an error message, or a card with the file's name.
const UPLOAD_ERROR = new RegExp([
  'unsupported', 'not supported', "(isn't|aren't) supported", "(can't|cannot|couldn't|could not|unable to|failed to) (be )?(upload|attach|add|process|read)",
  'upload(ing)? failed', 'too large', 'network error', '네트워크 오류', '지원(하지|되지) 않', '지원 안', '(업로드|첨부|추가)할 수 없', '(업로드|첨부)하지 못', '(업로드|첨부)(에)? 실패', '올릴 수 없', '너무 (큽|커)',
].join('|'), 'i');
const isMedia = f => /^(image|video|audio)\//.test(f.type);

function watchUploads(files) {
  const added = new Set();
  const observer = new MutationObserver(records => {
    for (const r of records) for (const n of r.addedNodes) {
      const el = n.nodeType === Node.ELEMENT_NODE ? n : n.parentElement;
      if (el && !el.matches('style, script')) added.add(el);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  const clean = s => s.normalize('NFC').replace(/\s+/g, ' ');
  // Long names are often shortened on screen, so the first characters are enough.
  const shownAs = f => clean(f.name).replace(/\.[^.]*$/, '').slice(0, 8);
  return {
    stop: () => observer.disconnect(),
    // The site's own error message, if it showed one.
    error() {
      for (const el of added) {
        if (!el.isConnected || !visible(el)) continue;
        let text = clean(el.innerText || '').trim();
        const message = text.slice(0, 120);
        for (const f of files) text = text.replaceAll(clean(f.name), '');  // a name may contain "unsupported"
        if (text.length < 300 && UPLOAD_ERROR.test(text)) return message;
      }
      return null;
    },
    // Files there is no sign of. Images and videos show up as nameless thumbnails, so for
    // those any addition to the page counts.
    missing() {
      const shown = [...added].filter(el => el.isConnected).map(el => clean([
        el.textContent, ...[el, ...el.querySelectorAll('[aria-label], [title], [alt]')]
          .map(e => `${e.getAttribute('aria-label') ?? ''} ${e.title ?? ''} ${e.getAttribute('alt') ?? ''}`),
      ].join(' ')));
      return files.filter(f => (isMedia(f) ? !shown.length : !shown.some(s => s.includes(shownAs(f)))));
    },
  };
}

const names = files => files.map(f => f.name).join(', ');

async function sendPrompt(text, files, inSel, sendSel, reject) {
  stopDraftWatch();
  const input = findInput(inSel);
  if (!input) { report('입력창을 찾지 못함', 'warn'); return; }
  input.focus();
  if (text) typeText(input, text);
  else if (inputText(input)) clearInput(input);  // files only: don't send leftover text along
  if (!files.length) return pressSend(input, sendSel);

  // Whenever a file doesn't make it, leave sending to the user: the question usually depends on it.
  const refused = unsupportedFiles(files, reject);
  const accepted = files.filter(f => !refused.includes(f));
  let watch;
  if (accepted.length) {
    report('파일 올리는 중…', 'busy');
    watch = watchUploads(accepted);
    refused.push(...await attachFiles(input, accepted));
  }
  try {
    if (refused.length) {
      report('첨부 불가 · 보내지 않음', 'warn',
        `이 AI가 받지 않는 파일입니다: ${names(refused)}. 이 파일 없이 보내려면 칸 안에서 전송을 누르세요.`);
      return;
    }
    await sleep(1500);  // give the site time to start the upload (and disable its send button)
    for (let i = 0; i < 10 && !watch.error() && watch.missing().length; i++) await sleep(500);
    const missing = watch.missing();
    if (!watch.error() && missing.length) {
      report('첨부 확인 안 됨 · 보내지 않음', 'warn',
        `첨부됐는지 확인하지 못했습니다: ${names(missing)}. 이 AI가 받지 않는 파일이거나 로그인이 필요할 수 있습니다. 칸 안에서 확인하고 전송하세요.`);
      return;
    }
    await pressSend(input, sendSel, watch);
  } finally {
    watch?.stop();
  }
}

// watch: set when files were attached.
async function pressSend(input, sendSel, watch) {
  // Send buttons enable a moment after the editor sees the input, or once uploads finish.
  const tries = watch ? 600 : 30;
  let btn;
  for (let i = 0; i < tries; i++) {
    await sleep(100);
    const error = i % 5 === 0 && watch?.error();
    if (error) {
      report('첨부 실패 · 보내지 않음', 'warn', `이 AI가 파일을 받지 못했습니다: "${error}"`);
      return;
    }
    btn = find(sendSel) || findSendNear(input);
    if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
      btn.click();
      report('전송됨', 'ok');
      return;
    }
  }
  // Pressing Enter mid-upload could send the text without the files, so leave that to the user.
  if (watch) {
    report(btn ? '전송 버튼이 꺼진 상태로 남음 · 칸에서 직접 전송하세요' : '전송 버튼을 찾지 못함 · 칸에서 직접 전송하세요', 'warn');
    return;
  }
  const key = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
  input.dispatchEvent(new KeyboardEvent('keydown', key));
  input.dispatchEvent(new KeyboardEvent('keyup', key));
  report('전송됨 (Enter)', 'ok');
}

// Sites save unsent text and put it back on the next load, even text the viewer already sent. Clear
// what comes back shortly after a load, until the user types here or the viewer sends something.
// The viewer is asked first, because clearing takes the keyboard focus and it has to restore it.
const inPane = window.parent === window.top && location.ancestorOrigins?.[0] === VIEWER_ORIGIN;
// beforeinput covers text that comes without key presses (dictation, emoji panel).
const USER_INPUT = ['keydown', 'beforeinput', 'paste', 'drop', 'compositionstart'];
let draftTimer;
let clearingDraft = false;
let draftInput = [];

function onUserInput(e) {
  if (e.isTrusted && !clearingDraft) stopDraftWatch();
}
function stopDraftWatch() {
  clearInterval(draftTimer);
  draftTimer = null;
  USER_INPUT.forEach(type => removeEventListener(type, onUserInput, true));
}
function watchDraft(inSel) {
  stopDraftWatch();
  draftInput = inSel;
  USER_INPUT.forEach(type => addEventListener(type, onUserInput, true));
  let ticks = 0;
  let clears = 0;
  draftTimer = setInterval(() => {
    const input = findInput(inSel);
    if (input && inputText(input)) {
      window.parent.postMessage({ type: 'aiviewer-draft-found' }, VIEWER_ORIGIN);
      clears++;
    }
    if (++ticks >= 40 || clears >= 5) stopDraftWatch();
  }, 250);
}
function clearDraft() {
  const input = draftTimer && findInput(draftInput);  // no timer: the user or the viewer got there first
  clearingDraft = true;  // our own edit may fire beforeinput too
  if (input) clearInput(input);
  clearingDraft = false;
  window.parent.postMessage({ type: 'aiviewer-draft-cleared' }, VIEWER_ORIGIN);
}
if (inPane) window.parent.postMessage({ type: 'aiviewer-ready' }, VIEWER_ORIGIN);

window.addEventListener('message', e => {
  if (e.origin !== VIEWER_ORIGIN) return;
  const { type, id, text, files = [], input, send, reject } = e.data ?? {};
  if (type === 'aiviewer-send') sendPrompt(text, files, input, send, reject);
  else if (type === 'aiviewer-watch-draft') watchDraft(input);
  else if (type === 'aiviewer-clear-draft') clearDraft();
  else if (type === 'aiviewer-check') {
    const rejected = unsupportedFiles(files, reject).map(f => files.indexOf(f));
    window.parent.postMessage({ type: 'aiviewer-check', id, rejected }, VIEWER_ORIGIN);
  }
});

// Sign-in pages that only show an "embedding not supported" error inside a frame: when a pane lands
// on one, show the extension's notice there instead, with a button that opens a real login window.
// Checked on an interval because sites switch to these pages without reloading.
const SIGN_IN_PATHS = { 'claude.ai': /^\/(login|logout)\b/ };
if (inPane && SIGN_IN_PATHS[location.hostname]) {
  const checkSignIn = () => {
    if (SIGN_IN_PATHS[location.hostname].test(location.pathname)) location.replace(chrome.runtime.getURL('login.html?signin'));
  };
  checkSignIn();
  setInterval(checkSignIn, 1000);
}

// Cookie banners: sites store consent in SameSite=Lax cookies, which Chrome won't keep inside
// the viewer's frames, so they ask on every load. Remember the user's first answer per site
// and click the same button automatically afterwards. Only exact button labels are matched.
const CONSENT_LABELS = {
  accept: [
    'accept all', 'accept all cookies', 'allow all', 'allow all cookies',
    '모두 수락', '모두 허용', '모든 쿠키 허용', '모든 쿠키 수락', '쿠키 모두 허용', '전체 허용', '전체 수락',
  ],
  reject: [
    'reject all', 'reject all cookies', 'reject non-essential', 'decline all', 'necessary only', 'only necessary', 'essential only',
    '모두 거부', '모든 쿠키 거부', '전체 거부', '필수 쿠키만', '필수 쿠키만 허용', '필수 쿠키만 사용', '비필수 쿠키 거부',
  ],
};
const CONSENT_KEY = `consent:${location.hostname}`;
const CLICKABLE = 'button, [role="button"], a';
const consentKind = el => {
  const label = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
  return Object.keys(CONSENT_LABELS).find(kind => CONSENT_LABELS[kind].includes(label)) ?? null;
};

if (window !== window.top) {
  document.addEventListener('click', e => {
    if (!e.isTrusted) return;  // ignore our own automatic clicks
    const el = e.target.closest?.(CLICKABLE);
    const kind = el && consentKind(el);
    if (kind) chrome.storage.local.set({ [CONSENT_KEY]: kind });
  }, true);

  chrome.storage.local.get(CONSENT_KEY).then(({ [CONSENT_KEY]: kind }) => {
    if (!kind) return;
    const tryClick = () => {
      for (const el of document.querySelectorAll(CLICKABLE)) {
        if (visible(el) && consentKind(el) === kind) { el.click(); return true; }
      }
      return false;
    };
    if (tryClick()) return;
    // The banner may render late; watch for it for a while, checking at most once per frame.
    let queued = false;
    const observer = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        if (tryClick()) observer.disconnect();
      });
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 20000);
  });
}
