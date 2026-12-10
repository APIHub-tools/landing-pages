/* The ONE place to change what every landing page links to and measures. Edit, push, live in ~1 minute. */
window.LP_CONFIG = {
  // Every "התחילו בחינם" button goes here, with the visitor's UTM tags added.
  signupUrl: 'https://apihub.co.il/register',

  // WhatsApp. With a business number (digits only, e.g. '972501234567') the WhatsApp buttons open a chat
  // with the page's pre-written message. Without one they open the public support group below.
  whatsapp: '',
  whatsappGroup: 'https://chat.whatsapp.com/JHbfP1Xj2MvBzey8jzzfjc',

  // Analytics: the same public ids as apihub.co.il. Empty string = off.
  ga4: 'G-CPM7N8ME86',
  metaPixel: '131445624160647',

  // Payments on sale pages (the course). `endpoint` is the address of the pay service: '/' is the server that
  // serves the page itself (the course runs on its own server: deploy/README.md).
  // Empty = the buy buttons say that registration opens soon and take no details.
  pay: { endpoint: '/' }
};
