(() => {
  const key = 'kvn-route.theme';
  const sun = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4l1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4m11.4-11.4l1.4-1.4"/></svg>';
  const moon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z"/></svg>';
  let saved;
  try { saved = localStorage.getItem(key); } catch { /* Без хранилища — тёмная. */ }
  // Состояние бокового меню применяем до отрисовки, чтобы не мигало.
  try { if (localStorage.getItem('sidebar-collapsed') === '1') document.documentElement.classList.add('sidebar-collapsed'); } catch { /* Игнорируем. */ }
  const preferred = () => saved === 'light' || saved === 'dark' ? saved : 'dark';
  const apply = () => {
    const theme = preferred();
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#0d121e' : '#eef1f6';
    const button = document.querySelector('#theme-toggle');
    if (button) {
      button.setAttribute('aria-pressed', String(theme === 'dark'));
      button.title = theme === 'dark' ? 'Светлая тема' : 'Тёмная тема';
      const icon = button.querySelector('.theme-icon');
      if (icon) icon.innerHTML = theme === 'dark' ? sun : moon;
    }
  };
  apply();
  window.addEventListener('DOMContentLoaded', () => {
    apply();
    document.querySelector('#theme-toggle')?.addEventListener('click', () => {
      saved = preferred() === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(key, saved); } catch { /* Держим выбор для страницы. */ }
      apply();
    });
  });
})();
