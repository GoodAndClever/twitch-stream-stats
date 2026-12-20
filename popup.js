const api = globalThis.browser ?? globalThis.chrome;
const DEFAULTS = { hideOnline: false, showOverlay: true, thirdPartyEmotes: true };
const inputs = document.querySelectorAll('input[data-key]');

api.storage.local.get(DEFAULTS).then((s) => {
  inputs.forEach((i) => { i.checked = !!s[i.dataset.key]; });
});
inputs.forEach((i) =>
  i.addEventListener('change', () => api.storage.local.set({ [i.dataset.key]: i.checked }))
);
document.getElementById('reset').addEventListener('click', () => api.storage.local.set({ pos: null }));
