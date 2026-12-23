/**
 * Staff Login Page Controller (Admin & Timekeeper)
 * Supports username/email + password login AND server-verified Google Sign-In
 * for registered staff accounts only.
 */

import {
    apiRequest,
    fetchCurrentUser,
    formatErrorDetails,
    setCsrfToken,
} from './api.js';

const form = document.getElementById('login-form');
const identifierInput = document.getElementById('identifier');
const passwordInput = document.getElementById('password');
const toggleBtn = document.getElementById('btn-toggle-pw');
const submitBtn = document.getElementById('btn-login');
const errorBox = document.getElementById('login-error');
const rememberBox = document.getElementById('remember');
const googleBtnHost = document.getElementById('google-signin-btn');
const googleFallbackBtn = document.getElementById('google-signin-fallback');

function showError(message) {
    errorBox.textContent = message;
    errorBox.classList.remove('d-none');
}

function clearError() {
    errorBox.classList.add('d-none');
}

function redirectForRole(role) {
    if (role === 'admin') {
        window.location.replace('admin.html');
    } else if (role === 'timekeeper') {
        window.location.replace('timekeeper.html');
    }
}

async function handleGoogleCredential(response) {
    clearError();
    const credential = response?.credential;
    if (!credential) {
        showError('Google Sign-In did not return a credential. Please try again.');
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

async function initGoogleSignIn() {
    if (!googleBtnHost) return;

    let clientId = '';
    try {
        const cfg = await apiRequest('/public/config', { method: 'GET' });
        clientId = String(cfg?.data?.google_client_id || '').trim();
    } catch {
        clientId = '';
    }

    if (!clientId) {
        googleFallbackBtn?.classList.remove('d-none');
        return;
    }

    const gis = await waitForGoogleIdentity();
    if (!gis) {
        googleFallbackBtn?.classList.remove('d-none');
        if (googleFallbackBtn) {
            googleFallbackBtn.innerHTML = '<i class="bi bi-google"></i>Google Sign-In unavailable offline';
        }
        return;
    }

    googleFallbackBtn?.classList.add('d-none');
    gis.initialize({
        client_id: clientId,
        callback: handleGoogleCredential,
        auto_select: false,
        cancel_on_tap_outside: true,
    });

    const width = Math.min(380, Math.max(260, Math.floor(googleBtnHost.clientWidth || 360)));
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

document.addEventListener('DOMContentLoaded', async () => {
    // Show clear access-denied notice if redirected by server-side page-guard.php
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

    // Load remembered username from HttpOnly cookie + initialize Google Sign-In in parallel
    initGoogleSignIn();

    try {
        const res = await apiRequest('/auth/csrf');
        if (res?.data?.csrf_token) setCsrfToken(res.data.csrf_token);
        const remembered = res?.data?.remembered_username;
        if (remembered) {
            identifierInput.value = remembered;
            rememberBox.checked = true;
            passwordInput.focus();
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

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        clearError();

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
});
