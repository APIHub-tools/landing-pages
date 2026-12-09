/* Shared behaviour for every landing page. Settings live in config.js, not here. */
(function () {
  var C = window.LP_CONFIG || {};
  var page = document.body.getAttribute('data-page') || 'lp';
  var qs = new URLSearchParams(location.search);

  // UTM and click ids that arrived with the visitor go on to the signup link,
  // so the main site's analytics credits the right ad.
  var PASS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid', 'ttclid', 'ref', 'coupon'];

  // A click id without UTM tags (an untagged ad or post) already tells analytics where the visitor came from:
  // adding utm_source=lp on top would credit the landing page instead.
  var clickOnly = !qs.get('utm_source') && ['fbclid', 'gclid', 'ttclid'].some(function (k) { return qs.get(k); });

  function signupHref(cta) {
    var u = new URL(C.signupUrl || 'https://apihub.co.il');
    PASS.forEach(function (k) { if (qs.get(k)) u.searchParams.set(k, qs.get(k)); });
    if (!clickOnly) {
      if (!u.searchParams.get('utm_source')) {
        u.searchParams.set('utm_source', 'lp');
        if (!u.searchParams.get('utm_medium')) u.searchParams.set('utm_medium', 'landing');
      }
      if (!u.searchParams.get('utm_campaign')) u.searchParams.set('utm_campaign', page);
    }
    u.searchParams.set('lp', page);
    if (cta) u.searchParams.set('lp_cta', cta);
    return u.toString();
  }

  // Moving to another landing page keeps the tags the visitor arrived with.
  var carry = PASS.filter(function (k) { return qs.get(k); });
  if (carry.length) document.querySelectorAll('a[href^="../"]').forEach(function (a) {
    var h = a.getAttribute('href');
    if (!/^\.\.\/[a-z0-9-]+\/(\?|$)/.test(h)) return;
    var i = h.indexOf('?'), p = new URLSearchParams(i < 0 ? '' : h.slice(i + 1));
    carry.forEach(function (k) { if (!p.has(k)) p.set(k, qs.get(k)); });
    a.setAttribute('href', (i < 0 ? h : h.slice(0, i)) + '?' + p.toString());
  });

  function waHref(text) {
    var t = text || C.whatsappText || '';
    return 'https://wa.me/' + C.whatsapp + (t ? '?text=' + encodeURIComponent(t) : '');
  }

  document.querySelectorAll('[data-cta]').forEach(function (a) {
    var kind = a.getAttribute('data-cta');
    var where = a.getAttribute('data-where') || '';
    if (kind === 'signup') a.href = signupHref(where);
    if (kind === 'whatsapp') {
      if (C.whatsapp) a.href = waHref(a.getAttribute('data-wa-text') || document.body.getAttribute('data-wa-text'));
      else if (C.whatsappGroup) a.href = C.whatsappGroup;
      else { a.hidden = true; return; }
      a.target = '_blank'; a.rel = 'noopener';
    }
    if (kind !== 'buy') a.addEventListener('click', function () { track(kind, where); });   // buy buttons report through pay.js
  });

  // Analytics: loaded only when an id is set in config.js.
  function loadScript(src) { var s = document.createElement('script'); s.async = true; s.src = src; document.head.appendChild(s); }
  if (C.ga4) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { dataLayer.push(arguments); };
    gtag('js', new Date());
    gtag('config', C.ga4, {
      page_title: document.title, lp: page,
      allow_google_signals: false, allow_ad_personalization_signals: false,
      linker: { domains: ['apihub.co.il', 'apihub.tools'] }
    });
    loadScript('https://www.googletagmanager.com/gtag/js?id=' + C.ga4);
  }
  if (C.metaPixel) {
    !function (f, b, e, v, n, t, s) { if (f.fbq) return; n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments) }; if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = '2.0'; n.queue = []; t = b.createElement(e); t.async = !0; t.src = v; s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s) }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
    fbq('init', C.metaPixel); fbq('track', 'PageView');
  }
  function track(kind, where) {
    var p = { lp: page, cta: kind, where: where };
    if (window.gtag) gtag('event', kind === 'whatsapp' ? 'whatsapp_click' : 'signup_click', p);
    if (window.fbq) fbq(kind === 'whatsapp' ? 'track' : 'trackCustom', kind === 'whatsapp' ? 'Contact' : 'SignupClick', p);
  }

  // Sticky mobile CTA: appears once the hero button is off screen, hides at the final CTA.
  var bar = document.querySelector('.sticky-cta');
  var hero = document.querySelector('[data-hero-cta]');
  var fin = document.querySelector('[data-final-cta]');
  if (bar && hero && 'IntersectionObserver' in window) {
    var heroGone = false, finIn = false;
    var upd = function () { bar.classList.toggle('on', heroGone && !finIn); };
    new IntersectionObserver(function (e) { heroGone = !e[0].isIntersecting && e[0].boundingClientRect.top < 0; upd(); }).observe(hero);
    if (fin) new IntersectionObserver(function (e) { finIn = e[0].isIntersecting; upd(); }).observe(fin);
  }

  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Reveal on scroll (CSS does nothing when motion is reduced or JS is off).
  if (!reduce && 'IntersectionObserver' in window) {
    document.documentElement.classList.add('js-reveal');
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } });
    }, { rootMargin: '0px 0px -8% 0px' });
    document.querySelectorAll('.reveal').forEach(function (el) { io.observe(el); });
  }

  // WhatsApp chat demo: messages arrive one by one when the phone scrolls into view.
  document.querySelectorAll('[data-chat]').forEach(function (chat) {
    var msgs = [].slice.call(chat.querySelectorAll('.msg'));
    if (reduce || !('IntersectionObserver' in window)) {
      // No animation: open the chat at the price card, so the approval and the result below it show.
      var sc = chat.querySelector('.chat-body') || chat, card = sc.querySelector('.btns');
      var go = function () {
        sc.scrollTop = card ? card.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - 90 : sc.scrollHeight;
      };
      go(); window.addEventListener('load', go);
      if (document.fonts) document.fonts.ready.then(go);
      return;
    }
    // The first message is there from the start, so the phone is never empty; the rest arrive one by one.
    msgs.slice(1).forEach(function (m) { m.classList.add('wait'); });
    var typing = chat.querySelector('.typing');
    var body = chat.querySelector('.chat-body') || chat;
    var play = function () {
      var i = 1;
      (function next() {
        if (i >= msgs.length) { if (typing) typing.classList.remove('on'); return; }
        var m = msgs[i++];
        var fromBot = m.classList.contains('in');
        if (typing && fromBot) { typing.classList.add('on'); body.appendChild(typing); body.scrollTop = body.scrollHeight; }
        setTimeout(function () {
          if (typing) typing.classList.remove('on');
          m.classList.remove('wait');
          body.scrollTop = body.scrollHeight;
          setTimeout(next, 650);
        }, fromBot ? 1100 : 450);
      })();
    };
    new IntersectionObserver(function (e, o) { if (e[0].isIntersecting) { o.disconnect(); play(); } }, { threshold: 0.35 }).observe(chat);
  });

  // Year in the footer.
  document.querySelectorAll('[data-year]').forEach(function (el) { el.textContent = new Date().getFullYear(); });
})();
