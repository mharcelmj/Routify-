/**
 * Staff Login & Timekeeper Self-Registration Controller (Admin & Timekeeper)
 * - Supports username/email + password sign-in AND server-verified Google Sign-In
 * - Supports Timekeeper self-registration (standard form OR Google Sign-Up)
 *   which enters a `pending` state requiring Admin approval before sign-in.
 */

import {
    apiRequest,
    escapeHtml,
    fetchCurrentUser,
    formatErrorDetails,
    setCsrfToken,
} from './api.js';

const tabSignin = document.getElementById('tab-signin');
const tabRegister = document.getElementById('tab-register');
const paneSignin = document.getElementById('pane-signin');
const paneRegister = document.getElementById('pane-register');

const form = document.getElementById('login-form');
const identifierInput = document.getElementById('identifier');
const passwordInput = document.getElementById('password');
const toggleBtn = document.getElementById('btn-toggle-pw');
const submitBtn = document.getElementById('btn-login');
const errorBox = document.getElementById('login-error');
const successBox = document.getElementById('login-success');
const rememberBox = document.getElementById('remember');
const googleBtnHost = document.getElementById('google-signin-btn');
const googleFallbackBtn = document.getElementById('google-signin-fallback');

const registerForm = document.getElementById('register-form');
const regNameInput = document.getElementById('reg-name');
const regUsernameInput = document.getElementById('reg-username');
const regEmailInput = document.getElementById('reg-email');
const regTerminalSelect = document.getElementById('reg-terminal');
const regPasswordInput = document.getElementById('reg-password');
const regConfirmInput = document.getElementById('reg-confirm');
const registerBtn = document.getElementById('btn-register');
const googleSignupHost = document.getElementById('google-signup-btn');
const googleSignupFallbackBtn = document.getElementById('google-signup-fallback');

let currentMode = 'signin';

