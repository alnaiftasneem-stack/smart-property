// =====================================================================
// Smart Property — AI Layer  (طبقة الذكاء الاصطناعي)
// ---------------------------------------------------------------------
// محرّك توليد لغة طبيعية (Natural Language Generation) للعقارات.
//
// يعمل بالكامل بلا إنترنت وبلا مفتاح خدمة، ويتبع خط الأنابيب الكلاسيكي
// لأنظمة NLG (Reiter & Dale pipeline):
//
//   ① Content Determination   → تحليل المدخلات واستنتاج حقائق ضمنية
//   ② Discourse Planning      → اختيار وترتيب الرسائل البلاغية
//   ③ Sentence Aggregation    → دمج الرسائل المتقاربة في جملة واحدة
//   ④ Lexicalization          → اختيار الألفاظ والمرادفات
//   ⑤ Referring Expressions   → منع التكرار عبر الإحالة والضمائر
//   ⑥ Surface Realization     → التركيب النحوي والصرفي والترقيم
//
// المخرَج مختلف لكل عقار (بذرة عشوائية مشتقة من بيانات العقار نفسه)،
// ويدعم الإنجليزية والعربية مع مطابقة الجنس والعدد في العربية.
//
// يوجد منفذ اختياري لنموذج لغوي خارجي: إن وُجد AI_API_KEY في ملف .env
// يُستخدم النموذج الخارجي، وعند أي فشل يرجع المحرّك المحلي تلقائياً.
// =====================================================================
'use strict';

const fs   = require('fs');
const path = require('path');

// =====================================================================
// 0)  مولّد عشوائية حتمية (Deterministic PRNG)
//     نفس العقار ⇒ نفس البذرة ⇒ نص ثابت، وتغيير variant يعطي صياغة أخرى.
// =====================================================================

function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h >>> 0;
}

function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

class Rng {
    constructor(seedString) {
        this.rand = mulberry32(fnv1a(String(seedString)));
    }
    next()            { return this.rand(); }
    int(max)          { return Math.floor(this.rand() * max); }
    pick(arr)         { return arr[this.int(arr.length)]; }
    chance(p)         { return this.rand() < p; }
    shuffle(arr) {
        const a = arr.slice();
        for (let i = a.length - 1; i > 0; i--) {
            const j = this.int(i + 1);
            [a[i], a[j]] = [a[j], a[i]];
        }
        return a;
    }
    /** يسحب عنصراً مختلفاً في كل نداء حتى تنفد القائمة ثم يعيد الدورة */
    picker(arr) {
        let pool = this.shuffle(arr);
        let i = 0;
        return () => {
            if (i >= pool.length) { pool = this.shuffle(arr); i = 0; }
            return pool[i++];
        };
    }
}

// =====================================================================
// 1)  قاعدة المعرفة (Domain Knowledge Base)
// =====================================================================

// خصائص كل نوع عقار: اسمه بالإنجليزية والعربية، جنسه النحوي بالعربية،
// سعر مرجعي للمتر (لتقدير موقع السعر)، وسمات نمطية.
const PROPERTY_TYPES = {
    apartment: {
        en: ['apartment', 'flat', 'residence'],
        ar: { words: ['شقة', 'وحدة سكنية'], def: ['الشقة', 'الوحدة السكنية'], gender: 'f' },
        refPerSqm: 1200, typicalArea: 110,
        traits: ['urban', 'lowMaintenance']
    },
    house: {
        en: ['house', 'home', 'family home'],
        ar: { words: ['منزل', 'بيت'], def: ['المنزل', 'البيت'], gender: 'm' },
        refPerSqm: 1100, typicalArea: 180,
        traits: ['family', 'private']
    },
    villa: {
        en: ['villa', 'detached villa', 'private villa'],
        ar: { words: ['فيلا', 'فيلا مستقلة'], def: ['الفيلا', 'الفيلا المستقلة'], gender: 'f' },
        refPerSqm: 1500, typicalArea: 300,
        traits: ['prestige', 'family', 'private']
    },
    studio: {
        en: ['studio', 'studio unit', 'compact residence'],
        ar: { words: ['استوديو', 'استوديو سكني'], def: ['الاستوديو', 'الاستوديو السكني'], gender: 'm' },
        refPerSqm: 1400, typicalArea: 45,
        traits: ['urban', 'efficient', 'investment']
    },
    townhouse: {
        en: ['townhouse', 'terraced home'],
        ar: { words: ['تاون هاوس', 'منزل متلاصق'], def: ['التاون هاوس', 'المنزل المتلاصق'], gender: 'm' },
        refPerSqm: 1250, typicalArea: 200,
        traits: ['family', 'community']
    },
    // ملاحظة نحوية: كل بدائل النوع الواحد بالعربية يجب أن تتّفق في الجنس
    // مع gender، وإلا اختلّت مطابقة الصفة والفعل والاسم الموصول.
    penthouse: {
        en: ['penthouse', 'top-floor residence'],
        ar: { words: ['بنتهاوس', 'طابق علوي'], def: ['البنتهاوس', 'الطابق العلوي'], gender: 'm' },
        refPerSqm: 2200, typicalArea: 250,
        traits: ['prestige', 'views']
    },
    office: {
        en: ['office space', 'commercial unit'],
        ar: { words: ['مكتب', 'مقرّ مكتبي'], def: ['المكتب', 'المقرّ المكتبي'], gender: 'm' },
        refPerSqm: 1300, typicalArea: 120,
        traits: ['commercial']
    },
    shop: {
        en: ['retail unit', 'shop'],
        ar: { words: ['محل تجاري', 'محل'], def: ['المحل التجاري', 'المحل'], gender: 'm' },
        refPerSqm: 1600, typicalArea: 80,
        traits: ['commercial']
    },
    land: {
        en: ['plot of land', 'development plot'],
        ar: { words: ['أرض'], def: ['الأرض'], gender: 'f' },
        refPerSqm: 600, typicalArea: 500,
        traits: ['investment', 'commercial']
    }
};

const DEFAULT_TYPE_KEY = 'apartment';

