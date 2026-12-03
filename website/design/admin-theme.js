/* Shared by the Pages shell and the standalone Worker admin document. */
(() => {
  const key = 'jellit.theme.v1';
  const apply = (value) => {
    const theme = value === 'morning' ? 'morning' : 'dark';
    document.documentElement.dataset.theme = theme;
    const control = document.querySelector('select[data-jellit-theme]');
    if (control) control.value = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'morning' ? '#fffcf7' : '#000000');
  };
  try { apply(localStorage.getItem(key)); } catch { apply('dark'); }
  document.addEventListener('DOMContentLoaded', () => apply(document.documentElement.dataset.theme));
  document.addEventListener('change', ({ target }) => {
    if (!target.matches?.('select[data-jellit-theme]')) return;
    apply(target.value);
    try { localStorage.setItem(key, target.value); } catch { /* storage disabled; retain session choice */ }
  });
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
})();
