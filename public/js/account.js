/**
 * The account panel in Settings: sign up, sign in, sync, sign out, and the
 * "set a new password" form a recovery link lands on.
 *
 * Kept out of app.js because it owns a self-contained state machine
 * (signed out → busy → signed in → syncing → synced/error → recovering) and
 * app.js is already the largest module in the app.
 *
 * All user-facing text goes through i18n; this file holds no literals that a
 * reader can see.
 */

import { t } from './i18n.js';
import {
  hasConfig, getUser, signIn, signUp, signOut, clearSession, onAuthChange, AuthError,
  requestPasswordReset, updatePassword, verifyRecoveryCode, takeRecoveryFailure,
  requestEmailOtp, verifyEmailOtp, getCustomEndpoint, setCustomEndpoint,
} from './auth.js';
import {
  getSyncStatus, onSyncStatus, initialSync, syncNow, scheduleSync, startSyncWatcher,
  resetSync, cancelScheduledSync,
} from './sync.js';
import { snapshotCounts } from './merge.js';
import { getSyncSnapshot, clearLocalDataOnly, exportSyncCode, importSyncCode } from './state.js';

const $ = (sel) => document.querySelector(sel);

let onDataChanged = () => {};
let onToast = () => {};
let mode = 'signin'; // 'signin' | 'signup'
/** True while the email code form replaces the sign-in form. */
let showCode = false;
/** 'recovery' | 'login' */
let codePurpose = 'recovery';

/** Map an AuthError code to a translated sentence. */
function describeAuthError(err) {
  const code = err instanceof AuthError ? err.code : 'unknown';
  if (code === 'network') return t('auth.network_hint');
  const key = `auth.${code}`;
  const message = t(key, { msg: err?.detail || err?.message || '' });
  // t() returns the key itself when the string is missing; fall back to unknown.
  return message === key ? t('auth.unknown', { msg: err?.detail || err?.message || '' }) : message;
}

function maybeOpenOfflineFallback(err) {
  if (err instanceof AuthError && err.code === 'network') {
    const box = $('#syncCodeBox');
    if (box) box.open = true;
  }
}

