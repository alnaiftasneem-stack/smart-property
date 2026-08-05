// =====================================================================
// Smart Property — API Layer  (طبقة الواجهة البرمجية)
// ---------------------------------------------------------------------
// هذه الطبقة لا تكتب SQL ولا تحسب هاشات ولا تولّد نصوصاً. مهمتها:
//   • استقبال الطلبات والتحقق من الصلاحيات
//   • التحقق من صحّة المدخلات وقواعد العمل
//   • استدعاء الطبقات: db.js (البيانات) / blockchain.js (التوثيق)
//     / ai-engine.js (الذكاء)
//   • إعادة الاستجابة
//
// قاعدة ذهبية في هذا الملف: أي عملية تُغيّر حالة النظام — سواء نفّذها
// المالك أو الأدمن — يجب أن تُسجَّل ككتلة على سلسلة الهاش قبل الرد.
// =====================================================================
'use strict';

const express    = require('express');
const fs         = require('fs');
const path       = require('path');
const crypto     = require('crypto');
const bodyParser = require('body-parser');
const multer     = require('multer');

const {
    initDatabase, usersRepo, propertiesRepo, contractsRepo, sessionsRepo,
    fingerprintsRepo, computePropertyStatus
} = require('./db');

const fraud = require('./fraud-detector');

const {
    BLOCK_TYPES, initBlockchain, addBlock,
    getChain, getPropertyHistory, verifyChain, getChainStats
} = require('./blockchain');

const { generateDescription } = require('./ai-engine');

const app  = express();
const PORT = process.env.PORT || 3000;

// ===== مسارات الطبقات =====
const ROOT       = path.join(__dirname, '..');
const VIEWS_DIR  = path.join(ROOT, 'presentation');
const LOGIC_DIR  = path.join(ROOT, 'logic');
const DATA_DIR   = path.join(ROOT, 'data');
const IMAGES_DIR = path.join(DATA_DIR, 'images');
const DOCS_DIR   = path.join(DATA_DIR, 'ownership_docs');

// ===== Middleware =====
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.json({ limit: '2mb' }));

// ===== رفع الملفات =====
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const dir = file.fieldname === 'ownershipDocs' ? DOCS_DIR : IMAGES_DIR;
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
    },
    filename: (req, file, cb) => {
        const safe = String(file.originalname).replace(/[^\w.\-]+/g, '_');
        cb(null, `${Date.now()}-${safe}`);
    }
});
const upload = multer({
    storage,
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ok = /\.(jpe?g|png|webp|gif|pdf)$/i.test(file.originalname);
        cb(ok ? null : new Error('Unsupported file type'), ok);
    }
});
const propertyUpload = upload.fields([
    { name: 'image',         maxCount: 1 },
    { name: 'ownershipDocs', maxCount: 5 }
]);

// ===== ملفات ثابتة =====
app.use(express.static(VIEWS_DIR));
app.use('/images', express.static(IMAGES_DIR));

// سكربتات المتصفّح فقط — لا يُخدَم كود الخادم (server / db / blockchain / ai-engine)
const BROWSER_SCRIPTS = new Set([
    'api-client.js', 'image-fingerprint.js',
    'home.js', 'sign.js', 'property.js', 'contracts.js', 'admin.js'
]);
app.get('/logic/:file', (req, res) => {
    if (!BROWSER_SCRIPTS.has(req.params.file)) return res.status(404).end();
    res.type('application/javascript').sendFile(path.join(LOGIC_DIR, req.params.file));
});

// ===== صفحات العرض =====
const page = f => (req, res) => res.sendFile(path.join(VIEWS_DIR, f));
app.get('/',               page('home.html'));
app.get('/home.html',      page('home.html'));
app.get('/sign.html',      page('sign.html'));
app.get('/login',          page('sign.html'));
app.get('/property.html',  page('property.html'));
app.get('/contracts.html', page('contracts.html'));
app.get('/admin.html',     page('admin.html'));

// =====================================================================
// المصادقة — رموز جلسة في الذاكرة
// ---------------------------------------------------------------------
// الإصدار السابق كان يثق بترويسة x-user-email القادمة من المتصفح، وهو ما
// يسمح لأي شخص بانتحال هوية الأدمن. الآن يصدر السيرفر رمزاً عشوائياً عند
// تسجيل الدخول، ولا يُقبل أي طلب محمي بدونه.
// =====================================================================
const SESSION_TTL = 12 * 60 * 60 * 1000;          // 12 ساعة

function issueToken(user) {
    const token = crypto.randomBytes(32).toString('hex');
    sessionsRepo.create(token, user.email, user.role || 'user');
    return token;
}

function readSession(req) {
    const token = req.headers['x-auth-token'];
    if (!token) return null;

    const s = sessionsRepo.find(token);
    if (!s) return null;
    if (Date.now() - Number(s.createdAt) > SESSION_TTL) {
        sessionsRepo.remove(token);
        return null;
    }
    return { email: s.email, role: s.role, token };
}

function requireAuth(req, res, next) {
    const s = readSession(req);
    if (!s) return res.status(401).json({ success: false, message: 'Session expired. Please sign in again.' });
    req.user = s;
    next();
}

function requireAdmin(req, res, next) {
    const s = readSession(req);
    if (!s)  return res.status(401).json({ success: false, message: 'Session expired. Please sign in again.' });
    if (s.role !== 'admin') return res.status(403).json({ success: false, message: 'Administrator access required.' });
    req.user = s;
    next();
}

/** يقرأ الجلسة إن وُجدت دون أن يرفض الطلب. */
function optionalAuth(req, res, next) { req.user = readSession(req); next(); }

// كنس الجلسات المنتهية دورياً حتى لا تتراكم في القاعدة
setInterval(() => sessionsRepo.purgeExpired(SESSION_TTL), 30 * 60 * 1000).unref();

// =====================================================================
// أدوات مساعدة
// =====================================================================