// بنك السمات: لكل سمة وزن بلاغي وصياغات متعددة في اللغتين.
const FEATURES = {
    parking:   { weight: 6,  en: ['dedicated parking', 'private parking', 'a reserved parking space'],
                             ar: ['موقف سيارات خاص', 'مواقف مخصّصة'] },
    garden:    { weight: 9,  en: ['a private garden', 'landscaped outdoor space', 'a green garden area'],
                             ar: ['حديقة خاصة', 'مساحة خضراء ملحقة'] },
    pool:      { weight: 10, en: ['a swimming pool', 'pool access', 'a private pool'],
                             ar: ['مسبح خاص', 'مسبح ملحق'] },
    elevator:  { weight: 4,  en: ['elevator access', 'a lift serving all floors'],
                             ar: ['مصعد يخدم جميع الطوابق', 'مصعد داخلي'] },
    balcony:   { weight: 6,  en: ['a balcony', 'an open balcony', 'a terrace'],
                             ar: ['شرفة مطلّة', 'بلكونة واسعة'] },
    security:  { weight: 7,  en: ['24-hour security', 'round-the-clock security', 'a secured entrance'],
                             ar: ['حراسة على مدار الساعة', 'أمن ومراقبة دائمة'] },
    seaView:   { weight: 11, en: ['sea views', 'an open sea view', 'uninterrupted water views'],
                             ar: ['إطلالة بحرية', 'إطلالة مفتوحة على البحر'] },
    cityView:  { weight: 8,  en: ['city views', 'skyline views'],
                             ar: ['إطلالة على المدينة', 'إطلالة بانورامية'] },
    ac:        { weight: 5,  en: ['central air conditioning', 'full climate control'],
                             ar: ['تكييف مركزي', 'نظام تكييف كامل'] },
    heating:   { weight: 4,  en: ['central heating', 'a modern heating system'],
                             ar: ['تدفئة مركزية', 'نظام تدفئة حديث'] },
    gym:       { weight: 7,  en: ['a residents’ gym', 'on-site fitness facilities'],
                             ar: ['صالة رياضية للسكان', 'مرافق رياضية داخل المجمع'] },
    storage:   { weight: 3,  en: ['additional storage', 'a dedicated storage room'],
                             ar: ['غرفة تخزين إضافية', 'مساحة تخزين مستقلة'] },
    kitchen:   { weight: 6,  en: ['a fitted kitchen', 'a fully equipped kitchen'],
                             ar: ['مطبخ مجهّز بالكامل', 'مطبخ حديث مركّب'] },
    maidRoom:  { weight: 5,  en: ['a maid’s room', 'staff quarters'],
                             ar: ['غرفة خادمة', 'ملحق خدمات'] },
    solar:     { weight: 6,  en: ['solar panels', 'a solar energy system'],
                             ar: ['ألواح طاقة شمسية', 'نظام طاقة شمسية'] }
};

// =====================================================================
// 2)  ① Content Determination — التحليل واستنتاج الحقائق
// =====================================================================

function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(String(v).replace(/[^0-9.\-]/g, ''));
    return Number.isFinite(n) ? n : null;
}

function normalizeTypeKey(raw) {
    const t = String(raw || '').toLowerCase().trim();
    if (!t) return DEFAULT_TYPE_KEY;
    if (PROPERTY_TYPES[t]) return t;
    const aliases = {
        flat: 'apartment', 'شقة': 'apartment', 'apartments': 'apartment',
        home: 'house', 'منزل': 'house', 'بيت': 'house', houses: 'house',
        'فيلا': 'villa', villas: 'villa',
        'استوديو': 'studio', studios: 'studio',
        'تاون هاوس': 'townhouse', 'بنتهاوس': 'penthouse',
        'مكتب': 'office', 'محل': 'shop', 'أرض': 'land', 'ارض': 'land'
    };
    return aliases[t] || DEFAULT_TYPE_KEY;
}

/**
 * يحوّل المدخلات الخام إلى مجموعة حقائق (facts) صريحة وضمنية.
 * هذه هي المرحلة التي "يفهم" فيها المحرّك العقار قبل أن يكتب عنه.
 */
function analyze(input) {
    const typeKey = normalizeTypeKey(input.propertyType);
    const meta    = PROPERTY_TYPES[typeKey];

    const price     = num(input.price);
    const area      = num(input.area);
    const floor     = num(input.floor);
    const yearBuilt = num(input.yearBuilt);

    // العقارات التجارية والأراضي لا تُوصَف بغرف النوم حتى لو أُدخلت سهواً
    const isResidential = !meta.traits.includes('commercial');
    const bedrooms  = isResidential ? num(input.bedrooms)  : null;
    const bathrooms = isResidential ? num(input.bathrooms) : null;

    const purpose = String(input.purpose || 'sale').toLowerCase() === 'rent' ? 'rent' : 'sale';

    // --- السمات المؤكَّدة، مرتّبة حسب الوزن البلاغي ---
    const rawFeatures = Array.isArray(input.features)
        ? input.features
        : String(input.features || '').split(',');
    const features = rawFeatures
        .map(f => String(f).trim())
        .filter(f => f && FEATURES[f])
        .filter((f, i, a) => a.indexOf(f) === i)
        .sort((a, b) => FEATURES[b].weight - FEATURES[a].weight);

    // --- فئة السعر ---
    let priceTier = null;
    if (price !== null && price > 0) {
        const bands = purpose === 'rent'
            ? [500, 1500, 4000]
            : [80000, 250000, 600000];
        priceTier = price < bands[0] ? 'budget'
                  : price < bands[1] ? 'mid'
                  : price < bands[2] ? 'premium'
                  : 'luxury';
    }

    // --- فئة المساحة، نسبةً إلى المتوسط النمطي لهذا النوع ---
    let sizeClass = null, sizeRatio = null;
    if (area !== null && area > 0) {
        sizeRatio = area / meta.typicalArea;
        sizeClass = sizeRatio < 0.6 ? 'compact'
                  : sizeRatio < 1.0 ? 'comfortable'
                  : sizeRatio < 1.6 ? 'spacious'
                  : 'expansive';
    }

    // --- سعر المتر وإشارة القيمة ---
    let pricePerSqm = null, valueSignal = null;
    if (price !== null && area !== null && area > 0 && purpose === 'sale') {
        pricePerSqm = price / area;
        const ratio = pricePerSqm / meta.refPerSqm;
        valueSignal = ratio < 0.8 ? 'competitive'
                    : ratio < 1.25 ? 'balanced'
                    : 'upper';
    }

    // --- تصنيف التوزيع الداخلي ---
    let layoutClass = null;
    if (typeKey === 'studio')          layoutClass = 'studio';
    else if (bedrooms !== null) {
        layoutClass = bedrooms <= 1 ? 'starter'
                    : bedrooms === 2 ? 'couple'
                    : bedrooms === 3 ? 'family'
                    : 'largeFamily';
    }

    // --- الشريحة المستهدفة (استنتاج تسويقي) ---
    const audience = [];
    if (layoutClass === 'studio' || layoutClass === 'starter') audience.push('singles');
    if (layoutClass === 'couple')      audience.push('couples');
    if (layoutClass === 'family')      audience.push('families');
    if (layoutClass === 'largeFamily') audience.push('largeFamilies');
    if (meta.traits.includes('investment') || (priceTier === 'budget' && purpose === 'sale')) {
        audience.push('investors');
    }
    if (meta.traits.includes('commercial')) audience.push('businesses');
    if (audience.length === 0) audience.push('buyers');

    // --- حداثة البناء ---
    let condition = null;
    if (yearBuilt !== null && yearBuilt > 1900) {
        const age = new Date().getFullYear() - yearBuilt;
        condition = age <= 2 ? 'brandNew'
                  : age <= 10 ? 'modern'
                  : age <= 25 ? 'established'
                  : 'classic';
    }
    if (!condition && input.furnished) condition = 'furnished';

    // --- درجة اكتمال البيانات: تتحكّم في طول النص وعدد الجمل ---
    const signals = [price, area, bedrooms, bathrooms, floor, yearBuilt,
                     features.length ? 1 : null, input.furnished ? 1 : null];
    const provided = signals.filter(s => s !== null && s !== undefined && s !== false).length;
    const richness = provided / signals.length;          // 0 → 1

    return {
        typeKey, meta, purpose,
        name:     String(input.propertyName || '').trim(),
        location: String(input.location || '').trim(),
        price, area, bedrooms, bathrooms, floor, yearBuilt,
        furnished: Boolean(input.furnished),
        features, priceTier, sizeClass, sizeRatio, pricePerSqm,
        valueSignal, layoutClass, audience, condition, richness,
        tone: ['professional', 'friendly', 'luxury', 'concise'].includes(input.tone)
            ? input.tone : 'professional'
    };
}

