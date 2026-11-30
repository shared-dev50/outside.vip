(function () {
  try {
    var key = 'outside_theme_preference';
    var stored = null;
    try {
      stored = window.localStorage.getItem(key);
    } catch (e) {}
    var pref = stored === 'light' || stored === 'dark' || stored === 'system' ? stored : 'system';
    var resolved =
      pref === 'light' || pref === 'dark'
        ? pref
        : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light';
    var root = document.documentElement;
    root.setAttribute('data-theme', resolved);
    if (resolved === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    root.style.colorScheme = resolved;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', resolved === 'dark' ? '#0D0E12' : '#FAF8F5');
    }
  } catch (e) {}
})();
