// "Coming soon" page before the launch: asks the server for a pass (cookie) and reloads into the real site.
// A pass comes from: an operator login link (#op-…), the panel already opened in this browser, the operators'
// Mini App in Telegram, a client's own order link (#track-…), or the team password typed below.
(async () => {
  const h = location.hash, $ = (id) => document.getElementById(id);
  const open = async (body) => {
    try {
      const r = await fetch('/api/gate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (r.ok) { location.reload(); return true; }
      if (r.status === 429) $('e').textContent = 'Слишком много попыток — подождите / Çox cəhd — gözləyin';
    } catch (e) {}
    return false;
  };
  let op = (h.match(/^#op-([A-Za-z0-9]+)/) || [])[1];
  try { op = op || localStorage.getItem('s3d-op'); } catch (e) {}
  const init = new URLSearchParams(h.slice(1)).get('tgWebAppData');
  const tr = h.match(/^#track-(S3D-\d+)-([a-z0-9]+)/i);
  const qt = (new URLSearchParams(location.search).get('t') || '').match(/^(S3D-\d+)-([a-z0-9]+)$/i);
  if (init && (await open({ init }))) return;
  if (op && (await open({ op }))) return;
  if (tr && (await open({ id: tr[1], code: tr[2] }))) return;
  if (qt && (await open({ id: qt[1], code: qt[2] }))) return;
  $('f').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pass = $('pw').value.trim(); if (!pass) return;
    $('e').textContent = '…';
    if (!(await open({ pass })) && $('e').textContent === '…') $('e').textContent = 'Неверный пароль / Yanlış parol';
  });
})();