function toNumberOrNull(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/** يوحّد قائمة السمات القادمة من الفورم إلى مصفوفة نظيفة. */
function parseFeatures(raw) {
    if (raw === undefined || raw === null) return null;
    let arr;
    if (Array.isArray(raw)) arr = raw;
    else {
        const s = String(raw).trim();
        if (!s) return [];
        try {
            const parsed = JSON.parse(s);
            arr = Array.isArray(parsed) ? parsed : String(s).split(',');
        } catch (e) { arr = s.split(','); }
    }
    return arr.map(x => String(x).trim()).filter(Boolean)
              .filter((x, i, a) => a.indexOf(x) === i);
}

/** يحذف ملفاً مرفوعاً بأمان (داخل مجلدات البيانات فقط). */
function removeUploadedFile(relPath) {
    if (!relPath || typeof relPath !== 'string') return;
    const base = relPath.startsWith('/images/') ? IMAGES_DIR
               : relPath.startsWith('/ownership_docs/') ? DOCS_DIR
               : null;
    if (!base) return;
    const abs = path.join(base, path.basename(relPath));
    if (abs.startsWith(base) && fs.existsSync(abs)) {
        try { fs.unlinkSync(abs); } catch (e) { /* تجاهل */ }
    }
}

/** يبني كائن حقول العقار من جسم الطلب (يتجاهل غير المُرسَل). */
function buildPropertyPayload(rawBody, { partial = false } = {}) {
    const body = rawBody || {};          // Express 5 يترك req.body غير معرَّف بلا جسم طلب
    const out  = {};
    const setIf = (key, value) => {
        if (partial && value === undefined) return;
        out[key] = value === undefined ? null : value;
    };

    setIf('ownerEmail',      body.ownerEmail      !== undefined ? String(body.ownerEmail).trim()      : undefined);
    setIf('propertyName',    body.propertyName    !== undefined ? String(body.propertyName).trim()    : undefined);
    setIf('price',           body.price           !== undefined ? String(body.price).trim()           : undefined);
    setIf('propertyType',    body.propertyType    !== undefined ? String(body.propertyType).trim()    : undefined);
    setIf('location',        body.location        !== undefined ? String(body.location).trim()        : undefined);
    setIf('description',     body.description     !== undefined ? String(body.description).trim()     : undefined);
    setIf('ownerName',       body.ownerName       !== undefined ? String(body.ownerName).trim()       : undefined);
    setIf('ownerNationalId', body.ownerNationalId !== undefined ? String(body.ownerNationalId).trim() : undefined);
    setIf('area',            body.area            !== undefined ? String(body.area).trim()            : undefined);
    setIf('bedrooms',        body.bedrooms        !== undefined ? toNumberOrNull(body.bedrooms)       : undefined);
    setIf('bathrooms',       body.bathrooms       !== undefined ? toNumberOrNull(body.bathrooms)      : undefined);
    setIf('floorNumber',     body.floorNumber     !== undefined ? toNumberOrNull(body.floorNumber)    : undefined);
    setIf('yearBuilt',       body.yearBuilt       !== undefined ? toNumberOrNull(body.yearBuilt)      : undefined);

    if (body.furnished !== undefined) {
        out.furnished = (body.furnished === '1' || body.furnished === 'true' || body.furnished === true) ? 1 : 0;
    }
    if (body.purpose !== undefined) {
        out.purpose = String(body.purpose).toLowerCase() === 'rent' ? 'rent' : 'sale';
    }
    const feats = parseFeatures(body.features);
    if (feats !== null) out.features = JSON.stringify(feats);

    return out;
}

// =====================================================================
// كشف الاحتيال في الوسائط
// ---------------------------------------------------------------------
// كل مسار يرفع ملفات يمرّ من هنا قبل حفظ أي شيء في القاعدة.
// =====================================================================

/** يجمع الملفات المرفوعة مع بصماتها الإدراكية القادمة من المتصفّح. */
function collectUploadedFiles(req) {
    const files = [];
    if (!req.files) return files;

    if (req.files.image) {
        files.push({
            absPath:  req.files.image[0].path,
            relPath:  `/images/${req.files.image[0].filename}`,
            fileName: req.files.image[0].originalname,
            kind:     'image',
            phash:    req.body.imagePhash
        });
    }

    if (req.files.ownershipDocs) {
        // البصمات تصل كمصفوفة JSON بنفس ترتيب الملفات
        let docHashes = [];
        try {
            const parsed = JSON.parse(req.body.ownershipDocsPhash || '[]');
            if (Array.isArray(parsed)) docHashes = parsed;
        } catch (e) { docHashes = []; }

        req.files.ownershipDocs.forEach((f, i) => files.push({
            absPath:  f.path,
            relPath:  `/ownership_docs/${f.filename}`,
            fileName: f.originalname,
            kind:     'document',
            phash:    docHashes[i]
        }));
    }
    return files;
}

/**
 * يفحص الملفات المرفوعة. عند اكتشاف تكرار:
 *   • يحذف الملفات المرفوعة من القرص
 *   • يسجّل كتلة FRAUD_ATTEMPT إن كان التكرار عبر مالك آخر
 *   • يردّ برسالة واضحة ويعيد true حتى يتوقّف المسار
 *
 * @returns {{ blocked: boolean, fingerprints: Array }}
 */
function screenUpload(req, res, { exceptPropertyId = null, cleanup } = {}) {
    const files = collectUploadedFiles(req);
    if (!files.length) return { blocked: false, fingerprints: [] };

    const { fingerprints, violation } = fraud.inspectUpload(files, {
        uploaderEmail: req.user.email,
        exceptPropertyId
    });

    if (!violation) return { blocked: false, fingerprints };

    if (cleanup) cleanup();

    // تكرار عند نفس المالك خطأ إداري؛ أما عبر مالك آخر فمحاولة انتحال تُوثَّق
    if (violation.severity === 'fraud') {
        addBlock(BLOCK_TYPES.FRAUD_ATTEMPT, {
            reason:              'duplicate-media',
            kind:                violation.kind,
            matchType:           violation.matchType,
            similarity:          violation.similarity,
            fileName:            violation.fileName,
            matchedPropertyId:   violation.matchedPropertyId,
            matchedPropertyName: violation.matchedPropertyName,
            matchedOwnerEmail:   violation.matchedOwnerEmail,
            attemptedPropertyId: exceptPropertyId
        }, actorMeta(req.user));
    }

    res.status(409).json({
        success: false,
        fraudDetected: true,
        severity:   violation.severity,
        matchType:  violation.matchType,
        similarity: violation.similarity,
        matchedPropertyId:   violation.matchedPropertyId,
        matchedPropertyName: violation.matchedPropertyName,
        message: fraud.describeViolation(violation)
    });

    return { blocked: true, fingerprints: [] };
}

/** التحقق من الحقول الإلزامية لإنشاء عقار. */
function validateNewProperty(p) {
    const errors = [];
    if (!p.propertyName)    errors.push('Property name is required.');
    if (!p.propertyType)    errors.push('Property type is required.');
    if (!p.location)        errors.push('Location is required.');
    if (!p.ownerName)       errors.push('Owner name is required.');
    if (!p.ownerNationalId) errors.push('Owner national ID is required.');
    const price = Number(p.price);
    if (!Number.isFinite(price) || price <= 0) errors.push('Price must be a positive number.');
    return errors;
}

/** هل يملك هذا المستخدم العقار (أو هو أدمن)؟ */
function canModifyProperty(user, property) {
    if (!user || !property) return false;
    if (user.role === 'admin') return true;
    return property.ownerEmail && property.ownerEmail === user.email;
}

const actorMeta = user => ({ actor: user.email, actorRole: user.role });

/**
 * يزيل البيانات الشخصية من العقار قبل إرساله لطرف لا يملكه.
 * رقم الهوية الوطنية ووثائق الملكية لا تُعرض إلا للمالك أو الأدمن.
 */
function publicProperty(p, user) {
    if (!p) return p;
    const privileged = user && (user.role === 'admin' || user.email === p.ownerEmail);
    if (privileged) return p;
    const { ownerNationalId, ownershipDocs, ...safe } = p;
    return { ...safe, ownershipDocs: [] };
}

// =====================================================================
// AUTH ROUTES
// =====================================================================

app.post('/login', (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) {
        return res.json({ success: false, message: 'Email and password are required.' });
    }

    const user = usersRepo.authenticate(String(email).trim(), String(password));
    if (!user) return res.json({ success: false, message: 'Email or password incorrect.' });

    const token = issueToken(user);
    res.json({ success: true, email: user.email, role: user.role || 'user', token });
});

