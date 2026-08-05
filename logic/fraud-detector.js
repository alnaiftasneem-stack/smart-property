// =====================================================================
// Smart Property — Fraud Detection Layer  (طبقة كشف الاحتيال)
// ---------------------------------------------------------------------
// تمنع رفع صور أو وثائق تخصّ عقاراً آخر. تعمل بطبقتين متكاملتين:
//
//   ① بصمة دقيقة  SHA-256 لبايتات الملف
//      تُحسب على السيرفر من الملف المرفوع نفسه، فلا يمكن للعميل تزويرها.
//      تكشف: إعادة رفع الملف ذاته حتى لو تغيّر اسمه.
//
//   ② بصمة إدراكية  dHash بطول 64 بت
//      يحسبها المتصفّح من محتوى الصورة المرئي عبر canvas ويرسلها مع الرفع.
//      تكشف: النسخة المعاد تحجيمها أو ضغطها أو قصّها قليلاً أو تغيير سطوعها،
//      وهي الحيلة المعتادة لتجاوز البصمة الدقيقة.
//
// التطابق يُقاس بمسافة هامنغ بين البصمتين الإدراكيتين: كلّما قلّت زاد التشابه.
//   ≤ 6 بت  ⇒ الصورة نفسها بدرجة عالية من اليقين
//   ≤ 10 بت ⇒ متشابهة جداً، تُعامَل كتكرار
// =====================================================================
'use strict';

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

const { fingerprintsRepo, propertiesRepo } = require('./db');

// عتبة القبول: من أصل 64 بت. القيمة 10 توازن بين كشف النسخ المعدَّلة
// وعدم رفض صورتين مختلفتين فعلاً لعقارين متشابهين في التصميم.
const HAMMING_THRESHOLD = 10;
const PHASH_BITS = 64;