// =====================================================================
// 3)  ② Discourse Planning — تخطيط الخطاب
//     نختار الرسائل البلاغية المتاحة، نعطي كل واحدة أولوية، ثم نرتّبها.
// =====================================================================

function planDiscourse(f, rng) {
    const candidates = [];
    const add = (move, priority) => candidates.push({ move, priority });

    add('OPENING', 100);                                   // إلزامية

    if (f.location)                       add('LOCATION',   90);
    if (f.layoutClass || f.bathrooms)     add('LAYOUT',     85);
    if (f.sizeClass)                      add('SIZE',       80);
    if (f.features.length)                add('FEATURES',   75);
    if (f.condition)                      add('CONDITION',  60);
    if (f.audience.length)                add('AUDIENCE',   55);
    if (f.priceTier)                      add('VALUE',      50);
    add('CLOSING', 10);                                    // إلزامية

    // طول النص يتناسب مع ثراء البيانات وأسلوب الكتابة
    let budget;
    if (f.tone === 'concise')      budget = 4;
    else if (f.richness > 0.7)     budget = 8;
    else if (f.richness > 0.4)     budget = 6;
    else                           budget = 5;

    // الأسلوب الفاخر يقدّم السمات والإطلالة على التوزيع الداخلي
    if (f.tone === 'luxury') {
        const feat = candidates.find(c => c.move === 'FEATURES');
        if (feat) feat.priority = 88;
    }
    // الأسلوب الودّي يقدّم الشريحة المستهدفة
    if (f.tone === 'friendly') {
        const aud = candidates.find(c => c.move === 'AUDIENCE');
        if (aud) aud.priority = 78;
    }

    // OPENING و CLOSING إلزاميتان دائماً؛ الميزانية تُوزَّع على ما بينهما.
    const middle = candidates
        .filter(c => c.move !== 'OPENING' && c.move !== 'CLOSING')
        .sort((a, b) => b.priority - a.priority)
        .slice(0, Math.max(budget - 2, 1));

    const chosen = ['OPENING']
        .concat(middle.sort((a, b) => b.priority - a.priority).map(c => c.move))
        .concat(['CLOSING']);

    // ③ Sentence Aggregation — دمج رسالتين متقاربتين في جملة واحدة أحياناً
    const aggregated = [];
    for (let i = 0; i < chosen.length; i++) {
        const cur = chosen[i], nxt = chosen[i + 1];
        // الأزواج القابلة للدمج بالترتيب الذي تظهر به فعلاً بعد الفرز بالأولوية
        const mergeable =
            (cur === 'LAYOUT'   && nxt === 'SIZE') ||
            (cur === 'FEATURES' && nxt === 'CONDITION');
        if (mergeable && rng.chance(0.5)) {
            aggregated.push(cur + '+' + nxt);
            i++;
        } else {
            aggregated.push(cur);
        }
    }
    return aggregated;
}

// =====================================================================
// 4)  ④⑤⑥ Lexicalization + Referring Expressions + Realization
// =====================================================================

// ---------------------------------------------------------------------
// أدوات صرفية للعربية: مطابقة الجنس ومطابقة العدد
// ---------------------------------------------------------------------
function arAdj(adj, gender) {
    return gender === 'f' ? adj.f : adj.m;
}

/** صياغة العدد بالعربية وفق قواعد التمييز (1، 2، 3–10، 11+) */
function arCount(n, forms) {
    if (n === 1)              return forms.one;
    if (n === 2)              return forms.two;
    if (n >= 3 && n <= 10)    return `${n} ${forms.few}`;
    return `${n} ${forms.many}`;
}

const AR_ROOMS  = { one: 'غرفة نوم واحدة', two: 'غرفتا نوم', few: 'غرف نوم', many: 'غرفة نوم' };
const AR_BATHS  = { one: 'حمام واحد',      two: 'حمامان',   few: 'حمامات',  many: 'حمامًا'   };

/** يربط قائمة عناصر بأداة عطف مناسبة للّغة */
function joinList(items, lang) {
    if (items.length === 0) return '';
    if (items.length === 1) return items[0];
    if (lang === 'ar') {
        return items.slice(0, -1).join('، ') + '، و' + items[items.length - 1];
    }
    if (items.length === 2) return items[0] + ' and ' + items[1];
    return items.slice(0, -1).join(', ') + ', and ' + items[items.length - 1];
}

/**
 * يلصق لام الجرّ بكلمة عربية بشكل صحيح:
 *   "الأسر"  ⇒ "للأسر"      (إدغام لام التعريف)
 *   "مستثمرين" ⇒ "لمستثمرين"
 */
function arLam(word) {
    const w = String(word).trim();
    if (w.startsWith('ال')) return 'لل' + w.slice(2);
    return 'لـ' + w;
}