/** "刚刚" / "3 分钟前" — short enough to sit in a settings line. */
function relativeTime(ms) {
  if (!ms) return t('sync.never');
  const seconds = Math.round((Date.now() - ms) / 1000);
  if (seconds < 45) return t('time.justNow');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t('time.minutesAgo', { n: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t('time.hoursAgo', { n: hours });
  return t('time.daysAgo', { n: Math.round(hours / 24) });
}

function renderTopbarSync() {
  const pill = $('#topbarSync');
  if (!pill) return;
  if (!hasConfig()) {
    pill.hidden = true;
    return;
  }
  pill.hidden = false;
  const user = getUser();
  if (!user) {
    pill.textContent = t('nav.syncSignIn');
    pill.className = 'sync-pill';
    return;
  }
  const s = getSyncStatus();
  switch (s.state) {
    case 'syncing':
      pill.textContent = t('nav.syncBusy');
      pill.className = 'sync-pill is-busy';
      break;
    case 'synced':
      pill.textContent = t('nav.syncOk');
      pill.className = 'sync-pill is-ok';
      break;
    case 'offline':
      pill.textContent = t('nav.syncOffline');
      pill.className = 'sync-pill is-warn';
      break;
    case 'expired':
      pill.textContent = t('nav.syncExpired');
      pill.className = 'sync-pill is-err';
      break;
    case 'error':
      pill.textContent = t('nav.syncWarn');
      pill.className = 'sync-pill is-err';
      break;
    default:
      pill.textContent = t('nav.syncBusy');
      pill.className = 'sync-pill';
  }
}

function renderSyncStatus() {
  renderTopbarSync();
  const el = $('#syncState');
  if (!el) return;
  const s = getSyncStatus();
  const reauthBtn = $('#btnReauth');
  if (reauthBtn) reauthBtn.hidden = s.state !== 'expired';

  switch (s.state) {
    case 'syncing':
      el.textContent = t('sync.syncing');
      el.className = 'set-note';
      break;
    case 'synced': {
      const { essays, words } = snapshotCounts(getSyncSnapshot());
      el.textContent = t('sync.syncedDetail', { essays, words, when: relativeTime(s.lastSyncAt) });
      el.className = 'set-note set-note--ok';
      break;
    }
    case 'offline':
      el.textContent = t('sync.offline');
      el.className = 'set-note set-note--warn';
      break;
    case 'expired':
      el.textContent = t('sync.expired');
      el.className = 'set-note set-note--err';
      break;
    case 'error':
      el.textContent = t('sync.error', { msg: syncErrorText(s.error) });
      el.className = 'set-note set-note--err';
      break;
    default:
      el.textContent = t('sync.never');
      el.className = 'set-note';
  }
}

/** Errors raised by the sync layer are English; phrase the common ones. */
function syncErrorText(raw) {
  const text = String(raw || '');
  if (text.includes('too large')) return t('sync.tooLarge');
  return text;
}

/** Show the correct panel for the current state. */
function renderAccount() {
  const user = getUser();
  const recovering = document.body.classList.contains('is-recovering');

  const form = $('#authForm');
  if (form) form.hidden = Boolean(user) || recovering || showCode;

  const codeForm = $('#codeForm');
  if (codeForm) codeForm.hidden = Boolean(user) || recovering || !showCode;

  const signedIn = $('#accountSignedIn');
  if (signedIn) signedIn.hidden = !user || recovering;

  const reset = $('#resetForm');
  if (reset) reset.hidden = !recovering;

  const syncBtn = $('#btnSyncNow');
  if (syncBtn) syncBtn.disabled = !user;
  const outBtn = $('#btnSignOut');
  if (outBtn) outBtn.disabled = !user;
  const outClearBtn = $('#btnSignOutClear');
  if (outClearBtn) outClearBtn.disabled = !user;

  $('#btnModeSignIn')?.classList.toggle('is-active', mode === 'signin');
  $('#btnAltMode')?.classList.toggle('is-active', mode === 'signup');

  const pwdInput = $('#authPassword');
  if (pwdInput) {
    pwdInput.setAttribute('autocomplete', mode === 'signup' ? 'new-password' : 'current-password');
  }

  const submit = $('#btnSubmitAuth');
  if (submit && !submit.disabled) {
    submit.textContent = mode === 'signup' ? t('settings.signUp') : t('settings.signIn');
  }

  const codeNote = $('#codeFormNote');
  if (codeNote) {
    codeNote.textContent = codePurpose === 'login' ? t('settings.codeLoginNote') : t('settings.codeNote');
  }
  const useCodeBtn = $('#btnUseCode');
  if (useCodeBtn && !useCodeBtn.disabled) {
    useCodeBtn.textContent = codePurpose === 'login' ? t('settings.useCodeLogin') : t('settings.useCode');
  }

  const endpointInput = $('#customEndpointInput');
  if (endpointInput && document.activeElement !== endpointInput) {
    endpointInput.value = getCustomEndpoint();
  }

  if (user) {
    const name = $('#accountEmail');
    if (name) name.textContent = user.email || '';
  }
  renderSyncStatus();
}

function showAuthError(message) {
  const el = $('#authError');
  if (!el) return;
  el.textContent = message || '';
  el.hidden = !message;
}

function showAuthInfo(message) {
  const el = $('#authInfo');
  if (!el) return;
  el.textContent = message || '';
  el.hidden = !message;
}

/** Disable the submit button while a request is in flight. */
function setBusy(busy, label) {
  const btn = $('#btnSubmitAuth');
  const modeIn = $('#btnModeSignIn');
  const alt = $('#btnAltMode');
  const otp = $('#btnOtpMode');
  const forgot = $('#btnForgot');
  if (btn) {
    btn.disabled = busy;
    btn.textContent = busy ? label : (mode === 'signup' ? t('settings.signUp') : t('settings.signIn'));
  }
  if (modeIn) modeIn.disabled = busy;
  if (alt) alt.disabled = busy;
  if (otp) otp.disabled = busy;
  if (forgot) forgot.disabled = busy;
}

function clearFieldInvalid() {
  $('#authEmail')?.removeAttribute('aria-invalid');
  $('#authPassword')?.removeAttribute('aria-invalid');
}

function readCredentials() {
  const emailEl = $('#authEmail');
  const passEl = $('#authPassword');
  const email = String(emailEl?.value || '').trim();
  const password = String(passEl?.value || '');
  clearFieldInvalid();
  if (!email || !email.includes('@')) {
    emailEl?.setAttribute('aria-invalid', 'true');
    emailEl?.focus();
    showAuthError(t('auth.invalid_email'));
    return null;
  }
  if (password.length < 6) {
    passEl?.setAttribute('aria-invalid', 'true');
    passEl?.focus();
    showAuthError(t('auth.weak_password'));
    return null;
  }
  return { email, password };
}

function resetPasswordVisibility() {
  const input = $('#authPassword');
  const btn = $('#btnTogglePwd');
  if (input) input.type = 'password';
  if (btn) {
    btn.setAttribute('aria-pressed', 'false');
    btn.textContent = t('settings.showPwd');
  }
}

function togglePasswordVisibility() {
  const input = $('#authPassword');
  const btn = $('#btnTogglePwd');
  if (!input || !btn) return;
  const showing = input.type === 'text';
  input.type = showing ? 'password' : 'text';
  btn.setAttribute('aria-pressed', String(!showing));
  btn.textContent = t(showing ? 'settings.showPwd' : 'settings.hidePwd');
}

/** Shared tail of a successful sign-in: pull the cloud copy and repaint. */
async function afterConnect() {
  showAuthError('');
  showAuthInfo('');
  renderAccount();
  const result = await initialSync();
  renderSyncStatus();
  if (result.ok && result.changed) onDataChanged();
  if (!result.ok && result.status === 'error') {
    showAuthError(t('sync.error', { msg: syncErrorText(result.error) }));
  }
}

async function handleSubmit(ev) {
  ev?.preventDefault?.();
  const creds = readCredentials();
  if (!creds) return;

  showAuthInfo('');
  const label = mode === 'signup' ? t('sync.signingUp') : t('sync.signingIn');
  setBusy(true, label);
  try {
    if (mode === 'signup') {
      const { needsConfirmation } = await signUp(creds.email, creds.password);
      const input = $('#authPassword');
      if (input) input.value = '';
      resetPasswordVisibility();
      if (needsConfirmation) {
        showAuthInfo(t('account.checkEmail', { email: creds.email }));
        renderAccount();
      } else {
        await afterConnect();
      }
    } else {
      await signIn(creds.email, creds.password);
      const input = $('#authPassword');
      if (input) input.value = '';
      resetPasswordVisibility();
      await afterConnect();
    }
  } catch (err) {
    showAuthError(describeAuthError(err));
    maybeOpenOfflineFallback(err);
  } finally {
    setBusy(false);
    renderAccount();
  }
}

function setMode(nextMode) {
  if (mode === nextMode) return;
  mode = nextMode;
  clearFieldInvalid();
  showAuthError('');
  showAuthInfo('');
  renderAccount();
}

/** Toggle between "sign in" and "create an account" on the same two fields. */
function toggleMode() {
  setMode(mode === 'signup' ? 'signin' : 'signup');
}

async function handleForgot() {
  const email = String($('#authEmail')?.value || '').trim();
  if (!email) { showAuthError(t('auth.invalid_email')); return; }
  setBusy(true, t('sync.sending'));
  try {
    await requestPasswordReset(email);
    showAuthError('');
    showAuthInfo(t('account.resetSent', { email }));
  } catch (err) {
    showAuthError(describeAuthError(err));
    maybeOpenOfflineFallback(err);
  } finally {
    setBusy(false);
  }
}

function showCodeStatus(errMsg, infoMsg) {
  const err = $('#codeError');
  const info = $('#codeInfo');
  if (err) { err.textContent = errMsg || ''; err.hidden = !errMsg; }
  if (info) { info.textContent = infoMsg || ''; info.hidden = !infoMsg; }
}

/** Switch to the email-code form, keeping the address already typed. */
function showCodeForm(purpose = 'recovery') {
  codePurpose = purpose;
  showCode = true;
  const typed = String($('#authEmail')?.value || '').trim();
  const email = $('#codeEmail');
  if (email && typed && !email.value) email.value = typed;
  showAuthError('');
  showAuthInfo('');
  showCodeStatus('', '');
  renderAccount();
  if (purpose === 'login' && email?.value?.includes('@')) {
    handleSendCode();
    $('#codeValue')?.focus();
  } else if (purpose === 'login') {
    email?.focus();
  } else {
    $('#codeValue')?.focus();
  }
}

function hideCodeForm() {
  showCode = false;
  showCodeStatus('', '');
  renderAccount();
}

async function handleSendCode() {
  const email = String($('#codeEmail')?.value || '').trim();
  if (!email || !email.includes('@')) {
    showCodeStatus(t('auth.invalid_email'), '');
    $('#codeEmail')?.focus();
    return;
  }
  const btn = $('#btnSendCode');
  if (btn) { btn.disabled = true; btn.textContent = t('sync.sending'); }
  try {
    if (codePurpose === 'login') {
      await requestEmailOtp(email);
    } else {
      await requestPasswordReset(email);
    }
    showCodeStatus('', t('settings.codeSent', { email }));
  } catch (err) {
    showCodeStatus(describeAuthError(err), '');
    maybeOpenOfflineFallback(err);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('settings.sendCode'); }
  }
}

/** Exchange the mailed six-digit code for a login or recovery session. */
async function handleUseCode(ev) {
  ev?.preventDefault?.();
  const email = String($('#codeEmail')?.value || '').trim();
  const code = String($('#codeValue')?.value || '').trim();
  const fail = (message) => showCodeStatus(message, '');

  if (!email || !email.includes('@')) { fail(t('auth.invalid_email')); $('#codeEmail')?.focus(); return; }
  if (code.replace(/\D/g, '').length < 6) { fail(t('auth.bad_code')); $('#codeValue')?.focus(); return; }

  const btn = $('#btnUseCode');
  if (btn) { btn.disabled = true; btn.textContent = t('sync.checking'); }
  try {
    if (codePurpose === 'login') {
      await verifyEmailOtp(email, code);
      const input = $('#codeValue');
      if (input) input.value = '';
      showCode = false;
      showCodeStatus('', '');
      await afterConnect();
      renderAccount();
    } else {
      await verifyRecoveryCode(email, code);
      const input = $('#codeValue');
      if (input) input.value = '';
      showCode = false;
      showCodeStatus('', '');
      document.body.classList.add('is-recovering');
      showAuthError('');
      showAuthInfo('');
      renderAccount();
      $('#newPassword')?.focus();
    }
  } catch (error) {
    fail(describeAuthError(error));
    maybeOpenOfflineFallback(error);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = codePurpose === 'login' ? t('settings.useCodeLogin') : t('settings.useCode');
    }
  }
}

