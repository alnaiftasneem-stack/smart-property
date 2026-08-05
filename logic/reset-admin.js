// =====================================================================
// Smart Property — أداة إصلاح حسابات الدخول
// ---------------------------------------------------------------------
// تستعمَل إذا تعذّر تسجيل الدخول لأي سبب. تقوم بـ:
//   • عرض كل الحسابات الموجودة في قاعدة البيانات
//   • التأكّد من وجود حساب أدمن بكلمة مرور معروفة
//   • التأكّد من وجود حساب مستخدم عادي للتجربة
//   • اختبار الدخول فعلياً بعد الإصلاح وطباعة النتيجة
//
// التشغيل (أوقف السيرفر أولاً بـ Ctrl+C):
//     node logic/reset-admin.js
// =====================================================================
'use strict';

const { initDatabase, usersRepo, queryAll } = require('./db');

const ADMIN = { email: 'admin@smartproperty.com', password: 'admin123', role: 'admin' };
const USER  = { email: 'admin@gmail.com',         password: '12345',    role: 'user'  };

function line() { console.log('─'.repeat(62)); }

(async () => {
    await initDatabase();

    line();
    console.log('الحسابات الموجودة حالياً:');
    line();
    const before = queryAll('SELECT id, email, role FROM users ORDER BY id');
    if (!before.length) console.log('  (لا يوجد أي حساب)');
    before.forEach(u => console.log(`  #${u.id}  ${u.email}   [${u.role || 'user'}]`));

    // ---------- إصلاح / إنشاء الحسابات ----------
    for (const acc of [ADMIN, USER]) {
        const existing = usersRepo.findByEmail(acc.email);

        if (!existing) {
            usersRepo.create(acc.email, acc.password, acc.role);
            console.log(`\n✔ أُنشئ حساب جديد: ${acc.email}`);
            continue;
        }

        usersRepo.setPassword(existing.id, acc.password);
        console.log(`\n✔ أُعيد ضبط كلمة مرور: ${acc.email}`);

        if ((existing.role || 'user') !== acc.role) {
            usersRepo.updateRole(existing.id, acc.role);
            console.log(`✔ صُحِّح الدور إلى: ${acc.role}`);
        }
    }

    // ---------- اختبار فعلي بعد الإصلاح ----------
    line();
    console.log('اختبار الدخول بعد الإصلاح:');
    line();

    let allOk = true;
    for (const acc of [ADMIN, USER]) {
        const result = usersRepo.authenticate(acc.email, acc.password);
        const ok = Boolean(result) && result.role === acc.role;
        if (!ok) allOk = false;
        console.log(`  ${ok ? '✔' : '✘'}  ${acc.email}  /  ${acc.password}   [${acc.role}]`);
    }

    line();
    if (allOk) {
        console.log('كل شيء جاهز. شغّل السيرفر الآن:  npm start');
        console.log('');
        console.log('  لوحة الإدارة   →  ' + ADMIN.email + '  /  ' + ADMIN.password);
        console.log('  مستخدم عادي    →  ' + USER.email  + '  /  ' + USER.password);
        console.log('');
        console.log('مهم: بعد تشغيل السيرفر اعمل تحديثاً قسرياً في المتصفح (Ctrl + Shift + R)');
        console.log('حتى لا يستعمل ملفات جافاسكربت قديمة مخزّنة في الذاكرة المؤقتة.');
    } else {
        console.log('تعذّر الإصلاح. تأكّد أنك تشغّل الأمر من داخل مجلّد smart-proj-update-fi');
        console.log('وأن السيرفر متوقّف (Ctrl + C) قبل تشغيل هذه الأداة.');
    }
    line();

    process.exit(allOk ? 0 : 1);
})().catch(err => {
    console.error('\n✘ خطأ:', err.message);
    console.error('تأكّد أنك في مجلّد المشروع وأن أمر npm install قد اكتمل.');
    process.exit(1);
});