function fmtNumber(n, lang) {
    if (n === null || n === undefined) return '';
    const rounded = Math.round(Number(n) * 100) / 100;
    return rounded.toLocaleString(lang === 'ar' ? 'en-US' : 'en-US');
}

// ---------------------------------------------------------------------
// المُحقِّق الإنجليزي
// ---------------------------------------------------------------------
const EN_ADJ = {
    budget:   ['affordable', 'accessibly priced', 'budget-conscious'],
    mid:      ['well-priced', 'fairly valued', 'sensibly priced'],
    premium:  ['premium', 'high-specification', 'upscale'],
    luxury:   ['exceptional', 'distinguished', 'landmark'],
    compact:  ['compact', 'efficiently arranged', 'neatly laid out'],
    comfortable: ['comfortable', 'well-proportioned', 'practical'],
    spacious: ['spacious', 'generously sized', 'wide-open'],
    expansive:['expansive', 'exceptionally large', 'sprawling'],
    brandNew: ['brand-new', 'newly completed', 'just finished'],
    modern:   ['modern', 'recently built', 'contemporary'],
    established: ['well-established', 'settled', 'mature'],
    classic:  ['characterful', 'classic', 'traditionally built'],
    furnished:['fully furnished', 'move-in ready', 'ready to occupy']
};

const EN_AUDIENCE = {
    singles:       ['single professionals', 'students and young professionals', 'first-time buyers'],
    couples:       ['couples', 'young couples', 'small households'],
    families:      ['growing families', 'families with children', 'family buyers'],
    largeFamilies: ['larger families', 'multi-generational households'],
    investors:     ['investors seeking steady returns', 'buy-to-let investors', 'yield-focused investors'],
    businesses:    ['small businesses', 'growing companies'],
    buyers:        ['a wide range of buyers', 'discerning buyers']
};

function realizeEn(plan, f, rng) {
    const typeWordPick = rng.picker(f.meta.en);
    const typeWord     = typeWordPick();
    const hasName      = Boolean(f.name);
    const subject      = f.name || 'This property';
    const priceUnit    = f.purpose === 'rent' ? ' per month' : '';
    let   mentioned     = false;                // ⑤ إحالة: بعد أول ذكر نستعمل ضميراً
    let   locationNamed = false;                // هل ذُكر اسم الموقع بالفعل؟
    const ref = () => {
        if (!mentioned) { mentioned = true; return subject; }
        return rng.pick(['the property', 'it', 'this ' + typeWordPick()]);
    };

    const sentences = [];

    /** يُنتج جملة واحدة لكل رسالة بلاغية. */
    const emit = (part) => {
        switch (part) {
            case 'OPENING': {
                // بلا اسم صريح لا نستعمل صيغاً تفترض وجود اسم عَلَم
                const openers = hasName ? [
                    `${subject} is a ${adj(f.sizeClass || f.priceTier)} ${typeWord}${f.location ? ` in ${f.location}` : ''}.`,
                    `Presenting ${subject}, a ${adj(f.priceTier || f.sizeClass)} ${typeWord}${f.location ? ` set in ${f.location}` : ''}.`,
                    `${subject} offers a ${adj(f.sizeClass || f.priceTier)} ${typeWord}${f.location ? ` located in ${f.location}` : ''}.`
                ] : [
                    `This is a ${adj(f.sizeClass || f.priceTier)} ${typeWord}${f.location ? ` in ${f.location}` : ''}.`,
                    `On offer is a ${adj(f.priceTier || f.sizeClass)} ${typeWord}${f.location ? ` located in ${f.location}` : ''}.`
                ];
                mentioned     = true;
                locationNamed = Boolean(f.location);
                sentences.push(rng.pick(openers));
                break;
            }
            case 'LOCATION': {
                if (!f.location) break;
                // ⑤ الإحالة: لا نكرّر اسم الموقع مباشرة بعد ذكره في الافتتاحية
                sentences.push(locationNamed
                    ? rng.pick([
                        `The surrounding area keeps everyday amenities, transport links, and public services within easy reach.`,
                        `Schools, shops, and main routes are all close by, which adds real day-to-day value.`,
                        `Residents here stay within a short distance of the services they rely on most.`
                      ])
                    : rng.pick([
                        `Its position in ${f.location} places everyday amenities and transport links within easy reach.`,
                        `${f.location} offers convenient access to schools, shops, and main routes.`
                      ]));
                break;
            }
            case 'FEATURES': {
                const list = f.features.slice(0, 4).map(k => rng.pick(FEATURES[k].en));
                if (!list.length) break;
                sentences.push(rng.pick([
                    `Notable additions include ${joinList(list, 'en')}.`,
                    `The property also benefits from ${joinList(list, 'en')}.`,
                    `Among its strongest selling points are ${joinList(list, 'en')}.`
                ]));
                break;
            }
            case 'CONDITION': {
                if (!f.condition) break;
                sentences.push(rng.pick([
                    `The ${typeWord} is ${adj(f.condition)}, so little work is needed before moving in.`,
                    `Described as ${adj(f.condition)}, it is ready for immediate use.`,
                    `Its ${adj(f.condition)} condition keeps ongoing maintenance predictable.`
                ]));
                break;
            }
            case 'AUDIENCE': {
                const list = f.audience.slice(0, 2).map(a => rng.pick(EN_AUDIENCE[a] || EN_AUDIENCE.buyers));
                sentences.push(rng.pick([
                    `This makes it particularly well suited to ${joinList(list, 'en')}.`,
                    `It should appeal most to ${joinList(list, 'en')}.`,
                    `The layout and location work especially well for ${joinList(list, 'en')}.`
                ]));
                break;
            }
            case 'VALUE': {
                if (f.price === null) break;
                const priceStr = `${fmtNumber(f.price, 'en')} $${priceUnit}`;
                let valueLine;
                if (f.valueSignal === 'competitive') {
                    valueLine = rng.pick([
                        `At ${priceStr}, it sits below the typical rate per square metre for comparable ${enPlural(typeWordPick())}.`,
                        `Priced at ${priceStr}, it represents strong value for the space on offer.`
                    ]);
                } else if (f.valueSignal === 'upper') {
                    valueLine = rng.pick([
                        `The asking price of ${priceStr} reflects its specification and positioning at the upper end of the category.`,
                        `At ${priceStr}, it is positioned as a premium option within its segment.`
                    ]);
                } else {
                    valueLine = rng.pick([
                        `It is offered at ${priceStr}, in line with what the local market expects for this standard.`,
                        `The price is set at ${priceStr}, which is consistent with similar listings nearby.`
                    ]);
                }
                sentences.push(valueLine);
                break;
            }
            case 'CLOSING': {
                sentences.push(rng.pick([
                    f.purpose === 'rent'
                        ? `Viewings can be arranged directly with the owner through the platform.`
                        : `Interested buyers are encouraged to arrange a viewing through the platform.`,
                    `Contact the owner through Smart Property to request further details or book a visit.`,
                    `Full documentation and ownership records are available on request.`
                ]));
                break;
            }
        }
    };

    // كل رسالة في الخطة تُنفَّذ؛ والرسائل المدموجة تُعالَج بأجزائها كلّها
    // حتى لا يسقط أي جزء بصمت.
    for (const move of plan) {
        const parts = move.split('+');
        if (parts.includes('LAYOUT') || parts.includes('SIZE')) {
            sentences.push(layoutSizeEn(move, f, rng, ref));
        }
        parts.filter(p => p !== 'LAYOUT' && p !== 'SIZE').forEach(emit);
    }

    function adj(key) {
        const bank = EN_ADJ[key] || EN_ADJ.comfortable;
        return rng.pick(bank);
    }

    return sentences;
}

