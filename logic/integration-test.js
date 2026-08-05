// =====================================================================
// Smart Property — Integration Test  (اختبار تكامل شامل)
// ---------------------------------------------------------------------
// يشغّل سيناريو كاملاً على السيرفر الحيّ ويتحقق من:
//   • المصادقة برموز الجلسة ومنع انتحال هوية الأدمن
//   • دورة حياة العقار كاملة (إضافة / تعديل / حذف) مع التوثيق
//   • تسجيل كل عملية أدمن على سلسلة الهاش
//   • محرّك الذكاء بالعربية والإنجليزية
//   • سلامة السلسلة بعد كل العمليات
//
// التشغيل:  node logic/server.js   ثم في طرفية أخرى:  node logic/integration-test.js
// =====================================================================
'use strict';

const BASE = process.env.TEST_BASE || 'http://localhost:3000';

let passed = 0, failed = 0;
const failures = [];

function check(name, condition, detail = '') {
    if (condition) { passed++; console.log(`  ✓ ${name}`); }
    else { failed++; failures.push(name); console.log(`  ✗ ${name} ${detail ? '→ ' + detail : ''}`); }
}

function section(title) { console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 58 - title.length))}`); }

async function api(method, url, { token, json, form } = {}) {
    const headers = {};
    if (token) headers['x-auth-token'] = token;
    let body;
    if (json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form;
    const res = await fetch(BASE + url, { method, headers, body });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { status: res.status, data };
}

function fakeImage(name = 'test.png') {
    // ترويسة PNG صالحة (8 بايت) تكفي لاختبار الرفع
    const bytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    return new File([bytes], name, { type: 'image/png' });
}

(async () => {
    console.log('Smart Property — Integration Test');
    console.log('='.repeat(64));

    const stamp = Date.now();
    const ownerEmail  = `owner_${stamp}@test.com`;
    const buyerEmail  = `buyer_${stamp}@test.com`;

    // =================================================================
    section('1) المصادقة');
    // =================================================================
    const adminLogin = await api('POST', '/login', {
        json: { email: 'admin@smartproperty.com', password: 'admin123' }
    });
    check('تسجيل دخول الأدمن ينجح ويعيد رمز جلسة',
          adminLogin.data?.success && adminLogin.data?.token, JSON.stringify(adminLogin.data));
    const adminToken = adminLogin.data?.token;
    check('دور الأدمن صحيح', adminLogin.data?.role === 'admin');

    const badLogin = await api('POST', '/login', { json: { email: 'admin@smartproperty.com', password: 'wrong' } });
    check('كلمة مرور خاطئة تُرفض', badLogin.data?.success === false);

    const ownerSignup = await api('POST', '/signup', { json: { email: ownerEmail, password: 'pass12345' } });
    check('إنشاء حساب مالك جديد', ownerSignup.data?.success === true, JSON.stringify(ownerSignup.data));
    const ownerToken = ownerSignup.data?.token;

    const buyerSignup = await api('POST', '/signup', { json: { email: buyerEmail, password: 'pass12345' } });
    check('إنشاء حساب مشترٍ جديد', buyerSignup.data?.success === true);
    const buyerToken = buyerSignup.data?.token;

    const dupSignup = await api('POST', '/signup', { json: { email: ownerEmail, password: 'pass12345' } });
    check('منع تكرار الإيميل', dupSignup.data?.success === false);

    const weakPass = await api('POST', '/signup', { json: { email: `x${stamp}@t.com`, password: '12' } });
    check('رفض كلمة مرور قصيرة', weakPass.data?.success === false);

    const noPass = await api('POST', '/login', { json: { email: 'admin@smartproperty.com' } });
    check('دخول بلا كلمة مرور يُرَدّ برسالة واضحة لا بخطأ داخلي',
          noPass.data?.success === false && /required/i.test(noPass.data?.message || ''),
          JSON.stringify(noPass.data));

    const emptyBody = await api('POST', '/login', { json: {} });
    check('دخول بجسم فارغ لا يُسقط الطلب', emptyBody.data?.success === false);

    // كلمات المرور مجزّأة في القاعدة، والحسابات القديمة تُرقَّى عند الدخول
    const reLogin = await api('POST', '/login', {
        json: { email: 'admin@smartproperty.com', password: 'admin123' }
    });
    check('الدخول يظل ناجحاً بعد ترقية التجزئة', reLogin.data?.success === true);

    // =================================================================
    section('2) الحماية — لا انتحال لهوية الأدمن');
    // =================================================================
    const noToken = await api('GET', '/admin/stats');
    check('مسار الأدمن بلا رمز ⇒ 401', noToken.status === 401, 'status=' + noToken.status);

    const spoof = await fetch(BASE + '/admin/stats', {
        headers: { 'x-user-email': 'admin@smartproperty.com' }   // الثغرة القديمة
    });
    check('انتحال الهوية بترويسة x-user-email مرفوض', spoof.status === 401, 'status=' + spoof.status);

    const userOnAdmin = await api('GET', '/admin/stats', { token: ownerToken });
    check('مستخدم عادي على مسار الأدمن ⇒ 403', userOnAdmin.status === 403, 'status=' + userOnAdmin.status);

    const fakeToken = await api('GET', '/admin/stats', { token: 'deadbeef'.repeat(8) });
    check('رمز جلسة مزوَّر مرفوض', fakeToken.status === 401);

    const roleNoBody = await api('PUT', '/admin/users/1/role', { token: adminToken });
    check('تغيير الدور بلا جسم طلب لا يُسرّب خطأ داخلياً',
          roleNoBody.status === 400 && !/Cannot read/i.test(roleNoBody.data?.message || ''),
          JSON.stringify(roleNoBody.data));

    const roleArray = await api('PUT', '/admin/users/1/role', { token: adminToken, json: { role: ['admin'] } });
    check('دور غير نصّي مرفوض (لا تشويش أنواع)', roleArray.status === 400, 'status=' + roleArray.status);

    const badJson = await fetch(BASE + '/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad'
    });
    const badJsonData = await badJson.json().catch(() => ({}));
    check('JSON تالف يُرَدّ برسالة عامة لا بتفاصيل المحلّل',
          badJson.status === 400 && !/position|column/i.test(badJsonData.message || ''),
          JSON.stringify(badJsonData));

    // مسارات العقارات بلا جسم طلب إطلاقاً — يجب ألا تُسقط استثناءً داخلياً
    for (const [method, url] of [['POST', '/add-property'], ['POST', '/admin/properties']]) {
        const res = await fetch(BASE + url, { method, headers: { 'x-auth-token': adminToken } });
        const body = await res.json().catch(() => ({}));
        check(`${method} ${url} بلا جسم طلب يُرَدّ بخطأ تحقّق لا بخطأ خادم`,
              res.status === 400 && !/unexpected server/i.test(body.message || ''),
              `status=${res.status} ${body.message || ''}`);
    }

    const srcLeak = await fetch(BASE + '/logic/server.js');
    check('كود الخادم غير مخدوم للمتصفح', srcLeak.status === 404, 'status=' + srcLeak.status);
    const dbLeak = await fetch(BASE + '/logic/db.js');
    check('طبقة البيانات غير مخدومة للمتصفح', dbLeak.status === 404);
    const clientOk = await fetch(BASE + '/logic/api-client.js');
    check('سكربتات المتصفّح ما زالت تُخدَم', clientOk.status === 200);

    // =================================================================
    section('3) محرّك الذكاء — توليد الوصف');
    // =================================================================
    const aiNoAuth = await api('POST', '/generate-property-description', {
        json: { propertyName: 'X', propertyType: 'Villa', location: 'Y' }
    });
    check('توليد الوصف يتطلّب جلسة', aiNoAuth.status === 401);

    const aiEn = await api('POST', '/generate-property-description', {
        token: ownerToken,
        json: {
            propertyName: 'Cedar Heights', propertyType: 'Apartment', location: 'Jeddah',
            price: 185000, area: 140, bedrooms: 3, bathrooms: 2, yearBuilt: 2022,
            features: ['parking', 'elevator', 'balcony'], language: 'en', tone: 'professional'
        }
    });
    check('توليد وصف إنجليزي', aiEn.data?.success && aiEn.data.description.length > 120,
          aiEn.data?.description?.slice(0, 60));
    check('الوصف الإنجليزي يذكر عدد الغرف', /3 bedrooms/.test(aiEn.data?.description || ''));
    check('يعيد خطة الخطاب للتفسير', Array.isArray(aiEn.data?.analysis?.discoursePlan));

    const aiAr = await api('POST', '/generate-property-description', {
        token: ownerToken,
        json: {
            propertyName: 'برج الياسمين', propertyType: 'Villa', location: 'جدة',
            price: 480000, area: 320, bedrooms: 5, bathrooms: 4,
            features: ['pool', 'garden'], language: 'ar', tone: 'luxury'
        }
    });
    check('توليد وصف عربي', aiAr.data?.success && /[؀-ۿ]/.test(aiAr.data.description || ''));
    check('مطابقة العدد بالعربية (5 غرف نوم)', /5 غرف نوم/.test(aiAr.data?.description || ''),
          aiAr.data?.description?.slice(0, 80));

    // التنويع: نفس العقار بمحاولتين مختلفتين ⇒ نصّان مختلفان
    const v1 = await api('POST', '/generate-property-description', {
        token: ownerToken,
        json: { propertyName: 'Var Test', propertyType: 'House', location: 'Riyadh', price: 200000, area: 190, bedrooms: 4, variant: 0 }
    });
    const v2 = await api('POST', '/generate-property-description', {
        token: ownerToken,
        json: { propertyName: 'Var Test', propertyType: 'House', location: 'Riyadh', price: 200000, area: 190, bedrooms: 4, variant: 1 }
    });
    check('إعادة التوليد تعطي صياغة مختلفة', v1.data?.description !== v2.data?.description);

    const aiMissing = await api('POST', '/generate-property-description', {
        token: ownerToken, json: { propertyName: 'Incomplete' }
    });
    check('رفض التوليد عند نقص الحقول الأساسية', aiMissing.data?.success === false);

    // =================================================================
    section('4) دورة حياة العقار — المالك');
    // =================================================================
    const addForm = new FormData();
    addForm.set('propertyName', 'Integration Villa');
    addForm.set('price', '450000');
    addForm.set('propertyType', 'Villa');
    addForm.set('location', 'Test City');
    addForm.set('description', aiEn.data?.description || 'desc');
    addForm.set('ownerName', 'Test Owner');
    addForm.set('ownerNationalId', '1234567890');
    addForm.set('area', '300');
    addForm.set('bedrooms', '5');
    addForm.set('bathrooms', '4');
    addForm.set('purpose', 'sale');
    addForm.set('features', JSON.stringify(['pool', 'garden', 'parking']));
    addForm.set('image', fakeImage());

    const added = await api('POST', '/add-property', { token: ownerToken, form: addForm });
    check('إضافة عقار تنجح', added.data?.success === true, JSON.stringify(added.data));
    check('إضافة العقار تُعيد هاش الكتلة', typeof added.data?.txHash === 'string' && added.data.txHash.length === 64);
    const propId = added.data?.propertyId;

    const addNoAuth = await api('POST', '/add-property', { form: new FormData() });
    check('إضافة عقار بلا جلسة مرفوضة', addNoAuth.status === 401);

    const badForm = new FormData();
    badForm.set('propertyName', 'No Price');
    badForm.set('propertyType', 'House');
    badForm.set('location', 'Nowhere');
    badForm.set('ownerName', 'A');
    badForm.set('ownerNationalId', '1');
    badForm.set('price', '-5');
    const badAdd = await api('POST', '/add-property', { token: ownerToken, form: badForm });
    check('رفض سعر سالب', badAdd.status === 400, 'status=' + badAdd.status);

    const mine = await api('GET', `/get-properties?owner=${encodeURIComponent(ownerEmail)}`);
    check('جلب عقارات المالك', mine.data?.properties?.length === 1);
    check('الحقول الجديدة محفوظة (المساحة والغرف)',
          String(mine.data?.properties?.[0]?.area) === '300' && Number(mine.data?.properties?.[0]?.bedrooms) === 5);
    check('السمات محفوظة كمصفوفة', Array.isArray(mine.data?.properties?.[0]?.features) &&
          mine.data.properties[0].features.includes('pool'));
    check('الصورة مرفوعة ومربوطة', String(mine.data?.properties?.[0]?.image || '').startsWith('/images/'));

    // ---- تعديل ----
    const editForm = new FormData();
    editForm.set('price', '470000');
    editForm.set('location', 'Updated City');
    const edited = await api('PUT', `/update-property/${propId}`, { token: ownerToken, form: editForm });
    check('تعديل العقار ينجح', edited.data?.success === true, JSON.stringify(edited.data));
    check('التعديل يُسجَّل على البلوكشين', typeof edited.data?.txHash === 'string');
    check('التعديل يرصد الحقول المتغيّرة فقط',
          JSON.stringify(edited.data?.changedFields?.sort()) === JSON.stringify(['location', 'price']),
          JSON.stringify(edited.data?.changedFields));

    const noChange = await api('PUT', `/update-property/${propId}`, { token: ownerToken, form: (() => {
        const f = new FormData(); f.set('price', '470000'); return f;
    })() });
    check('التعديل بلا تغيير فعلي لا يُنشئ كتلة', noChange.data?.changed === false);

    const foreignEdit = await api('PUT', `/update-property/${propId}`, { token: buyerToken, form: (() => {
        const f = new FormData(); f.set('price', '1'); return f;
    })() });
    check('مستخدم آخر لا يستطيع تعديل عقار ليس له', foreignEdit.status === 403, 'status=' + foreignEdit.status);

    const foreignDelete = await api('DELETE', `/delete-property/${propId}`, { token: buyerToken });
    check('مستخدم آخر لا يستطيع حذف عقار ليس له', foreignDelete.status === 403);

    // ---- سجل العقار على السلسلة ----
    const history = await api('GET', `/property-history/${propId}`);
    check('سجل العقار يحوي كتلتَي الإضافة والتعديل',
          history.data?.history?.length === 2, JSON.stringify(history.data?.history?.map(h => h.type)));
    check('نوع أول كتلة ADD_PROPERTY', history.data?.history?.[0]?.type === 'ADD_PROPERTY');
    check('نوع ثاني كتلة UPDATE_PROPERTY', history.data?.history?.[1]?.type === 'UPDATE_PROPERTY');

    // =================================================================
    section('5) العقود');
    // =================================================================
    const ownContract = await api('POST', '/create-contract', {
        token: ownerToken,
        json: { propertyId: propId, action: 'buy', clientName: 'Self', clientNationalId: '1',
                clientPhone: '123', clientEmail: ownerEmail, paymentMethod: 'Cash', startDate: '2026-08-01' }
    });
    check('المالك لا يوقّع عقداً على عقاره', ownContract.status === 409, 'status=' + ownContract.status);

    const contract = await api('POST', '/create-contract', {
        token: buyerToken,
        json: { propertyId: propId, action: 'buy', clientName: 'Test Buyer', clientNationalId: '999',
                clientPhone: '0555', clientEmail: buyerEmail, paymentMethod: 'Cash', startDate: '2026-08-01' }
    });
    check('إبرام عقد شراء ينجح', contract.data?.success === true, JSON.stringify(contract.data));
    check('العقد يُسجَّل على البلوكشين', typeof contract.data?.txHash === 'string');

    const dupContract = await api('POST', '/create-contract', {
        token: buyerToken,
        json: { propertyId: propId, action: 'buy', clientName: 'Another', clientNationalId: '888',
                clientPhone: '0666', clientEmail: buyerEmail, paymentMethod: 'Cash', startDate: '2026-09-01' }
    });
    check('منع التوثيق المكرّر لعقار مبيع', dupContract.status === 409);

    const soldEdit = await api('PUT', `/update-property/${propId}`, { token: ownerToken, form: (() => {
        const f = new FormData(); f.set('price', '999'); return f;
    })() });
    check('لا يمكن تعديل عقار مبيع', soldEdit.status === 409, 'status=' + soldEdit.status);

    const soldDelete = await api('DELETE', `/delete-property/${propId}`, { token: ownerToken });
    check('لا يمكن حذف عقار عليه عقد', soldDelete.status === 409);

    const myContracts = await api('GET', `/get-my-contracts?email=${encodeURIComponent(buyerEmail)}`, { token: buyerToken });
    check('المشتري يرى عقده', myContracts.data?.contracts?.length === 1);

    const ownerContracts = await api('GET', `/get-contracts-on-my-properties?owner=${encodeURIComponent(ownerEmail)}`, { token: ownerToken });
    check('المالك يرى العقود على عقاراته', ownerContracts.data?.contracts?.length === 1);

    // ---- خصوصية البيانات الشخصية ----
    const leakAnon = await api('GET', `/get-my-contracts?email=${encodeURIComponent(buyerEmail)}`);
    check('عقود المستخدمين محميّة من الوصول المجهول', leakAnon.status === 401, 'status=' + leakAnon.status);

    const leakCross = await api('GET', `/get-my-contracts?email=${encodeURIComponent(buyerEmail)}`, { token: ownerToken });
    check('لا يقرأ مستخدم عقود مستخدم آخر', leakCross.status === 403, 'status=' + leakCross.status);

    const anonProps = await api('GET', '/get-properties');
    const anonOne = anonProps.data?.properties?.find(p => p.id === propId);
    check('رقم الهوية الوطنية غير مكشوف للزوّار', anonOne && anonOne.ownerNationalId === undefined);
    check('وثائق الملكية غير مكشوفة للزوّار',
          anonOne && Array.isArray(anonOne.ownershipDocs) && anonOne.ownershipDocs.length === 0);

    const ownerView = await api('GET', `/get-properties?owner=${encodeURIComponent(ownerEmail)}`, { token: ownerToken });
    check('المالك يرى بيانات هويّته كاملة',
          ownerView.data?.properties?.[0]?.ownerNationalId === '1234567890');

    const publicChainLeak = await api('GET', '/blockchain');
    const chainJson = JSON.stringify(publicChainLeak.data?.chain || []);
    check('السلسلة العامة لا تكشف أرقام الهوية أو البريد',
          !chainJson.includes('1234567890') && !chainJson.includes(buyerEmail));
    check('السلسلة العامة ما زالت تُثبت الحدث والهاش',
          (publicChainLeak.data?.chain || []).every(b => b.hash && b.type));

    // =================================================================
    section('6) لوحة الأدمن — كل عملية تُسجَّل على البلوكشين');
    // =================================================================
    const chainBefore = await api('GET', '/admin/blockchain', { token: adminToken });
    const blocksBefore = chainBefore.data?.stats?.totalBlocks || 0;
    const adminOpsBefore = chainBefore.data?.stats?.adminOperations || 0;

    const stats = await api('GET', '/admin/stats', { token: adminToken });
    check('إحصاءات الأدمن تعمل', stats.data?.success === true);
    check('الإحصاءات تشمل بيانات البلوكشين', typeof stats.data?.stats?.blockchain?.totalBlocks === 'number');

    // ---- الأدمن يضيف عقاراً ----
    const adminAddForm = new FormData();
    adminAddForm.set('propertyName', 'Admin Created Unit');
    adminAddForm.set('price', '120000');
    adminAddForm.set('propertyType', 'Apartment');
    adminAddForm.set('location', 'Admin City');
    adminAddForm.set('ownerName', 'Managed Owner');
    adminAddForm.set('ownerNationalId', '5555');
    adminAddForm.set('ownerEmail', ownerEmail);
    const adminAdd = await api('POST', '/admin/properties', { token: adminToken, form: adminAddForm });
    check('الأدمن يضيف عقاراً', adminAdd.data?.success === true, JSON.stringify(adminAdd.data));
    check('إضافة الأدمن تُنتج كتلة', typeof adminAdd.data?.txHash === 'string');
    const adminPropId = adminAdd.data?.propertyId;

    // ---- الأدمن يعدّل ----
    const adminEditForm = new FormData();
    adminEditForm.set('price', '135000');
    adminEditForm.set('ownerEmail', buyerEmail);          // نقل الملكية
    const adminEdit = await api('PUT', `/admin/properties/${adminPropId}`, { token: adminToken, form: adminEditForm });
    check('الأدمن يعدّل عقاراً', adminEdit.data?.success === true);
    check('تعديل الأدمن يُنتج كتلة', typeof adminEdit.data?.txHash === 'string');

    const afterTransfer = await api('GET', `/get-property/${adminPropId}`, { token: adminToken });
    check('الأدمن يستطيع فعلاً نقل ملكية العقار',
          afterTransfer.data?.property?.ownerEmail === buyerEmail,
          'ownerEmail = ' + afterTransfer.data?.property?.ownerEmail);

    // المالك العادي لا يستطيع نقل الملكية لنفسه
    const stealForm = new FormData();
    stealForm.set('ownerEmail', ownerEmail);
    stealForm.set('location', 'Steal Attempt');
    await api('PUT', `/update-property/${adminPropId}`, { token: buyerToken, form: stealForm });
    const afterSteal = await api('GET', `/get-property/${adminPropId}`, { token: adminToken });
    check('المالك لا يستطيع نقل ملكية عقاره لغيره',
          afterSteal.data?.property?.ownerEmail === buyerEmail,
          'ownerEmail = ' + afterSteal.data?.property?.ownerEmail);

    // نقل الملكية إلى حساب غير موجود مرفوض حتى لا يصبح العقار بلا مالك
    const ghostForm = new FormData();
    ghostForm.set('ownerEmail', 'ghost@nowhere.invalid');
    const ghost = await api('PUT', `/admin/properties/${adminPropId}`, { token: adminToken, form: ghostForm });
    check('نقل الملكية إلى حساب غير مسجَّل مرفوض', ghost.status === 400, 'status=' + ghost.status);

    // أعِد الملكية للأدمن حتى لا يمنع حذفُ المستخدم لاحقاً
    const restoreForm = new FormData();
    restoreForm.set('ownerEmail', 'admin@smartproperty.com');
    await api('PUT', `/admin/properties/${adminPropId}`, { token: adminToken, form: restoreForm });

    // ---- الأدمن يحذف ----
    const adminDelete = await api('DELETE', `/admin/properties/${adminPropId}`, { token: adminToken });
    check('الأدمن يحذف عقاراً', adminDelete.data?.success === true, JSON.stringify(adminDelete.data));
    check('حذف الأدمن يُنتج كتلة (الثغرة القديمة أُغلقت)',
          typeof adminDelete.data?.txHash === 'string' && adminDelete.data.txHash.length === 64);

    // ---- حذف عقار عليه عقود يحتاج تأكيداً ----
    const forceNeeded = await api('DELETE', `/admin/properties/${propId}`, { token: adminToken });
    check('حذف عقار عليه عقود يطلب تأكيداً', forceNeeded.status === 409 && forceNeeded.data?.requiresForce === true);

    // ---- إدارة المستخدمين ----
    const users = await api('GET', '/admin/users', { token: adminToken });
    check('قائمة المستخدمين تعمل', users.data?.success === true && users.data.users.length >= 3);
    const buyerRow = users.data?.users?.find(u => u.email === buyerEmail);
    check('عدّاد عقارات المستخدم يعمل',
          users.data?.users?.find(u => u.email === ownerEmail)?.propertyCount === 1);

    const selfRole = await api('PUT', `/admin/users/${users.data.users.find(u => u.role === 'admin').id}/role`, {
        token: adminToken, json: { role: 'user' }
    });
    check('الأدمن لا يغيّر دوره بنفسه', selfRole.status === 409, 'status=' + selfRole.status);

    const promote = await api('PUT', `/admin/users/${buyerRow.id}/role`, { token: adminToken, json: { role: 'admin' } });
    check('ترقية مستخدم إلى أدمن', promote.data?.success === true, JSON.stringify(promote.data));
    check('تغيير الدور يُنتج كتلة', typeof promote.data?.txHash === 'string');

    const buyerAfterPromote = await api('GET', '/admin/stats', { token: buyerToken });
    check('جلسة المستخدم تُبطَل فور تغيير دوره', buyerAfterPromote.status === 401, 'status=' + buyerAfterPromote.status);

    const demote = await api('PUT', `/admin/users/${buyerRow.id}/role`, { token: adminToken, json: { role: 'user' } });
    check('إعادة المستخدم إلى دور عادي', demote.data?.success === true);

    const badRole = await api('PUT', `/admin/users/${buyerRow.id}/role`, { token: adminToken, json: { role: 'root' } });
    check('رفض دور غير معروف', badRole.status === 400);

    const delOwner = await api('DELETE', `/admin/users/${users.data.users.find(u => u.email === ownerEmail).id}`, { token: adminToken });
    check('منع حذف مستخدم يملك عقارات', delOwner.status === 409, 'status=' + delOwner.status);

    const delBuyer = await api('DELETE', `/admin/users/${buyerRow.id}`, { token: adminToken });
    check('حذف مستخدم لا يملك عقارات', delBuyer.data?.success === true, JSON.stringify(delBuyer.data));
    check('حذف المستخدم يُنتج كتلة', typeof delBuyer.data?.txHash === 'string');

    // =================================================================
    section('7) التحقق النهائي من سلسلة الهاش');
    // =================================================================
    const chainAfter = await api('GET', '/admin/blockchain', { token: adminToken });
    const statsAfter = chainAfter.data?.stats;

    check('السلسلة سليمة بعد كل العمليات', chainAfter.data?.verification?.valid === true,
          JSON.stringify(chainAfter.data?.verification));

    // سبع عمليات إدارية ناجحة: إضافة + تعديلان + حذف عقار، ترقية + تخفيض دور، حذف مستخدم
    check('كل عملية أدمن ناجحة أنتجت كتلة (7 عمليات ⇒ 7 كتل)',
          (statsAfter?.adminOperations || 0) - adminOpsBefore === 7,
          `فرق = ${(statsAfter?.adminOperations || 0) - adminOpsBefore}`);
    // زائد كتلة UPDATE_PROPERTY واحدة من محاولة المالك ⇒ 8 كتل إجمالاً
    check('العمليات المرفوضة لم تُنتج كتلاً زائدة',
          (statsAfter?.totalBlocks || 0) - blocksBefore === 8,
          `كتل جديدة = ${(statsAfter?.totalBlocks || 0) - blocksBefore}`);

    const types = statsAfter?.byType || {};
    ['ADMIN_ADD_PROPERTY', 'ADMIN_UPDATE_PROPERTY', 'ADMIN_DELETE_PROPERTY',
     'ADMIN_UPDATE_USER_ROLE', 'ADMIN_DELETE_USER'].forEach(t => {
        check(`نوع الكتلة ${t} مسجَّل`, (types[t] || 0) > 0);
    });

    const adminBlocks = chainAfter.data?.chain?.filter(b => b.type.startsWith('ADMIN_')) || [];
    check('كل كتلة أدمن تحمل هوية المنفّذ',
          adminBlocks.length > 0 && adminBlocks.every(b => b.data.actor === 'admin@smartproperty.com'),
          JSON.stringify(adminBlocks.map(b => b.data.actor)));
    check('كل كتلة أدمن تحمل دور المنفّذ',
          adminBlocks.every(b => b.data.actorRole === 'admin'));

    const publicChain = await api('GET', '/blockchain');
    check('السلسلة العامة متاحة للتدقيق', Array.isArray(publicChain.data?.chain));

    // =================================================================
    console.log('\n' + '='.repeat(64));
    console.log(`النتيجة: ${passed} ناجح / ${failed} فاشل  (إجمالي ${passed + failed})`);
    if (failed) {
        console.log('\nالاختبارات الفاشلة:');
        failures.forEach(f => console.log('  • ' + f));
    }
    console.log('='.repeat(64));
    process.exit(failed ? 1 : 0);
})().catch(err => {
    console.error('\n❌ توقّف الاختبار:', err);
    process.exit(1);
});
