// =====================================================================
// Smart Property — Property Detail & Contract  (منطق صفحة تفاصيل العقار)
// ---------------------------------------------------------------------
//   • يعرض بيانات العقار كاملة بما فيها الحقول الجديدة
//   • يعرض سجل العقار على سلسلة الهاش + حالة سلامة السلسلة
//   • يمنع التعاقد على عقار مبيع أو مؤجَّر، ويحسب الإجمالي للإيجار
//   • يرسل العقد إلى السيرفر الذي يسجّله ككتلة CREATE_CONTRACT
// =====================================================================
'use strict';

document.addEventListener('DOMContentLoaded', async () => {

    const el  = id => document.getElementById(id);
    const esc = SmartAPI.esc;

    const params     = new URLSearchParams(window.location.search);
    const propertyId = params.get('id');
    const action     = params.get('action') || params.get('type') || 'buy';

    if (!propertyId) {
        alert('No property selected.');
        window.location.href = '/home.html';
        return;
    }

    el('propertyId').value   = propertyId;
    el('contractType').value = action;

    if (SmartAPI.session.isAuthenticated) {
        el('dashLink').style.display = 'inline-block';
        el('userEmail').value = SmartAPI.session.email;
    }

    // ---------------------------------------------------------------
    // الإيجار: مدّة إلزامية + حساب الإجمالي
    // ---------------------------------------------------------------
    const isRent = action === 'rent';
    const durationGroup = el('durationGroup');
    const durationInput = el('duration');

    el('heroTitle').textContent        = isRent ? 'Rental Agreement' : 'Purchase Agreement';
    el('formSectionTitle').textContent = isRent ? 'Tenant Information' : 'Buyer Information';

    durationGroup.style.display = isRent ? 'block' : 'none';
    durationInput.required      = isRent;

    let unitPrice = 0;

    function updateTotal() {
        if (!isRent) return;
        const months = Number(durationInput.value || 0);
        const total  = months > 0 ? unitPrice * months : 0;
        el('totalGroup').style.display = months > 0 ? 'block' : 'none';
        el('totalBox').textContent = months > 0
            ? `${SmartAPI.fmtMoney(total)} $  (${SmartAPI.fmtMoney(unitPrice)} × ${months} months)`
            : '—';
    }
    durationInput.addEventListener('input', updateTotal);

    // ---------------------------------------------------------------
    // تحميل بيانات العقار
    // ---------------------------------------------------------------
    let property = null;

    try {
        // الرمز يُرسَل إن وُجد: المالك والأدمن يريان تفاصيل أوسع
        const data = await SmartAPI.get(`/get-property/${propertyId}`, { silent: true });
        property = data.property;
    } catch (err) {
        alert('Could not load property details: ' + err.message);
        window.location.href = '/home.html';
        return;
    }

    if (!property) {
        alert('Property not found.');
        window.location.href = '/home.html';
        return;
    }

    unitPrice = Number(property.price || 0);

    const set = (id, value) => { el(id).textContent = value ?? '—'; };

    el('propertyImage').src = property.image || '';
    el('propertyImage').alt = property.propertyName || 'Property';
    set('propertyName',      property.propertyName);
    set('propertyType',      property.propertyType);
    set('propertyPurpose',   property.purpose === 'rent' ? 'For rent' : 'For sale');
    set('propertyPrice',     `${SmartAPI.fmtMoney(property.price)} $${property.purpose === 'rent' ? ' / month' : ''}`);
    set('propertyLocation',  property.location);
    set('propertyArea',      property.area ? property.area + ' m²' : '—');
    set('propertyBedrooms',  property.bedrooms ?? '—');
    set('propertyBathrooms', property.bathrooms ?? '—');
    set('propertyFloor',     property.floorNumber ?? '—');
    set('propertyYear',      property.yearBuilt ?? '—');
    set('propertyFurnished', property.furnished ? 'Yes' : 'No');
    set('propertyDescription', property.description || 'No description available.');
    set('ownerName',         property.ownerName);
    // رقم الهوية لا يصل للزوّار من السيرفر أصلاً؛ نعرض بدلاً منه حالة التوثيق
    set('ownerNationalId',   property.ownerNationalId || 'Verified and recorded on the blockchain');

    el('propertyFeatures').innerHTML = (property.features || [])
        .map(f => `<span class="feature-tag">${esc(f)}</span>`).join('');

    const statusEl = el('propertyStatus');
    statusEl.textContent = (property.status || 'available').toUpperCase();
    statusEl.className   = 'detail-status ' + (property.status || 'available');

    // ---------------------------------------------------------------
    // سجل العقار على البلوكشين
    // ---------------------------------------------------------------
    const OP_LABELS = {
        ADD_PROPERTY:          'Property registered',
        UPDATE_PROPERTY:       'Details updated',
        DELETE_PROPERTY:       'Listing removed',
        CREATE_CONTRACT:       'Contract signed',
        ADMIN_ADD_PROPERTY:    'Registered by administrator',
        ADMIN_UPDATE_PROPERTY: 'Updated by administrator',
        ADMIN_DELETE_PROPERTY: 'Removed by administrator'
    };

    async function loadHistory() {
        try {
            const data = await SmartAPI.get(`/property-history/${propertyId}`, { silent: true });

            const badge = el('chainBadge');
            if (data.verification?.valid) {
                badge.className = 'chain-badge valid';
                badge.textContent = `Verified — ${data.verification.blocks} blocks intact`;
            } else {
                badge.className = 'chain-badge invalid';
                badge.textContent = `Integrity failed at block #${data.verification?.brokenAt}`;
            }

            const list = el('historyList');
            if (!data.history?.length) {
                list.innerHTML = '<p class="history-empty">No blockchain records for this property yet.</p>';
                return;
            }

            list.innerHTML = data.history.map(h => `
                <div class="history-item">
                    <div class="history-main">
                        <span class="history-op">${esc(OP_LABELS[h.type] || h.type)}</span>
                        <span class="history-time">${SmartAPI.fmtDateTime(h.timestamp)}</span>
                    </div>
                    <div class="history-meta">
                        <span>by ${esc(h.actor || 'unknown')}</span>
                        <span class="history-hash" title="${esc(h.hash)}">${esc(String(h.hash).slice(0, 24))}…</span>
                    </div>
                </div>
            `).join('');
        } catch (err) {
            el('chainBadge').className = 'chain-badge invalid';
            el('chainBadge').textContent = 'Could not verify';
        }
    }
    loadHistory();

    // ---------------------------------------------------------------
    // منع التعاقد المكرّر
    // ---------------------------------------------------------------
    const form = el('contractForm');
    const note = el('contractText');

    if (property.status === 'sold' || property.status === 'rented') {
        form.style.display = 'none';
        el('provenance').scrollIntoView({ behavior: 'smooth', block: 'nearest' });

        if (property.status === 'sold') {
            note.className = 'contract-note blocked';
            note.textContent = 'This property has already been sold and cannot be contracted again.';
        } else {
            const until = property.statusUntil ? SmartAPI.fmtDate(property.statusUntil) : '';
            note.className = 'contract-note warning';
            note.textContent = `This property is currently rented${until ? ' until ' + until : ''}. Please try again later.`;
        }
        return;
    }

    // المالك لا يتعاقد على عقاره
    if (SmartAPI.session.isAuthenticated && property.ownerEmail === SmartAPI.session.email) {
        form.style.display = 'none';
        note.className = 'contract-note warning';
        note.textContent = 'This is your own property. You cannot sign a contract on it.';
        return;
    }

    note.className = 'contract-note';
    note.textContent = isRent
        ? `This rental contract confirms the lease of ${property.propertyName} under the agreed terms. `
          + `Owner: ${property.ownerName}. The owner's identity document was verified when the property was registered, `
          + `and the agreement is written to the platform's blockchain at the moment of signing.`
        : `This contract confirms the transfer of ownership of ${property.propertyName} from the owner to the client `
          + `for the agreed payment amount. Owner: ${property.ownerName}. The owner's identity document was verified `
          + `when the property was registered, and the transfer is written to the platform's blockchain at the moment of signing.`;

    // ---------------------------------------------------------------
    // إرسال العقد
    // ---------------------------------------------------------------
    form.onsubmit = async e => {
        e.preventDefault();
        const btn = el('confirmBtn');
        const msg = el('resultMessage');
        btn.disabled = true;
        const label = btn.textContent;
        btn.textContent = 'Recording on blockchain…';
        msg.textContent = '';
        msg.className = '';

        const payload = {
            propertyId, action,
            clientName:       el('clientName').value.trim(),
            clientNationalId: el('clientNationalId').value.trim(),
            clientPhone:      el('phoneNumber').value.trim(),
            clientEmail:      el('userEmail').value.trim(),
            paymentMethod:    el('paymentMethod').value,
            startDate:        el('startDate').value,
            durationMonths:   isRent ? Number(durationInput.value || 0) : 0
        };

        try {
            const data = await SmartAPI.post('/create-contract', { json: payload, silent: true });
            msg.className = 'result-success';
            msg.innerHTML = `Contract created successfully.<br>
                <small>Blockchain TX: <code>${esc(data.txHash)}</code></small><br>
                <small>Contract ID: #${data.contractId}</small>`;
            form.style.display = 'none';
            loadHistory();
        } catch (err) {
            msg.className = 'result-error';
            msg.textContent = err.message || 'Could not save the contract.';
        } finally {
            btn.disabled = false;
            btn.textContent = label;
        }
    };
});