/**
 * جمع الأسماء المركّبة بالإنجليزية:
 *   "plot of land" ⇒ "plots of land"   (لا "plot of lands")
 *   "office space" ⇒ "office spaces"
 */
function enPlural(phrase) {
    const ofIndex = phrase.indexOf(' of ');
    if (ofIndex > 0) {
        return pluralWord(phrase.slice(0, ofIndex)) + phrase.slice(ofIndex);
    }
    const words = phrase.split(' ');
    words[words.length - 1] = pluralWord(words[words.length - 1]);
    return words.join(' ');
}

function pluralWord(w) {
    if (/(s|x|z|ch|sh)$/i.test(w)) return w + 'es';
    if (/[^aeiou]y$/i.test(w))     return w.slice(0, -1) + 'ies';
    return w + 's';
}

function layoutSizeEn(move, f, rng, ref) {
    const bits = [];
    if (f.bedrooms !== null && f.bedrooms > 0) {
        bits.push(`${f.bedrooms} bedroom${f.bedrooms > 1 ? 's' : ''}`);
    } else if (f.typeKey === 'studio') {
        bits.push('an open-plan living space');
    }
    if (f.bathrooms !== null && f.bathrooms > 0) {
        bits.push(`${f.bathrooms} bathroom${f.bathrooms > 1 ? 's' : ''}`);
    }

    const areaBit = f.area !== null
        ? `${fmtNumber(f.area, 'en')} m²`
        : null;

    const wantsSize   = move.includes('SIZE');
    const wantsLayout = move.includes('LAYOUT');

    if (wantsLayout && wantsSize && bits.length && areaBit) {
        return rng.pick([
            `Across ${areaBit}, ${ref()} provides ${joinList(bits, 'en')}.`,
            `The internal area of ${areaBit} is arranged into ${joinList(bits, 'en')}.`
        ]);
    }
    if (wantsLayout && bits.length) {
        return rng.pick([
            `Internally, ${ref()} offers ${joinList(bits, 'en')}.`,
            `The accommodation comprises ${joinList(bits, 'en')}.`
        ]);
    }
    if (areaBit) {
        // الطابق يأتي في نهاية الجملة، لا بين المساحة والاسم الذي تصفه
        const floorBit  = f.floor !== null
            ? (f.floor === 0 ? ', on the ground floor' : `, on floor ${f.floor}`)
            : '';
        const isCompact = f.sizeClass === 'compact' || (f.area !== null && f.area < 60);
        return rng.pick([
            `It covers ${areaBit}${floorBit}, giving a ${EN_ADJ[f.sizeClass] ? rng.pick(EN_ADJ[f.sizeClass]) : 'practical'} feel throughout.`,
            `With ${areaBit} of usable space${floorBit}, the proportions are ${isCompact ? 'efficient rather than excessive' : 'generous'}.`
        ]);
    }
    return `The layout has been arranged to make practical use of the available space.`;
}

// ---------------------------------------------------------------------
// المُحقِّق العربي — مع مطابقة الجنس والعدد
// ---------------------------------------------------------------------
const AR_ADJ = {
    budget:      [{ m: 'اقتصادي', f: 'اقتصادية' }, { m: 'مناسب للميزانيات المحدودة', f: 'مناسبة للميزانيات المحدودة' }],
    mid:         [{ m: 'بسعر متوازن', f: 'بسعر متوازن' }, { m: 'معقول السعر', f: 'معقولة السعر' }],
    premium:     [{ m: 'مميّز', f: 'مميّزة' }, { m: 'راقٍ', f: 'راقية' }],
    luxury:      [{ m: 'فاخر', f: 'فاخرة' }, { m: 'استثنائي', f: 'استثنائية' }],
    compact:     [{ m: 'عملي التصميم', f: 'عملية التصميم' }, { m: 'مدروس المساحة', f: 'مدروسة المساحة' }],
    comfortable: [{ m: 'مريح', f: 'مريحة' }, { m: 'مناسب', f: 'مناسبة' }],
    spacious:    [{ m: 'واسع', f: 'واسعة' }, { m: 'رحب', f: 'رحبة' }],
    expansive:   [{ m: 'شاسع المساحة', f: 'شاسعة المساحة' }, { m: 'كبير جداً', f: 'كبيرة جداً' }],
    brandNew:    [{ m: 'جديد بالكامل', f: 'جديدة بالكامل' }, { m: 'حديث التشييد', f: 'حديثة التشييد' }],
    modern:      [{ m: 'حديث', f: 'حديثة' }, { m: 'عصري', f: 'عصرية' }],
    established: [{ m: 'مستقر', f: 'مستقرة' }, { m: 'قائم منذ سنوات', f: 'قائمة منذ سنوات' }],
    classic:     [{ m: 'ذو طابع تقليدي', f: 'ذات طابع تقليدي' }, { m: 'كلاسيكي', f: 'كلاسيكية' }],
    furnished:   [{ m: 'مفروش بالكامل', f: 'مفروشة بالكامل' }, { m: 'جاهز للسكن', f: 'جاهزة للسكن' }]
};

const AR_AUDIENCE = {
    singles:       ['الأفراد والمهنيين الشباب', 'الطلاب والموظفين'],
    couples:       ['الأزواج حديثي الزواج', 'الأسر الصغيرة'],
    families:      ['العائلات المتوسطة', 'الأسر التي لديها أطفال'],
    largeFamilies: ['العائلات الكبيرة', 'الأسر الممتدة'],
    investors:     ['المستثمرين الباحثين عن عائد ثابت', 'مستثمري التأجير'],
    businesses:    ['الشركات الناشئة', 'الأنشطة التجارية الصغيرة'],
    buyers:        ['شريحة واسعة من المشترين', 'الباحثين عن خيار متوازن']
};

