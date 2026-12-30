chrome.runtime.onMessage.addListener((m, s, reply) => {
  if (m.cmd !== 'offscreen') return;
  chrome.offscreen.createDocument({ url: 'page.html?offscreen', reasons: ['WORKERS'], justification: 'probe' }).then(() => reply(true), (e) => reply(String(e)));
  return true;
});
