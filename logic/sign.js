// =====================================================================
// Smart Property — Sign In / Sign Up  (منطق المصادقة في الواجهة)
// ---------------------------------------------------------------------
// يستقبل رمز الجلسة من السيرفر ويحفظه عبر SmartAPI، ثم يوجّه المستخدم:
//   • الأدمن  → لوحة الإدارة
//   • غيره    → لوحة صاحب العقار
// =====================================================================
'use strict';

const container   = document.getElementById('container');
const registerBtn = document.getElementById('registerBtn');
const loginBtn    = document.getElementById('loginBtn');

registerBtn.addEventListener('click', () => container.classList.add('active'));
loginBtn.addEventListener('click',    () => container.classList.remove('active'));

function showMsg(elId, text, ok) {
    const el = document.getElementById(elId);
    el.textContent = text;
    el.className   = 'auth-message ' + (ok ? 'success' : 'error');
}

function landingPage(role) {
    return role === 'admin' ? '/admin.html' : '/property.html';
}

// ---------------------------------------------------------------------
// سبب الوصول لهذه الصفحة (يُمرَّر من api-client عند انتهاء الجلسة)
// ---------------------------------------------------------------------
(function explainRedirect() {
    const reason = new URLSearchParams(window.location.search).get('reason');
    if (!reason) return;

    const messages = {
        'expired':         'Your session ended. Please sign in again.',
        'signin-required': 'Please sign in to continue.',
        'admin-required':  'That page is for administrators only. Sign in with an administrator account.'
    };
    showMsg('signin-message', messages[reason] || 'Please sign in.', false);
})();

// ---------------------------------------------------------------------
// جلسة صالحة أصلاً؟ لا داعي لإعادة تسجيل الدخول
// ---------------------------------------------------------------------
(async function skipIfSignedIn() {
    // إن وصل المستخدم إلى هنا برسالة سبب، نتركه يقرأها ولا نعيد توجيهه
    if (new URLSearchParams(window.location.search).get('reason')) return;
    if (!SmartAPI.session.isAuthenticated) return;
    try {
        const me = await SmartAPI.get('/me', { silent: true });
        window.location.href = landingPage(me.role);
    } catch (e) {
        SmartAPI.session.clear();          // رمز قديم أو منتهٍ
    }
})();

async function submitAuth(formEl, endpoint, messageId, successText) {
    const fd = new FormData(formEl);
    const payload = {
        email:    String(fd.get('email') || '').trim(),
        password: String(fd.get('password') || '')
    };

    const button = formEl.querySelector('button[type="submit"]');
    const label  = button.textContent;
    button.disabled = true;
    button.textContent = 'Please wait…';

    try {
        const data = await SmartAPI.post(endpoint, { json: payload, auth: false, silent: true });
        SmartAPI.session.save({ token: data.token, email: data.email, role: data.role });
        showMsg(messageId, successText, true);
        setTimeout(() => (window.location.href = landingPage(data.role)), 400);
    } catch (err) {
        showMsg(messageId, err.message || 'Request failed', false);
    } finally {
        button.disabled = false;
        button.textContent = label;
    }
}

document.getElementById('signInForm').addEventListener('submit', e => {
    e.preventDefault();
    submitAuth(e.target, '/login', 'signin-message', 'Signed in successfully');
});

document.getElementById('signUpForm').addEventListener('submit', e => {
    e.preventDefault();
    submitAuth(e.target, '/signup', 'signup-message', 'Account created successfully');
});