function realizeAr(plan, f, rng) {
    const g            = f.meta.ar.gender;
    const typeWordPick = rng.picker(f.meta.ar.words);
    const defWordPick  = rng.picker(f.meta.ar.def || f.meta.ar.words);
    const typeWord     = typeWordPick();
    const dem          = g === 'f' ? 'هذه' : 'هذا';
    const hasName      = Boolean(f.name);
    const subject      = f.name || 'هذا العقار';
    // ضمير الفصل يطابق المبتدأ لا الخبر: "هذا العقار هو شقة…" لا "هي شقة"
    const cop          = hasName ? (g === 'f' ? 'هي' : 'هو') : 'هو';
    const priceUnit    = f.purpose === 'rent' ? ' شهرياً' : '';
    let   mentioned     = false;
    let   locationNamed = false;

    /**
     * ⑤ الإحالة العربية: تُرجع النصّ وجنسه معاً حتى يطابقه الفعل.
     * "العقار" مذكّر دائماً، أما "هذه الفيلا" فتتبع جنس نوع العقار.
     */
    const refObj = () => {
        if (!mentioned) { mentioned = true; return { text: subject, g }; }
        return rng.chance(0.45)
            ? { text: 'العقار', g: 'm' }
            : { text: `${dem} ${defWordPick()}`, g };
    };
    const adj  = (key) => arAdj(rng.pick(AR_ADJ[key] || AR_ADJ.comfortable), g);
    const adjF = (key) => arAdj(rng.pick(AR_ADJ[key] || AR_ADJ.comfortable), 'f');
    // ضمائر ولواحق تتبع جنس نوع العقار
    const H  = g === 'f' ? 'ها' : 'ه';     // ضمير متّصل: قوتها / قوته
    const HU = g === 'f' ? 'هي' : 'هو';    // ضمير منفصل
    // اسم موصوف معرَّف يطابق جنس نوع العقار — يُستعمل عند وصف الحالة
    const gsubj = () => `${dem} ${defWordPick()}`;

    const sentences = [];

    const emit = (part) => {
        switch (part) {
            case 'OPENING': {
                mentioned     = true;
                locationNamed = Boolean(f.location);
                const arOpeners = hasName ? [
                    `${subject} ${cop} ${typeWord} ${adj(f.sizeClass || f.priceTier || 'comfortable')}${f.location ? ` ${g === 'f' ? 'تقع' : 'يقع'} في ${f.location}` : ''}.`,
                    `نقدّم لكم ${subject}؛ ${typeWord} ${adj(f.priceTier || f.sizeClass || 'comfortable')}${f.location ? ` في ${f.location}` : ''}.`,
                    `${subject}: ${typeWord} ${adj(f.sizeClass || f.priceTier || 'comfortable')}${f.location ? ` ضمن منطقة ${f.location}` : ''}.`
                ] : [
                    `${dem} ${defWordPick()} ${adj(f.sizeClass || f.priceTier || 'comfortable')}${f.location ? ` ${g === 'f' ? 'تقع' : 'يقع'} في ${f.location}` : ''}.`,
                    `نعرض ${typeWord} ${adj(f.priceTier || f.sizeClass || 'comfortable')}${f.location ? ` في ${f.location}` : ''}.`
                ];
                sentences.push(rng.pick(arOpeners));
                break;
            }
            case 'LOCATION': {
                if (!f.location) break;
                sentences.push(locationNamed
                    ? rng.pick([
                        `يمنح المحيط قرباً من الخدمات اليومية والمواصلات والمرافق الأساسية.`,
                        `تتوفّر المدارس والأسواق والطرق الرئيسية على مقربة، وهو ما يضيف قيمة عملية للسكن.`,
                        `يبقى السكان هنا على مسافة قصيرة من أهم الخدمات التي يحتاجونها.`
                      ])
                    : rng.pick([
                        `يمنح الموقع في ${f.location} قرباً من الخدمات اليومية والمواصلات.`,
                        `تتميّز ${f.location} بسهولة الوصول إلى المدارس والأسواق والطرق الرئيسية.`
                      ]));
                break;
            }
            case 'FEATURES': {
                const list = f.features.slice(0, 4).map(k => rng.pick(FEATURES[k].ar));
                if (!list.length) break;
                sentences.push(rng.pick([
                    `ومن أبرز الإضافات: ${joinList(list, 'ar')}.`,
                    `كما يشتمل العقار على ${joinList(list, 'ar')}.`,
                    `ومن أهم نقاط قوت${H} ${joinList(list, 'ar')}.`
                ]));
                break;
            }
            case 'CONDITION': {
                if (!f.condition) break;
                // مطابقة الجنس: الصفة تتبع نوع العقار لا كلمة "العقار"
                sentences.push(rng.pick([
                    `${gsubj()} ${adj(f.condition)}، ولا يحتاج الأمر إلى أعمال تجهيز تُذكر قبل الانتقال.`,
                    `${gsubj()} ${adj(f.condition)} وجاهز${g === 'f' ? 'ة' : ''} للاستخدام المباشر.`,
                    `حالت${H} ${adjF(f.condition)}، ما يبقي تكاليف الصيانة في حدود متوقّعة.`
                ]));
                break;
            }
            case 'AUDIENCE': {
                const list = f.audience.slice(0, 2).map(a => rng.pick(AR_AUDIENCE[a] || AR_AUDIENCE.buyers));
                const joined = joinList(list, 'ar');
                sentences.push(rng.pick([
                    `و${HU} ما يجعل${H} خياراً مناسباً بشكل خاص ${arLam(joined)}.`,
                    `يناسب هذا العرض في المقام الأول ${joined}.`,
                    `يخدم التوزيع الداخلي والموقع احتياجات ${joined} تحديداً.`
                ]));
                break;
            }
            case 'VALUE': {
                if (f.price === null) break;
                const priceStr = `${fmtNumber(f.price, 'ar')} دولار${priceUnit}`;
                let line;
                if (f.valueSignal === 'competitive') {
                    line = rng.pick([
                        `وبسعر ${priceStr}، يأتي العرض دون المعدّل المعتاد لسعر المتر في العقارات المماثلة.`,
                        `السعر المطلوب ${priceStr}، وهو مقابل جيد للمساحة المتاحة.`
                    ]);
                } else if (f.valueSignal === 'upper') {
                    line = rng.pick([
                        `يعكس السعر البالغ ${priceStr} مستوى التشطيب والموقع ضمن الشريحة الأعلى في فئته.`,
                        `يقع السعر عند ${priceStr}، وهو تموضع ضمن الخيارات المميّزة في السوق.`
                    ]);
                } else {
                    line = rng.pick([
                        `السعر المطروح ${priceStr}، وهو متوافق مع ما يتوقّعه السوق المحلي لهذا المستوى.`,
                        `حُدِّد السعر عند ${priceStr}، بما ينسجم مع العروض المشابهة في المنطقة.`
                    ]);
                }
                sentences.push(line);
                break;
            }
            case 'CLOSING': {
                sentences.push(rng.pick([
                    f.purpose === 'rent'
                        ? `يمكن ترتيب موعد للمعاينة مع المالك مباشرة عبر المنصّة.`
                        : `يُرجى من الراغبين بالشراء ترتيب موعد للمعاينة عبر المنصّة.`,
                    `للتواصل مع المالك وطلب تفاصيل إضافية أو حجز زيارة، استخدم منصّة Smart Property.`,
                    `وثائق الملكية وسجل العقار متاحة عند الطلب.`
                ]));
                break;
            }
        }
    };

    for (const move of plan) {
        const parts = move.split('+');
        if (parts.includes('LAYOUT') || parts.includes('SIZE')) {
            sentences.push(layoutSizeAr(move, f, rng, refObj));
        }
        parts.filter(p => p !== 'LAYOUT' && p !== 'SIZE').forEach(emit);
    }

    return sentences;
}

