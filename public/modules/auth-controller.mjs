import { loadClerk, requireSignIn, signOut } from '../vendor/clerk-boot.js';

// Sign-in is the shared dkz12345 account (accounts.dkz12345.com, via Clerk).
// This page only links that account to a local one: new, or an old one claimed
// once with its old password.
export function createAuthController({ state, dom, API, ui, chat }) {
  const { closeAppDialog, closeMobileMessageActionSheet, closeMobileMoreMenu, closeSettings, closeSidebarOnMobile, showView, syncResponsiveSidebarState, toast } = ui;
  const { abortActiveRequest, clearInputDrafts, loadChats, loadModels, renderChatList, restoreInputDraft, showEmptyState } = chat;
  let clerk = null;
  let following = false;

  const getToken = () => clerk?.session?.getToken() ?? null;
  const showError = (el, message) => { el.textContent = message; el.classList.remove('hidden'); };

  function showSignIn() {
    dom.signInPanel.classList.remove('hidden');
    dom.linkPanel.classList.add('hidden');
    showView('authView');
  }

  function showLink(account) {
    dom.signInPanel.classList.add('hidden');
    dom.linkPanel.classList.remove('hidden');
    if (account?.suggestedName) dom.regUser.placeholder = `留空则使用「${account.suggestedName}」`;
    showView('authView');
  }

  // Drops the account's data from state and from the hidden chat view, so the
  // next account to sign in on this tab starts from a blank chat view.
  function endSession() {
    abortActiveRequest();
    Object.assign(state, {
      user: null, chats: [], currentChat: null, messages: [], chatListLoading: false, batchMode: false,
      chatSearchQuery: '', stoppedDraft: null, messageRenderExpanded: false, webSearchEnabled: false,
    });
    state.batchSelected.clear();
    if (dom.chatSearchInput) dom.chatSearchInput.value = '';
    dom.userName.textContent = '';
    dom.userAvatar.textContent = '';
    renderChatList();
    showEmptyState();
    closeSidebarOnMobile();
    closeMobileMoreMenu();
    // Dialogs sit outside the views, so showView() alone would leave them open.
    closeAppDialog();
    closeSettings();
    closeMobileMessageActionSheet({ returnFocus: false });
    showSignIn();
  }

  function handleAuthExpired() {
    if (!state.user) return;
    endSession();
    toast('登录已过期，请重新登录');
  }

  function afterLogin() {
    // Don't leave the old password typed into the hidden claim form.
    dom.loginForm.reset();
    dom.registerForm.reset();
    showView('chatView');
    dom.userName.textContent = state.user.username;
    dom.userAvatar.textContent = state.user.username[0].toUpperCase();
    syncResponsiveSidebarState();
    loadChats();
    loadModels();
    restoreInputDraft('new');
  }

  function selectTab(name) {
    dom.tabs.forEach(t => t.classList.toggle('active', t.dataset.tab === name));
    dom.loginForm.classList.toggle('hidden', name !== 'login');
    dom.registerForm.classList.toggle('hidden', name === 'login');
    dom.loginError.classList.add('hidden');
    dom.regError.classList.add('hidden');
  }

  // The server enforces the registration mode; this only hides what cannot work.
  async function loadRegistrationMode() {
    try {
      const { registration } = await API.get('/auth/config');
      const closed = registration !== 'open';
      [...dom.tabs].find(tab => tab.dataset.tab === 'register')?.classList.toggle('hidden', closed);
      if (closed) selectTab('login');
    } catch {}
  }

  async function link(errorEl, path, body) {
    errorEl.classList.add('hidden');
    try {
      const data = await API.post(path, body, { authRedirect: false });
      state.user = data.user;
      afterLogin();
    } catch (err) {
      showError(errorEl, err.message);
      if (err.code === 'CLAIM_SUGGESTED') selectTab('login');
      if (err.code === 'ALREADY_LINKED') checkAuth();
    }
  }

  function initAuth() {
    loadRegistrationMode();
    dom.signInBtn.addEventListener('click', () => {
      requireSignIn(location.href).catch(() => showError(dom.signInError, '登录服务暂时连不上，请稍后重试'));
    });
    dom.tabs.forEach(tab => tab.addEventListener('click', () => selectTab(tab.dataset.tab)));
    dom.loginForm.addEventListener('submit', e => {
      e.preventDefault();
      link(dom.loginError, '/auth/link/claim', { login: dom.loginUser.value.trim(), password: dom.loginPass.value });
    });
    dom.registerForm.addEventListener('submit', e => {
      e.preventDefault();
      link(dom.regError, '/auth/link/new', { username: dom.regUser.value.trim() || undefined });
    });
  }

  // Follow sign-in and sign-out that happen in other tabs or on other dkz12345 sites.
  function follow() {
    if (following || !clerk) return;
    following = true;
    let seen = clerk.user?.id ?? null;
    clerk.addListener(({ user }) => {
      const now = user?.id ?? null;
      if (now === seen) return;
      seen = now;
      if (now) return checkAuth();
      if (state.user) { clearInputDrafts(); endSession(); } else showSignIn();
    });
  }

  async function checkAuth() {
    clerk = await loadClerk().catch(() => null);
    follow();
    if (!clerk?.session) return showSignIn();
    try {
      const data = await API.get('/auth/me');
      if (!data.user) return showLink(data.account);
      state.user = data.user;
      afterLogin();
    } catch {
      showSignIn();
    }
  }

  // everywhere: sign out of the shared account (every dkz12345 site). Otherwise
  // only this page's session ends (after deleting the local account).
  function logout({ everywhere = true } = {}) {
    clearInputDrafts();
    endSession();
    if (everywhere) signOut(location.origin + '/').catch(() => toast('退出失败，请稍后重试'));
    else checkAuth();
  }

  return { afterLogin, checkAuth, getToken, handleAuthExpired, initAuth, logout };
}