async function handleReset(ev) {
  ev?.preventDefault?.();
  const password = String($('#newPassword')?.value || '');
  const again = String($('#newPassword2')?.value || '');
  if (password.length < 6) { showAuthError(t('auth.weak_password')); return; }
  if (password !== again) { showAuthError(t('auth.password_mismatch')); return; }

  const btn = $('#btnSavePassword');
  if (btn) { btn.disabled = true; btn.textContent = t('sync.saving'); }
  try {
    await updatePassword(password);
    const input = $('#newPassword');
    if (input) input.value = '';
    const input2 = $('#newPassword2');
    if (input2) input2.value = '';
    document.body.classList.remove('is-recovering');
    showAuthError('');
    renderAccount();
    // afterConnect() clears both notices at its start, so the confirmation has
    // to be written after it — otherwise the reader saves a password and sees
    // nothing come back.
    await afterConnect();
    showAuthInfo(t('account.passwordUpdated'));
  } catch (err) {
    showAuthError(describeAuthError(err));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('settings.savePassword'); }
  }
}

async function handleSignOut() {
  cancelScheduledSync();
  resetSync();
  await signOut();
  renderAccount();
  showAuthError('');
  showAuthInfo('');
  onDataChanged();
}

async function handleSignOutClear() {
  if (!window.confirm(t('settings.confirmSignOutClear'))) return;
  cancelScheduledSync();
  resetSync();
  await signOut();
  clearLocalDataOnly();
  renderAccount();
  showAuthError('');
  showAuthInfo('');
  onDataChanged();
  onToast(t('settings.wiped'));
}

