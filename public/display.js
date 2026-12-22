(() => {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem('openshell.interface') ?? 'null');
  } catch {
    saved = null;
  }
  const root = document.documentElement;
  const mode = ['system', 'light', 'dark'].includes(saved?.theme) ? saved.theme : 'mixed';
  root.dataset.mode = mode;
  root.dataset.theme = mode === 'dark' || (mode === 'system' && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
  root.dataset.density = saved?.compact === true ? 'compact' : 'standard';
  root.dataset.terminalKeys = saved?.terminalKeys === false ? 'off' : 'on';
})();
