(function () {
  'use strict';

  var REFRESH_KEY = 'cineforge_refresh_token';
  var SAVED_CREDS_KEY = 'cineforge_saved_credentials';
  var SANDBOX_ATTR = 'allow-same-origin allow-scripts allow-forms allow-popups allow-downloads';

  var currentUser = null;
  var accountLoading = false;
  var localAccountsCache = null;
  var accountsFetching = false;
  var lastLoginCardEl = null;
  var scheduled = false;
  var activeModalClose = null;
  var dropdownOpen = false;
  var lastLoadedToken = '';

  function api() {
    return window.tudouApp || {};
  }

  function getStoredAuth() {
    var a = window.__CINEFORGE_AUTH__ || {};
    var ref = a.refreshToken || '';
    if (!ref) {
      try { ref = localStorage.getItem(REFRESH_KEY) || ''; } catch (_) {}
    }
    return { token: a.token || '', refreshToken: ref };
  }

  function persistSession(token, refreshToken) {
    var tok = token || '';
    var ref = refreshToken || '';
    if (ref) {
      try { localStorage.setItem(REFRESH_KEY, ref); } catch (_) {}
    }
    var app = api();
    if (typeof app.setAuthToken === 'function') {
      return Promise.resolve(app.setAuthToken(tok, ref)).catch(function () {});
    }
    window.__CINEFORGE_AUTH__ = { token: tok, refreshToken: ref };
    try {
      window.dispatchEvent(new CustomEvent('cineforge:auth-changed', {
        detail: { token: tok, refreshToken: ref }
      }));
    } catch (_) {}
    return Promise.resolve();
  }

  function clearStoredAuth() {
    try { localStorage.removeItem(REFRESH_KEY); } catch (_) {}
    try { localStorage.removeItem(SAVED_CREDS_KEY); } catch (_) {}
    window.__CINEFORGE_AUTH__ = { token: '', refreshToken: '' };
  }

  function setReactInputValue(input, value) {
    if (!input) return;
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
    if (setter && setter.set) {
      setter.set.call(input, value);
    } else {
      input.value = value;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function ensureToastContainer() {
    var el = document.querySelector('.cf-toast-container');
    if (!el) {
      el = document.createElement('div');
      el.className = 'cf-toast-container';
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    return el;
  }

  function showToast(message, variant) {
    var container = ensureToastContainer();
    var toast = document.createElement('div');
    toast.className = 'cf-toast' + (variant ? ' cf-toast--' + variant : '');
    toast.textContent = message;
    container.appendChild(toast);
    window.setTimeout(function () {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 3200);
  }

  function normalizeAccounts(raw) {
    var list = Array.isArray(raw)
      ? raw
      : (raw && Array.isArray(raw.accounts) ? raw.accounts : []);
    var out = [];
    var seen = {};
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      var username = typeof item === 'string'
        ? item.trim()
        : (item && typeof item.username === 'string' ? item.username.trim() : '');
      if (!username || seen[username]) continue;
      seen[username] = true;
      out.push({
        username: username,
        email: item && typeof item.email === 'string' ? item.email.trim() : '',
        maskedEmail: item && typeof item.maskedEmail === 'string' ? item.maskedEmail.trim() : '',
        hasEmail: Boolean(item && item.hasEmail)
      });
    }
    return out;
  }

  function normalizeUser(raw) {
    if (!raw || raw.error) return null;
    var u = raw.user && typeof raw.user === 'object' ? raw.user : raw;
    if (!u || !u.username) return null;
    return {
      id: u.id,
      username: String(u.username),
      email: u.email ? String(u.email) : ''
    };
  }

  function initialChar(name) {
    var s = String(name || '?').trim();
    return s ? s.charAt(0).toUpperCase() : '?';
  }

  function createSvg(paths, className) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    if (className) svg.setAttribute('class', className);
    for (var i = 0; i < paths.length; i++) {
      var p = document.createElementNS(ns, 'path');
      p.setAttribute('d', paths[i]);
      svg.appendChild(p);
    }
    return svg;
  }

  function getActiveLoginTab(card) {
    var activeTab = card.querySelector('.lp-tab--active');
    if (!activeTab) return 'login';
    var txt = (activeTab.textContent || '').trim();
    return txt.indexOf('注册') >= 0 ? 'register' : 'login';
  }

  function openModal(opts) {
    if (activeModalClose) activeModalClose();

    var backdrop = document.createElement('div');
    backdrop.className = 'cf-modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');

    var modal = document.createElement('div');
    modal.className = 'cf-modal';

    var head = document.createElement('div');
    head.className = 'cf-modal__head';

    var headCopy = document.createElement('div');
    var titleEl = document.createElement('h2');
    titleEl.className = 'cf-modal__title';
    titleEl.textContent = opts.title;
    headCopy.appendChild(titleEl);
    if (opts.subtitle) {
      var subEl = document.createElement('p');
      subEl.className = 'cf-modal__sub';
      subEl.textContent = opts.subtitle;
      headCopy.appendChild(subEl);
    }

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'cf-modal__close';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.textContent = '×';

    head.appendChild(headCopy);
    head.appendChild(closeBtn);
    modal.appendChild(head);

    var form = document.createElement('form');
    form.className = 'cf-modal__form';
    var inputs = {};

    for (var i = 0; i < opts.fields.length; i++) {
      var f = opts.fields[i];
      var field = document.createElement('div');
      field.className = 'cf-modal__field';
      var label = document.createElement('label');
      var inputId = 'cf-modal-field-' + f.name;
      label.setAttribute('for', inputId);
      label.textContent = f.label;
      var input = document.createElement('input');
      input.id = inputId;
      input.name = f.name;
      input.type = f.type || 'text';
      input.className = 'cf-modal__input';
      input.placeholder = f.placeholder || '';
      if (f.value) input.value = f.value;
      if (f.autocomplete) input.setAttribute('autocomplete', f.autocomplete);
      field.appendChild(label);
      field.appendChild(input);
      form.appendChild(field);
      inputs[f.name] = input;
    }

    var errorEl = document.createElement('div');
    errorEl.className = 'cf-modal__error';
    errorEl.hidden = true;
    form.appendChild(errorEl);

    var actions = document.createElement('div');
    actions.className = 'cf-modal__actions';
    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'cf-btn cf-btn--ghost';
    cancelBtn.textContent = '取消';

    var submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'cf-btn cf-btn--primary';
    submitBtn.textContent = opts.submitText || '确认';

    actions.appendChild(cancelBtn);
    actions.appendChild(submitBtn);
    form.appendChild(actions);
    modal.appendChild(form);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    function setError(msg) {
      if (!msg) {
        errorEl.textContent = '';
        errorEl.hidden = true;
      } else {
        errorEl.textContent = msg;
        errorEl.hidden = false;
      }
    }

    function onKeyDown(e) {
      if (e.key === 'Escape') close();
    }

    function close() {
      document.removeEventListener('keydown', onKeyDown);
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      if (activeModalClose === close) activeModalClose = null;
    }

    activeModalClose = close;
    document.addEventListener('keydown', onKeyDown);
    closeBtn.addEventListener('click', close);
    cancelBtn.addEventListener('click', close);
    backdrop.addEventListener('click', function (e) {
      if (e.target === backdrop) close();
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      setError('');
      var values = {};
      for (var k in inputs) {
        if (Object.prototype.hasOwnProperty.call(inputs, k)) {
          values[k] = inputs[k].value;
        }
      }
      var validationError = opts.validate ? opts.validate(values) : '';
      if (validationError) {
        setError(validationError);
        return;
      }
      submitBtn.disabled = true;
      var origText = submitBtn.textContent;
      submitBtn.textContent = '处理中...';
      Promise.resolve(opts.onSubmit(values, close, setError))
        .catch(function (err) {
          setError('操作失败：' + (err && err.message ? err.message : String(err)));
        })
        .finally(function () {
          submitBtn.disabled = false;
          submitBtn.textContent = origText;
        });
    });

    var firstInput = opts.fields.length ? inputs[opts.fields[0].name] : null;
    if (firstInput) {
      window.setTimeout(function () { firstInput.focus(); }, 20);
    }
  }

  function openResetPasswordModal(prefillUsername) {
    openModal({
      title: '本地重置密码',
      subtitle: '验证本机账号的用户名（或邮箱）与注册邮箱后即可设置新密码（未绑定邮箱的账号可留空邮箱）。',
      submitText: '重置并登录',
      fields: [
        { name: 'username', label: '用户名或邮箱', type: 'text', placeholder: '请输入用户名或注册邮箱', value: prefillUsername || '', autocomplete: 'username' },
        { name: 'email', label: '注册邮箱（未绑定可留空）', type: 'email', placeholder: '请输入注册时填写的邮箱', autocomplete: 'email' },
        { name: 'newPassword', label: '新密码', type: 'password', placeholder: '至少 6 位字符', autocomplete: 'new-password' },
        { name: 'confirmPassword', label: '确认新密码', type: 'password', placeholder: '请再次输入新密码', autocomplete: 'new-password' }
      ],
      validate: function (v) {
        if (!v.username.trim()) return '请输入用户名或邮箱';
        if (!v.newPassword || v.newPassword.length < 6) return '新密码至少需要 6 位';
        if (v.newPassword !== v.confirmPassword) return '两次输入的新密码不一致';
        return '';
      },
      onSubmit: function (v, close, setError) {
        var app = api();
        if (typeof app.resetPassword !== 'function') {
          setError('当前环境不支持本地密码重置');
          return Promise.resolve();
        }
        return Promise.resolve(app.resetPassword(v.username.trim(), v.email.trim(), v.newPassword))
          .then(function (res) {
            if (!res || res.error) {
              setError((res && res.error) || '重置失败，请核对用户名和邮箱');
              return;
            }
            if (res.token) {
              return persistSession(res.token, res.refreshToken || '').then(function () {
                close();
                showToast('密码已重置，正在进入工作台...', 'success');
                window.setTimeout(function () { window.location.reload(); }, 450);
              });
            }
            close();
            showToast('密码已重置，请使用新密码登录', 'success');
            var loginInput = document.querySelector('.lp-card .lp-form input[type="text"]');
            if (loginInput) setReactInputValue(loginInput, v.username.trim());
          });
      }
    });
  }

  function openChangePasswordModal() {
    openModal({
      title: '修改密码',
      subtitle: currentUser ? ('当前账号：' + currentUser.username) : '更新当前本地账号的登录密码。',
      submitText: '保存新密码',
      fields: [
        { name: 'currentPassword', label: '当前密码', type: 'password', placeholder: '请输入当前密码', autocomplete: 'current-password' },
        { name: 'newPassword', label: '新密码', type: 'password', placeholder: '至少 6 位字符', autocomplete: 'new-password' },
        { name: 'confirmPassword', label: '确认新密码', type: 'password', placeholder: '请再次输入新密码', autocomplete: 'new-password' }
      ],
      validate: function (v) {
        if (!v.currentPassword) return '请输入当前密码';
        if (!v.newPassword || v.newPassword.length < 6) return '新密码至少需要 6 位';
        if (v.newPassword !== v.confirmPassword) return '两次输入的新密码不一致';
        if (v.newPassword === v.currentPassword) return '新密码不能与当前密码相同';
        return '';
      },
      onSubmit: function (v, close, setError) {
        var app = api();
        if (typeof app.changePassword !== 'function') {
          setError('当前环境不支持修改密码');
          return Promise.resolve();
        }
        var auth = getStoredAuth();
        return Promise.resolve(app.changePassword(v.currentPassword, v.newPassword, auth.token || null))
          .then(function (res) {
            if (!res || res.error) {
              setError((res && res.error) || '修改密码失败，请确认当前密码是否正确');
              return;
            }
            if (res.token || res.refreshToken) {
              return persistSession(res.token || auth.token, res.refreshToken || auth.refreshToken).then(function () {
                close();
                showToast('密码修改成功', 'success');
              });
            }
            close();
            showToast('密码修改成功', 'success');
          });
      }
    });
  }

  function handleLogout() {
    var app = api();
    var auth = getStoredAuth();
    closeDropdown();
    var logoutPromise = typeof app.logout === 'function'
      ? Promise.resolve(app.logout(auth.token || null, auth.refreshToken || null)).catch(function () {})
      : Promise.resolve();
    logoutPromise.finally(function () {
      clearStoredAuth();
      currentUser = null;
      lastLoadedToken = '';
      if (typeof app.setAuthToken === 'function') {
        Promise.resolve(app.setAuthToken('', '')).catch(function () {}).finally(function () {
          window.location.reload();
        });
      } else {
        window.location.reload();
      }
    });
  }

  /* ── Login Card Enhancements ── */
  function renderQuickAccounts(card, accounts) {
    var existing = card.querySelector('.cf-quick-accounts');
    var isLogin = getActiveLoginTab(card) === 'login';
    if (!accounts || !accounts.length) {
      if (existing) existing.hidden = true;
      return;
    }

    var box = existing;
    if (!box) {
      box = document.createElement('div');
      box.className = 'cf-quick-accounts';
      box.setAttribute('data-cf-quick-accounts', '1');
      var label = document.createElement('div');
      label.className = 'cf-quick-accounts__label';
      label.textContent = '本机已有账号（点击快速填入）';
      var list = document.createElement('div');
      list.className = 'cf-quick-accounts__list';
      box.appendChild(label);
      box.appendChild(list);

      var form = card.querySelector('.lp-form');
      if (form && form.parentNode) {
        form.parentNode.insertBefore(box, form);
      } else {
        card.appendChild(box);
      }
    }

    box.hidden = !isLogin;
    var listEl = box.querySelector('.cf-quick-accounts__list');
    var sig = accounts.map(function (a) { return a.username; }).join('\u0001');
    if (listEl && listEl.getAttribute('data-cf-sig') !== sig) {
      listEl.setAttribute('data-cf-sig', sig);
      listEl.innerHTML = '';
      for (var i = 0; i < accounts.length; i++) {
        (function (acct) {
          var chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'cf-account-chip';
          var hintEmail = acct.maskedEmail || acct.email;
          chip.title = hintEmail ? (acct.username + ' · ' + hintEmail) : acct.username;
          var av = document.createElement('span');
          av.className = 'cf-account-chip__avatar';
          av.textContent = initialChar(acct.username);
          var name = document.createElement('span');
          name.className = 'cf-account-chip__name';
          name.textContent = acct.username;
          chip.appendChild(av);
          chip.appendChild(name);
          chip.addEventListener('click', function () {
            var userInput = card.querySelector('.lp-form input[type="text"]');
            var pwdInput = card.querySelector('.lp-form input[type="password"]');
            if (userInput) setReactInputValue(userInput, acct.username);
            if (pwdInput) pwdInput.focus();
          });
          listEl.appendChild(chip);
        })(accounts[i]);
      }
    }
  }

  function enhanceLoginCard() {
    var card = document.querySelector('.lp-card');
    if (!card) {
      lastLoginCardEl = null;
      return;
    }

    if (card !== lastLoginCardEl) {
      lastLoginCardEl = card;
      localAccountsCache = null;
    }

    // 1. Offline badge under .lp-header
    if (!card.querySelector('[data-cf-offline-badge]')) {
      var header = card.querySelector('.lp-header');
      if (header && header.parentNode) {
        var badge = document.createElement('div');
        badge.className = 'cf-offline-badge';
        badge.setAttribute('data-cf-offline-badge', '1');
        var dot = document.createElement('span');
        dot.className = 'cf-offline-badge__dot';
        var txt = document.createElement('span');
        txt.textContent = '本机离线认证 · 账号数据仅存本地';
        badge.appendChild(dot);
        badge.appendChild(txt);
        header.parentNode.insertBefore(badge, header.nextSibling);
      }
    }

    // 2. Username placeholder on login vs register tab
    var isLogin = getActiveLoginTab(card) === 'login';
    var userInput = card.querySelector('.lp-form input[type="text"]');
    if (userInput) {
      var desiredPlaceholder = isLogin ? '请输入用户名或邮箱' : '请输入用户名';
      if (userInput.getAttribute('placeholder') !== desiredPlaceholder) {
        userInput.setAttribute('placeholder', desiredPlaceholder);
      }
    }

    // 3. Forgot password link in .lp-footer
    var footer = card.querySelector('.lp-footer');
    if (footer) {
      var wrap = footer.querySelector('[data-cf-forgot-wrap]');
      if (!wrap) {
        wrap = document.createElement('span');
        wrap.className = 'cf-forgot-wrap';
        wrap.setAttribute('data-cf-forgot-wrap', '1');
        var link = document.createElement('button');
        link.type = 'button';
        link.className = 'cf-forgot-link';
        link.textContent = '忘记密码？本地重置';
        link.addEventListener('click', function () {
          var u = card.querySelector('.lp-form input[type="text"]');
          openResetPasswordModal(u ? u.value.trim() : '');
        });
        wrap.appendChild(link);
        footer.appendChild(wrap);
      }
      wrap.hidden = !isLogin;
    }

    // 4. Local account quick-fill chips
    if (localAccountsCache !== null) {
      renderQuickAccounts(card, localAccountsCache);
    } else if (!accountsFetching) {
      var app = api();
      if (typeof app.listLocalAccounts === 'function') {
        accountsFetching = true;
        Promise.resolve(app.listLocalAccounts())
          .then(function (res) {
            localAccountsCache = normalizeAccounts(res);
          })
          .catch(function () {
            localAccountsCache = [];
          })
          .finally(function () {
            accountsFetching = false;
            var currentCard = document.querySelector('.lp-card');
            if (currentCard) renderQuickAccounts(currentCard, localAccountsCache);
          });
      } else {
        localAccountsCache = [];
      }
    }
  }

  /* ── Topbar Account Capsule ── */
  function closeDropdown() {
    dropdownOpen = false;
    var wrap = document.querySelector('[data-cf-account-capsule]');
    if (!wrap) return;
    var btn = wrap.querySelector('.cf-account-capsule');
    var dd = wrap.querySelector('.cf-account-dropdown');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    if (dd) dd.hidden = true;
  }

  function removeAccountCapsule() {
    var existing = document.querySelector('[data-cf-account-capsule]');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    dropdownOpen = false;
  }

  function renderAccountCapsule() {
    var actions = document.querySelector('.atb__actions');
    var onLoginPage = Boolean(document.querySelector('.lp-card'));
    if (!actions || onLoginPage || !currentUser) {
      removeAccountCapsule();
      return;
    }

    var wrap = actions.querySelector('[data-cf-account-capsule]');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'cf-account-capsule-wrap';
      wrap.setAttribute('data-cf-account-capsule', '1');

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cf-account-capsule';
      btn.setAttribute('aria-haspopup', 'menu');
      btn.setAttribute('aria-expanded', 'false');

      var av = document.createElement('span');
      av.className = 'cf-account-capsule__avatar';
      var nameSpan = document.createElement('span');
      nameSpan.className = 'cf-account-capsule__name';
      var chev = createSvg(['M6 9l6 6 6-6'], 'cf-account-capsule__chevron');
      btn.appendChild(av);
      btn.appendChild(nameSpan);
      btn.appendChild(chev);

      var dd = document.createElement('div');
      dd.className = 'cf-account-dropdown';
      dd.setAttribute('role', 'menu');
      dd.hidden = true;

      var ddHead = document.createElement('div');
      ddHead.className = 'cf-account-dropdown__header';
      var ddAv = document.createElement('span');
      ddAv.className = 'cf-account-dropdown__avatar';
      var ddMeta = document.createElement('div');
      ddMeta.className = 'cf-account-dropdown__meta';
      var ddName = document.createElement('div');
      ddName.className = 'cf-account-dropdown__name';
      var ddEmail = document.createElement('div');
      ddEmail.className = 'cf-account-dropdown__email';
      ddMeta.appendChild(ddName);
      ddMeta.appendChild(ddEmail);
      ddHead.appendChild(ddAv);
      ddHead.appendChild(ddMeta);

      var divider = document.createElement('div');
      divider.className = 'cf-account-dropdown__divider';

      var pwdItem = document.createElement('button');
      pwdItem.type = 'button';
      pwdItem.className = 'cf-account-dropdown__item';
      pwdItem.setAttribute('role', 'menuitem');
      pwdItem.appendChild(createSvg([
        'M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4'
      ], 'cf-account-dropdown__icon'));
      var pwdLabel = document.createElement('span');
      pwdLabel.textContent = '修改密码';
      pwdItem.appendChild(pwdLabel);
      pwdItem.addEventListener('click', function () {
        closeDropdown();
        openChangePasswordModal();
      });

      var logoutItem = document.createElement('button');
      logoutItem.type = 'button';
      logoutItem.className = 'cf-account-dropdown__item cf-account-dropdown__item--danger';
      logoutItem.setAttribute('role', 'menuitem');
      logoutItem.appendChild(createSvg([
        'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4',
        'M16 17l5-5-5-5',
        'M21 12H9'
      ], 'cf-account-dropdown__icon'));
      var logoutLabel = document.createElement('span');
      logoutLabel.textContent = '退出登录 / 切换账号';
      logoutItem.appendChild(logoutLabel);
      logoutItem.addEventListener('click', handleLogout);

      dd.appendChild(ddHead);
      dd.appendChild(divider);
      dd.appendChild(pwdItem);
      dd.appendChild(logoutItem);

      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        dropdownOpen = !dropdownOpen;
        btn.setAttribute('aria-expanded', dropdownOpen ? 'true' : 'false');
        dd.hidden = !dropdownOpen;
      });

      wrap.appendChild(btn);
      wrap.appendChild(dd);
      actions.appendChild(wrap);
    }

    var letter = initialChar(currentUser.username);
    var capAv = wrap.querySelector('.cf-account-capsule__avatar');
    var capName = wrap.querySelector('.cf-account-capsule__name');
    var menuAv = wrap.querySelector('.cf-account-dropdown__avatar');
    var menuName = wrap.querySelector('.cf-account-dropdown__name');
    var menuEmail = wrap.querySelector('.cf-account-dropdown__email');
    if (capAv) capAv.textContent = letter;
    if (capName) capName.textContent = currentUser.username;
    if (menuAv) menuAv.textContent = letter;
    if (menuName) menuName.textContent = currentUser.username;
    if (menuEmail) menuEmail.textContent = currentUser.email || '未绑定邮箱';
  }

  function refreshCurrentUser(tokenOverride) {
    var app = api();
    if (typeof app.getCurrentUser !== 'function') return;
    var token = tokenOverride !== undefined ? tokenOverride : getStoredAuth().token;
    if (!token) {
      currentUser = null;
      lastLoadedToken = '';
      renderAccountCapsule();
      return;
    }
    if (accountLoading && token === lastLoadedToken) return;
    accountLoading = true;
    lastLoadedToken = token;
    Promise.resolve(app.getCurrentUser(token || null))
      .then(function (res) {
        currentUser = normalizeUser(res);
      })
      .catch(function () {
        currentUser = null;
      })
      .finally(function () {
        accountLoading = false;
        renderAccountCapsule();
      });
  }

  /* ── Tauri <webview> -> <iframe> Fix for 4/4 Video Canvas ── */
  function attachOpenExternalButton(container, getUrl) {
    var toolbar = container.querySelector('.canvas-toolbar');
    if (toolbar) {
      if (toolbar.querySelector('[data-cf-open-external]')) return;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cf-open-external-btn';
      btn.setAttribute('data-cf-open-external', '1');
      btn.title = '在系统默认浏览器中打开画布';
      btn.textContent = '在浏览器中打开';
      btn.addEventListener('click', function () {
        var target = getUrl();
        if (target) window.open(target, '_blank', 'noopener,noreferrer');
      });
      var btns = toolbar.querySelectorAll('.canvas-toolbar__btn');
      var fullscreenBtn = btns.length ? btns[btns.length - 1] : null;
      if (fullscreenBtn && fullscreenBtn.parentNode === toolbar) {
        toolbar.insertBefore(btn, fullscreenBtn);
      } else {
        toolbar.appendChild(btn);
      }
      return;
    }

    if (container.querySelector('[data-cf-open-external]')) return;
    if (window.getComputedStyle(container).position === 'static') {
      container.style.position = 'relative';
    }
    var floatBtn = document.createElement('button');
    floatBtn.type = 'button';
    floatBtn.className = 'cf-open-external-btn cf-open-external-float';
    floatBtn.setAttribute('data-cf-open-external', '1');
    floatBtn.textContent = '在浏览器中打开';
    floatBtn.addEventListener('click', function () {
      var target = getUrl();
      if (target) window.open(target, '_blank', 'noopener,noreferrer');
    });
    container.appendChild(floatBtn);
  }

  function enhanceWebviews() {
    var webviews = document.querySelectorAll('webview');
    for (var i = 0; i < webviews.length; i++) {
      var wv = webviews[i];
      if (wv.getAttribute('data-cf-webview-handled') === '1') {
        var existingFrame = wv.nextElementSibling;
        if (existingFrame && existingFrame.getAttribute('data-cf-canvas-iframe') === '1') {
          var liveSrc = wv.getAttribute('src') || '';
          if (liveSrc && existingFrame.getAttribute('data-cf-initial-src') !== liveSrc) {
            existingFrame.setAttribute('data-cf-initial-src', liveSrc);
            existingFrame.src = liveSrc;
          }
        }
        continue;
      }

      var src = wv.getAttribute('src') || '';
      if (!src) continue;

      // Keep React's <webview> node hidden in place to avoid removeChild errors on unmount
      wv.setAttribute('data-cf-webview-handled', '1');
      wv.style.display = 'none';
      wv.style.width = '0';
      wv.style.height = '0';

      var iframe = document.createElement('iframe');
      iframe.className = 'cf-canvas-iframe';
      iframe.setAttribute('data-cf-canvas-iframe', '1');
      iframe.setAttribute('data-cf-initial-src', src);
      iframe.setAttribute('sandbox', SANDBOX_ATTR);
      iframe.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen');
      iframe.setAttribute('referrerpolicy', 'no-referrer-when-downgrade');
      iframe.src = src;

      if (wv.parentNode) {
        wv.parentNode.insertBefore(iframe, wv.nextSibling);
      }

      // Shim Electron webview methods used by React's canvas toolbar
      (function (frame) {
        if (typeof wv.loadURL !== 'function') {
          wv.loadURL = function (nextUrl) {
            if (nextUrl) frame.src = nextUrl;
          };
        }
        if (typeof wv.canGoBack !== 'function') {
          wv.canGoBack = function () { return false; };
        }
        if (typeof wv.goBack !== 'function') {
          wv.goBack = function () {};
        }
      })(iframe);

      var container = wv.closest('.canvas-view') || wv.parentNode;
      if (container) {
        (function (frame, el) {
          attachOpenExternalButton(container, function () {
            return frame.getAttribute('src') || el.getAttribute('src') || '';
          });
        })(iframe, wv);
      }
    }
  }

  function runEnhancements() {
    scheduled = false;
    enhanceLoginCard();
    enhanceWebviews();

    var onLoginPage = Boolean(document.querySelector('.lp-card'));
    var auth = getStoredAuth();
    if (!onLoginPage && auth.token && (!currentUser || lastLoadedToken !== auth.token) && !accountLoading) {
      refreshCurrentUser(auth.token);
    } else {
      renderAccountCapsule();
    }
  }

  function scheduleRun() {
    if (scheduled) return;
    scheduled = true;
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(runEnhancements);
    } else {
      window.setTimeout(runEnhancements, 16);
    }
  }

  function init() {
    document.addEventListener('click', function (e) {
      if (!dropdownOpen) return;
      var wrap = document.querySelector('[data-cf-account-capsule]');
      if (wrap && !wrap.contains(e.target)) closeDropdown();
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && dropdownOpen) closeDropdown();
    });

    window.addEventListener('cineforge:auth-changed', function (e) {
      var detail = (e && e.detail) || {};
      var tok = detail.token || '';
      if (!tok) {
        currentUser = null;
        lastLoadedToken = '';
        renderAccountCapsule();
      } else {
        refreshCurrentUser(tok);
      }
    });

    var observer = new MutationObserver(function () {
      scheduleRun();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'src']
    });

    runEnhancements();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