function handleReauth() {
  const email = getUser()?.email || '';
  cancelScheduledSync();
  clearSession();
  resetSync();
  setMode('signin');
  const emailInput = $('#authEmail');
  if (emailInput && email) emailInput.value = email;
  renderAccount();
  $('#authPassword')?.focus();
}

async function handleSyncNow() {
  const btn = $('#btnSyncNow');
  if (btn) {
    btn.disabled = true;
    btn.textContent = t('sync.syncing');
  }
  try {
    const result = await syncNow({ force: true });
    renderSyncStatus();
    if (result.ok) {
      if (result.changed) onDataChanged();
      onToast(t('sync.toastOk', snapshotCounts(getSyncSnapshot())));
    } else if (result.status === 'error') {
      showAuthError(t('sync.error', { msg: syncErrorText(result.error) }));
      if (String(result.error || '').includes('network')) {
        const box = $('#syncCodeBox');
        if (box) box.open = true;
      }
    }
  } finally {
    if (btn) {
      btn.disabled = !getUser();
      btn.textContent = t('settings.syncNow');
    }
  }
}

function showNote(selector, text, kind = '') {
  const el = $(selector);
  if (!el) return;
  el.textContent = text || '';
  el.hidden = !text;
  el.className = `set-note${kind ? ` set-note--${kind}` : ''}`;
}

