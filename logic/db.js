// =====================================================================
// Smart Property — Data Access Layer  (طبقة الوصول إلى البيانات)
// ---------------------------------------------------------------------
// كل تعامل مع قاعدة البيانات يمرّ من هنا. طبقة الـ API (server.js) لا
// تكتب SQL إطلاقاً، بل تستدعي المستودعات (repositories) أدناه.
//
//   • تهيئة القاعدة والجداول والترقيات (migrations)
//   • مستودع المستخدمين  usersRepo
//   • مستودع العقارات    propertiesRepo
//   • مستودع العقود      contractsRepo
//   • حساب حالة العقار   computePropertyStatus
// =====================================================================
'use strict';

const fs        = require('fs');
const path      = require('path');
const crypto    = require('crypto');
const initSqlJs = require('sql.js');

const ROOT     = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE  = path.join(DATA_DIR, 'smart.sqlite');

let db = null;

// =====================================================================
// التهيئة والترقية
// =====================================================================

/** يضيف عموداً إن لم يكن موجوداً (ترقية آمنة للقواعد القديمة). */
function addColumnIfMissing(table, column, definition) {
    try { db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`); }
    catch (e) { /* العمود موجود مسبقاً */ }
}

async function initDatabase() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

    const SQL = await initSqlJs({
        locateFile: file => path.join(ROOT, 'node_modules/sql.js/dist', file)
    });

    db = fs.existsSync(DB_FILE)
        ? new SQL.Database(fs.readFileSync(DB_FILE))
        : new SQL.Database();

    // ---------- users ----------
    db.run(`CREATE TABLE IF NOT EXISTS users (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        email     TEXT UNIQUE NOT NULL,
        password  TEXT NOT NULL,
        role      TEXT DEFAULT 'user'
    );`);
    addColumnIfMissing('users', 'role',      "TEXT DEFAULT 'user'");
    addColumnIfMissing('users', 'createdAt', 'INTEGER');

    // ---------- properties ----------
    db.run(`CREATE TABLE IF NOT EXISTS properties (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        propertyName      TEXT,
        price             TEXT,
        propertyType      TEXT,
        location          TEXT,
        description       TEXT,
        image             TEXT,
        ownershipDocs     TEXT,
        ownerName         TEXT,
        ownerNationalId   TEXT
    );`);
    // ترقيات: الحقول التي يعتمد عليها محرّك الذكاء والواجهة الجديدة
    addColumnIfMissing('properties', 'ownerEmail',  'TEXT');
    addColumnIfMissing('properties', 'area',        'TEXT');
    addColumnIfMissing('properties', 'bedrooms',    'INTEGER');
    addColumnIfMissing('properties', 'bathrooms',   'INTEGER');
    addColumnIfMissing('properties', 'floorNumber', 'INTEGER');
    addColumnIfMissing('properties', 'yearBuilt',   'INTEGER');
    addColumnIfMissing('properties', 'furnished',   'INTEGER DEFAULT 0');
    addColumnIfMissing('properties', 'purpose',     "TEXT DEFAULT 'sale'");
    addColumnIfMissing('properties', 'features',    'TEXT');
    addColumnIfMissing('properties', 'createdAt',   'INTEGER');
    addColumnIfMissing('properties', 'updatedAt',   'INTEGER');

    // ---------- contracts ----------
    db.run(`CREATE TABLE IF NOT EXISTS contracts (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        propertyId       INTEGER NOT NULL,
        action           TEXT NOT NULL,
        clientEmail      TEXT,
        clientName       TEXT,
        clientNationalId TEXT,
        clientPhone      TEXT,
        paymentMethod    TEXT,
        startDate        TEXT,
        durationMonths   INTEGER,
        price            TEXT,
        ownerEmail       TEXT,
        txHash           TEXT,
        createdAt        INTEGER
    );`);

    // ---------- حساب الأدمن الافتراضي ----------
    if (!usersRepo.findByEmail('admin@smartproperty.com')) {
        db.run("INSERT INTO users (email, password, role, createdAt) VALUES (?, ?, 'admin', ?)",
               ['admin@smartproperty.com', hashPassword('admin123'), Date.now()]);
    }

    // ---------- بصمات الوسائط (كشف الاحتيال) ----------
    // لكل صورة أو وثيقة مرفوعة بصمتان:
    //   sha256 : بصمة دقيقة لبايتات الملف — تُحسب على السيرفر ولا تُزوَّر
    //   phash  : بصمة إدراكية 64-bit تكشف النسخ المعاد تحجيمها أو ضغطها
    db.run(`CREATE TABLE IF NOT EXISTS media_fingerprints (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        propertyId  INTEGER NOT NULL,
        kind        TEXT    NOT NULL,          -- 'image' | 'document'
        filePath    TEXT    NOT NULL,
        fileName    TEXT,
        sha256      TEXT    NOT NULL,
        phash       TEXT,
        ownerEmail  TEXT,
        createdAt   INTEGER NOT NULL
    );`);
    db.run('CREATE INDEX IF NOT EXISTS idx_fp_sha ON media_fingerprints (sha256);');
    db.run('CREATE INDEX IF NOT EXISTS idx_fp_prop ON media_fingerprints (propertyId);');

    // ---------- الجلسات ----------
    // تُخزَّن في القاعدة لا في الذاكرة، حتى لا يخرج المستخدم من حسابه
    // كلّما أُعيد تشغيل السيرفر أثناء التطوير أو العرض.
    db.run(`CREATE TABLE IF NOT EXISTS sessions (
        token     TEXT PRIMARY KEY,
        email     TEXT NOT NULL,
        role      TEXT NOT NULL,
        createdAt INTEGER NOT NULL
    );`);

    // ---------- ترقية كلمات المرور القديمة ----------
    // أي حساب ما زال يخزّن كلمة مرور بنصّ صريح يُجزَّأ عند الإقلاع، دون أن
    // تتغيّر كلمة المرور نفسها — المستخدم يواصل الدخول بها كالمعتاد.
    const legacy = queryAll('SELECT id, password FROM users')
        .filter(u => typeof u.password === 'string' && !u.password.startsWith(SCRYPT_PREFIX));
    if (legacy.length) {
        legacy.forEach(u => db.run('UPDATE users SET password = ? WHERE id = ?',
                                   [hashPassword(u.password), u.id]));
        console.log(`🔑 Upgraded ${legacy.length} legacy password(s) to scrypt hashing.`);
    }

    save();
    return db;
}

function getDb() { return db; }

function save() {
    fs.writeFileSync(DB_FILE, Buffer.from(db.export()));
}

// =====================================================================
// أدوات استعلام داخلية
// =====================================================================

function queryAll(sql, params = []) {
    const stmt = db.prepare(sql);
    if (params.length) stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
}

function queryOne(sql, params = []) {
    const rows = queryAll(sql, params);
    return rows.length ? rows[0] : null;
}

/**
 * ⚠️ يجب استدعاؤها قبل save() مباشرةً.
 * سبب ذلك أن sql.js ينفّذ export() بإغلاق القاعدة وإعادة فتحها، وهو ما
 * يصفّر last_insert_rowid(). لذلك الترتيب في كل دوال الإنشاء هو:
 *      db.run(INSERT …)  →  lastInsertId()  →  save()
 */
function lastInsertId() {
    const row = queryOne('SELECT last_insert_rowid() AS id');
    return row ? Number(row.id) : null;
}

// =====================================================================
// حالة العقار — محسوبة من جدول العقود
//   sold      : يوجد عقد بيع
//   rented    : يوجد عقد إيجار لم تنتهِ مدّته
//   available : غير ذلك
// =====================================================================
/** يحسب الحالة من مجموعة عقود عقارٍ واحد (بلا استعلام). */
function statusFromContracts(rows) {
    if (rows.some(c => c.action === 'buy')) return { status: 'sold' };

    const now = Date.now();
    for (const c of rows) {
        if (c.action !== 'rent' || !c.startDate) continue;
        const start = new Date(c.startDate).getTime();
        if (isNaN(start)) continue;
        const endTs = start + Number(c.durationMonths || 0) * 30 * 24 * 60 * 60 * 1000;
        if (now < endTs) return { status: 'rented', untilDate: endTs };
    }
    return { status: 'available' };
}

function computePropertyStatus(propertyId) {
    return statusFromContracts(queryAll(
        `SELECT action, startDate, durationMonths
           FROM contracts
          WHERE propertyId = ?
          ORDER BY createdAt DESC`, [propertyId]));
}

/**
 * يبني خريطة الحالات لكل العقارات باستعلام واحد.
 * يمنع مشكلة N+1 عند عرض قوائم العقارات وحساب التوصيات.
 */
function buildStatusMap() {
    const rows = queryAll(
        `SELECT propertyId, action, startDate, durationMonths
           FROM contracts ORDER BY createdAt DESC`);

    const grouped = new Map();
    for (const r of rows) {
        const key = Number(r.propertyId);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(r);
    }

    const statuses = new Map();
    for (const [id, list] of grouped) statuses.set(id, statusFromContracts(list));
    return statuses;
}

/**
 * يُلحق الحالة بصف عقار ويفكّ ترميز الحقول المخزّنة كـ JSON.
 * @param {Map} [statusMap] خريطة حالات جاهزة لتفادي استعلام لكل صف
 */
function decorateProperty(p, statusMap) {
    if (!p) return null;
    const s = statusMap
        ? (statusMap.get(Number(p.id)) || { status: 'available' })
        : computePropertyStatus(p.id);

    p.status      = s.status;
    p.statusUntil = s.untilDate || null;
    p.furnished   = Boolean(Number(p.furnished || 0));
    try { p.ownershipDocs = p.ownershipDocs ? JSON.parse(p.ownershipDocs) : []; }
    catch (e) { p.ownershipDocs = []; }
    try { p.features = p.features ? JSON.parse(p.features) : []; }
    catch (e) { p.features = []; }
    return p;
}

// =====================================================================
// تجزئة كلمات المرور
// ---------------------------------------------------------------------
// تُخزَّن بصيغة  scrypt$<salt hex>$<derived key hex>  باستخدام وحدة crypto
// المدمجة في Node — بلا أي اعتماد خارجي.
// الحسابات القديمة المخزّنة كنصّ صريح تبقى صالحة للدخول، وتُرقَّى تلقائياً
// إلى صيغة مجزّأة عند أوّل تسجيل دخول ناجح.
// =====================================================================
const SCRYPT_PREFIX = 'scrypt$';

function hashPassword(plain) {
    const salt = crypto.randomBytes(16).toString('hex');
    const key  = crypto.scryptSync(String(plain), salt, 32).toString('hex');
    return `${SCRYPT_PREFIX}${salt}$${key}`;
}

/**
 * @returns {{ ok: boolean, needsUpgrade: boolean }}
 */
function verifyPassword(plain, stored) {
    if (typeof stored !== 'string' || !stored) return { ok: false, needsUpgrade: false };

    if (!stored.startsWith(SCRYPT_PREFIX)) {
        // حساب قديم بنصّ صريح — نقارن بأمان زمني ثابت ثم نطلب الترقية
        const a = Buffer.from(String(plain));
        const b = Buffer.from(stored);
        const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
        return { ok, needsUpgrade: ok };
    }

    const [, salt, key] = stored.split('$');
    if (!salt || !key) return { ok: false, needsUpgrade: false };

    const derived  = crypto.scryptSync(String(plain), salt, 32);
    const expected = Buffer.from(key, 'hex');
    const ok = derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    return { ok, needsUpgrade: false };
}

// =====================================================================
// مستودع المستخدمين
// =====================================================================
const usersRepo = {
    findByEmail(email) {
        if (!email) return null;
        return queryOne('SELECT * FROM users WHERE email = ?', [String(email)]);
    },
    findById(id) {
        return queryOne('SELECT * FROM users WHERE id = ?', [Number(id)]);
    },

    /**
     * يتحقّق من بيانات الدخول ويرقّي التجزئة عند اللزوم.
     * لا يعيد أبداً كلمة المرور المخزّنة.
     */
    authenticate(email, password) {
        if (!email || !password) return null;
        const user = this.findByEmail(email);
        if (!user) return null;

        const { ok, needsUpgrade } = verifyPassword(password, user.password);
        if (!ok) return null;

        if (needsUpgrade) this.setPassword(user.id, password);
        return { id: user.id, email: user.email, role: user.role || 'user' };
    },

    setPassword(id, plain) {
        db.run('UPDATE users SET password = ? WHERE id = ?', [hashPassword(plain), Number(id)]);
        save();
    },

    create(email, password, role = 'user') {
        db.run('INSERT INTO users (email, password, role, createdAt) VALUES (?, ?, ?, ?)',
               [email, hashPassword(password), role, Date.now()]);
        const id = lastInsertId();
        save();
        return id;
    },
    listWithCounts() {
        return queryAll(`
            SELECT u.id, u.email, u.role, u.createdAt,
                   COUNT(p.id) AS propertyCount
              FROM users u
              LEFT JOIN properties p ON p.ownerEmail = u.email
             GROUP BY u.id
             ORDER BY u.id DESC`);
    },
    updateRole(id, role) {
        db.run('UPDATE users SET role = ? WHERE id = ?', [role, Number(id)]);
        save();
    },
    remove(id) {
        db.run('DELETE FROM users WHERE id = ?', [Number(id)]);
        save();
    },
    countAdmins() {
        const r = queryOne("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'");
        return r ? Number(r.c) : 0;
    },
    count() {
        const r = queryOne('SELECT COUNT(*) AS c FROM users');
        return r ? Number(r.c) : 0;
    }
};

// =====================================================================
// مستودع العقارات
// =====================================================================
const PROPERTY_FIELDS = [
    'propertyName', 'price', 'propertyType', 'location', 'description',
    'image', 'ownershipDocs', 'ownerName', 'ownerNationalId', 'ownerEmail',
    'area', 'bedrooms', 'bathrooms', 'floorNumber', 'yearBuilt',
    'furnished', 'purpose', 'features'
];

const propertiesRepo = {
    create(data) {
        const now = Date.now();
        const cols = PROPERTY_FIELDS.concat(['createdAt', 'updatedAt']);
        const vals = PROPERTY_FIELDS.map(k => data[k] !== undefined ? data[k] : null).concat([now, now]);
        db.run(
            `INSERT INTO properties (${cols.join(', ')})
             VALUES (${cols.map(() => '?').join(', ')})`, vals);
        const id = lastInsertId();
        save();
        return id;
    },

    /** يحدّث الحقول الممرّرة فقط، ويعيد قائمة الحقول التي تغيّرت فعلاً. */
    update(id, data) {
        const current = this.findRaw(id);
        if (!current) return { updated: false, changes: [] };

        const sets = [], vals = [], changes = [];
        for (const key of PROPERTY_FIELDS) {
            if (data[key] === undefined) continue;
            const before = current[key];
            const after  = data[key];
            if (String(before ?? '') === String(after ?? '')) continue;
            sets.push(`${key} = ?`);
            vals.push(after);
            changes.push({ field: key, from: before ?? null, to: after ?? null });
        }
        if (!sets.length) return { updated: false, changes: [] };

        sets.push('updatedAt = ?');
        vals.push(Date.now(), Number(id));
        db.run(`UPDATE properties SET ${sets.join(', ')} WHERE id = ?`, vals);
        save();
        return { updated: true, changes };
    },

    findRaw(id) {
        return queryOne('SELECT * FROM properties WHERE id = ?', [Number(id)]);
    },
    findById(id) {
        return decorateProperty(this.findRaw(id));
    },
    findAll(ownerEmail) {
        const rows = ownerEmail
            ? queryAll('SELECT * FROM properties WHERE ownerEmail = ? ORDER BY id DESC', [ownerEmail])
            : queryAll('SELECT * FROM properties ORDER BY id DESC');
        const statuses = buildStatusMap();                 // استعلام واحد للجميع
        return rows.map(r => decorateProperty(r, statuses));
    },
    listForAdmin() {
        const statuses = buildStatusMap();
        return queryAll(`
            SELECT p.id, p.propertyName, p.price, p.propertyType, p.location,
                   p.description, p.image, p.ownerName, p.ownerNationalId, p.ownerEmail,
                   p.area, p.bedrooms, p.bathrooms, p.floorNumber, p.yearBuilt,
                   p.furnished, p.purpose, p.features, p.ownershipDocs,
                   p.createdAt, p.updatedAt, u.role AS ownerRole
              FROM properties p
              LEFT JOIN users u ON p.ownerEmail = u.email
             ORDER BY p.id DESC`).map(r => decorateProperty(r, statuses));
    },
    /**
     * يعيد ملّاك العقارات التي تحوي مسار وثيقة بعينه.
     * استعلام مستهدف يُستعمل في التحقق من صلاحية تنزيل وثيقة ملكية.
     */
    findDocumentOwners(docPath) {
        return queryAll(
            'SELECT id, ownerEmail, ownershipDocs FROM properties WHERE ownershipDocs LIKE ?',
            ['%' + String(docPath) + '%']
        ).filter(p => {
            try { return (JSON.parse(p.ownershipDocs || '[]')).includes(docPath); }
            catch (e) { return false; }
        });
    },
    remove(id) {
        db.run('DELETE FROM properties WHERE id = ?', [Number(id)]);
        save();
    },
    count() {
        const r = queryOne('SELECT COUNT(*) AS c FROM properties');
        return r ? Number(r.c) : 0;
    },
    countOwners() {
        const r = queryOne(`SELECT COUNT(DISTINCT ownerEmail) AS c FROM properties
                             WHERE ownerEmail IS NOT NULL AND ownerEmail <> ''`);
        return r ? Number(r.c) : 0;
    },
    totalValue() {
        const rows = queryAll('SELECT price FROM properties');
        return rows.reduce((sum, r) => sum + (Number(r.price) || 0), 0);
    }
};

// =====================================================================
// مستودع العقود
// =====================================================================
const contractsRepo = {
    create(data) {
        db.run(`INSERT INTO contracts (
                    propertyId, action, clientEmail, clientName, clientNationalId,
                    clientPhone, paymentMethod, startDate, durationMonths, price,
                    ownerEmail, txHash, createdAt
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [data.propertyId, data.action, data.clientEmail || null, data.clientName,
             data.clientNationalId, data.clientPhone, data.paymentMethod, data.startDate,
             data.durationMonths || null, data.price, data.ownerEmail, null, data.createdAt]);
        const id = lastInsertId();
        save();
        return id;
    },
    setTxHash(id, hash) {
        db.run('UPDATE contracts SET txHash = ? WHERE id = ?', [hash, Number(id)]);
        save();
    },
    byClient(email) {
        return queryAll(`
            SELECT c.*, p.propertyName, p.location, p.propertyType, p.image
              FROM contracts c
              LEFT JOIN properties p ON p.id = c.propertyId
             WHERE c.clientEmail = ?
             ORDER BY c.createdAt DESC`, [email]);
    },
    byOwner(email) {
        return queryAll(`
            SELECT c.*, p.propertyName, p.location, p.propertyType
              FROM contracts c
              JOIN properties p ON p.id = c.propertyId
             WHERE p.ownerEmail = ?
             ORDER BY c.createdAt DESC`, [email]).map(c => {
                if (c.action === 'rent' && c.startDate && c.durationMonths) {
                    const start = new Date(c.startDate).getTime();
                    if (!isNaN(start)) {
                        c.endDate = start + Number(c.durationMonths) * 30 * 24 * 60 * 60 * 1000;
                    }
                }
                return c;
             });
    },
    byProperty(propertyId) {
        return queryAll('SELECT * FROM contracts WHERE propertyId = ? ORDER BY createdAt DESC',
                        [Number(propertyId)]);
    },
    listForAdmin() {
        return queryAll(`
            SELECT c.*, p.propertyName, p.location
              FROM contracts c
              LEFT JOIN properties p ON p.id = c.propertyId
             ORDER BY c.createdAt DESC`);
    },
    count() {
        const r = queryOne('SELECT COUNT(*) AS c FROM contracts');
        return r ? Number(r.c) : 0;
    },
    countByAction(action) {
        const r = queryOne('SELECT COUNT(*) AS c FROM contracts WHERE action = ?', [action]);
        return r ? Number(r.c) : 0;
    }
};

