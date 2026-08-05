// =====================================================================
// Smart Property — Admin Dashboard Logic  (منطق لوحة الإدارة)
// ---------------------------------------------------------------------
//   • كل طلب يحمل رمز جلسة صادراً عن السيرفر (لا انتحال بترويسة إيميل)
//   • إدارة العقارات: إضافة / تعديل / حذف — كلها تُنتج كتلة ADMIN_* موثّقة
//   • إدارة المستخدمين: تغيير الدور والحذف — موثّقة كذلك
//   • مستكشف بلوكشين يعرض من فعل ماذا ومتى، مع تحقق من سلامة السلسلة
// =====================================================================
'use strict';

document.addEventListener('DOMContentLoaded', async () => {

    const me = await SmartAPI.requireSession({ adminOnly: true });
    if (!me) return;

    const el  = id => document.getElementById(id);
    const esc = SmartAPI.esc;

    // ---------- الحالة ----------
    let properties = [];
    let users      = [];
    let editingId  = null;

    // ---------- الترويسة ----------
    el('adminEmail').textContent = me.email;
    el('signOutBtn').onclick = () => SmartAPI.signOut('/sign.html');

    // =================================================================
    // تحميل كل البيانات
    // =================================================================
    async function loadAll() {
        try {
            const [stats, props, usrs, contracts, fraudData] = await Promise.all([
                SmartAPI.get('/admin/stats'),
                SmartAPI.get('/admin/properties'),
                SmartAPI.get('/admin/users'),
                SmartAPI.get('/admin/contracts'),
                SmartAPI.get('/admin/fraud-attempts')
            ]);

            const s = stats.stats;
            el('totalProperties').textContent = s.totalProperties;
            el('totalUsers').textContent      = s.totalUsers;
            el('totalOwners').textContent     = s.totalOwners;
            el('totalContracts').textContent  = s.totalContracts;
            el('portfolioValue').textContent  = SmartAPI.fmtMoney(s.portfolioValue);
            el('totalBlocks').textContent     = s.blockchain.totalBlocks;
            el('protectedMedia').textContent  = s.protectedMedia;
            el('fraudAttempts').textContent   = s.fraudAttempts;

            properties = props.properties || [];
            users      = usrs.users || [];

            renderProperties(properties);
            renderUsers(users);
            renderContracts(contracts.contracts || []);
            renderFraud(fraudData.attempts || []);
            await loadChain();
        } catch (err) {
            alert('Could not load dashboard data: ' + err.message);
        }
    }

    // =================================================================
    // العقارات
    // =================================================================
    function renderProperties(list) {
        const body = el('propertiesTable');
        if (!list.length) {
            body.innerHTML = '<tr><td colspan="9" class="empty-row">No properties found.</td></tr>';
            return;
        }
        body.innerHTML = list.map(p => {
            const specs = [
                p.area ? p.area + ' m²' : null,
                p.bedrooms ? p.bedrooms + ' bd' : null,
                p.bathrooms ? p.bathrooms + ' ba' : null
            ].filter(Boolean).join(' · ') || '—';

            return `<tr>
                <td class="muted">${p.id}</td>
                <td><b>${esc(p.propertyName || '')}</b><br><span class="mono">${esc(p.purpose === 'rent' ? 'for rent' : 'for sale')}</span></td>
                <td>${esc(p.propertyType || '')}</td>
                <td>${esc(p.location || '')}</td>
                <td>${SmartAPI.fmtMoney(p.price)}</td>
                <td class="specs">${esc(specs)}</td>
                <td>${esc(p.ownerEmail || p.ownerName || '—')}</td>
                <td><span class="status ${p.status}">${p.status}</span></td>
                <td style="white-space:nowrap">
                    <button class="row-btn edit-btn"   data-edit="${p.id}">Edit</button>
                    <button class="row-btn delete-btn" data-del="${p.id}">Delete</button>
                </td>
            </tr>`;
        }).join('');

        body.querySelectorAll('[data-edit]').forEach(b =>
            b.onclick = () => openModal(properties.find(p => p.id === Number(b.dataset.edit))));
        body.querySelectorAll('[data-del]').forEach(b =>
            b.onclick = () => deleteProperty(Number(b.dataset.del)));
    }

    el('propertySearch').addEventListener('input', e => {
        const q = e.target.value.toLowerCase().trim();
        renderProperties(!q ? properties : properties.filter(p =>
            [p.propertyName, p.propertyType, p.location, p.ownerEmail, p.ownerName, p.status]
                .some(v => String(v || '').toLowerCase().includes(q))));
    });

    async function deleteProperty(id) {
        const p = properties.find(x => x.id === id);
        if (!confirm(`Delete “${p?.propertyName || id}”?\nThis will be permanently recorded on the blockchain.`)) return;

        try {
            const data = await SmartAPI.delete('/admin/properties/' + id);
            alert(`Property deleted.\nBlockchain TX: ${SmartAPI.shortHash(data.txHash)}`);
            loadAll();
        } catch (err) {
            // العقار عليه عقود ⇒ يحتاج تأكيداً صريحاً
            if (err.status === 409 && err.data?.requiresForce) {
                if (!confirm(err.message + '\n\nProceed anyway?')) return;
                try {
                    const forced = await SmartAPI.delete(`/admin/properties/${id}?force=true`);
                    alert(`Property deleted (forced).\nBlockchain TX: ${SmartAPI.shortHash(forced.txHash)}`);
                    loadAll();
                } catch (e2) { alert(e2.message); }
                return;
            }
            alert(err.message);
        }
    }

    // =================================================================
    // نموذج العقار (إضافة / تعديل)
    // =================================================================
    const modal   = el('propertyModal');
    const modalBg = el('modalOverlay');

    function openModal(property) {
        editingId = property ? property.id : null;
        modal.reset();
        el('modalError').style.display = 'none';

        if (property) {
            el('modalTitle').textContent  = `Edit Property #${property.id}`;
            el('modalSubmit').textContent = 'Save Changes';
            const f = modal;
            f.propertyName.value    = property.propertyName    || '';
            f.ownerEmail.value      = property.ownerEmail      || '';
            f.ownerName.value       = property.ownerName       || '';
            f.ownerNationalId.value = property.ownerNationalId || '';
            f.propertyType.value    = property.propertyType    || 'Apartment';
            f.purpose.value         = property.purpose === 'rent' ? 'rent' : 'sale';
            f.price.value           = property.price           || '';
            f.location.value        = property.location        || '';
            f.area.value            = property.area            || '';
            f.bedrooms.value        = property.bedrooms  ?? '';
            f.bathrooms.value       = property.bathrooms ?? '';
            f.yearBuilt.value       = property.yearBuilt ?? '';
            f.description.value     = property.description     || '';
        } else {
            el('modalTitle').textContent  = 'New Property';
            el('modalSubmit').textContent = 'Create Property';
        }

        modal.style.display   = 'flex';
        modalBg.style.display = 'block';
        document.body.style.overflow = 'hidden';
    }

    function closeModal() {
        modal.style.display   = 'none';
        modalBg.style.display = 'none';
        document.body.style.overflow = '';
        editingId = null;
    }

    el('newPropertyBtn').onclick = () => openModal(null);
    el('modalClose').onclick     = closeModal;
    el('modalCancel').onclick    = closeModal;
    modalBg.onclick              = closeModal;
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && modal.style.display !== 'none') closeModal();
    });

    modal.onsubmit = async e => {
        e.preventDefault();
        const btn = el('modalSubmit');
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Saving…';
        el('modalError').style.display = 'none';

        try {
            const fd = new FormData();
            ['propertyName', 'ownerEmail', 'ownerName', 'ownerNationalId', 'propertyType',
             'purpose', 'price', 'location', 'area', 'bedrooms', 'bathrooms',
             'yearBuilt', 'description'].forEach(k => fd.set(k, modal[k].value.trim()));

            const img = modal.image.files[0];
            if (img) fd.set('image', img);
            Array.from(modal.ownershipDocs.files).forEach(f => fd.append('ownershipDocs', f));

            const data = editingId
                ? await SmartAPI.put('/admin/properties/' + editingId, { form: fd })
                : await SmartAPI.post('/admin/properties', { form: fd });

            closeModal();
            await loadAll();
            alert(`${editingId ? 'Property updated' : 'Property created'}.\nBlockchain TX: ${SmartAPI.shortHash(data.txHash)}`);
        } catch (err) {
            el('modalError').textContent = err.message;
            el('modalError').style.display = 'block';
        } finally {
            btn.disabled = false;
            btn.textContent = label;
        }
    };

    // =================================================================
    // المستخدمون
    // =================================================================
    function renderUsers(list) {
        const body = el('usersTable');
        if (!list.length) {
            body.innerHTML = '<tr><td colspan="6" class="empty-row">No users found.</td></tr>';
            return;
        }
        body.innerHTML = list.map(u => {
            const isSelf = u.email === me.email;
            const role   = u.role || 'user';
            const target = role === 'admin' ? 'user' : 'admin';
            return `<tr>
                <td class="muted">${u.id}</td>
                <td>${esc(u.email)}${isSelf ? ' <span class="mono">(you)</span>' : ''}</td>
                <td><span class="role-badge role-${role}">${role}</span></td>
                <td>${u.propertyCount || 0}</td>
                <td class="muted">${SmartAPI.fmtDate(u.createdAt) || '—'}</td>
                <td style="white-space:nowrap">
                    <button class="row-btn role-btn" data-role="${u.id}" data-target="${target}"
                            ${isSelf ? 'disabled title="You cannot change your own role"' : ''}>
                        Make ${target}
                    </button>
                    <button class="row-btn delete-btn" data-deluser="${u.id}"
                            ${isSelf ? 'disabled title="You cannot delete your own account"' : ''}>
                        Delete
                    </button>
                </td>
            </tr>`;
        }).join('');

        body.querySelectorAll('[data-role]').forEach(b =>
            b.onclick = () => changeRole(Number(b.dataset.role), b.dataset.target));
        body.querySelectorAll('[data-deluser]').forEach(b =>
            b.onclick = () => deleteUser(Number(b.dataset.deluser)));
    }

    el('userSearch').addEventListener('input', e => {
        const q = e.target.value.toLowerCase().trim();
        renderUsers(!q ? users : users.filter(u =>
            [u.email, u.role].some(v => String(v || '').toLowerCase().includes(q))));
    });

    async function changeRole(id, role) {
        const u = users.find(x => x.id === id);
        if (!confirm(`Change the role of ${u?.email} to “${role}”?\nThis is recorded on the blockchain and ends their current session.`)) return;
        try {
            const data = await SmartAPI.put(`/admin/users/${id}/role`, { json: { role } });
            alert(data.changed
                ? `Role updated.\nBlockchain TX: ${SmartAPI.shortHash(data.txHash)}`
                : 'Role unchanged.');
            loadAll();
        } catch (err) { alert(err.message); }
    }

    async function deleteUser(id) {
        const u = users.find(x => x.id === id);
        if (!confirm(`Delete the account ${u?.email}?\nThis is permanent and recorded on the blockchain.`)) return;
        try {
            const data = await SmartAPI.delete('/admin/users/' + id);
            alert(`User deleted.\nBlockchain TX: ${SmartAPI.shortHash(data.txHash)}`);
            loadAll();
        } catch (err) { alert(err.message); }
    }

    // =================================================================
    // العقود
    // =================================================================
    function renderContracts(list) {
        const body = el('contractsTable');
        if (!list.length) {
            body.innerHTML = '<tr><td colspan="8" class="empty-row">No contracts found.</td></tr>';
            return;
        }
        body.innerHTML = list.map(c => `<tr>
            <td class="muted">${c.id}</td>
            <td>${esc(c.propertyName || 'Property #' + c.propertyId)}</td>
            <td><span class="status ${c.action === 'buy' ? 'sold' : 'rented'}">${c.action === 'buy' ? 'sale' : 'rent'}</span></td>
            <td>${esc(c.clientEmail || c.clientName || '—')}</td>
            <td>${esc(c.ownerEmail || '—')}</td>
            <td>${SmartAPI.fmtMoney(c.price)}</td>
            <td class="muted">${SmartAPI.fmtDateTime(c.createdAt)}</td>
            <td class="mono">${esc(SmartAPI.shortHash(c.txHash))}</td>
        </tr>`).join('');
    }

    // =================================================================
    // كشف الاحتيال — محاولات إعادة استخدام وسائط عقار آخر
    // =================================================================
    function renderFraud(list) {
        const body  = el('fraudTable');
        const badge = el('fraudBadge');

        if (!list.length) {
            badge.className = 'fraud-badge clean';
            badge.textContent = 'No attempts recorded';
            body.innerHTML = '<tr><td colspan="8" class="empty-row">' +
                'No duplicate-media attempts have been detected.</td></tr>';
            return;
        }

        badge.className = 'fraud-badge alert';
        badge.textContent = `${list.length} attempt${list.length > 1 ? 's' : ''} blocked`;

        body.innerHTML = list.map(a => `<tr>
            <td class="muted">${a.id}</td>
            <td><b>${esc(a.attemptedBy || 'unknown')}</b>
                ${a.attemptedByRole ? `<br><span class="mono">${esc(a.attemptedByRole)}</span>` : ''}</td>
            <td>${esc(a.fileName || '—')}<br><span class="mono">${esc(a.kind || '')}</span></td>
            <td><span class="op-badge ${a.matchType === 'exact' ? 'match-exact' : 'match-similar'}">
                ${a.matchType === 'exact' ? 'identical file' : 'visually identical'}</span></td>
            <td><b>${a.similarity}%</b></td>
            <td>#${a.matchedPropertyId} — ${esc(a.matchedPropertyName || 'unknown')}</td>
            <td>${esc(a.matchedOwnerEmail || '—')}</td>
            <td class="muted">${SmartAPI.fmtDateTime(a.timestamp)}</td>
        </tr>`).join('');
    }

    // =================================================================
    // مستكشف البلوكشين
    // =================================================================
    const OP_LABELS = {
        ADD_PROPERTY:           'Add property',
        UPDATE_PROPERTY:        'Update property',
        DELETE_PROPERTY:        'Delete property',
        CREATE_CONTRACT:        'Create contract',
        ADMIN_ADD_PROPERTY:     'Admin — add property',
        ADMIN_UPDATE_PROPERTY:  'Admin — update property',
        ADMIN_DELETE_PROPERTY:  'Admin — delete property',
        ADMIN_UPDATE_USER_ROLE: 'Admin — change role',
        ADMIN_DELETE_USER:      'Admin — delete user',
        FRAUD_ATTEMPT:          'Fraud attempt blocked'
    };

    /** يصف موضوع الكتلة بلغة مفهومة بدل عرض JSON خام. */
    function describeSubject(b) {
        const d = b.data || {};
        switch (b.type) {
            case 'ADMIN_UPDATE_USER_ROLE':
                return `${esc(d.userEmail || '')}: ${esc(d.from || '')} → ${esc(d.to || '')}`;
            case 'ADMIN_DELETE_USER':
                return `${esc(d.userEmail || '')} (${esc(d.userRole || 'user')})`;
            case 'CREATE_CONTRACT':
                return `${esc(d.propertyName || 'Property #' + d.propertyId)} — ${esc(d.action || '')} by ${esc(d.clientEmail || d.clientName || '')}`;
            case 'FRAUD_ATTEMPT':
                return `${esc(d.kind || 'file')} "${esc(d.fileName || '')}" matches #${d.matchedPropertyId} ` +
                       `(${esc(d.matchedPropertyName || '')}) at ${d.similarity}%`;
            case 'UPDATE_PROPERTY':
            case 'ADMIN_UPDATE_PROPERTY': {
                const fields = Array.isArray(d.changedFields) ? d.changedFields.join(', ') : '';
                return `${esc(d.propertyName || 'Property #' + d.propertyId)}${fields ? ` — changed: ${esc(fields)}` : ''}`;
            }
            default:
                return esc(d.propertyName || (d.propertyId ? 'Property #' + d.propertyId : '—'));
        }
    }

    async function loadChain() {
        const type = el('blockTypeFilter').value;
        const body = el('blockchainTable');
        try {
            const data = await SmartAPI.get('/admin/blockchain?type=' + encodeURIComponent(type));
            renderChainStatus(data.verification, data.stats);

            const chain = data.chain || [];
            if (!chain.length) {
                body.innerHTML = '<tr><td colspan="7" class="empty-row">No blocks recorded for this filter.</td></tr>';
                return;
            }

            body.innerHTML = chain.map(b => {
                const isFraud = b.type === 'FRAUD_ATTEMPT';
                const isAdmin = b.type.startsWith('ADMIN_');
                const cls = isFraud ? 'op-fraud' : (isAdmin ? 'op-admin' : 'op-owner');
                return `<tr>
                    <td class="muted">${b.id}</td>
                    <td><span class="op-badge ${cls}">${esc(OP_LABELS[b.type] || b.type)}</span></td>
                    <td>${esc(b.data.actor || '—')}${b.data.actorRole ? ` <span class="mono">(${esc(b.data.actorRole)})</span>` : ''}</td>
                    <td>${describeSubject(b)}</td>
                    <td class="muted">${SmartAPI.fmtDateTime(b.timestamp)}</td>
                    <td class="mono" title="${esc(b.hash)}">${esc(String(b.hash).slice(0, 16))}…</td>
                    <td class="mono" title="${esc(b.prevHash)}">${esc(String(b.prevHash).slice(0, 16))}…</td>
                </tr>`;
            }).join('');
        } catch (err) {
            body.innerHTML = `<tr><td colspan="7" class="empty-row">${esc(err.message)}</td></tr>`;
        }
    }

    function renderChainStatus(v, stats) {
        const box = el('chainStatus');
        if (!v) { box.className = 'chain-status pending'; box.textContent = 'Chain status unknown.'; return; }

        if (v.valid) {
            box.className = 'chain-status valid';
            box.textContent =
                `Chain verified — ${v.blocks} block(s) intact, of which ${stats?.adminOperations || 0} are administrative operations. ` +
                `Head hash: ${v.headHash ? v.headHash.slice(0, 24) + '…' : 'none'}`;
        } else {
            box.className = 'chain-status invalid';
            box.textContent =
                `Chain integrity FAILED at block #${v.brokenAt} (${v.reason === 'tampered-data' ? 'block data was altered' : 'hash link broken'}). ` +
                `The records after this point can no longer be trusted.`;
        }
    }

    el('blockTypeFilter').addEventListener('change', loadChain);
    el('verifyBlockchain').onclick = async () => {
        const btn = el('verifyBlockchain');
        btn.disabled = true;
        el('chainStatus').className = 'chain-status pending';
        el('chainStatus').textContent = 'Recomputing every hash in the chain…';
        await loadChain();
        btn.disabled = false;
    };

    // =================================================================
    loadAll();
});