async function handleCopySyncCode() {
  const input = $('#syncCodeInput');
  try {
    const code = await exportSyncCode();
    if (input) input.value = code;
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(code);
      showNote('#syncCodeMsg', t('settings.syncCodeCopied'), 'ok');
      onToast(t('settings.syncCodeCopied'));
      return;
    }
  } catch {
    /* fallback to manual selection */
  }
  if (input && input.value) {
    input.focus();
    input.select();
    showNote('#syncCodeMsg', t('settings.syncCodeManualCopy'), 'ok');
  }
}

async function handleApplySyncCode() {
  const input = $('#syncCodeInput');
  const raw = String(input?.value || '').trim();
  if (!raw) {
    showNote('#syncCodeMsg', t('settings.syncCodeEmpty'), 'err');
    input?.focus();
    return;
  }
  const res = await importSyncCode(raw);
  if (!res.ok) {
    showNote('#syncCodeMsg', t('settings.syncCodeBad'), 'err');
    return;
  }
  if (input) input.value = '';
  const msg = t('settings.syncCodeApplied', { essays: res.essays, words: res.words });
  showNote('#syncCodeMsg', msg, 'ok');
  onDataChanged();
  renderSyncStatus();
  if (getUser()) scheduleSync(300);
  onToast(msg);
}

function handleSaveEndpoint() {
  const input = $('#customEndpointInput');
  try {
    const saved = setCustomEndpoint(input?.value || '');
    if (input) input.value = saved;
    showNote('#endpointMsg', t(saved ? 'settings.endpointSaved' : 'settings.endpointResetOk'), 'ok');
    renderAccount();
  } catch (err) {
    showNote('#endpointMsg', describeAuthError(err), 'err');
    input?.focus();
  }
}

function handleResetEndpoint() {
  setCustomEndpoint('');
  const input = $('#customEndpointInput');
  if (input) input.value = '';
  showNote('#endpointMsg', t('settings.endpointResetOk'), 'ok');
  renderAccount();
}

