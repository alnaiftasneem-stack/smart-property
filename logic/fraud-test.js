// =====================================================================
// Smart Property — Fraud Detection Test  (اختبار كشف الاحتيال)
// ---------------------------------------------------------------------
// يبني صور PNG حقيقية داخل الاختبار (بلا أي مكتبة) ويحاكي سيناريو كامل:
//
//   المالك (أ) يسجّل عقاراً بصورة خاصة به
//   المالك (ب) يحاول رفع:
//        • نفس الملف بالضبط          ⇒ يُرفض بالبصمة الدقيقة
//        • نسخة معاد تحجيمها وضغطها  ⇒ يُرفض بالبصمة الإدراكية
//        • صورة مختلفة تماماً         ⇒ يُقبل
//   المالك (أ) يعيد رفع صورته على عقاره ⇒ يُقبل (لا يُقارَن بنفسه)
//   الأدمن يرى المحاولتين مسجَّلتين على البلوكشين
//
// التشغيل:  node logic/server.js   ثم:  node logic/fraud-test.js
// =====================================================================
'use strict';

const zlib = require('zlib');

const BASE = process.env.TEST_BASE || 'http://localhost:3000';

let passed = 0, failed = 0;
const failures = [];

function check(name, ok, detail = '') {
    if (ok) { passed++; console.log(`  ✓ ${name}`); }
    else { failed++; failures.push(name); console.log(`  ✗ ${name} ${detail ? '→ ' + detail : ''}`); }
}
function section(t) { console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 56 - t.length))}`); }

async function api(method, url, { token, json, form } = {}) {
    const headers = {};
    if (token) headers['x-auth-token'] = token;
    let body;
    if (json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form;
    const res = await fetch(BASE + url, { method, headers, body });
    let data = null;
    try { data = await res.json(); } catch (e) {}
    return { status: res.status, data };
}

// =====================================================================
// مولّد صور PNG — يسمح بإنتاج صورة بأي مقاس من نفس النمط البصري
// =====================================================================
function crc32(buf) {
    let c, crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c = (crc ^ buf[i]) & 0xff;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crc = (crc >>> 8) ^ c;
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const len  = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc  = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
}

/**
 * ينشئ صورة PNG بحجم size×size من دالة نمط تُرجع [r,g,b] لإحداثيات نسبية 0..1
 */
function makePng(size, pattern) {
    const raw = Buffer.alloc(size * (size * 3 + 1));
    let p = 0;
    for (let y = 0; y < size; y++) {
        raw[p++] = 0;                                  // filter: none
        for (let x = 0; x < size; x++) {
            const [r, g, b] = pattern(x / (size - 1), y / (size - 1));
            raw[p++] = r; raw[p++] = g; raw[p++] = b;
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        pngChunk('IEND', Buffer.alloc(0))
    ]);
}

/**
 * يحسب dHash من دالة النمط مباشرة — وهو ما ينتجه المتصفّح تماماً بعد
 * تصغير الصورة إلى 9×8، لأن النمط مستمر ولا يتأثر بدقّة الصورة الأصلية.
 */
function dhashOfPattern(pattern) {
    const W = 9, H = 8;
    const gray = [];
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const [r, g, b] = pattern(x / (W - 1), y / (H - 1));
            gray.push(0.299 * r + 0.587 * g + 0.114 * b);
        }
    }
    let bits = '';
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W - 1; x++) bits += gray[y * W + x] > gray[y * W + x + 1] ? '1' : '0';
    }
    let hex = '';
    for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    return hex;
}

// نمطان مختلفان بصرياً اختلافاً واضحاً
const patternA = (u, v) => [Math.round(255 * u), Math.round(255 * (1 - v)), Math.round(200 * u * v)];
const patternB = (u, v) => [Math.round(40 + 120 * v), Math.round(255 * (1 - u)), Math.round(255 * u)];

function fileFrom(buf, name) { return new File([buf], name, { type: 'image/png' }); }

function propertyForm(name, imageFile, phash, extra = {}) {
    const fd = new FormData();
    fd.set('propertyName', name);
    fd.set('price', '250000');
    fd.set('propertyType', 'Villa');
    fd.set('location', 'Fraud Test City');
    fd.set('ownerName', 'Test Owner');
    fd.set('ownerNationalId', '112233');
    fd.set('area', '210');
    fd.set('bedrooms', '4');
    Object.entries(extra).forEach(([k, v]) => fd.set(k, v));
    if (imageFile) fd.set('image', imageFile);
    if (phash) fd.set('imagePhash', phash);
    return fd;
}

// =====================================================================
(async () => {
    console.log('Smart Property — Fraud Detection Test');
    console.log('='.repeat(62));

    const stamp = Date.now();
    const ownerA = `owner_a_${stamp}@test.com`;
    const ownerB = `owner_b_${stamp}@test.com`;

    const tokenA = (await api('POST', '/signup', { json: { email: ownerA, password: 'pass12345' } })).data?.token;
    const tokenB = (await api('POST', '/signup', { json: { email: ownerB, password: 'pass12345' } })).data?.token;
    const admin  = await api('POST', '/login', { json: { email: 'admin@smartproperty.com', password: 'admin123' } });
    const tokenAdmin = admin.data?.token;

    check('تهيئة الحسابات', Boolean(tokenA && tokenB && tokenAdmin));

    // الصور: نفس النمط بمقاسين مختلفين ⇒ ملفان مختلفان بصرياً متطابقان
    const imgLarge = makePng(64, patternA);     // صورة المالك (أ) الأصلية
    const imgSmall = makePng(24, patternA);     // نسخة "معاد تحجيمها"
    const imgOther = makePng(64, patternB);     // صورة مختلفة تماماً

    const phashA = dhashOfPattern(patternA);
    const phashB = dhashOfPattern(patternB);

    check('الصورتان المتطابقتان بصرياً لهما بايتات مختلفة',
          !imgLarge.equals(imgSmall) && imgLarge.length !== imgSmall.length,
          `${imgLarge.length} vs ${imgSmall.length} bytes`);
    check('البصمة الإدراكية للنمطين مختلفة', phashA !== phashB, `${phashA} / ${phashB}`);

    // =================================================================
    section('1) المالك (أ) يسجّل عقاره');
    // =================================================================
    const created = await api('POST', '/add-property', {
        token: tokenA, form: propertyForm('Owner A Villa', fileFrom(imgLarge, 'villa.png'), phashA)
    });
    check('إضافة العقار الأصلي تنجح', created.data?.success === true, JSON.stringify(created.data));
    const propA = created.data?.propertyId;

    // =================================================================
    section('2) المالك (ب) يحاول سرقة الصورة');
    // =================================================================
    const exactAttempt = await api('POST', '/add-property', {
        token: tokenB, form: propertyForm('Stolen Exact', fileFrom(imgLarge, 'renamed.png'), phashA)
    });
    check('رفع نفس الملف بالضبط مرفوض', exactAttempt.status === 409, 'status=' + exactAttempt.status);
    check('سبب الرفض: تطابق دقيق', exactAttempt.data?.matchType === 'exact', exactAttempt.data?.matchType);
    check('التصنيف: محاولة احتيال لا خطأ مستخدم', exactAttempt.data?.severity === 'fraud');
    check('الرسالة تذكر العقار المتطابق',
          String(exactAttempt.data?.message || '').includes('Owner A Villa'), exactAttempt.data?.message);

    const resizedAttempt = await api('POST', '/add-property', {
        token: tokenB, form: propertyForm('Stolen Resized', fileFrom(imgSmall, 'small.png'), phashA)
    });
    check('رفع نسخة معاد تحجيمها مرفوض', resizedAttempt.status === 409, 'status=' + resizedAttempt.status);
    check('سبب الرفض: تطابق إدراكي', resizedAttempt.data?.matchType === 'similar', resizedAttempt.data?.matchType);
    check('نسبة التشابه مرتفعة', Number(resizedAttempt.data?.similarity) >= 90,
          'similarity=' + resizedAttempt.data?.similarity);

    // بلا بصمة إدراكية: البصمة الدقيقة وحدها ما زالت تحمي من الملف نفسه
    const noPhash = await api('POST', '/add-property', {
        token: tokenB, form: propertyForm('Stolen No Hash', fileFrom(imgLarge, 'nohash.png'), null)
    });
    check('البصمة الدقيقة تحمي حتى بلا بصمة إدراكية من المتصفّح', noPhash.status === 409);

    // =================================================================
    section('3) الاستخدام المشروع لا يُعاق');
    // =================================================================
    const legit = await api('POST', '/add-property', {
        token: tokenB, form: propertyForm('Owner B Villa', fileFrom(imgOther, 'other.png'), phashB)
    });
    check('صورة مختلفة تماماً تُقبل', legit.data?.success === true, JSON.stringify(legit.data));
    const propB = legit.data?.propertyId;

    const selfEdit = await api('PUT', `/update-property/${propA}`, {
        token: tokenA,
        form: (() => {
            const fd = new FormData();
            fd.set('price', '260000');
            fd.set('image', fileFrom(imgLarge, 'villa-again.png'));
            fd.set('imagePhash', phashA);
            return fd;
        })()
    });
    check('المالك يعيد رفع صورته على عقاره نفسه دون رفض',
          selfEdit.data?.success === true, JSON.stringify(selfEdit.data));

    const ownDuplicate = await api('POST', '/add-property', {
        token: tokenA, form: propertyForm('Owner A Second', fileFrom(imgLarge, 'again.png'), phashA)
    });
    check('استخدام المالك صورته على عقار ثانٍ يُرفض', ownDuplicate.status === 409);
    check('لكنه يُصنَّف تكراراً لا احتيالاً', ownDuplicate.data?.severity === 'duplicate',
          ownDuplicate.data?.severity);

    // =================================================================
    section('4) التوثيق على البلوكشين ولوحة الإدارة');
    // =================================================================
    const fraudView = await api('GET', '/admin/fraud-attempts', { token: tokenAdmin });
    check('لوحة الإدارة تعرض محاولات الاحتيال', fraudView.data?.success === true);

    const mine = (fraudView.data?.attempts || []).filter(a => a.attemptedBy === ownerB);
    check('المحاولات الثلاث للمالك (ب) مسجَّلة', mine.length === 3, 'count=' + mine.length);
    check('كل محاولة تحمل هوية من قام بها', mine.every(a => a.attemptedBy === ownerB));
    check('كل محاولة تشير إلى العقار الأصلي', mine.every(a => a.matchedPropertyId === propA));
    check('محاولة المالك نفسه لم تُسجَّل كاحتيال',
          !(fraudView.data?.attempts || []).some(a => a.attemptedBy === ownerA));

    const chain = await api('GET', '/admin/blockchain?type=FRAUD_ATTEMPT', { token: tokenAdmin });
    check('كتل FRAUD_ATTEMPT موجودة على السلسلة', (chain.data?.chain || []).length >= 3);
    check('السلسلة ما زالت سليمة بعد تسجيل المحاولات',
          chain.data?.verification?.valid === true, JSON.stringify(chain.data?.verification));

    const stats = await api('GET', '/admin/stats', { token: tokenAdmin });
    check('الإحصاءات تعرض عدد الوسائط المحميّة', Number(stats.data?.stats?.protectedMedia) > 0);
    check('الإحصاءات تعرض عدد محاولات الاحتيال', Number(stats.data?.stats?.fraudAttempts) >= 3);

    // =================================================================
    section('5) تحرير البصمة عند حذف العقار');
    // =================================================================
    await api('DELETE', `/delete-property/${propA}`, { token: tokenA });
    const afterDelete = await api('POST', '/add-property', {
        token: tokenB, form: propertyForm('Now Allowed', fileFrom(imgLarge, 'free.png'), phashA)
    });
    check('بعد حذف العقار تُحرَّر صورته ويمكن استخدامها',
          afterDelete.data?.success === true, JSON.stringify(afterDelete.data));

    // ---- تنظيف ----
    for (const [id, tok] of [[propB, tokenB], [afterDelete.data?.propertyId, tokenB]]) {
        if (id) await api('DELETE', `/delete-property/${id}`, { token: tok });
    }

    console.log('\n' + '='.repeat(62));
    console.log(`النتيجة: ${passed} ناجح / ${failed} فاشل  (إجمالي ${passed + failed})`);
    if (failed) { console.log('\nالفاشلة:'); failures.forEach(f => console.log('  • ' + f)); }
    console.log('='.repeat(62));
    process.exit(failed ? 1 : 0);
})().catch(err => {
    console.error('\n❌ توقّف الاختبار:', err);
    process.exit(1);
});
