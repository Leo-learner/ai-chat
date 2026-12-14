export function createSettingsController({ state, dom, API, ui, logout }) {
  const { appPrompt, closeSettings, setElementSuppressed, syncThemeControls, toast } = ui;

  function setSettingsMessage(text, kind = '') {
    const el = dom.settingsMessage;
    if (!el) return;
    if (!text) {
      el.classList.add('hidden');
      el.textContent = '';
      el.removeAttribute('data-kind');
      return;
    }
    el.textContent = text;
    el.dataset.kind = kind;
    el.classList.remove('hidden');
  }
  
  function openSettings() {
    if (!dom.settingsModal) return;
    dom.settingsModal._returnFocus = document.activeElement;
    if (dom.settingsUsername) dom.settingsUsername.value = state.user?.username || '';
    setSettingsMessage('');
    syncThemeControls();
    dom.settingsBackdrop?.classList.remove('hidden');
    dom.settingsModal.classList.remove('hidden');
    setElementSuppressed(dom.settingsModal, false);
    setElementSuppressed(dom.settingsBackdrop, false);
    setTimeout(() => dom.settingsUsername?.focus(), 30);
  }
  
  // Only the username lives here; passwords, two-step verification and devices
  // are managed on the shared account page (linked from the dialog).
  async function submitSettings(e) {
    e.preventDefault();
    const newUsername = (dom.settingsUsername?.value || '').trim();
    if (!newUsername || newUsername === (state.user?.username || '')) return setSettingsMessage('没有需要修改的内容', 'error');
    if (newUsername.length < 2 || newUsername.length > 30) return setSettingsMessage('用户名需为 2-30 个字符', 'error');

    const userId = state.user?.id;
    const btn = dom.settingsSaveBtn;
    const original = btn?.textContent;
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    try {
      const data = await API.patch('/auth/profile', { newUsername }, { authRedirect: false });
      // The session ended (or another account signed in) while saving.
      if (state.user?.id !== userId) return;
      if (data.user) {
        state.user = data.user;
        if (dom.userName) dom.userName.textContent = data.user.username;
        if (dom.userAvatar && data.user.username) dom.userAvatar.textContent = data.user.username[0].toUpperCase();
        if (dom.settingsUsername) dom.settingsUsername.value = data.user.username;
      }
      setSettingsMessage('已保存', 'success');
      toast('设置已更新');
      setTimeout(closeSettings, 800);
    } catch (err) {
      setSettingsMessage(err.message || '保存失败', 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = original || '保存修改'; }
    }
  }

  async function deleteAccount() {
    const result = await appPrompt({
      title: '注销账号',
      message: '将永久删除你在 AI Dialogue 的账号和全部会话，无法恢复（dkz12345 统一账号不受影响）。',
      fields: [{ name: 'username', label: `输入用户名「${state.user?.username || ''}」确认`, type: 'text', required: true }],
      confirmText: '永久删除',
      danger: true,
    });
    if (!result?.username) return;
    try {
      await API.post('/auth/delete-account', { confirmUsername: result.username.trim() }, { authRedirect: false });
    } catch (err) {
      return toast(err.message || '注销失败');
    }
    closeSettings();
    logout({ everywhere: false });
    toast('账号已注销');
  }

  return { closeSettings, deleteAccount, openSettings, submitSettings };
}