/** Navigate to Settings and focus the account & sync card. */
export function focusAccountPanel() {
  if (location.hash !== '#/settings') location.hash = '#/settings';
  requestAnimationFrame(() => {
    const card = $('#accountCard');
    card?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    if (getUser()) $('#btnSyncNow')?.focus();
    else $('#authEmail')?.focus();
  });
}

/**
 * Wire the account panel.
 * @param {{onDataChanged: () => void, onToast?: (msg: string) => void, recovering?: boolean}} options
 */
export function initAccount(options = {}) {
  onDataChanged = options.onDataChanged || (() => {});
  onToast = options.onToast || (() => {});
  if (options.recovering) {
    document.body.classList.add('is-recovering');
    mode = 'signin';
  }

  renderAccount();

  $('#authForm')?.addEventListener('submit', handleSubmit);
  $('#btnModeSignIn')?.addEventListener('click', () => setMode('signin'));
  $('#btnAltMode')?.addEventListener('click', toggleMode);
  $('#btnTogglePwd')?.addEventListener('click', togglePasswordVisibility);
  $('#authEmail')?.addEventListener('input', () => { clearFieldInvalid(); showAuthError(''); });
  $('#authPassword')?.addEventListener('input', () => { clearFieldInvalid(); showAuthError(''); });
  $('#btnOtpMode')?.addEventListener('click', () => showCodeForm('login'));
  $('#btnForgot')?.addEventListener('click', handleForgot);
  $('#btnShowCode')?.addEventListener('click', () => showCodeForm('recovery'));
  $('#btnSendCode')?.addEventListener('click', handleSendCode);
  $('#btnCodeBack')?.addEventListener('click', hideCodeForm);
  $('#codeForm')?.addEventListener('submit', handleUseCode);
  $('#codeEmail')?.addEventListener('input', () => showCodeStatus('', ''));
  $('#codeValue')?.addEventListener('input', () => showCodeStatus('', ''));
  $('#resetForm')?.addEventListener('submit', handleReset);
  $('#btnSignOut')?.addEventListener('click', handleSignOut);
  $('#btnSignOutClear')?.addEventListener('click', handleSignOutClear);
  $('#btnReauth')?.addEventListener('click', handleReauth);
  $('#btnSyncNow')?.addEventListener('click', handleSyncNow);
  $('#btnCopySyncCode')?.addEventListener('click', handleCopySyncCode);
  $('#btnApplySyncCode')?.addEventListener('click', handleApplySyncCode);
  $('#btnSaveEndpoint')?.addEventListener('click', handleSaveEndpoint);
  $('#btnResetEndpoint')?.addEventListener('click', handleResetEndpoint);
  $('#topbarSync')?.addEventListener('click', () => {
    const user = getUser();
    const s = getSyncStatus();
    if (user && s.state !== 'expired' && s.state !== 'error' && location.hash !== '#/settings') {
      handleSyncNow();
    } else {
      focusAccountPanel();
    }
  });

  onAuthChange(() => renderAccount());
  onSyncStatus(() => renderSyncStatus());

  // Keep "3 minutes ago" from going stale while the panel is open.
  setInterval(() => {
    if (getUser() && !$('#accountSignedIn')?.hidden) renderSyncStatus();
  }, 30_000);

  startSyncWatcher();

  if (!hasConfig()) {
    const note = $('#authConfigMissing');
    if (note) note.hidden = false;
    return;
  }

  // A recovery link that could not be exchanged: say why instead of silently
  // showing the sign-in form again.
  const failure = takeRecoveryFailure();
  if (failure) {
    const key = `auth.${failure}`;
    const message = t(key);
    showAuthError(message === key ? t('auth.bad_code') : message);
  }

  // A returning visitor has a session in localStorage: reconcile quietly.
  if (getUser()) {
    initialSync().then((result) => {
      renderSyncStatus();
      if (result.ok && result.changed) onDataChanged();
    });
  }
}

/** Re-render the panel after a language switch. */
export function refreshAccountPanel() {
  renderAccount();
}

export { relativeTime };