// =====================================================================
// Smart Property — Owner Dashboard Logic  (منطق لوحة صاحب العقار)
// ---------------------------------------------------------------------
//   • يعرض عقارات المستخدم الحالي فقط
//   • إضافة / تعديل / حذف — كلها موثّقة على البلوكشين داخل السيرفر
//   • واجهة محرّك الذكاء لتوليد الوصف (لغة + أسلوب + إعادة توليد)
//   • كل الطلبات تمرّ عبر SmartAPI الذي يرفق رمز الجلسة
// =====================================================================
'use strict';

document.addEventListener('DOMContentLoaded', async () => {

    const me = await SmartAPI.requireSession();
    if (!me) return;

    // ---------- عناصر الصفحة ----------
    const el = id => document.getElementById(id);

    const form            = el('newPropertyForm');
    const overlay         = el('overlay');
    const container       = el('propertiesContainer');
    const contractsBox    = el('contractsContainer');
    const ownerContracts  = el('ownerContractsContainer');
    const formTitle       = el('formTitle');
    const submitBtn       = el('submitBtn');
    const formError       = el('formError');
    const descInput       = el('descriptionInput');
    const aiStatus        = el('descriptionAiStatus');
    const aiEngineTag     = el('aiEngineTag');
    const aiInsight       = el('aiInsight');
    const aiChips         = el('aiChips');
    const aiPlan          = el('aiPlan');
    const wordCountEl     = el('descWordCount');
    const genBtn          = el('generateDescriptionBtn');
    const regenBtn        = el('regenerateDescriptionBtn');
    const currentImageNote= el('currentImageNote');
    const currentDocsNote = el('currentDocsNote');
    const imageInput      = el('imageInput');
    const docsInput       = el('ownershipDocsInput');

    let editMode   = false;
    let editId     = null;
    let aiVariant  = 0;               // يتغيّر مع كل "Try another"
    let properties = [];

    // ---------- الترويسة ----------
    el('userBadge').textContent = me.email;
    if (me.role === 'admin') el('adminLink').style.display = 'inline-block';
    el('signOutBtn').onclick = e => { e.preventDefault(); SmartAPI.signOut(); };

    // =================================================================
    // فتح / إغلاق النموذج
    // =================================================================
    function openForm() {
        form.style.display = 'flex';
        overlay.style.display = 'block';
        document.body.style.overflow = 'hidden';
    }

    function closeForm() {
        form.style.display = 'none';
        overlay.style.display = 'none';
        document.body.style.overflow = '';
        form.reset();
        clearFeatureBoxes();
        editMode = false;
        editId   = null;
        aiVariant = 0;
        formTitle.textContent = 'Add New Property';
        submitBtn.value = 'Add Property';
        setStatus('', '');
        aiInsight.style.display = 'none';
        aiEngineTag.textContent = '';
        regenBtn.disabled = true;
        formError.style.display = 'none';
        currentImageNote.textContent = '';
        currentDocsNote.textContent = '';
        el('imagePreviewBox').style.display = 'none';
        el('docsFingerprint').textContent = '';
        imageFingerprint = null;
        docsFingerprints = [];
        updateWordCount();
    }

    el('addPropertyBtn').onclick = () => { closeForm(); openForm(); };
    el('closeFormBtn').onclick   = closeForm;
    el('cancelFormBtn').onclick  = closeForm;
    overlay.onclick              = closeForm;
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && form.style.display !== 'none') closeForm();
    });

    // =================================================================
    // البصمة الإدراكية للملفات — كشف الاحتيال
    // ---------------------------------------------------------------
    // تُحسب في المتصفّح لحظة اختيار الملف وتُرسل مع الرفع، ليقارنها
    // السيرفر ببصمات الوسائط المسجَّلة ويمنع إعادة استخدام صور عقار آخر.
    // =================================================================
    let imageFingerprint = null;
    let docsFingerprints = [];

    imageInput.addEventListener('change', async () => {
        const file = imageInput.files[0];
        const box  = el('imagePreviewBox');
        const tag  = el('imageFingerprint');

        if (!file) { box.style.display = 'none'; imageFingerprint = null; return; }

        el('imagePreview').src = URL.createObjectURL(file);
        box.style.display = 'flex';
        tag.textContent = 'Fingerprinting…';

        try {
            const fp = await SmartFingerprint.compute(file);
            imageFingerprint = fp.phash;
            tag.textContent = fp.phash
                ? `fingerprint ${fp.phash.slice(0, 8)}…  ·  ${fp.width}×${fp.height}`
                : 'fingerprint unavailable for this format';
        } catch (err) {
            imageFingerprint = null;
            tag.textContent = 'fingerprint unavailable';
        }
    });

    docsInput.addEventListener('change', async () => {
        const files = Array.from(docsInput.files);
        const note  = el('docsFingerprint');

        if (!files.length) { docsFingerprints = []; note.textContent = ''; return; }

        note.textContent = 'Fingerprinting documents…';
        try {
            const list = await SmartFingerprint.computeAll(files);
            docsFingerprints = list.map(x => x.phash);
            const hashed = list.filter(x => x.phash).length;
            note.textContent = `${files.length} file(s) selected — ${hashed} fingerprinted for originality checking.`;
        } catch (err) {
            docsFingerprints = [];
            note.textContent = `${files.length} file(s) selected.`;
        }
    });

    // =================================================================
    // السمات (checkboxes)
    // =================================================================
    const featureBoxes = () => Array.from(document.querySelectorAll('input[name="featureBox"]'));
    const selectedFeatures = () => featureBoxes().filter(b => b.checked).map(b => b.value);
    const clearFeatureBoxes = () => featureBoxes().forEach(b => (b.checked = false));
    const setFeatureBoxes = list => {
        const set = new Set(list || []);
        featureBoxes().forEach(b => (b.checked = set.has(b.value)));
    };

    // =================================================================
    // محرّك الذكاء — توليد الوصف
    // =================================================================
    function setStatus(text, kind) {
        aiStatus.textContent = text;
        aiStatus.className = 'ai-status' + (kind ? ' ' + kind : '');
    }

    function updateWordCount() {
        const n = descInput.value.trim().split(/\s+/).filter(Boolean).length;
        wordCountEl.textContent = n;
    }
    descInput.addEventListener('input', updateWordCount);

    /** يجمع كل ما يعرفه النموذج عن العقار ليغذّي به المحرّك. */
    function collectAiPayload() {
        return {
            propertyName: form.propertyName.value.trim(),
            propertyType: form.propertyType.value,
            location:     form.location.value.trim(),
            price:        form.price.value.trim(),
            area:         form.area.value.trim(),
            bedrooms:     form.bedrooms.value.trim(),
            bathrooms:    form.bathrooms.value.trim(),
            floorNumber:  form.floorNumber.value.trim(),
            yearBuilt:    form.yearBuilt.value.trim(),
            furnished:    form.furnished.checked ? '1' : '0',
            purpose:      form.purpose.value,
            features:     selectedFeatures(),
            language:     el('aiLanguage').value,
            tone:         el('aiTone').value,
            variant:      aiVariant
        };
    }

    const CHIP_LABELS = {
        priceTier:   { label: 'Price tier',    map: { budget: 'Affordable', mid: 'Mid-market', premium: 'Premium', luxury: 'Luxury' } },
        sizeClass:   { label: 'Size',          map: { compact: 'Compact', comfortable: 'Comfortable', spacious: 'Spacious', expansive: 'Expansive' } },
        layoutClass: { label: 'Layout',        map: { studio: 'Studio', starter: 'Starter', couple: 'Couple', family: 'Family', largeFamily: 'Large family' } },
        valueSignal: { label: 'Value',         map: { competitive: 'Below market rate', balanced: 'In line with market', upper: 'Upper end' } },
        condition:   { label: 'Condition',     map: { brandNew: 'Brand new', modern: 'Modern', established: 'Established', classic: 'Classic', furnished: 'Furnished' } }
    };

    const AUDIENCE_LABELS = {
        singles: 'Singles', couples: 'Couples', families: 'Families',
        largeFamilies: 'Large families', investors: 'Investors',
        businesses: 'Businesses', buyers: 'General buyers'
    };

    /** يعرض ما استنتجه المحرّك — يجعل "الذكاء" مرئياً وقابلاً للشرح. */
    function renderInsight(result) {
        const a = result.analysis || {};
        const chips = [];

        Object.keys(CHIP_LABELS).forEach(key => {
            if (!a[key]) return;
            const def = CHIP_LABELS[key];
            chips.push(`<span class="ai-chip">${def.label}: <b>${SmartAPI.esc(def.map[a[key]] || a[key])}</b></span>`);
        });

        if (a.pricePerSqm) {
            chips.push(`<span class="ai-chip">Price / m²: <b>${SmartAPI.fmtMoney(a.pricePerSqm)} $</b></span>`);
        }
        if (Array.isArray(a.audience) && a.audience.length) {
            const aud = a.audience.map(x => AUDIENCE_LABELS[x] || x).join(', ');
            chips.push(`<span class="ai-chip">Target: <b>${SmartAPI.esc(aud)}</b></span>`);
        }
        if (typeof a.richness === 'number') {
            chips.push(`<span class="ai-chip">Data completeness: <b>${Math.round(a.richness * 100)}%</b></span>`);
        }

        aiChips.innerHTML = chips.join('');
        aiPlan.textContent = Array.isArray(a.discoursePlan)
            ? 'Discourse plan: ' + a.discoursePlan.join(' → ')
            : '';
        aiInsight.style.display = chips.length ? 'block' : 'none';
        aiEngineTag.textContent = result.engine === 'external-llm'
            ? 'engine: external model'
            : 'engine: local NLG';
    }

    async function generate(isRegenerate) {
        const payload = collectAiPayload();

        if (!payload.propertyName || !payload.propertyType || !payload.location) {
            setStatus('Enter the property name, type and location first.', 'error');
            return;
        }

        genBtn.disabled = true;
        regenBtn.disabled = true;
        setStatus(isRegenerate ? 'Writing another version…' : 'Analysing the property and writing…', 'working');

        try {
            const data = await SmartAPI.post('/generate-property-description', { json: payload });
            descInput.value = data.description || '';
            updateWordCount();
            renderInsight(data);
            setStatus(
                `Draft ready (${data.wordCount} words, ${data.language === 'ar' ? 'Arabic' : 'English'}). Edit it freely before saving.`,
                'success'
            );
            regenBtn.disabled = false;
        } catch (err) {
            setStatus(err.message || 'Could not generate a description. Please try again.', 'error');
        } finally {
            genBtn.disabled = false;
        }
    }

    genBtn.onclick   = () => { aiVariant = 0; generate(false); };
    regenBtn.onclick = () => { aiVariant += 1; generate(true); };

    // إعادة التوليد تلقائياً عند تغيير اللغة أو الأسلوب بعد وجود مسودّة
    ['aiLanguage', 'aiTone'].forEach(id => {
        el(id).addEventListener('change', () => {
            if (descInput.value.trim() && !regenBtn.disabled) { aiVariant = 0; generate(true); }
        });
    });

    // =================================================================
    // عرض بطاقات العقارات
    // =================================================================
    function statusBadge(p) {
        const s = p.status || 'available';
        if (s === 'sold')   return '<span class="prop-status sold">SOLD</span>';
        if (s === 'rented') {
            const until = p.statusUntil ? ' until ' + SmartAPI.fmtDate(p.statusUntil) : '';
            return `<span class="prop-status rented">RENTED${until}</span>`;
        }
        return '<span class="prop-status available">AVAILABLE</span>';
    }

    function renderProperty(p) {
        const card = document.createElement('div');
        card.className = 'fieldCard';

        const locked = p.status === 'sold';
        const specs = [
            ['Type',      p.propertyType],
            ['Purpose',   p.purpose === 'rent' ? 'For rent' : 'For sale'],
            ['Price',     p.price ? SmartAPI.fmtMoney(p.price) + ' $' : '—'],
            ['Location',  p.location],
            ['Area',      p.area ? p.area + ' m²' : '—'],
            ['Bedrooms',  p.bedrooms ?? '—'],
            ['Bathrooms', p.bathrooms ?? '—'],
            ['Floor',     p.floorNumber ?? '—'],
            ['Year built',p.yearBuilt ?? '—'],
            ['Furnished', p.furnished ? 'Yes' : 'No']
        ];

        const featureTags = (p.features || [])
            .map(f => `<span class="feature-tag">${SmartAPI.esc(f)}</span>`).join('');

        card.innerHTML = `
            <h3>${SmartAPI.esc(p.propertyName || 'Untitled')} ${statusBadge(p)}</h3>
            <div class="card-grid">
                ${specs.map(([k, v]) => `<p><strong>${k}:</strong> ${SmartAPI.esc(v ?? '—')}</p>`).join('')}
            </div>
            ${featureTags ? `<div style="margin-top:8px">${featureTags}</div>` : ''}
            <div class="card-desc">${SmartAPI.esc(p.description || 'No description yet.')}</div>
            <div class="card-actions">
                <button class="edit-btn"   ${locked ? 'disabled title="A sold property is final"' : ''}>Edit</button>
                <button class="delete-btn" ${locked ? 'disabled title="A sold property cannot be deleted"' : ''}>Delete</button>
            </div>
        `;

        if (!locked) {
            card.querySelector('.edit-btn').onclick   = () => startEdit(p);
            card.querySelector('.delete-btn').onclick = () => removeProperty(p);
        }
        container.appendChild(card);
    }

    function renderMyContract(c) {
        const card = document.createElement('div');
        card.className = 'fieldCard';

        let endStr = '';
        if (c.action === 'rent' && c.startDate && c.durationMonths) {
            const start = new Date(c.startDate).getTime();
            if (!isNaN(start)) {
                const end = start + Number(c.durationMonths) * 30 * 24 * 60 * 60 * 1000;
                endStr = `<p><strong>Ends:</strong> ${SmartAPI.fmtDate(end)}</p>`;
            }
        }

        card.innerHTML = `
            <h3>${SmartAPI.esc(c.propertyName || 'Property #' + c.propertyId)}</h3>
            <div class="card-grid">
                <p><strong>Status:</strong> ${c.action === 'buy' ? 'Bought' : 'Rented'}</p>
                <p><strong>Type:</strong> ${SmartAPI.esc(c.propertyType || '—')}</p>
                <p><strong>Location:</strong> ${SmartAPI.esc(c.location || '—')}</p>
                <p><strong>Price:</strong> ${SmartAPI.fmtMoney(c.price)} $</p>
                ${c.action === 'rent' ? `<p><strong>Duration:</strong> ${c.durationMonths || 0} months</p>` : ''}
                ${c.action === 'rent' && c.startDate ? `<p><strong>Starts:</strong> ${SmartAPI.fmtDate(c.startDate)}</p>` : ''}
                ${endStr}
                <p><strong>Signed:</strong> ${SmartAPI.fmtDate(c.createdAt)}</p>
            </div>
            <div class="card-tx">Blockchain TX: ${SmartAPI.esc(c.txHash || '—')}</div>
        `;
        contractsBox.appendChild(card);
    }

    function renderOwnerContract(c) {
        const card = document.createElement('div');
        card.className = 'fieldCard';

        const isRent = c.action === 'rent';
        let period = '';
        if (isRent && c.startDate) {
            period = `<p><strong>Period:</strong> ${SmartAPI.fmtDate(c.startDate)} — ${c.endDate ? SmartAPI.fmtDate(c.endDate) : '—'}</p>
                      <p><strong>Duration:</strong> ${c.durationMonths} months</p>`;
        }

        card.innerHTML = `
            <h3>${SmartAPI.esc(c.propertyName || 'Property #' + c.propertyId)}
                <span class="prop-status ${isRent ? 'rented' : 'sold'}">${isRent ? 'RENTED' : 'SOLD'}</span></h3>
            <div class="card-grid">
                <p><strong>Client:</strong> ${SmartAPI.esc(c.clientName || '—')}</p>
                <p><strong>Email:</strong> ${SmartAPI.esc(c.clientEmail || '—')}</p>
                <p><strong>Phone:</strong> ${SmartAPI.esc(c.clientPhone || '—')}</p>
                <p><strong>National ID:</strong> ${SmartAPI.esc(c.clientNationalId || '—')}</p>
                <p><strong>Price:</strong> ${SmartAPI.fmtMoney(c.price)} $</p>
                <p><strong>Payment:</strong> ${SmartAPI.esc(c.paymentMethod || '—')}</p>
                ${period}
                <p><strong>Signed:</strong> ${SmartAPI.fmtDate(c.createdAt)}</p>
            </div>
            <div class="card-tx">Blockchain TX: ${SmartAPI.esc(c.txHash || '—')}</div>
        `;
        ownerContracts.appendChild(card);
    }

    // =================================================================
    // الإحصاءات
    // =================================================================
    function updateStats(list) {
        const total = list.length;
        const sum   = list.reduce((s, p) => s + (Number(p.price) || 0), 0);
        el('totalProperties').textContent = total;
        el('totalValue').textContent      = SmartAPI.fmtMoney(sum);
        el('avgPrice').textContent        = total ? SmartAPI.fmtMoney(Math.round(sum / total)) : '0';
        el('availableCount').textContent  = list.filter(p => p.status === 'available').length;
    }

    // =================================================================
    // تحميل البيانات
    // =================================================================
    async function loadProperties() {
        container.innerHTML = '';
        try {
            // بجلسة: يعيد السيرفر بيانات الهوية والوثائق الخاصة بالمالك كاملةً
            const data = await SmartAPI.get(`/get-properties?owner=${encodeURIComponent(me.email)}`);
            properties = data.properties || [];
            if (!properties.length) {
                container.innerHTML = '<p class="empty-note">You have no properties yet — click “Add New Property” to start.</p>';
                updateStats([]);
                return;
            }
            properties.forEach(renderProperty);
            updateStats(properties);
        } catch (err) {
            container.innerHTML = `<p class="empty-note" style="color:#c0392b">${SmartAPI.esc(err.message)}</p>`;
        }
    }

    async function loadMyContracts() {
        contractsBox.innerHTML = '';
        try {
            const data = await SmartAPI.get(`/get-my-contracts?email=${encodeURIComponent(me.email)}`);
            if (!data.contracts?.length) {
                contractsBox.innerHTML = '<p class="empty-note">You have not bought or rented any property yet.</p>';
                return;
            }
            data.contracts.forEach(renderMyContract);
        } catch (err) { console.error(err); }
    }

    async function loadOwnerContracts() {
        ownerContracts.innerHTML = '';
        try {
            const data = await SmartAPI.get(`/get-contracts-on-my-properties?owner=${encodeURIComponent(me.email)}`);
            if (!data.contracts?.length) {
                ownerContracts.innerHTML = '<p class="empty-note">No one has bought or rented your properties yet.</p>';
                return;
            }
            data.contracts.forEach(renderOwnerContract);
        } catch (err) { console.error(err); }
    }

    function reloadAll() {
        return Promise.all([loadProperties(), loadMyContracts(), loadOwnerContracts()]);
    }

    // =================================================================
    // تعديل / حذف
    // =================================================================
    function startEdit(p) {
        closeForm();
        editMode = true;
        editId   = p.id;

        form.propertyName.value    = p.propertyName    || '';
        form.price.value           = p.price           || '';
        form.propertyType.value    = p.propertyType    || 'Apartment';
        form.location.value        = p.location        || '';
        form.description.value     = p.description     || '';
        form.ownerName.value       = p.ownerName       || '';
        form.ownerNationalId.value = p.ownerNationalId || '';
        form.area.value            = p.area            || '';
        form.bedrooms.value        = p.bedrooms  ?? '';
        form.bathrooms.value       = p.bathrooms ?? '';
        form.floorNumber.value     = p.floorNumber ?? '';
        form.yearBuilt.value       = p.yearBuilt   ?? '';
        form.furnished.checked     = Boolean(p.furnished);
        form.purpose.value         = p.purpose === 'rent' ? 'rent' : 'sale';
        setFeatureBoxes(p.features);

        currentImageNote.innerHTML = p.image
            ? `Current image: <a href="${SmartAPI.esc(p.image)}" target="_blank">view</a> — choose a file to replace it.`
            : 'No image uploaded yet.';
        currentDocsNote.textContent = (p.ownershipDocs || []).length
            ? `${p.ownershipDocs.length} document(s) on file — new uploads are added, not replaced.`
            : 'No ownership documents uploaded yet.';

        formTitle.textContent = 'Edit Property';
        submitBtn.value = 'Save Changes';
        updateWordCount();
        openForm();
    }

    async function removeProperty(p) {
        if (!confirm(`Delete “${p.propertyName}”? This action is permanent and will be recorded on the blockchain.`)) return;
        try {
            const data = await SmartAPI.delete(`/delete-property/${p.id}`);
            alert(`Property deleted.\nBlockchain TX: ${SmartAPI.shortHash(data.txHash)}`);
            reloadAll();
        } catch (err) {
            alert(err.message);
        }
    }

    // =================================================================
    // إرسال النموذج
    // =================================================================
    function buildFormData() {
        const fd = new FormData();
        const fields = ['propertyName', 'price', 'propertyType', 'location', 'description',
                        'ownerName', 'ownerNationalId', 'area', 'bedrooms', 'bathrooms',
                        'floorNumber', 'yearBuilt', 'purpose'];
        fields.forEach(k => fd.set(k, form[k].value.trim()));
        fd.set('furnished', form.furnished.checked ? '1' : '0');
        fd.set('features', JSON.stringify(selectedFeatures()));

        const img = imageInput.files[0];
        if (img) {
            fd.set('image', img);
            if (imageFingerprint) fd.set('imagePhash', imageFingerprint);
        }

        const docs = Array.from(docsInput.files);
        docs.forEach(f => fd.append('ownershipDocs', f));
        if (docs.length) fd.set('ownershipDocsPhash', JSON.stringify(docsFingerprints));

        return fd;
    }

    form.onsubmit = async e => {
        e.preventDefault();
        formError.style.display = 'none';
        submitBtn.disabled = true;
        const original = submitBtn.value;
        submitBtn.value = 'Saving…';

        try {
            const fd = buildFormData();
            if (editMode) {
                const data = await SmartAPI.put(`/update-property/${editId}`, { form: fd });
                closeForm();
                await reloadAll();
                alert(data.changed
                    ? `Changes saved (${data.changedFields.join(', ')}).\nBlockchain TX: ${SmartAPI.shortHash(data.txHash)}`
                    : 'No changes were submitted.');
            } else {
                const data = await SmartAPI.post('/add-property', { form: fd });
                closeForm();
                await reloadAll();
                alert(`Property added.\nBlockchain TX: ${SmartAPI.shortHash(data.txHash)}`);
            }
        } catch (err) {
            const d = err.data || {};
            if (d.fraudDetected) {
                // عرض مفصَّل يشرح سبب الرفض بدل رسالة خطأ مقتضبة
                const isFraud = d.severity === 'fraud';
                formError.className = 'form-error fraud-error';
                formError.innerHTML = `
                    <div class="fraud-head">
                        <span class="fraud-icon">${isFraud ? '⛔' : '⚠'}</span>
                        <span>${isFraud ? 'Duplicate media detected — upload blocked' : 'You already used this file'}</span>
                    </div>
                    <p>${SmartAPI.esc(d.message)}</p>
                    <ul class="fraud-facts">
                        <li>Match type: <b>${d.matchType === 'exact' ? 'identical file' : 'visually identical'}</b></li>
                        <li>Similarity: <b>${d.similarity}%</b></li>
                        <li>Already registered on: <b>#${d.matchedPropertyId} — ${SmartAPI.esc(d.matchedPropertyName || 'unknown')}</b></li>
                    </ul>
                    ${isFraud ? '<p class="fraud-warn">This attempt has been permanently recorded on the blockchain.</p>' : ''}
                `;
            } else {
                formError.className = 'form-error';
                formError.textContent = err.message;
            }
            formError.style.display = 'block';
            formError.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } finally {
            submitBtn.disabled = false;
            submitBtn.value = original;
        }
    };

    // =================================================================
    reloadAll();
    console.log('Owner dashboard ready — layered architecture + blockchain + AI description engine.');
});
