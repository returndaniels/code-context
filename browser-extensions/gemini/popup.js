const $ = id => document.getElementById(id);

function show(ok, message) {
  $('status').textContent = message;
  $('status').className = ok === null ? '' : ok ? 'ok' : 'bad';
}

async function test() {
  show(null, 'Testando…');
  const r = await chrome.runtime.sendMessage({ type: 'test' });
  show(r.ok, r.message);
}

(async () => {
  const { port, token } = await chrome.storage.local.get({ port: 39517, token: '' });
  $('port').value = port;
  $('token').value = token;
  const { status } = await chrome.storage.session.get('status');
  if (status) show(status.state === 'ok', status.message); else show(null, token ? 'Sem status ainda' : 'Cole o código de pareamento');
})();

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set({ token: $('token').value.trim(), port: Number($('port').value) || 39517 });
  await test();
});
$('test').addEventListener('click', test);
