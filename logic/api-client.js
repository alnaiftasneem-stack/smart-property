// =====================================================================
// Smart Property — Front-end API Client  (عميل الواجهة البرمجية)
// ---------------------------------------------------------------------
// طبقة رقيقة تجلس بين صفحات العرض والسيرفر. مسؤولياتها:
//   • حفظ رمز الجلسة وإرساله مع كل طلب محميّ
//   • توحيد معالجة الأخطاء وانتهاء الجلسة
//   • دوال مساعدة مشتركة (تهريب HTML، تنسيق التواريخ والأسعار)
//
// تُحمَّل قبل بقية سكربتات الصفحة في كل ملف HTML.
// =====================================================================
'use strict';

const SmartAPI = (() => {

    const TOKEN_KEY = 'authToken';
    const EMAIL_KEY = 'userEmail';
    const ROLE_KEY  = 'userRole';

    // ---------- الجلسة ----------
    // نستعمل localStorage لا sessionStorage: الأخيرة خاصّة بالتبويب الواحد،
    // فلو فتح المستخدم الرابط في تبويب جديد وجد نفسه خارج حسابه.
    const store = window.localStorage;

    // ترحيل أي جلسة قديمة محفوظة في sessionStorage
    (function migrateLegacySession() {
        try {
            const old = sessionStorage.getItem(TOKEN_KEY);
            if (old && !store.getItem(TOKEN_KEY)) {
                store.setItem(TOKEN_KEY, old);
                store.setItem(EMAIL_KEY, sessionStorage.getItem(EMAIL_KEY) || '');
                store.setItem(ROLE_KEY,  sessionStorage.getItem(ROLE_KEY)  || 'user');
            }
            sessionStorage.removeItem(TOKEN_KEY);
            sessionStorage.removeItem(EMAIL_KEY);
            sessionStorage.removeItem(ROLE_KEY);
        } catch (e) { /* تجاهل */ }
    })();

    const session = {
        get token() { return store.getItem(TOKEN_KEY); },
        get email() { return store.getItem(EMAIL_KEY); },
        get role()  { return store.getItem(ROLE_KEY) || 'user'; },
        get isAuthenticated() { return Boolean(this.token && this.email); },
        get isAdmin() { return this.role === 'admin'; },

        save({ token, email, role }) {
            store.setItem(TOKEN_KEY, token);
            store.setItem(EMAIL_KEY, email);
            store.setItem(ROLE_KEY, role || 'user');
        },
        clear() {
            store.removeItem(TOKEN_KEY);
            store.removeItem(EMAIL_KEY);
            store.removeItem(ROLE_KEY);
        }
    };

    /** خطأ يحمل رمز الحالة حتى تستطيع الصفحة التمييز بين 401 و409 وغيرها. */
    class ApiError extends Error {
        constructor(message, status, data) {
            super(message);
            this.status = status;
            this.data   = data;
        }
    }

    /** ينقل المستخدم لصفحة الدخول مع سبب واضح بدل نافذة تنبيه مزعجة. */
    function goToSignIn(reason) {
        session.clear();
        window.location.href = '/sign.html?reason=' + encodeURIComponent(reason || 'expired');
    }

    function onSessionExpired() { goToSignIn('expired'); }

    /**
     * @param {string} method  GET | POST | PUT | DELETE
     * @param {string} url
     * @param {object} [opts]  { json, form, auth = true, silent }
     */
    async function request(method, url, opts = {}) {
        const headers = {};
        const useAuth = opts.auth !== false;

        if (useAuth && session.token) headers['x-auth-token'] = session.token;

        let body;
        if (opts.json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
        else if (opts.form) { body = opts.form; }

        let res;
        try {
            res = await fetch(url, { method, headers, body });
        } catch (netErr) {
            throw new ApiError('Network error. Is the server running?', 0, null);
        }

        let data = null;
        try { data = await res.json(); } catch (e) { data = null; }

        if (res.status === 401 && useAuth && !opts.silent) { onSessionExpired(); throw new ApiError('Unauthorized', 401, data); }
        if (!res.ok || (data && data.success === false)) {
            throw new ApiError((data && data.message) || `Request failed (${res.status})`, res.status, data);
        }
        return data;
    }

    const get    = (url, o)       => request('GET', url, o);
    const post   = (url, o)       => request('POST', url, o);
    const put    = (url, o)       => request('PUT', url, o);
    const del    = (url, o)       => request('DELETE', url, o);

    // ---------- حماية الصفحات ----------
    /** يعيد التوجيه لصفحة الدخول إن لم تكن هناك جلسة صالحة. */
    async function requireSession({ adminOnly = false } = {}) {
        if (!session.isAuthenticated) { goToSignIn('signin-required'); return null; }
        try {
            const me = await get('/me', { silent: true });
            store.setItem(ROLE_KEY, me.role);          // الدور الحقيقي من السيرفر
            if (adminOnly && me.role !== 'admin') {
                goToSignIn('admin-required');
                return null;
            }
            return me;
        } catch (e) {
            goToSignIn('expired');
            return null;
        }
    }

    async function signOut(redirect = '/home.html') {
        try { await post('/logout', { silent: true }); } catch (e) { /* تجاهل */ }
        session.clear();
        window.location.href = redirect;
    }

    // ---------- أدوات عرض مشتركة ----------
    /** تهريب HTML — إلزامي قبل حقن أي نص قادم من المستخدم. */
    function esc(v) {
        return String(v ?? '').replace(/[&<>"']/g, m => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
        }[m]));
    }

    const fmtMoney = v => {
        const n = Number(v);
        return Number.isFinite(n) ? n.toLocaleString('en-US') : String(v ?? '');
    };

    const fmtDate = ts => {
        if (!ts) return '';
        const d = new Date(Number(ts) || ts);
        return isNaN(d.getTime()) ? '' : d.toLocaleDateString();
    };

    const fmtDateTime = ts => {
        if (!ts) return '';
        const d = new Date(Number(ts) || ts);
        return isNaN(d.getTime()) ? '' : d.toLocaleString();
    };

    const shortHash = h => (h ? String(h).slice(0, 12) + '…' : '—');

    return {
        session, ApiError, request, get, post, put, delete: del,
        requireSession, signOut, esc, fmtMoney, fmtDate, fmtDateTime, shortHash
    };
})();

// إتاحة العميل عالمياً لصفحات العرض
window.SmartAPI = SmartAPI;