function layoutSizeAr(move, f, rng, refObj) {
    const bits = [];
    if (f.bedrooms !== null && f.bedrooms > 0)  bits.push(arCount(f.bedrooms, AR_ROOMS));
    else if (f.typeKey === 'studio')            bits.push('مساحة معيشة مفتوحة');
    if (f.bathrooms !== null && f.bathrooms > 0) bits.push(arCount(f.bathrooms, AR_BATHS));

    const areaBit     = f.area !== null ? `${fmtNumber(f.area, 'ar')} م²` : null;
    const wantsSize   = move.includes('SIZE');
    const wantsLayout = move.includes('LAYOUT');

    if (wantsLayout && wantsSize && bits.length && areaBit) {
        const r = refObj();
        const v = r.g === 'f' ? 'تضمّ' : 'يضمّ';       // مطابقة الفعل للفاعل
        return rng.pick([
            `على مساحة ${areaBit}، ${v} ${r.text} ${joinList(bits, 'ar')}.`,
            `وُزِّعت المساحة الداخلية البالغة ${areaBit} على ${joinList(bits, 'ar')}.`
        ]);
    }
    if (wantsLayout && bits.length) {
        const r = refObj();
        const v = r.g === 'f' ? 'تتكوّن' : 'يتكوّن';
        return rng.pick([
            `${v} ${r.text} من ${joinList(bits, 'ar')}.`,
            `يشتمل التوزيع الداخلي على ${joinList(bits, 'ar')}.`
        ]);
    }
    if (areaBit) {
        const floorBit  = f.floor !== null
            ? (f.floor === 0 ? ' في الطابق الأرضي' : ` في الطابق ${f.floor}`)
            : '';
        const isCompact = f.sizeClass === 'compact' || (f.area !== null && f.area < 60);
        const H         = f.meta.ar.gender === 'f' ? 'ها' : 'ه';
        return rng.pick([
            `تبلغ المساحة ${areaBit}${floorBit}، ما يمنح إحساساً ${isCompact ? 'عملياً ومنظّماً' : 'بالرحابة'} في أرجائ${H}.`,
            `بمساحة استخدام تصل إلى ${areaBit}${floorBit}، جاءت الأبعاد ${isCompact ? 'مدروسة دون إفراط' : 'سخيّة'}.`
        ]);
    }
    return `رُتِّب التوزيع الداخلي بما يحقّق استفادة عملية من المساحة المتاحة.`;
}

// =====================================================================
// 5)  ⑥ Surface polish — ضبط الترقيم ومنع التكرار
// =====================================================================

function polish(sentences, lang) {
    // منع بدء جملتين متتاليتين بنفس الكلمة
    const out = [];
    let lastFirstWord = '';
    let mergedInARow  = 0;
    for (const raw of sentences) {
        if (!raw || !raw.trim()) continue;
        const s     = raw.trim();
        const first = s.split(/\s+/)[0];

        // ندمج الجملة المكرّرة البداية مع سابقتها بدل حذفها — مرّة واحدة فقط
        // حتى لا تتحوّل ثلاث جمل متتالية إلى جملة واحدة مترهّلة.
        if (first === lastFirstWord && out.length && mergedInARow < 1) {
            const isProperNoun = lang === 'en' && /^[A-Z][a-z]/.test(s) && !/^(The|This|It|Its|A|An)\b/.test(s);
            const tail = isProperNoun ? s : s.charAt(0).toLowerCase() + s.slice(1);
            out[out.length - 1] = out[out.length - 1].replace(/[.،]$/, '') +
                (lang === 'ar' ? '، كما ' : ', and ') + tail;
            mergedInARow++;
            lastFirstWord = first;
            continue;
        }

        mergedInARow  = 0;
        lastFirstWord = first;
        out.push(s);
    }

    let text = out.join(' ');

    // تنظيف المسافات والترقيم.
    // ملاحظة: النظرة اللاحقة تستثني الأرقام حتى لا تتحوّل 140.5 إلى "140. 5"
    text = text
        .replace(/\s+/g, ' ')
        .replace(/\s+([.,،;:!?])/g, '$1')
        .replace(/([.،])(?=[^\s\d])/g, '$1 ')
        .trim();

    if (lang === 'en') {
        text = fixArticles(text);
        // تكبير أول حرف بعد كل نقطة
        text = text.replace(/(^|[.!?]\s+)([a-z])/g, (m, p, c) => p + c.toUpperCase());
    }
    return text;
}

/**
 * ⑥ اتّفاق أداة التنكير مع الصوت التالي: a/an.
 * ضروري لأن الصفة تُختار عشوائياً من بنك المرادفات، فلا يمكن تثبيت الأداة
 * داخل القالب:  "a upscale villa" ⇒ "an upscale villa".
 */
const AN_EXCEPTIONS  = /^(uni|use|usu|euro|eu|one|once|ubiq)/i;   // تبدأ بحرف علّة لكنها تأخذ "a"
const A_EXCEPTIONS   = /^(hour|honest|honou?r|heir)/i;            // تبدأ بحرف ساكن لكنها تأخذ "an"

