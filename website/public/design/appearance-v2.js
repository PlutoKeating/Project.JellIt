/* Runs before the first paint, independent of React and the current route. */
(() => {
  const key = 'jellit.theme.v1';
  const root = document.documentElement;
  function save(theme) {
    try { localStorage.setItem(key, theme); } catch { /* Session-only choice. */ }
  }
  function apply(value) {
    const legacy = value === 'morning';
    const theme = legacy || value === 'light' ? 'light' : 'dark';
    if (legacy) save(theme);
    if (root.dataset.theme !== theme) {
      root.dataset.switchingTheme = '';
      root.dataset.theme = theme;
      void root.offsetWidth; // Commit both palettes without running hover transitions.
      delete root.dataset.switchingTheme;
    }
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#fffcf7' : '#000000');
    const select = document.querySelector('select[data-jellit-theme]');
    if (select) select.value = theme;
  }
  function set(theme) { apply(theme); save(theme); }
  window.jellitTheme = { set };
  let stored;
  try { stored = localStorage.getItem(key); } catch { /* Default dark. */ }
  apply(stored);
  document.addEventListener('change', ({ target }) => {
    if (target.matches?.('select[data-jellit-theme]')) set(target.value);
  });
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
})();