// ---------------------------------------------------------------------
// البصمة الدقيقة
// ---------------------------------------------------------------------
function sha256File(absPath) {
    return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

function sha256Buffer(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

// ---------------------------------------------------------------------
// مقارنة البصمات الإدراكية
// ---------------------------------------------------------------------
const HEX_RE = /^[0-9a-f]{16}$/i;

/** يتحقق أن البصمة القادمة من المتصفّح بالشكل المتوقَّع قبل الوثوق بها. */
function isValidPhash(v) {
    return typeof v === 'string' && HEX_RE.test(v.trim());
}

/** عدد البتات المختلفة بين بصمتين إدراكيتين (0 = متطابقتان). */
function hammingDistance(hexA, hexB) {
    if (!isValidPhash(hexA) || !isValidPhash(hexB)) return PHASH_BITS;

    const a = BigInt('0x' + hexA);
    const b = BigInt('0x' + hexB);
    let x = a ^ b;
    let bits = 0;
    while (x > 0n) { bits += Number(x & 1n); x >>= 1n; }
    return bits;
}

/** يحوّل مسافة هامنغ إلى نسبة تشابه مفهومة للمستخدم. */
function similarityPercent(distance) {
    return Math.max(0, Math.round((1 - distance / PHASH_BITS) * 100));
}

// ---------------------------------------------------------------------
// الفحص
// ---------------------------------------------------------------------
/**
 * يفحص ملفاً واحداً مقابل كل البصمات المسجّلة.
 *
 * @param {object} file  { sha256, phash, fileName, kind }
 * @param {number} [exceptPropertyId] عقار يُستثنى (عند تعديل عقار بصوره نفسها)
 * @returns {null|object} تفاصيل التطابق إن وُجد
 */
function findMatch(file, exceptPropertyId) {
    // ① التطابق الدقيق — الأقوى والأسرع
    const exact = fingerprintsRepo.findBySha(file.sha256, exceptPropertyId);
    if (exact.length) {
        return buildMatch(exact[0], 'exact', 0);
    }

    // ② التطابق الإدراكي — للنسخ المعدَّلة
    if (!isValidPhash(file.phash)) return null;

    let best = null;
    for (const row of fingerprintsRepo.allExcept(exceptPropertyId)) {
        if (!isValidPhash(row.phash)) continue;
        const distance = hammingDistance(file.phash, row.phash);
        if (distance <= HAMMING_THRESHOLD && (!best || distance < best.distance)) {
            best = { row, distance };
        }
    }
    return best ? buildMatch(best.row, 'similar', best.distance) : null;
}

function buildMatch(row, matchType, distance) {
    const property = propertiesRepo.findRaw(row.propertyId);
    return {
        matchType,                                   // 'exact' | 'similar'
        distance,
        similarity: similarityPercent(distance),
        matchedPropertyId:   Number(row.propertyId),
        matchedPropertyName: property ? property.propertyName : null,
        matchedOwnerEmail:   row.ownerEmail || (property ? property.ownerEmail : null),
        matchedKind:         row.kind,
        matchedFileName:     row.fileName
    };
}

/**
 * يفحص كل ملفات طلب واحد ويعيد أول مخالفة.
 *
 * @param {Array} files [{ absPath, relPath, fileName, kind, phash }]
 * @param {object} ctx  { uploaderEmail, exceptPropertyId }
 * @returns {{ fingerprints: Array, violation: object|null }}
 */
function inspectUpload(files, ctx = {}) {
    const fingerprints = [];

    for (const f of files) {
        const sha256 = sha256File(f.absPath);
        const phash  = isValidPhash(f.phash) ? f.phash.toLowerCase() : null;

        const match = findMatch(
            { sha256, phash, fileName: f.fileName, kind: f.kind },
            ctx.exceptPropertyId
        );

        if (match) {
            // نفس المالك ⇒ خطأ من المستخدم. مالك مختلف ⇒ محاولة انتحال عقار غيره.
            const sameOwner = Boolean(ctx.uploaderEmail) &&
                              match.matchedOwnerEmail === ctx.uploaderEmail;

            return {
                fingerprints,
                violation: {
                    ...match,
                    sameOwner,
                    severity: sameOwner ? 'duplicate' : 'fraud',
                    fileName: f.fileName,
                    kind: f.kind,
                    sha256
                }
            };
        }

        fingerprints.push({ ...f, sha256, phash });
    }

    return { fingerprints, violation: null };
}

/** يسجّل بصمات ملفات عقار بعد اجتيازها الفحص. */
function registerFingerprints(propertyId, ownerEmail, fingerprints) {
    fingerprints.forEach(f => fingerprintsRepo.add({
        propertyId,
        kind:     f.kind,
        filePath: f.relPath,
        fileName: f.fileName,
        sha256:   f.sha256,
        phash:    f.phash,
        ownerEmail
    }));
}

/** رسالة عربية/إنجليزية واضحة تُعرض للمستخدم. */
function describeViolation(v) {
    const what = v.kind === 'document' ? 'ownership document' : 'image';
    const how  = v.matchType === 'exact'
        ? 'is byte-for-byte identical to'
        : `is ${v.similarity}% visually identical to`;

    if (v.sameOwner) {
        return `This ${what} ${how} one already used on your property "${v.matchedPropertyName}" `
             + `(#${v.matchedPropertyId}). Each property must have its own media.`;
    }
    return `Upload rejected: this ${what} ${how} one already registered on property `
         + `"${v.matchedPropertyName}" (#${v.matchedPropertyId}), which belongs to another owner. `
         + `Re-using another listing's media is not permitted, and this attempt has been recorded.`;
}

// ---------------------------------------------------------------------
// الملء الرجعي — لحماية العقارات المسجَّلة قبل تفعيل الميزة
// ---------------------------------------------------------------------
/**
 * يحسب بصمة SHA-256 لصور ووثائق العقارات الموجودة التي لا بصمة لها،
 * حتى لا يستطيع أحد إعادة رفع صورة عقار قديم.
 * البصمة الإدراكية تبقى فارغة لأنها تُحسب في المتصفّح فقط.
 */
function backfillExisting(dataDir) {
    let added = 0, missing = 0;

    for (const property of propertiesRepo.findAll()) {
        const items = [];
        if (property.image) items.push({ rel: property.image, kind: 'image' });
        (property.ownershipDocs || []).forEach(d => items.push({ rel: d, kind: 'document' }));

        for (const item of items) {
            if (fingerprintsRepo.hasPath(item.rel)) continue;

            const sub = item.kind === 'image' ? 'images' : 'ownership_docs';
            const abs = path.join(dataDir, sub, path.basename(item.rel));
            if (!fs.existsSync(abs)) { missing++; continue; }

            fingerprintsRepo.add({
                propertyId: property.id,
                kind:       item.kind,
                filePath:   item.rel,
                fileName:   path.basename(item.rel),
                sha256:     sha256File(abs),
                phash:      null,
                ownerEmail: property.ownerEmail
            });
            added++;
        }
    }
    return { added, missing };
}

module.exports = {
    HAMMING_THRESHOLD,
    sha256File, sha256Buffer,
    isValidPhash, hammingDistance, similarityPercent,
    findMatch, inspectUpload, registerFingerprints,
    describeViolation, backfillExisting
};
