// =====================================================================
// Smart Property — Blockchain Layer  (طبقة التوثيق بسلسلة الهاش)
// ---------------------------------------------------------------------
// كل عملية حسّاسة في المنصّة تُسجَّل ككتلة غير قابلة للتعديل:
//
//   hash      = SHA-256( prevHash + type + JSON(data) + timestamp )
//   prevHash  = هاش الكتلة السابقة  (الكتلة الأولى: 64 صفراً)
//
// أي تعديل لكتلة قديمة يكسر إعادة حساب الهاش ويُكشف فوراً عبر verifyChain.
//
// الفاعل (actor) مخزَّن داخل data وليس في عمود منفصل، لذلك فهو محميّ
// بالهاش نفسه: لا يمكن تغيير "من قام بالعملية" دون كسر السلسلة.
// =====================================================================
'use strict';

const crypto = require('crypto');
const { getDb, save, queryAll, queryOne } = require('./db');

const GENESIS_PREV_HASH = '0'.repeat(64);

// ---------------------------------------------------------------------
// أنواع الكتل المعتمدة في النظام
// ---------------------------------------------------------------------
const BLOCK_TYPES = {
    // عمليات المالك
    ADD_PROPERTY:            'ADD_PROPERTY',
    UPDATE_PROPERTY:         'UPDATE_PROPERTY',
    DELETE_PROPERTY:         'DELETE_PROPERTY',
    CREATE_CONTRACT:         'CREATE_CONTRACT',
    // عمليات الإدارة — تُسجَّل جميعها بلا استثناء
    ADMIN_ADD_PROPERTY:      'ADMIN_ADD_PROPERTY',
    ADMIN_UPDATE_PROPERTY:   'ADMIN_UPDATE_PROPERTY',
    ADMIN_DELETE_PROPERTY:   'ADMIN_DELETE_PROPERTY',
    ADMIN_UPDATE_USER_ROLE:  'ADMIN_UPDATE_USER_ROLE',
    ADMIN_DELETE_USER:       'ADMIN_DELETE_USER',
    // كشف الاحتيال — تُسجَّل حتى حين تفشل العملية، لأن المحاولة نفسها دليل
    FRAUD_ATTEMPT:           'FRAUD_ATTEMPT'
};

/** الكتل التي مصدرها لوحة الإدارة */
const ADMIN_BLOCK_TYPES = Object.values(BLOCK_TYPES).filter(t => t.startsWith('ADMIN_'));

function sha256(str) {
    return crypto.createHash('sha256').update(str).digest('hex');
}

// ---------------------------------------------------------------------
// التهيئة
// ---------------------------------------------------------------------
function initBlockchain() {
    getDb().run(`CREATE TABLE IF NOT EXISTS blockchain_log (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        type      TEXT    NOT NULL,
        data      TEXT    NOT NULL,
        prevHash  TEXT    NOT NULL,
        hash      TEXT    NOT NULL,
        timestamp INTEGER NOT NULL
    );`);
    save();
}

function getLastBlock() {
    return queryOne('SELECT * FROM blockchain_log ORDER BY id DESC LIMIT 1');
}

// ---------------------------------------------------------------------
// إضافة كتلة
// ---------------------------------------------------------------------
/**
 * @param {string} type   أحد BLOCK_TYPES
 * @param {object} data   محتوى المعاملة
 * @param {object} [meta] { actor, actorRole } — من نفّذ العملية
 */
function addBlock(type, data, meta = {}) {
    if (!Object.values(BLOCK_TYPES).includes(type)) {
        throw new Error(`Unknown blockchain block type: ${type}`);
    }

    const payload = {
        ...data,
        actor:     meta.actor     || null,
        actorRole: meta.actorRole || null
    };

    const last      = getLastBlock();
    const prevHash  = last ? last.hash : GENESIS_PREV_HASH;
    const timestamp = Date.now();
    const dataStr   = JSON.stringify(payload);
    const hash      = sha256(prevHash + type + dataStr + timestamp);

    getDb().run(
        `INSERT INTO blockchain_log (type, data, prevHash, hash, timestamp)
         VALUES (?, ?, ?, ?, ?)`,
        [type, dataStr, prevHash, hash, timestamp]
    );
    save();

    return { type, data: payload, prevHash, hash, timestamp };
}

// ---------------------------------------------------------------------
// قراءة السلسلة
// ---------------------------------------------------------------------
function parseBlock(b) {
    try { b.data = JSON.parse(b.data); } catch (e) { b.data = {}; }
    return b;
}

/**
 * @param {object} [filter] { type, types[], propertyId, actor, limit }
 */
function getChain(filter = {}) {
    let blocks = queryAll('SELECT * FROM blockchain_log ORDER BY id ASC').map(parseBlock);

    if (filter.type)  blocks = blocks.filter(b => b.type === filter.type);
    if (filter.types) blocks = blocks.filter(b => filter.types.includes(b.type));
    if (filter.actor) blocks = blocks.filter(b => b.data.actor === filter.actor);
    if (filter.propertyId !== undefined && filter.propertyId !== null) {
        const pid = Number(filter.propertyId);
        blocks = blocks.filter(b => Number(b.data.propertyId) === pid);
    }
    if (filter.limit) blocks = blocks.slice(-Number(filter.limit));
    return blocks;
}

/** سجل عقار واحد عبر الزمن — يُعرض في صفحة تفاصيل العقار. */
function getPropertyHistory(propertyId) {
    return getChain({ propertyId });
}

// ---------------------------------------------------------------------
// التحقق من سلامة السلسلة
// ---------------------------------------------------------------------
function verifyChain() {
    const rows = queryAll('SELECT * FROM blockchain_log ORDER BY id ASC');
    let prev = GENESIS_PREV_HASH;

    for (const b of rows) {
        const recomputed = sha256(b.prevHash + b.type + b.data + b.timestamp);
        if (b.prevHash !== prev) {
            return { valid: false, brokenAt: b.id, reason: 'broken-link', blocks: rows.length };
        }
        if (recomputed !== b.hash) {
            return { valid: false, brokenAt: b.id, reason: 'tampered-data', blocks: rows.length };
        }
        prev = b.hash;
    }
    return {
        valid: true,
        blocks: rows.length,
        headHash: prev === GENESIS_PREV_HASH ? null : prev
    };
}

// ---------------------------------------------------------------------
// إحصاءات السلسلة — للوحة الإدارة
// ---------------------------------------------------------------------
function getChainStats() {
    const rows = queryAll('SELECT type, timestamp FROM blockchain_log');
    const byType = {};
    rows.forEach(r => { byType[r.type] = (byType[r.type] || 0) + 1; });

    const adminOps = ADMIN_BLOCK_TYPES.reduce((sum, t) => sum + (byType[t] || 0), 0);
    const last = rows.length ? Math.max(...rows.map(r => Number(r.timestamp))) : null;

    return {
        totalBlocks: rows.length,
        byType,
        adminOperations: adminOps,
        lastBlockAt: last
    };
}

module.exports = {
    BLOCK_TYPES,
    ADMIN_BLOCK_TYPES,
    initBlockchain,
    addBlock,
    getChain,
    getPropertyHistory,
    verifyChain,
    getChainStats
};