const PATTERNS = {
    personName: /^[\p{L}][\p{L}\s'.-]{1,149}$/u,
    username: /^[A-Za-z][A-Za-z0-9._-]{2,31}$/,
    email: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/,
};

function showError(message) {
    successBox.classList.add('d-none');
    errorBox.textContent = message;
    errorBox.classList.remove('d-none');
}

function showSuccess(message) {
    errorBox.classList.add('d-none');
    successBox.textContent = message;
    successBox.classList.remove('d-none');
}

function clearNotices() {
    errorBox.classList.add('d-none');
    successBox.classList.add('d-none');
}

function setFieldInvalid(input, msg) {
    input.classList.add('is-invalid');
    const fb = input.parentElement?.querySelector('.invalid-feedback');
    if (fb) fb.textContent = msg;
}

function clearFieldInvalid(input) {
    input.classList.remove('is-invalid');
}

function switchMode(mode) {
    currentMode = mode === 'register' ? 'register' : 'signin';
    const isReg = currentMode === 'register';

    tabSignin.classList.toggle('active', !isReg);
    tabSignin.setAttribute('aria-selected', String(!isReg));
    tabRegister.classList.toggle('active', isReg);
    tabRegister.setAttribute('aria-selected', String(isReg));

    paneSignin.hidden = isReg;
    paneRegister.hidden = !isReg;
    document.title = isReg ? 'Timekeeper sign up · Routify' : 'Staff sign in · Routify';
    clearNotices();

    if (isReg) {
        regNameInput.focus();
    } else {
        identifierInput.focus();
    }
}

function redirectForRole(role) {
    if (role === 'admin') {
        window.location.replace('admin.html');
    } else if (role === 'timekeeper') {
        window.location.replace('timekeeper.html');
    }
}

async function handleGoogleCredential(response) {
    clearNotices();
    const credential = response?.credential;
    if (!credential) {
        showError('Google did not return a credential. Please try again.');
        return;
    }

    if (currentMode === 'register') {
        registerBtn.disabled = true;
        registerBtn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>Submitting Google registration…';
        try {
            const requestedTerminalId = regTerminalSelect?.value || null;
            const res = await apiRequest('/auth/google-register', {
                method: 'POST',
                body: {
                    credential,
                    requested_terminal_id: requestedTerminalId,
                },
            });
            registerForm.reset();
            showSuccess(
                res?.message ||
                'Google timekeeper account registered! Please wait for administrator approval before signing in.'
            );
        } catch (err) {
            showError(formatErrorDetails(err));
        } finally {
            registerBtn.disabled = false;
            registerBtn.innerHTML = '<i class="bi bi-person-check"></i>Submit for admin approval';
        }
        return;
    }

    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>Verifying Google account…';

    try {
        const res = await apiRequest('/auth/google', {
            method: 'POST',
            body: {
                credential,
                remember: rememberBox.checked,
            },
        });

        if (res?.data?.csrf_token) {
            setCsrfToken(res.data.csrf_token);
        }

        redirectForRole(res?.data?.user?.role);
    } catch (err) {
        showError(formatErrorDetails(err));
        submitBtn.disabled = false;
        submitBtn.innerHTML = '<i class="bi bi-box-arrow-in-right"></i>Sign in';
    }
}

function waitForGoogleIdentity(timeoutMs = 5000) {
    return new Promise((resolve) => {
        if (window.google?.accounts?.id) {
            resolve(window.google.accounts.id);
            return;
        }
        const started = Date.now();
        const timer = setInterval(() => {
            if (window.google?.accounts?.id) {
                clearInterval(timer);
                resolve(window.google.accounts.id);
            } else if (Date.now() - started >= timeoutMs) {
                clearInterval(timer);
                resolve(null);
            }
        }, 120);
    });
}

async function initGoogleButtons() {
    let clientId = '';
    try {
        const cfg = await apiRequest('/public/config', { method: 'GET' });
        clientId = String(cfg?.data?.google_client_id || '').trim();
    } catch {
        clientId = '';
    }

    if (!clientId) {
        googleFallbackBtn?.classList.remove('d-none');
        googleSignupFallbackBtn?.classList.remove('d-none');
        return;
    }

    const gis = await waitForGoogleIdentity();
    if (!gis) {
        googleFallbackBtn?.classList.remove('d-none');
        googleSignupFallbackBtn?.classList.remove('d-none');
        if (googleFallbackBtn) {
            googleFallbackBtn.innerHTML = '<i class="bi bi-google"></i>Google Sign-In unavailable offline';
        }
        if (googleSignupFallbackBtn) {
            googleSignupFallbackBtn.innerHTML = '<i class="bi bi-google"></i>Google Sign-Up unavailable offline';
        }
        return;
    }

    googleFallbackBtn?.classList.add('d-none');
    googleSignupFallbackBtn?.classList.add('d-none');

    gis.initialize({
        client_id: clientId,
        callback: handleGoogleCredential,
        auto_select: false,
        cancel_on_tap_outside: true,
    });

    const width = Math.min(380, Math.max(260, Math.floor(googleBtnHost?.clientWidth || 360)));
    if (googleBtnHost) {
        gis.renderButton(googleBtnHost, {
            type: 'standard',
            theme: 'outline',
            size: 'large',
            text: 'signin_with',
            shape: 'rectangular',
            logo_alignment: 'left',
            width,
        });
    }
    if (googleSignupHost) {
        gis.renderButton(googleSignupHost, {
            type: 'standard',
            theme: 'outline',
            size: 'large',
            text: 'signup_with',
            shape: 'rectangular',
            logo_alignment: 'left',
            width,
        });
    }
}

async function loadPublicTerminals() {
    if (!regTerminalSelect) return;
    try {
        const res = await apiRequest('/public/routes', { method: 'GET' });
        const routes = res?.data || [];
        const seen = new Map();
        for (const r of routes) {
            for (const s of r.stops || []) {
                const tid = s.terminal_id || '';
                if (tid && !seen.has(tid)) {
                    seen.set(tid, { id: tid, name: s.name || s.terminal_name || '', code: s.code || s.terminal_code || '' });
                }
            }
        }
        const options = [...seen.values()]
            .map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)} (${escapeHtml(t.code)})</option>`)
            .join('');
        if (options) {
            regTerminalSelect.insertAdjacentHTML('beforeend', options);
        }
    } catch {
        // Optional dropdown convenience only.
    }
}

document.addEventListener('DOMContentLoaded', async () => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('denied') === '1') {
        showError('Access denied. Please sign in with an authorized staff account to open that page.');
        window.history.replaceState({}, document.title, window.location.pathname);
    }

    // Auto-redirect if already signed in
    try {
        const user = await fetchCurrentUser();
        if (user?.role) {
            redirectForRole(user.role);
            return;
        }
    } catch {
        // Not authenticated; remain on login page
    }

    tabSignin?.addEventListener('click', () => switchMode('signin'));
    tabRegister?.addEventListener('click', () => switchMode('register'));

    if (params.get('mode') === 'register') {
        switchMode('register');
    }

    // Load Google Sign-In/Sign-Up buttons & public terminals in parallel
    initGoogleButtons();
    loadPublicTerminals();

    try {
        const res = await apiRequest('/auth/csrf');
        if (res?.data?.csrf_token) setCsrfToken(res.data.csrf_token);
        const remembered = res?.data?.remembered_username;
        if (remembered) {
            identifierInput.value = remembered;
            rememberBox.checked = true;
            if (currentMode === 'signin') passwordInput.focus();
        }
    } catch {
        // Optional convenience only.
    }

    toggleBtn.addEventListener('click', () => {
        const isPassword = passwordInput.type === 'password';
        passwordInput.type = isPassword ? 'text' : 'password';
        toggleBtn.innerHTML = isPassword ? '<i class="bi bi-eye-slash"></i>' : '<i class="bi bi-eye"></i>';
        toggleBtn.setAttribute('aria-label', isPassword ? 'Hide password' : 'Show password');
    });

    // Live input hygiene on registration fields
    regNameInput?.addEventListener('input', () => {
        regNameInput.value = regNameInput.value.replace(/[0-9]/g, '');
        clearFieldInvalid(regNameInput);
    });
    [regUsernameInput, regEmailInput, regPasswordInput, regConfirmInput].forEach((el) => {
        el?.addEventListener('input', () => clearFieldInvalid(el));
    });

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        clearNotices();

        const identifier = identifierInput.value.trim();
        const password = passwordInput.value;

        if (!identifier || !password) {
            showError('Please enter both username/email and password.');
            return;
        }

        submitBtn.disabled = true;
        submitBtn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>Signing in…';

        try {
            const res = await apiRequest('/auth/login', {
                method: 'POST',
                body: { identifier, password, remember: rememberBox.checked },
            });

            if (res?.data?.csrf_token) {
                setCsrfToken(res.data.csrf_token);
            }

            redirectForRole(res?.data?.user?.role);
        } catch (err) {
            showError(formatErrorDetails(err));
            submitBtn.disabled = false;
            submitBtn.innerHTML = '<i class="bi bi-box-arrow-in-right"></i>Sign in';
        }
    });

    registerForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        clearNotices();

        let ok = true;
        const fullName = regNameInput.value.trim().replace(/\s+/g, ' ');
        const username = regUsernameInput.value.trim();
        const email = regEmailInput.value.trim();
        const password = regPasswordInput.value;
        const confirmPassword = regConfirmInput.value;
        const requestedTerminalId = regTerminalSelect.value || null;

        if (!fullName || !PATTERNS.personName.test(fullName) || (fullName.match(/\p{L}/gu) || []).length < 2) {
            setFieldInvalid(regNameInput, 'Enter your real full name using letters only (e.g., Maria Santos).');
            ok = false;
        }
        if (!username || !PATTERNS.username.test(username)) {
            setFieldInvalid(regUsernameInput, 'Start with a letter (3–32 chars; letters, digits, ., _, - only).');
            ok = false;
        }
        if (!email || !PATTERNS.email.test(email)) {
            setFieldInvalid(regEmailInput, 'Enter a valid email address (e.g., maria@gmail.com).');
            ok = false;
        }
        if (!password || password.length < 8) {
            setFieldInvalid(regPasswordInput, 'Password must be at least 8 characters.');
            ok = false;
        }
        if (!confirmPassword || confirmPassword !== password) {
            setFieldInvalid(regConfirmInput, 'Passwords do not match.');
            ok = false;
        }

        if (!ok) {
            registerForm.querySelector('.is-invalid')?.focus();
            return;
        }

        registerBtn.disabled = true;
        registerBtn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>Submitting request…';

        try {
            const res = await apiRequest('/auth/register', {
                method: 'POST',
                body: {
                    full_name: fullName,
                    username,
                    email,
                    password,
                    confirm_password: confirmPassword,
                    requested_terminal_id: requestedTerminalId,
                },
            });

            registerForm.reset();
            showSuccess(
                res?.message ||
                'Account created! Your timekeeper registration is pending administrator approval before you can sign in.'
            );
        } catch (err) {
            showError(formatErrorDetails(err));
        } finally {
            registerBtn.disabled = false;
            registerBtn.innerHTML = '<i class="bi bi-person-check"></i>Submit for admin approval';
        }
    });
});