function fixArticles(text) {
    return text.replace(/\b([Aa]n?)\s+([A-Za-z][\w-]*)/g, (match, article, word) => {
        const startsWithVowel = /^[aeiou]/i.test(word);
        const needsAn = (startsWithVowel && !AN_EXCEPTIONS.test(word)) || A_EXCEPTIONS.test(word);
        const capital = article[0] === 'A';
        const fixed   = needsAn ? 'an' : 'a';
        return (capital ? fixed[0].toUpperCase() + fixed.slice(1) : fixed) + ' ' + word;
    });
}

// =====================================================================
// 6)  منفذ النموذج الخارجي (اختياري تماماً)
//     يُفعَّل فقط إذا وُجد AI_API_KEY. أي فشل ⇒ رجوع صامت للمحرّك المحلي.
// =====================================================================

let ENV_CACHE = null;
function loadEnv() {
    if (ENV_CACHE) return ENV_CACHE;
    ENV_CACHE = {};
    try {
        const envPath = path.join(__dirname, '..', '.env');
        if (fs.existsSync(envPath)) {
            fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(line => {
                const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
                if (m) ENV_CACHE[m[1]] = m[2].replace(/^["']|["']$/g, '');
            });
        }
    } catch (e) { /* تجاهل */ }
    Object.keys(process.env).forEach(k => {
        if (process.env[k]) ENV_CACHE[k] = process.env[k];
    });
    return ENV_CACHE;
}

function buildPrompt(f, lang) {
    // ملاحظة: نستعمل فحص null صراحةً لا الصدق المنطقي، وإلا سقط الطابق الأرضي (0)
    const has = v => v !== null && v !== undefined && v !== '';
    const facts = [
        f.name ? `name: ${f.name}` : null,
        `type: ${f.typeKey}`,
        `purpose: ${f.purpose === 'rent' ? 'for rent' : 'for sale'}`,
        has(f.location)  ? `location: ${f.location}`    : null,
        has(f.price)     ? `price: ${f.price} USD`      : null,
        has(f.area)      ? `area: ${f.area} sqm`        : null,
        has(f.bedrooms)  ? `bedrooms: ${f.bedrooms}`    : null,
        has(f.bathrooms) ? `bathrooms: ${f.bathrooms}`  : null,
        has(f.floor)     ? `floor: ${f.floor === 0 ? 'ground floor' : f.floor}` : null,
        has(f.yearBuilt) ? `year built: ${f.yearBuilt}` : null,
        f.furnished ? 'furnished: yes' : null,
        f.features.length ? `features: ${f.features.join(', ')}` : null
    ].filter(Boolean).join('\n');

    return `Write a ${f.tone} real-estate listing description in ${lang === 'ar' ? 'Arabic' : 'English'}.
Use 4 to 6 sentences. Do not invent facts that are not listed. Do not use bullet points or headings.
Property data:
${facts}`;
}

async function callExternalProvider(f, lang) {
    const env = loadEnv();
    const key = env.AI_API_KEY;
    if (!key) return null;

    const provider = (env.AI_PROVIDER || 'openai').toLowerCase();
    const model    = env.AI_MODEL || (provider === 'openai' ? 'gpt-4o-mini' : 'gemini-1.5-flash');
    const prompt   = buildPrompt(f, lang);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(env.AI_TIMEOUT_MS || 8000));

    try {
        let url, headers, body, extract;

        if (provider === 'gemini') {
            url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
            headers = { 'Content-Type': 'application/json' };
            body = { contents: [{ parts: [{ text: prompt }] }] };
            extract = j => j?.candidates?.[0]?.content?.parts?.[0]?.text;
        } else if (provider === 'anthropic') {
            url = 'https://api.anthropic.com/v1/messages';
            headers = { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' };
            body = { model, max_tokens: 400, messages: [{ role: 'user', content: prompt }] };
            extract = j => j?.content?.[0]?.text;
        } else {
            url = 'https://api.openai.com/v1/chat/completions';
            headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };
            body = { model, max_tokens: 400, messages: [{ role: 'user', content: prompt }] };
            extract = j => j?.choices?.[0]?.message?.content;
        }

        const res = await fetch(url, {
            method: 'POST', headers,
            body: JSON.stringify(body),
            signal: controller.signal
        });
        if (!res.ok) return null;
        const json = await res.json();
        const text = extract(json);
        return text && text.trim().length > 40 ? text.trim() : null;
    } catch (err) {
        return null;                       // فشل الشبكة ⇒ المحرّك المحلي
    } finally {
        clearTimeout(timer);
    }
}

// =====================================================================
// 7)  الواجهة العامة للطبقة
// =====================================================================

/**
 * يولّد وصفاً للعقار.
 * @param {object} input بيانات العقار + { language, tone, variant }
 * @returns {Promise<{description, language, tone, engine, analysis, wordCount}>}
 */
async function generateDescription(input = {}) {
    const language = String(input.language || 'en').toLowerCase() === 'ar' ? 'ar' : 'en';
    const facts    = analyze(input);

    // البذرة: بيانات العقار + رقم المحاولة ⇒ نص ثابت لنفس العقار،
    // ومختلف تماماً عند الضغط على "إعادة التوليد".
    const variant = Number(input.variant || 0);
    const seed = [
        facts.name, facts.typeKey, facts.location, facts.price, facts.area,
        facts.bedrooms, facts.bathrooms, facts.features.join('|'),
        facts.tone, language, variant
    ].join('§');

    const rng  = new Rng(seed);
    const plan = planDiscourse(facts, rng);

    let description = null;
    let engine      = 'local-nlg';

    const external = await callExternalProvider(facts, language);
    if (external) {
        description = external;
        engine      = 'external-llm';
    } else {
        const sentences = language === 'ar'
            ? realizeAr(plan, facts, rng)
            : realizeEn(plan, facts, rng);
        description = polish(sentences, language);
    }

    return {
        description,
        language,
        tone: facts.tone,
        engine,
        wordCount: description.split(/\s+/).filter(Boolean).length,
        analysis: {
            priceTier:   facts.priceTier,
            sizeClass:   facts.sizeClass,
            layoutClass: facts.layoutClass,
            valueSignal: facts.valueSignal,
            condition:   facts.condition,
            audience:    facts.audience,
            richness:    Math.round(facts.richness * 100) / 100,
            pricePerSqm: facts.pricePerSqm ? Math.round(facts.pricePerSqm) : null,
            discoursePlan: plan
        }
    };
}

module.exports = {
    generateDescription,
    analyze,
    FEATURES,
    PROPERTY_TYPES
};
