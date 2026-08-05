// =====================================================================
// Smart Property — Home  (منطق الصفحة الرئيسية)
// ---------------------------------------------------------------------
//   • عرض جميع العقارات مع حالتها ومواصفاتها
//   • بحث فوري بلا إعادة تحميل
//   • توصيات بالعقارات المشابهة (محرّك تشابه موزون في السيرفر)
// =====================================================================
'use strict';

document.addEventListener('DOMContentLoaded', () => {

    const el   = id => document.getElementById(id);
    const esc  = SmartAPI.esc;
    const container = el('propertiesContainer');

    let allProperties = [];

    // ---------------------------------------------------------------
    // الترويسة حسب حالة الجلسة
    // ---------------------------------------------------------------
    (function setupHeader() {
        const authLink  = el('authLink');
        const dashLink  = el('dashLink');
        const adminLink = el('adminLink');

        if (!SmartAPI.session.isAuthenticated) return;

        authLink.textContent = 'Sign Out';
        authLink.href = '#';
        authLink.onclick = e => { e.preventDefault(); SmartAPI.signOut('/home.html'); };

        dashLink.style.display = 'inline-block';
        if (SmartAPI.session.isAdmin) adminLink.style.display = 'inline-block';
    })();

    // ---------------------------------------------------------------
    // بطاقة عقار
    // ---------------------------------------------------------------
    function buildCard(property) {
        const card = document.createElement('div');
        card.className = 'fieldCard';

        const status = property.status || 'available';
        let badgeHtml = '', actionsHtml = '';

        if (status === 'sold') {
            badgeHtml = '<div class="status-badge sold">SOLD</div>';
        } else if (status === 'rented') {
            const until = property.statusUntil ? ' until ' + SmartAPI.fmtDate(property.statusUntil) : '';
            badgeHtml = `<div class="status-badge rented">RENTED${esc(until)}</div>`;
        } else {
            actionsHtml = '<button class="buy-btn">Buy</button><button class="rent-btn">Rent</button>';
        }

        const specs = [
            property.area      ? `${esc(property.area)} m²`        : null,
            property.bedrooms  ? `${property.bedrooms} bedrooms`   : null,
            property.bathrooms ? `${property.bathrooms} bathrooms` : null,
            property.yearBuilt ? `built ${property.yearBuilt}`     : null,
            property.furnished ? 'furnished'                       : null
        ].filter(Boolean).join(' · ');

        card.innerHTML = `
            <div class="card-image-wrapper">
                <img src="${esc(property.image || '')}" class="property-img" alt="${esc(property.propertyName || 'Property')}" />
                <div class="card-overlay-actions">${badgeHtml}${actionsHtml}</div>
            </div>
            <div class="card-content">
                <h3>${esc(property.propertyName || '')}</h3>
                <p><strong>Type:</strong> ${esc(property.propertyType || '—')}
                   <span class="purpose-tag">${property.purpose === 'rent' ? 'For rent' : 'For sale'}</span></p>
                <p><strong>Price:</strong> ${SmartAPI.fmtMoney(property.price)} $</p>
                <p><strong>Location:</strong> ${esc(property.location || '—')}</p>
                ${specs ? `<p class="spec-line">${esc(specs)}</p>` : ''}
                <div class="property-description-area">
                    <p class="property-description-text">
                        <strong>Description:</strong> ${esc(property.description || 'No description available.')}
                    </p>
                    <div class="similar-properties" data-similar-for="${property.id}">
                        <div class="similar-title">Recommended Similar Properties</div>
                        <div class="similar-list"><span>Loading recommendations…</span></div>
                    </div>
                </div>
            </div>
        `;

        if (status === 'available') {
            card.querySelector('.buy-btn').onclick =
                () => (window.location.href = `/contracts.html?id=${property.id}&action=buy`);
            card.querySelector('.rent-btn').onclick =
                () => (window.location.href = `/contracts.html?id=${property.id}&action=rent`);
        }
        return card;
    }

    // ---------------------------------------------------------------
    // التوصيات
    // ---------------------------------------------------------------
    async function loadSimilar(propertyId, box) {
        try {
            const data = await SmartAPI.get(`/get-similar-properties/${propertyId}?limit=3`, { silent: true });
            const list = box.querySelector('.similar-list');

            if (!data.properties?.length) { box.style.display = 'none'; return; }

            list.innerHTML = data.properties.map(p => `
                <button type="button" class="similar-item" data-property-id="${p.id}">
                    <span>${esc(p.propertyName || 'Property')}</span>
                    <span class="similar-score">${p.similarityScore}% match</span>
                </button>
            `).join('');

            list.querySelectorAll('.similar-item').forEach(btn => {
                btn.onclick = () => {
                    const target = document.querySelector(`[data-similar-for="${btn.dataset.propertyId}"]`);
                    (target || btn.closest('.fieldCard'))?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                };
            });
        } catch (err) {
            box.style.display = 'none';
        }
    }

    // ---------------------------------------------------------------
    // العرض والبحث
    // ---------------------------------------------------------------
    function render(list) {
        container.innerHTML = '';
        if (!list.length) {
            container.innerHTML = "<p style='text-align:center;padding:30px;color:#777'>No results found</p>";
            return;
        }
        list.forEach(p => container.appendChild(buildCard(p)));
        list.forEach(p => {
            const box = document.querySelector(`[data-similar-for="${p.id}"]`);
            if (box) loadSimilar(p.id, box);
        });
    }

    function applySearch() {
        const name  = el('nameInput').value.toLowerCase().trim();
        const loc   = el('locationInput').value.toLowerCase().trim();
        const type  = el('typeInput').value.toLowerCase().trim();
        const price = el('priceInput').value;

        render(allProperties.filter(p =>
            (!name  || String(p.propertyName || '').toLowerCase().includes(name)) &&
            (!loc   || String(p.location     || '').toLowerCase().includes(loc))  &&
            (!type  || String(p.propertyType || '').toLowerCase().includes(type)) &&
            (!price || Number(p.price || 0) <= Number(price))
        ));
    }

    ['nameInput', 'locationInput', 'typeInput', 'priceInput']
        .forEach(id => el(id).addEventListener('input', applySearch));

    // ---------------------------------------------------------------
    async function load() {
        try {
            // الزائر يرى قائمة عامة منقّاة؛ المالك يرى تفاصيل عقاراته كاملة
            const data = await SmartAPI.get('/get-properties', { silent: true });
            allProperties = data.properties || [];
            render(allProperties);
        } catch (err) {
            container.innerHTML = `<p style='text-align:center;padding:30px;color:#c0392b'>${esc(err.message)}</p>`;
        }
    }

    load();
});
