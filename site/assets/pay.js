/* Buying from a landing page: the order dialog on a sale page, and the result on its thanks page.
   A sale page has data-product, data-product-name and data-price on <body> and buttons with data-cta="buy".
   The pay service's address is LP_CONFIG.pay.endpoint (config.js): '/' is the server that serves the page itself. What is CHARGED is set in the service
   (pay/products.json); data-price is what the page shows, and the service refuses an order when they differ. */
(function () {
  var C = window.LP_CONFIG || {};
  var on = (C.pay && C.pay.endpoint) || '';   // empty: no pay service yet
  var api = on.replace(/\/+$/, '');
  var body = document.body, page = body.getAttribute('data-page') || 'lp';
  var qs = new URLSearchParams(location.search);
  var wa = C.whatsapp ? 'https://wa.me/' + C.whatsapp : (C.whatsappGroup || '');

  function track(ga, fb, p) {
    if (window.gtag) gtag('event', ga, p);
    if (window.fbq && fb) fbq('track', fb, p.value ? { value: p.value, currency: 'ILS' } : {});
  }

  // ---------- the sale page ----------
  var product = body.getAttribute('data-product');
  if (product) {
    var pname = body.getAttribute('data-product-name') || '', price = body.getAttribute('data-price') || '';
    var what = { lp: page, currency: 'ILS', value: Number(price), items: [{ item_id: product, item_name: pname, price: Number(price) }] };
    var ERR = {
      name: 'כתבו שם מלא.',
      email: 'כתובת האימייל לא תקינה.',
      phone: 'מספר הטלפון לא תקין. לדוגמה: 050-1234567',
      terms: 'כדי להמשיך צריך לאשר את תנאי השימוש.',
      price: 'המחיר התעדכן. רעננו את הדף ונסו שוב.',
      rate: 'יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.',
      busy: 'יש עכשיו עומס על ההרשמה. נסו שוב בעוד כמה דקות.',
      other: 'לא הצלחנו לפתוח את דף התשלום. נסו שוב בעוד רגע, או כתבו לנו בוואטסאפ.'
    };
    var d = document.createElement('dialog');
    d.className = 'buy';
    d.setAttribute('aria-labelledby', 'buy-t');
    d.innerHTML = on ?
      '<form class="buy-in" novalidate>' +
        '<button type="button" class="buy-x" aria-label="סגירה">×</button>' +
        '<h2 id="buy-t">פרטי ההזמנה</h2>' +
        '<p class="buy-sum"><b data-n></b><span class="buy-price"><b data-p></b> · תשלום חד-פעמי, כולל מע״מ</span></p>' +
        '<label>שם מלא<input name="name" autocomplete="name" maxlength="80" required></label>' +
        '<label>אימייל<input name="email" type="email" autocomplete="email" inputmode="email" dir="ltr" maxlength="120" required></label>' +
        '<label>טלפון נייד<input name="phone" type="tel" autocomplete="tel" inputmode="tel" dir="ltr" maxlength="20" required></label>' +
        '<p class="buy-why">השם, המייל והטלפון משמשים לחשבונית, לגישה לקורס ולקשר בנוגע להזמנה, ועוברים ל-SUMIT לצורך החיוב. <a href="#terms" data-terms>פרטי המוכר, ביטול והחזר כספי</a></p>' +
        '<label class="buy-terms"><input type="checkbox" name="terms" required><span>אני מאשר/ת את <a href="https://apihub.co.il/terms" target="_blank" rel="noopener">תנאי השימוש</a> ואת <a href="https://apihub.co.il/privacy" target="_blank" rel="noopener">מדיניות הפרטיות</a></span></label>' +
        '<p class="buy-err" role="alert" hidden></p>' +
        '<button type="submit" class="buy-go">לתשלום מאובטח</button>' +
        '<p class="buy-note">התשלום בעמוד מאובטח של SUMIT. החשבונית נשלחת למייל.</p>' +
      '</form>' :
      // No pay service yet: say so instead of taking details that lead nowhere.
      '<div class="buy-in">' +
        '<button type="button" class="buy-x" aria-label="סגירה">×</button>' +
        '<h2 id="buy-t">ההרשמה נפתחת בקרוב</h2>' +
        '<p class="buy-sum"><b data-n></b><span>ההרשמה לקורס תיפתח כאן בקרוב. רוצים שנעדכן אתכם? כתבו לנו בוואטסאפ.</span></p>' +
        (wa ? '<a class="buy-go" target="_blank" rel="noopener" data-wa>לכתוב לנו בוואטסאפ</a>' : '') +
      '</div>';
    d.querySelector('[data-n]').textContent = pname;
    var pe = d.querySelector('[data-p]'); if (pe) pe.textContent = price + ' ₪';
    var we = d.querySelector('[data-wa]'); if (we) we.href = wa;
    d.querySelector('.buy-x').onclick = function () { d.close(); };
    var te = d.querySelector('[data-terms]'); if (te) te.onclick = function () { d.close(); };   // the link then scrolls to the page's terms
    d.addEventListener('click', function (e) { if (e.target === d) d.close(); });   // a click on the backdrop
    body.appendChild(d);

    // Where the visitor came from. Kept for the tab, because coming back from the payment page drops the tags.
    function source() {
      var u = {};
      ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'gclid', 'ttclid', 'ref'].forEach(function (k) { if (qs.get(k)) u[k] = qs.get(k); });
      try {
        if (Object.keys(u).length) sessionStorage.setItem('lp_source', JSON.stringify(u));
        else u = JSON.parse(sessionStorage.getItem('lp_source') || '{}');
      } catch (e) { }
      return u;
    }
    source();
    var form = d.querySelector('form'), err = d.querySelector('.buy-err'), go = d.querySelector('button.buy-go');
    var field = function (k) { return form.elements.namedItem(k); };   // form.name would be ambiguous with the form's own attribute
    function say(code) { err.textContent = ERR[code] || ERR.other; err.hidden = false; }
    function busy(on) { go.disabled = on; go.textContent = on ? 'רק רגע…' : 'לתשלום מאובטח'; }
    function open(where) {
      if (form) { try { var s = JSON.parse(sessionStorage.getItem('lp_buyer') || '{}'); ['name', 'email', 'phone'].forEach(function (k) { if (s[k] && !field(k).value) field(k).value = s[k]; }); } catch (e) { } }
      d.showModal();
      if (form && where !== 'cancel') track('begin_checkout', 'InitiateCheckout', Object.assign({ where: where }, what));
    }
    document.querySelectorAll('[data-cta="buy"]').forEach(function (a) {
      a.addEventListener('click', function (e) { e.preventDefault(); open(a.getAttribute('data-where') || ''); });
    });

    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        err.hidden = true;
        var v = { name: field('name').value.trim(), email: field('email').value.trim(), phone: field('phone').value.trim() };
        if (v.name.length < 2) return say('name');
        if (!/^\S+@\S+\.\S+$/.test(v.email)) return say('email');
        if (v.phone.replace(/\D/g, '').length < 9) return say('phone');
        if (!field('terms').checked) return say('terms');
        try { sessionStorage.setItem('lp_buyer', JSON.stringify(v)); } catch (x) { }
        var utm = source();
        busy(true);
        fetch(api + '/checkout', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ product: product, price: price, name: v.name, email: v.email, phone: v.phone, terms: true, page: page, utm: utm, back: location.origin + location.pathname.replace(/[^/]*$/, '') })
        }).then(function (r) { return r.json(); }).then(function (j) {
          if (!j.ok || !j.url) { busy(false); return say(j.error); }
          track('generate_lead', 'Lead', what);
          location.assign(j.url);
        }).catch(function () { busy(false); say('other'); });
      });
      // Back from the payment page (browser back, or the provider's cancel link): the form is usable again.
      window.addEventListener('pageshow', function () { busy(false); });
      if (qs.get('pay') === 'cancel') {
        open('cancel'); err.textContent = 'התשלום לא הושלם. אפשר לנסות שוב.'; err.hidden = false;
        // once: a refresh or a shared link must not open with this note again
        var rest = new URLSearchParams(location.search); rest.delete('pay');
        history.replaceState(null, '', location.pathname + (rest.toString() ? '?' + rest : ''));
      }
    }
  }

  // ---------- the thanks page: <main data-pay-thanks> with one block per data-state ----------
  var box = document.querySelector('[data-pay-thanks]');
  if (box) {
    // The thanks page moves the order's id and key from the address into this tab's storage (see its <head>).
    var k = {}; try { k = JSON.parse(sessionStorage.getItem('lp_order') || '{}'); } catch (e) { }
    var o = qs.get('o') || k.o || '', t = qs.get('t') || k.t || '', tries = 0;
    var show = function (state) { box.querySelectorAll('[data-state]').forEach(function (b) { b.hidden = b.getAttribute('data-state') !== state; }); };
    box.querySelectorAll('[data-order]').forEach(function (el) { el.textContent = o.slice(0, 8).toUpperCase(); });
    var ask = function () {
      fetch(api + '/order?o=' + encodeURIComponent(o) + '&t=' + encodeURIComponent(t)).then(function (r) { return r.json(); }).then(function (j) {
        if (!j.ok) return show('unknown');
        box.querySelectorAll('[data-test]').forEach(function (el) { el.hidden = !j.test; });
        if (j.status === 'pending' && ++tries < 10) return setTimeout(ask, 3000);   // the provider's confirmation can lag the redirect
        if (j.status === 'paid') {
          var links = (Array.isArray(j.links) ? j.links : []).filter(function (l) { return l && /^https:\/\//.test(l.url); });
          var list = box.querySelector('[data-links]');
          links.forEach(function (l) { var a = document.createElement('a'); a.className = 't-btn'; a.target = '_blank'; a.rel = 'noopener'; a.href = l.url; a.textContent = l.label; list.appendChild(a); });
          box.querySelectorAll('[data-no-links]').forEach(function (el) { el.hidden = links.length > 0; });
          // Count the purchase once, also after a refresh. Storage may be blocked: the buyer still sees the result.
          try {
            var key = 'lp_paid_' + o;
            if (!j.test && !localStorage.getItem(key)) {
              localStorage.setItem(key, '1');
              track('purchase', 'Purchase', { lp: page, transaction_id: o, currency: 'ILS', value: j.amount, items: [{ item_id: j.product.id, item_name: j.product.name, price: j.amount }] });
            }
          } catch (e) { }
        }
        // A payment that went through but did not fit the order: the card was charged, so the page says so.
        show(j.status === 'failed' && j.charged ? 'charged' : j.status);
      }).catch(function () { show('pending'); });
    };
    if (on && o && t) ask(); else show('unknown');
  }
})();
