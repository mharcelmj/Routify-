/**
 * Staff Login Page Controller (Admin & Timekeeper)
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

function redirectForRole(role) {
    if (role === 'admin') {
        window.location.href = 'admin.html';
    } else if (role === 'timekeeper') {
        window.location.href = 'timekeeper.html';
    }
}

document.addEventListener('DOMContentLoaded', async () => {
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

    // The server reads the "remember my username" cookie and returns it here.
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
        errorBox.classList.add('d-none');

        const identifier = identifierInput.value.trim();
        const password = passwordInput.value;

        if (!identifier || !password) {
            errorBox.textContent = 'Please enter both username/email and password.';
            errorBox.classList.remove('d-none');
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
            errorBox.textContent = formatErrorDetails(err);
            errorBox.classList.remove('d-none');
            submitBtn.disabled = false;
            submitBtn.innerHTML = '<i class="bi bi-box-arrow-in-right"></i>Sign in';
        }
    });
});