// =====================================================================
// مستودع بصمات الوسائط
// =====================================================================
const fingerprintsRepo = {
    add(entry) {
        db.run(`INSERT INTO media_fingerprints
                    (propertyId, kind, filePath, fileName, sha256, phash, ownerEmail, createdAt)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [Number(entry.propertyId), entry.kind, entry.filePath, entry.fileName || null,
             entry.sha256, entry.phash || null, entry.ownerEmail || null, Date.now()]);
        save();
    },

    /** كل البصمات ما عدا التابعة لعقار معيّن (لتفادي مطابقة العقار لنفسه). */
    allExcept(propertyId) {
        return propertyId
            ? queryAll('SELECT * FROM media_fingerprints WHERE propertyId != ?', [Number(propertyId)])
            : queryAll('SELECT * FROM media_fingerprints');
    },

    findBySha(sha256, exceptPropertyId) {
        const rows = queryAll('SELECT * FROM media_fingerprints WHERE sha256 = ?', [String(sha256)]);
        return exceptPropertyId
            ? rows.filter(r => Number(r.propertyId) !== Number(exceptPropertyId))
            : rows;
    },

    byProperty(propertyId) {
        return queryAll('SELECT * FROM media_fingerprints WHERE propertyId = ?', [Number(propertyId)]);
    },

    removeByProperty(propertyId) {
        db.run('DELETE FROM media_fingerprints WHERE propertyId = ?', [Number(propertyId)]);
        save();
    },

    removeByPath(filePath) {
        db.run('DELETE FROM media_fingerprints WHERE filePath = ?', [String(filePath)]);
        save();
    },

    count() {
        const r = queryOne('SELECT COUNT(*) AS c FROM media_fingerprints');
        return r ? Number(r.c) : 0;
    },

    /** هل سبق تسجيل هذا المسار؟ يُستعمل في الملء الرجعي. */
    hasPath(filePath) {
        return Boolean(queryOne('SELECT id FROM media_fingerprints WHERE filePath = ?', [String(filePath)]));
    }
};

// =====================================================================
// مستودع الجلسات
// =====================================================================
const sessionsRepo = {
    create(token, email, role) {
        db.run('INSERT OR REPLACE INTO sessions (token, email, role, createdAt) VALUES (?, ?, ?, ?)',
               [token, email, role, Date.now()]);
        save();
    },
    find(token) {
        if (!token) return null;
        return queryOne('SELECT * FROM sessions WHERE token = ?', [String(token)]);
    },
    remove(token) {
        db.run('DELETE FROM sessions WHERE token = ?', [String(token)]);
        save();
    },
    /** يُنهي كل جلسات مستخدم — يُستدعى عند تغيير دوره أو حذفه. */
    removeByEmail(email) {
        db.run('DELETE FROM sessions WHERE email = ?', [String(email)]);
        save();
    },
    purgeExpired(ttlMs) {
        const cutoff = Date.now() - ttlMs;
        const stale  = queryOne('SELECT COUNT(*) AS c FROM sessions WHERE createdAt < ?', [cutoff]);
        if (stale && Number(stale.c) > 0) {
            db.run('DELETE FROM sessions WHERE createdAt < ?', [cutoff]);
            save();
        }
    }
};

module.exports = {
    initDatabase, getDb, save,
    sessionsRepo, fingerprintsRepo,
    computePropertyStatus, decorateProperty, buildStatusMap,
    hashPassword, verifyPassword,
    usersRepo, propertiesRepo, contractsRepo,
    queryAll, queryOne,
    PATHS: { ROOT, DATA_DIR, DB_FILE }
};