app.post('/signup', (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) {
        return res.json({ success: false, message: 'Email and password are required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.json({ success: false, message: 'Please enter a valid email address.' });
    }
    if (String(password).length < 5) {
        return res.json({ success: false, message: 'Password must be at least 5 characters.' });
    }
    if (usersRepo.findByEmail(email)) {
        return res.json({ success: false, message: 'This email is already registered.' });
    }

    try {
        usersRepo.create(email, password, 'user');
        const user  = usersRepo.findByEmail(email);
        const token = issueToken(user);
        res.json({ success: true, email: user.email, role: user.role, token });
    } catch (err) {
        console.error('signup:', err);
        res.json({ success: false, message: 'Could not create account.' });
    }
});

app.post('/logout', optionalAuth, (req, res) => {
    if (req.user) sessionsRepo.remove(req.user.token);
    res.json({ success: true });
});

/** يتحقق المتصفح من صلاحية جلسته عند تحميل أي صفحة محمية. */
app.get('/me', optionalAuth, (req, res) => {
    if (!req.user) return res.status(401).json({ success: false });
    res.json({ success: true, email: req.user.email, role: req.user.role });
});

// =====================================================================
// AI LAYER ROUTE — توليد وصف العقار
// =====================================================================
app.post('/generate-property-description', requireAuth, async (req, res) => {
    const b = req.body || {};

    if (!b.propertyName || !b.propertyType || !b.location) {
        return res.json({
            success: false,
            message: 'Property name, type and location are required before generating a description.'
        });
    }

    try {
        const result = await generateDescription({
            propertyName: b.propertyName,
            propertyType: b.propertyType,
            location:     b.location,
            price:        b.price,
            area:         b.area,
            bedrooms:     b.bedrooms,
            bathrooms:    b.bathrooms,
            floor:        b.floorNumber,
            yearBuilt:    b.yearBuilt,
            furnished:    b.furnished === '1' || b.furnished === true || b.furnished === 'true',
            features:     parseFeatures(b.features) || [],
            purpose:      b.purpose,
            tone:         b.tone,
            language:     b.language,
            variant:      b.variant
        });

        res.json({ success: true, ...result });
    } catch (err) {
        console.error('AI description:', err);
        res.status(500).json({ success: false, message: 'Description engine failed.' });
    }
});

// =====================================================================
// PROPERTIES — العقارات
// =====================================================================

// ---- إضافة عقار (المالك) ----
app.post('/add-property', requireAuth, propertyUpload, (req, res) => {
    const payload = buildPropertyPayload(req.body);
    const errors  = validateNewProperty(payload);

    const cleanupUploads = () => {
        if (req.files) Object.values(req.files).flat()
            .forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
    };

    if (errors.length) {
        cleanupUploads();
        return res.status(400).json({ success: false, message: errors.join(' ') });
    }

    // 🛡️ كشف الاحتيال قبل أي كتابة في القاعدة
    const screen = screenUpload(req, res, { cleanup: cleanupUploads });
    if (screen.blocked) return;

    payload.ownerEmail    = req.user.email;
    payload.image         = req.files?.image ? `/images/${req.files.image[0].filename}` : '';
    payload.ownershipDocs = JSON.stringify(
        req.files?.ownershipDocs ? req.files.ownershipDocs.map(f => `/ownership_docs/${f.filename}`) : []
    );

    try {
        const newId = propertiesRepo.create(payload);
        fraud.registerFingerprints(newId, payload.ownerEmail, screen.fingerprints);

        const block = addBlock(BLOCK_TYPES.ADD_PROPERTY, {
            propertyId:   newId,
            propertyName: payload.propertyName,
            propertyType: payload.propertyType,
            price:        payload.price,
            location:     payload.location,
            ownerName:    payload.ownerName,
            ownerEmail:   payload.ownerEmail
        }, actorMeta(req.user));

        res.json({ success: true, propertyId: newId, txHash: block.hash });
    } catch (err) {
        console.error('add-property:', err);
        res.status(500).json({ success: false, message: 'Could not save the property.' });
    }
});

// ---- قائمة العقارات ----
app.get('/get-properties', optionalAuth, (req, res) => {
    try {
        const list = propertiesRepo.findAll(req.query.owner || null)
            .map(p => publicProperty(p, req.user));
        res.json({ properties: list });
    } catch (err) {
        console.error('get-properties:', err);
        res.json({ properties: [] });
    }
});

// ---- عقار واحد ----
app.get('/get-property/:id', optionalAuth, (req, res) => {
    try {
        const property = propertiesRepo.findById(req.params.id);
        if (!property) return res.status(404).json({ property: null, message: 'Property not found.' });
        res.json({ property: publicProperty(property, req.user) });
    } catch (err) {
        console.error('get-property:', err);
        res.status(500).json({ property: null });
    }
});

// ---- وثائق الملكية: لا تُخدَم إلا للمالك أو الأدمن ----
app.get('/ownership_docs/:file', requireAuth, (req, res) => {
    const rel = '/ownership_docs/' + req.params.file;
    // استعلام مستهدف بدل تحميل كل العقارات وحساب حالاتها لكل طلب ملف
    const owns = propertiesRepo.findDocumentOwners(rel).some(p =>
        req.user.role === 'admin' || p.ownerEmail === req.user.email);

    if (!owns) return res.status(403).json({ success: false, message: 'Access denied.' });

    const abs = path.join(DOCS_DIR, path.basename(req.params.file));
    if (!abs.startsWith(DOCS_DIR) || !fs.existsSync(abs)) return res.status(404).end();
    res.sendFile(abs);
});

// ---- سجل العقار على البلوكشين (عام — للتحقق العلني) ----
app.get('/property-history/:id', optionalAuth, (req, res) => {
    try {
        const property = propertiesRepo.findRaw(req.params.id);
        const privileged = req.user &&
            (req.user.role === 'admin' || (property && property.ownerEmail === req.user.email));

        const history = getPropertyHistory(req.params.id).map(b => ({
            id: b.id, type: b.type, hash: b.hash, prevHash: b.prevHash,
            timestamp: b.timestamp,
            // البريد الكامل للمالك والأدمن فقط؛ غيرهما يرى الدور لا الهوية
            actor: privileged ? (b.data.actor || null) : (b.data.actorRole || 'user')
        }));
        res.json({ success: true, history, verification: verifyChain() });
    } catch (err) {
        console.error('property-history:', err);
        res.json({ success: true, history: [], verification: null });
    }
});

// ---- تعديل عقار (المالك أو الأدمن) ----
app.put('/update-property/:id', requireAuth, propertyUpload, (req, res) => {
    const id       = Number(req.params.id);
    const existing = propertiesRepo.findById(id);

    const cleanupUploads = () => {
        if (req.files) Object.values(req.files).flat()
            .forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
    };

    if (!existing) { cleanupUploads(); return res.status(404).json({ success: false, message: 'Property not found.' }); }

    if (!canModifyProperty(req.user, existing)) {
        cleanupUploads();
        return res.status(403).json({ success: false, message: 'You can only edit your own properties.' });
    }
    if (existing.status === 'sold') {
        cleanupUploads();
        return res.status(409).json({ success: false, message: 'A sold property cannot be edited; its record is final.' });
    }

    const payload = buildPropertyPayload(req.body, { partial: true });

    // نقل ملكية العقار امتياز إداري — المالك لا يستطيع تغيير ownerEmail
    if (req.user.role !== 'admin') delete payload.ownerEmail;

    // 🛡️ كشف الاحتيال — مع استثناء العقار نفسه حتى يعيد المالك رفع صوره
    const screen = screenUpload(req, res, { exceptPropertyId: id, cleanup: cleanupUploads });
    if (screen.blocked) return;

    if (payload.price !== undefined) {
        const price = Number(payload.price);
        if (!Number.isFinite(price) || price <= 0) {
            cleanupUploads();
            return res.status(400).json({ success: false, message: 'Price must be a positive number.' });
        }
        // مقارنة رقمية — "470000.00" و"470000" ليسا تغييراً حقيقياً
        if (existing.status === 'rented' && Number(existing.price) !== price) {
            cleanupUploads();
            return res.status(409).json({ success: false, message: 'The price cannot be changed while an active rental contract is running.' });
        }
    }

    // صورة جديدة تحلّ محل القديمة، والقديمة تُحذف من القرص
    let replacedImage = null;
    if (req.files?.image) {
        replacedImage = existing.image;
        payload.image = `/images/${req.files.image[0].filename}`;
    }
    // الوثائق الجديدة تُضاف إلى القائمة الحالية
    if (req.files?.ownershipDocs) {
        const merged = (existing.ownershipDocs || [])
            .concat(req.files.ownershipDocs.map(f => `/ownership_docs/${f.filename}`));
        payload.ownershipDocs = JSON.stringify(merged);
    }

    let persisted = false;
    try {
        const result = propertiesRepo.update(id, payload);
        persisted = result.updated;

        if (!result.updated) {
            cleanupUploads();
            return res.json({ success: true, changed: false, message: 'No changes were submitted.' });
        }
        if (replacedImage) {
            removeUploadedFile(replacedImage);
            fingerprintsRepo.removeByPath(replacedImage);   // الصورة القديمة صارت متاحة
        }
        fraud.registerFingerprints(id, existing.ownerEmail, screen.fingerprints);

        // نسجّل ملخّص التغيير فقط (لا نضع صوراً أو نصوصاً طويلة في السلسلة)
        const block = addBlock(
            req.user.role === 'admin' && existing.ownerEmail !== req.user.email
                ? BLOCK_TYPES.ADMIN_UPDATE_PROPERTY
                : BLOCK_TYPES.UPDATE_PROPERTY,
            {
                propertyId:   id,
                propertyName: payload.propertyName ?? existing.propertyName,
                ownerEmail:   existing.ownerEmail,
                changedFields: result.changes.map(c => c.field),
                changes: result.changes
                    .filter(c => ['price', 'propertyType', 'location', 'purpose'].includes(c.field))
                    .map(c => ({ field: c.field, from: c.from, to: c.to }))
            },
            actorMeta(req.user)
        );

        res.json({
            success: true, changed: true,
            changedFields: result.changes.map(c => c.field),
            txHash: block.hash
        });
    } catch (err) {
        console.error('update-property:', err);
        // لا نحذف الملفات إن كان الصفّ قد حُفظ فعلاً وصار يشير إليها
        if (!persisted) cleanupUploads();
        res.status(500).json({ success: false, message: 'Could not update the property.' });
    }
});

// ---- حذف عقار (المالك أو الأدمن) ----
app.delete('/delete-property/:id', requireAuth, (req, res) => {
    const id       = Number(req.params.id);
    const existing = propertiesRepo.findById(id);

    if (!existing) return res.status(404).json({ success: false, message: 'Property not found.' });
    if (!canModifyProperty(req.user, existing)) {
        return res.status(403).json({ success: false, message: 'You can only delete your own properties.' });
    }

    const contracts = contractsRepo.byProperty(id);
    if (contracts.length > 0) {
        return res.status(409).json({
            success: false,
            message: `This property has ${contracts.length} signed contract(s) recorded on the blockchain and cannot be deleted.`
        });
    }

    try {
        const isAdminAction = req.user.role === 'admin' && existing.ownerEmail !== req.user.email;

        propertiesRepo.remove(id);
        fingerprintsRepo.removeByProperty(id);      // بصماته تُحرَّر مع حذفه
        removeUploadedFile(existing.image);
        (existing.ownershipDocs || []).forEach(removeUploadedFile);

        const block = addBlock(
            isAdminAction ? BLOCK_TYPES.ADMIN_DELETE_PROPERTY : BLOCK_TYPES.DELETE_PROPERTY,
            {
                propertyId:   id,
                propertyName: existing.propertyName,
                propertyType: existing.propertyType,
                price:        existing.price,
                location:     existing.location,
                ownerEmail:   existing.ownerEmail
            },
            actorMeta(req.user)
        );

        res.json({ success: true, txHash: block.hash });
    } catch (err) {
        console.error('delete-property:', err);
        res.status(500).json({ success: false, message: 'Could not delete the property.' });
    }
});

// =====================================================================
// RECOMMENDATION ENGINE — العقارات المشابهة
// =====================================================================
app.get('/get-similar-properties/:id', (req, res) => {
    const propertyId = Number(req.params.id);
    const limit = Math.min(Math.max(Number(req.query.limit) || 3, 1), 6);
    // "لا توصيات" نتيجة طبيعية وليست خطأً — نرجع success:true بقائمة فارغة
    if (!propertyId) return res.json({ success: true, properties: [] });

    try {
        const current = propertiesRepo.findById(propertyId);
        if (!current) return res.json({ success: true, properties: [] });

        const currentPrice    = Number(current.price || 0);
        const currentArea     = Number(current.area  || 0);
        const currentType     = String(current.propertyType || '').toLowerCase().trim();
        const currentLocation = String(current.location     || '').toLowerCase().trim();
        const currentBeds     = Number(current.bedrooms || 0);

        const scored = propertiesRepo.findAll()
            .filter(p => p.id !== propertyId)
            .map(p => {
                const type     = String(p.propertyType || '').toLowerCase().trim();
                const location = String(p.location     || '').toLowerCase().trim();
                const price    = Number(p.price || 0);
                const area     = Number(p.area  || 0);
                const beds     = Number(p.bedrooms || 0);

                let score = 0;
                if (currentType && type && currentType === type) score += 35;

                if (currentLocation && location) {
                    if (currentLocation === location) score += 28;
                    else if (currentLocation.includes(location) || location.includes(currentLocation)) score += 16;
                    else {
                        const a = new Set(currentLocation.split(/\s+/).filter(Boolean));
                        const b = new Set(location.split(/\s+/).filter(Boolean));
                        if ([...a].some(w => b.has(w))) score += 8;
                    }
                }

                if (currentPrice > 0 && price > 0) {
                    const diff = Math.abs(currentPrice - price) / currentPrice;
                    if (diff <= 0.10) score += 18;
                    else if (diff <= 0.25) score += 11;
                    else if (diff <= 0.40) score += 5;
                }

                if (currentArea > 0 && area > 0) {
                    const diff = Math.abs(currentArea - area) / currentArea;
                    if (diff <= 0.15) score += 9;
                    else if (diff <= 0.35) score += 5;
                }

                if (currentBeds > 0 && beds > 0) {
                    if (currentBeds === beds) score += 6;
                    else if (Math.abs(currentBeds - beds) === 1) score += 3;
                }

                if (p.status === 'available') score += 4;

                return {
                    id: p.id, propertyName: p.propertyName, propertyType: p.propertyType,
                    location: p.location, price: p.price, image: p.image,
                    status: p.status, statusUntil: p.statusUntil,
                    similarityScore: Math.min(Math.round(score), 100)
                };
            })
            .sort((a, b) => b.similarityScore - a.similarityScore);

        res.json({ success: true, properties: scored.slice(0, limit) });
    } catch (err) {
        console.error('similar-properties:', err);
        res.json({ success: true, properties: [] });
    }
});

// =====================================================================
// CONTRACTS — العقود
// =====================================================================
app.post('/create-contract', optionalAuth, (req, res) => {
    const {
        propertyId, action, clientName, clientNationalId, clientEmail,
        clientPhone, paymentMethod, startDate, durationMonths
    } = req.body || {};

    if (!propertyId || !action) {
        return res.status(400).json({ success: false, message: 'Missing property or contract action.' });
    }
    if (!['buy', 'rent'].includes(action)) {
        return res.status(400).json({ success: false, message: 'Contract action must be buy or rent.' });
    }
    if (!clientName || !clientNationalId || !clientPhone || !clientEmail) {
        return res.status(400).json({ success: false, message: 'All client fields are required.' });
    }
    if (action === 'rent') {
        if (!startDate) return res.status(400).json({ success: false, message: 'Start date is required for a rental.' });
        if (!durationMonths || Number(durationMonths) <= 0) {
            return res.status(400).json({ success: false, message: 'Duration (in months) must be greater than 0.' });
        }
    }

    const property = propertiesRepo.findById(propertyId);
    if (!property) return res.status(404).json({ success: false, message: 'Property not found.' });

    // المالك لا يوقّع عقداً على عقاره
    if (req.user && property.ownerEmail === req.user.email) {
        return res.status(409).json({ success: false, message: 'You cannot sign a contract on your own property.' });
    }

    // منع التوثيق المكرّر
    const status = computePropertyStatus(propertyId);
    if (status.status === 'sold') {
        return res.status(409).json({ success: false, message: 'This property has already been sold and cannot be contracted again.' });
    }
    if (status.status === 'rented') {
        const until = new Date(status.untilDate).toLocaleDateString();
        return res.status(409).json({ success: false, message: `This property is currently rented until ${until}. Please try again later.` });
    }

    try {
        const createdAt = Date.now();
        const newId = contractsRepo.create({
            propertyId: Number(propertyId), action,
            clientEmail, clientName, clientNationalId, clientPhone,
            paymentMethod, startDate,
            durationMonths: durationMonths || null,
            price: property.price,
            ownerEmail: property.ownerEmail,
            createdAt
        });

        const block = addBlock(BLOCK_TYPES.CREATE_CONTRACT, {
            contractId: newId,
            propertyId: Number(propertyId),
            propertyName: property.propertyName,
            action, clientEmail, clientName, clientNationalId,
            price: property.price,
            ownerEmail: property.ownerEmail,
            startDate,
            durationMonths: durationMonths || null
        }, { actor: (req.user && req.user.email) || clientEmail, actorRole: req.user ? req.user.role : 'guest' });

        contractsRepo.setTxHash(newId, block.hash);
        res.json({ success: true, contractId: newId, txHash: block.hash });
    } catch (err) {
        console.error('create-contract:', err);
        res.status(500).json({ success: false, message: 'Could not save the contract.' });
    }
});

// العقود تحوي أرقام هوية وهواتف — لا تُقرأ إلا بجلسة، ولصاحبها فقط
function requireSelfOrAdmin(req, res, email) {
    if (req.user.role === 'admin') return true;
    if (req.user.email === email)  return true;
    res.status(403).json({ success: false, message: 'You can only view your own contracts.' });
    return false;
}

app.get('/get-my-contracts', requireAuth, (req, res) => {
    const email = req.query.email || req.user.email;
    if (!requireSelfOrAdmin(req, res, email)) return;
    res.json({ contracts: contractsRepo.byClient(email) });
});

app.get('/get-contracts-on-my-properties', requireAuth, (req, res) => {
    const email = req.query.owner || req.user.email;
    if (!requireSelfOrAdmin(req, res, email)) return;
    res.json({ contracts: contractsRepo.byOwner(email) });
});

// =====================================================================
// ADMIN DASHBOARD
// ---------------------------------------------------------------------
// كل مسار هنا محميّ برمز جلسة، وكل عملية تُغيّر البيانات تُنتج كتلة
// ADMIN_* على سلسلة الهاش. لا يوجد إجراء إداري صامت.
// =====================================================================

app.get('/admin/stats', requireAdmin, (req, res) => {
    res.json({
        success: true,
        stats: {
            totalProperties: propertiesRepo.count(),
            totalUsers:      usersRepo.count(),
            totalOwners:     propertiesRepo.countOwners(),
            totalContracts:  contractsRepo.count(),
            totalSales:      contractsRepo.countByAction('buy'),
            totalRentals:    contractsRepo.countByAction('rent'),
            portfolioValue:  propertiesRepo.totalValue(),
            protectedMedia:  fingerprintsRepo.count(),
            fraudAttempts:   getChain({ type: BLOCK_TYPES.FRAUD_ATTEMPT }).length,
            blockchain:      getChainStats()
        }
    });
});

// ---- محاولات الاحتيال المرصودة ----
app.get('/admin/fraud-attempts', requireAdmin, (req, res) => {
    const attempts = getChain({ type: BLOCK_TYPES.FRAUD_ATTEMPT })
        .reverse()
        .map(b => ({
            id: b.id,
            timestamp: b.timestamp,
            hash: b.hash,
            attemptedBy:         b.data.actor,
            attemptedByRole:     b.data.actorRole,
            kind:                b.data.kind,
            matchType:           b.data.matchType,
            similarity:          b.data.similarity,
            fileName:            b.data.fileName,
            matchedPropertyId:   b.data.matchedPropertyId,
            matchedPropertyName: b.data.matchedPropertyName,
            matchedOwnerEmail:   b.data.matchedOwnerEmail
        }));

    res.json({ success: true, attempts, protectedMedia: fingerprintsRepo.count() });
});

app.get('/admin/properties', requireAdmin, (req, res) => {
    res.json({ success: true, properties: propertiesRepo.listForAdmin() });
});

// ---- الأدمن يضيف عقاراً ----
app.post('/admin/properties', requireAdmin, propertyUpload, (req, res) => {
    const payload = buildPropertyPayload(req.body);
    const errors  = validateNewProperty(payload);

    const cleanupUploads = () => {
        if (req.files) Object.values(req.files).flat()
            .forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
    };

    if (errors.length) {
        cleanupUploads();
        return res.status(400).json({ success: false, message: errors.join(' ') });
    }

    const screen = screenUpload(req, res, { cleanup: cleanupUploads });
    if (screen.blocked) return;

    payload.ownerEmail    = String(req.body.ownerEmail || '').trim() || req.user.email;
    payload.image         = req.files?.image ? `/images/${req.files.image[0].filename}` : '';
    payload.ownershipDocs = JSON.stringify(
        req.files?.ownershipDocs ? req.files.ownershipDocs.map(f => `/ownership_docs/${f.filename}`) : []
    );

    try {
        const newId = propertiesRepo.create(payload);
        fraud.registerFingerprints(newId, payload.ownerEmail, screen.fingerprints);

        const block = addBlock(BLOCK_TYPES.ADMIN_ADD_PROPERTY, {
            propertyId:   newId,
            propertyName: payload.propertyName,
            propertyType: payload.propertyType,
            price:        payload.price,
            location:     payload.location,
            ownerEmail:   payload.ownerEmail,
            createdOnBehalfOf: payload.ownerEmail
        }, actorMeta(req.user));

        res.json({ success: true, propertyId: newId, txHash: block.hash });
    } catch (err) {
        console.error('admin add property:', err);
        res.status(500).json({ success: false, message: 'Could not create the property.' });
    }
});

// ---- الأدمن يعدّل عقاراً ----
app.put('/admin/properties/:id', requireAdmin, propertyUpload, (req, res) => {
    const id       = Number(req.params.id);
    const existing = propertiesRepo.findById(id);

    const cleanupUploads = () => {
        if (req.files) Object.values(req.files).flat()
            .forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
    };

    if (!existing) { cleanupUploads(); return res.status(404).json({ success: false, message: 'Property not found.' }); }

    const payload = buildPropertyPayload(req.body, { partial: true });

    // نقل الملكية يجب أن يكون إلى حساب موجود فعلاً، وإلا صار العقار بلا مالك
    if (payload.ownerEmail !== undefined) {
        const target = String(payload.ownerEmail || '').trim();
        if (!target || !usersRepo.findByEmail(target)) {
            cleanupUploads();
            return res.status(400).json({
                success: false,
                message: 'Owner email must belong to a registered account.'
            });
        }
    }

    const screen = screenUpload(req, res, { exceptPropertyId: id, cleanup: cleanupUploads });
    if (screen.blocked) return;

    let replacedImage = null;
    if (req.files?.image) {
        replacedImage = existing.image;
        payload.image = `/images/${req.files.image[0].filename}`;
    }
    if (req.files?.ownershipDocs) {
        payload.ownershipDocs = JSON.stringify(
            (existing.ownershipDocs || [])
                .concat(req.files.ownershipDocs.map(f => `/ownership_docs/${f.filename}`))
        );
    }

    let persisted = false;
    try {
        const result = propertiesRepo.update(id, payload);
        persisted = result.updated;
        if (!result.updated) {
            cleanupUploads();
            return res.json({ success: true, changed: false, message: 'No changes were submitted.' });
        }
        if (replacedImage) {
            removeUploadedFile(replacedImage);
            fingerprintsRepo.removeByPath(replacedImage);
        }
        fraud.registerFingerprints(id, payload.ownerEmail ?? existing.ownerEmail, screen.fingerprints);

        const block = addBlock(BLOCK_TYPES.ADMIN_UPDATE_PROPERTY, {
            propertyId:    id,
            propertyName:  payload.propertyName ?? existing.propertyName,
            ownerEmail:    existing.ownerEmail,
            changedFields: result.changes.map(c => c.field),
            changes:       result.changes.map(c => ({ field: c.field, from: c.from, to: c.to }))
        }, actorMeta(req.user));

        res.json({ success: true, changed: true, txHash: block.hash });
    } catch (err) {
        console.error('admin update property:', err);
        if (!persisted) cleanupUploads();
        res.status(500).json({ success: false, message: 'Could not update the property.' });
    }
});

// ---- الأدمن يحذف عقاراً ----
app.delete('/admin/properties/:id', requireAdmin, (req, res) => {
    const id       = Number(req.params.id);
    const existing = propertiesRepo.findById(id);
    if (!existing) return res.status(404).json({ success: false, message: 'Property not found.' });

    const contracts = contractsRepo.byProperty(id);
    if (contracts.length > 0 && req.query.force !== 'true') {
        return res.status(409).json({
            success: false,
            requiresForce: true,
            message: `This property has ${contracts.length} signed contract(s). Deleting it will keep the contracts on the blockchain but remove the listing. Confirm to proceed.`
        });
    }

    try {
        propertiesRepo.remove(id);
        fingerprintsRepo.removeByProperty(id);
        removeUploadedFile(existing.image);
        (existing.ownershipDocs || []).forEach(removeUploadedFile);

        const block = addBlock(BLOCK_TYPES.ADMIN_DELETE_PROPERTY, {
            propertyId:   id,
            propertyName: existing.propertyName,
            propertyType: existing.propertyType,
            price:        existing.price,
            location:     existing.location,
            ownerEmail:   existing.ownerEmail,
            hadContracts: contracts.length,
            forced:       req.query.force === 'true'
        }, actorMeta(req.user));

        res.json({ success: true, txHash: block.hash });
    } catch (err) {
        console.error('admin delete property:', err);
        res.status(500).json({ success: false, message: 'Could not delete the property.' });
    }
});

// ---- إدارة المستخدمين ----
app.get('/admin/users', requireAdmin, (req, res) => {
    res.json({ success: true, users: usersRepo.listWithCounts() });
});

app.put('/admin/users/:id/role', requireAdmin, (req, res) => {
    const id      = Number(req.params.id);
    const rawRole = (req.body || {}).role;
    const role    = typeof rawRole === 'string' ? rawRole.trim().toLowerCase() : '';
    const user    = usersRepo.findById(id);

    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    if (!['user', 'admin'].includes(role)) {
        return res.status(400).json({ success: false, message: 'Role must be either user or admin.' });
    }
    if (user.email === req.user.email) {
        return res.status(409).json({ success: false, message: 'You cannot change your own role.' });
    }
    if (user.role === 'admin' && role === 'user' && usersRepo.countAdmins() <= 1) {
        return res.status(409).json({ success: false, message: 'The system must keep at least one administrator.' });
    }
    if (user.role === role) {
        return res.json({ success: true, changed: false, message: 'Role unchanged.' });
    }

    try {
        usersRepo.updateRole(id, role);
        // إبطال جلسات هذا المستخدم فوراً حتى تُطبَّق الصلاحية الجديدة
        sessionsRepo.removeByEmail(user.email);

        const block = addBlock(BLOCK_TYPES.ADMIN_UPDATE_USER_ROLE, {
            userId: id, userEmail: user.email, from: user.role || 'user', to: role
        }, actorMeta(req.user));

        res.json({ success: true, changed: true, txHash: block.hash });
    } catch (err) {
        console.error('admin update role:', err);
        res.status(500).json({ success: false, message: 'Could not update the role.' });
    }
});

app.delete('/admin/users/:id', requireAdmin, (req, res) => {
    const id   = Number(req.params.id);
    const user = usersRepo.findById(id);

    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    if (user.email === req.user.email) {
        return res.status(409).json({ success: false, message: 'You cannot delete your own account.' });
    }
    if (user.role === 'admin' && usersRepo.countAdmins() <= 1) {
        return res.status(409).json({ success: false, message: 'The system must keep at least one administrator.' });
    }

    const owned = propertiesRepo.findAll(user.email);
    if (owned.length > 0) {
        return res.status(409).json({
            success: false,
            message: `This user still owns ${owned.length} propert${owned.length === 1 ? 'y' : 'ies'}. Remove or reassign them first.`
        });
    }

    try {
        usersRepo.remove(id);
        sessionsRepo.removeByEmail(user.email);

        const block = addBlock(BLOCK_TYPES.ADMIN_DELETE_USER, {
            userId: id, userEmail: user.email, userRole: user.role || 'user'
        }, actorMeta(req.user));

        res.json({ success: true, txHash: block.hash });
    } catch (err) {
        console.error('admin delete user:', err);
        res.status(500).json({ success: false, message: 'Could not delete the user.' });
    }
});

app.get('/admin/contracts', requireAdmin, (req, res) => {
    res.json({ success: true, contracts: contractsRepo.listForAdmin() });
});

// ---- مستكشف البلوكشين داخل لوحة الإدارة ----
app.get('/admin/blockchain', requireAdmin, (req, res) => {
    const filter = {};
    if (req.query.type && req.query.type !== 'all') filter.type = req.query.type;
    if (req.query.limit) filter.limit = req.query.limit;

    res.json({
        success: true,
        chain:        getChain(filter).reverse(),
        verification: verifyChain(),
        stats:        getChainStats()
    });
});

// =====================================================================
// BLOCKCHAIN — مسارات عامة للتدقيق
// ---------------------------------------------------------------------
// السلسلة الكاملة تحوي بيانات شخصية (أرقام هوية، هواتف)، لذلك النسخة
// العامة مُنقّاة: تُثبت الحدث وسلامته دون كشف محتواه الحسّاس.
// السلسلة الكاملة متاحة للأدمن عبر /admin/blockchain.
// =====================================================================
function redactBlock(b) {
    return {
        id: b.id,
        type: b.type,
        propertyId: b.data.propertyId ?? null,
        actorRole:  b.data.actorRole  ?? null,
        timestamp:  b.timestamp,
        hash:       b.hash,
        prevHash:   b.prevHash
    };
}

app.get('/blockchain', (req, res) =>
    res.json({ chain: getChain().map(redactBlock), stats: getChainStats() }));

app.get('/blockchain/verify', (req, res) => res.json(verifyChain()));

// =====================================================================
// معالج الأخطاء العام (يلتقط أخطاء multer وغيرها)
// =====================================================================
// أخطاء الرفع خطأ من العميل (400)؛ ما عداها خطأ خادم (500) بلا تسريب تفاصيل داخلية
const CLIENT_ERROR_CODES = new Set([
    'LIMIT_FILE_SIZE', 'LIMIT_FILE_COUNT', 'LIMIT_UNEXPECTED_FILE',
    'LIMIT_PART_COUNT', 'LIMIT_FIELD_VALUE'
]);

app.use((err, req, res, next) => {
    console.error('Unhandled:', err && (err.stack || err.message || err));
    if (res.headersSent) return next(err);

    const isClientError =
        CLIENT_ERROR_CODES.has(err.code) ||
        err instanceof SyntaxError ||
        /Unsupported file type/i.test(err.message || '');

    if (isClientError) {
        // لا نُظهر رسائل المحلّل الداخلية للمستخدم
        const message = err instanceof SyntaxError
            ? 'Invalid JSON body.'
            : (err.message || 'Invalid request.');
        return res.status(400).json({ success: false, message });
    }
    res.status(500).json({ success: false, message: 'An unexpected server error occurred.' });
});

// =====================================================================
// إقلاع الخادم — الترتيب مهم: البيانات ثم البلوكشين ثم الاستماع
// =====================================================================
initDatabase()
    .then(() => {
        initBlockchain();

        // بصمات العقارات المسجَّلة قبل تفعيل كشف الاحتيال
        const filled = fraud.backfillExisting(DATA_DIR);
        if (filled.added) console.log(`🛡️  Fingerprinted ${filled.added} existing file(s) for fraud detection.`);
        console.log(`🛡️  Fraud detection active — ${fingerprintsRepo.count()} media fingerprint(s) protected.`);

        const check = verifyChain();
        console.log(`🔗 Blockchain: ${check.blocks} block(s) — ${check.valid ? 'valid ✓' : 'INVALID ✗ at block ' + check.brokenAt}`);
        app.listen(PORT, () => console.log(`✅ Server running on http://localhost:${PORT}`));
    })
    .catch(err => {
        console.error('❌ Failed to start:', err);
        process.exit(1);
    });
