// =====================================================================
// Smart Property — Perceptual Image Fingerprint  (البصمة الإدراكية)
// ---------------------------------------------------------------------
// يحسب بصمة dHash بطول 64 بت من محتوى الصورة المرئي، داخل المتصفّح
// باستعمال canvas — دون أي مكتبة خارجية.
//
// الخوارزمية (Difference Hash):
//   ① رسم الصورة بحجم 9×8 بكسل  → يلغي أثر الأبعاد الأصلية ودقّة الضغط
//   ② تحويلها إلى تدرّج رمادي     → يلغي أثر تغيّر الألوان الطفيف
//   ③ لكل صف: مقارنة كل بكسل بجاره على اليمين → بت واحد (أفتح = 1)
//   ④ 8 صفوف × 8 مقارنات = 64 بت تُمثَّل بـ 16 خانة سُتّ عشرية
//
// النتيجة: صورتان متطابقتان بصرياً تعطيان بصمة متطابقة أو شبه متطابقة،
// حتى لو اختلف حجم الملف أو صيغته أو أُعيد ضغطه. والسيرفر يقارن البصمتين
// بمسافة هامنغ ليقرّر إن كانتا الصورة نفسها.
//
// ملاحظة أمنية: هذه البصمة مساعِدة فقط. البصمة القاطعة هي SHA-256 التي
// يحسبها السيرفر من الملف نفسه ولا يمكن للمتصفّح التأثير فيها.
// =====================================================================
'use strict';

const SmartFingerprint = (() => {

    const W = 9, H = 8;                     // 9 أعمدة لإنتاج 8 فروق لكل صف

    /** هل الملف صورة يمكن للمتصفّح فكّ ترميزها؟ (PDF مثلاً لا يمكن) */
    function isHashableImage(file) {
        return Boolean(file) && /^image\/(jpeg|png|webp|gif|bmp)$/i.test(file.type || '');
    }

    /** يحمّل الملف كصورة قابلة للرسم على canvas. */
    function loadImage(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload  = () => { URL.revokeObjectURL(url); resolve(img); };
            img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read the image file.')); };
            img.src = url;
        });
    }

    /**
     * يحسب بصمة dHash لملف صورة.
     * @returns {Promise<{phash:string|null, width:number, height:number}>}
     */
    async function compute(file) {
        if (!isHashableImage(file)) {
            // ملفات PDF والوثائق غير الصورية: يبقى SHA-256 وحده كافياً
            return { phash: null, width: 0, height: 0 };
        }

        let img;
        try { img = await loadImage(file); }
        catch (e) { return { phash: null, width: 0, height: 0 }; }

        const canvas = document.createElement('canvas');
        canvas.width  = W;
        canvas.height = H;

        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return { phash: null, width: img.width, height: img.height };

        // خلفية بيضاء حتى لا تتأثر البصمة بالشفافية في صور PNG
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, W, H);
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(img, 0, 0, W, H);

        let pixels;
        try { pixels = ctx.getImageData(0, 0, W, H).data; }
        catch (e) { return { phash: null, width: img.width, height: img.height }; }

        // تدرّج رمادي بأوزان الإدراك البشري للألوان
        const gray = new Array(W * H);
        for (let i = 0; i < W * H; i++) {
            const p = i * 4;
            gray[i] = 0.299 * pixels[p] + 0.587 * pixels[p + 1] + 0.114 * pixels[p + 2];
        }

        // مقارنة كل بكسل بجاره ⇒ 64 بت
        let bits = '';
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W - 1; x++) {
                bits += gray[y * W + x] > gray[y * W + x + 1] ? '1' : '0';
            }
        }

        // تحويل الـ 64 بت إلى 16 خانة سُتّ عشرية
        let hex = '';
        for (let i = 0; i < 64; i += 4) {
            hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
        }

        return { phash: hex, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height };
    }

    /** يحسب بصمات عدّة ملفات دفعة واحدة. */
    async function computeAll(files) {
        const list = Array.from(files || []);
        const out = [];
        for (const f of list) {
            const r = await compute(f);
            out.push({ name: f.name, ...r });
        }
        return out;
    }

    return { compute, computeAll, isHashableImage };
})();

window.SmartFingerprint = SmartFingerprint;
