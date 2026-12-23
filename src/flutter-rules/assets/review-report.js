const THEME_KEY = 'flutter-rules-review-theme';
const root = document.documentElement;
const toggle = document.querySelector('[data-theme-toggle]');
const themeLabel = document.querySelector('[data-theme-label]');

function storedTheme() {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === 'dark' || value === 'light' ? value : null;
  } catch {
    return null;
  }
}

function applyTheme(theme, persist) {
  root.dataset.theme = theme;
  toggle?.setAttribute('aria-pressed', String(theme === 'dark'));
  toggle?.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
  if (themeLabel) themeLabel.textContent = theme === 'dark' ? 'Light' : 'Dark';
  if (!persist) return;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Theme preference is optional when storage is unavailable.
  }
}

applyTheme(storedTheme() ?? 'light', false);
toggle?.addEventListener('click', () => applyTheme(root.dataset.theme === 'dark' ? 'light' : 'dark', true));

const controls = {
  search: document.querySelector('[data-filter="search"]'),
  severity: document.querySelector('[data-filter="severity"]'),
  risk: document.querySelector('[data-filter="risk"]'),
  effort: document.querySelector('[data-filter="effort"]'),
  status: document.querySelector('[data-filter="status"]'),
};
const cards = [...document.querySelectorAll('[data-finding]')];
const groups = [...document.querySelectorAll('[data-finding-group]')];
const noResults = document.querySelector('[data-no-filter-results]');
const resultCount = document.querySelector('[data-result-count]');

if (cards.length > 0 && controls.search) {
  const applyFilters = () => {
    const query = controls.search.value.trim().toLocaleLowerCase();
    let visible = 0;
    for (const card of cards) {
      const matches = (!query || card.dataset.haystack.includes(query))
        && (!controls.severity.value || card.dataset.severity === controls.severity.value)
        && (!controls.risk.value || card.dataset.risk === controls.risk.value)
        && (!controls.effort.value || card.dataset.effort === controls.effort.value)
        && (!controls.status.value || card.dataset.status === controls.status.value);
      card.hidden = !matches;
      if (matches) visible += 1;
    }
    for (const group of groups) {
      group.hidden = ![...group.querySelectorAll('[data-finding]')].some((card) => !card.hidden);
    }
    noResults.hidden = visible > 0;
    resultCount.textContent = `Showing ${visible} of ${cards.length}`;
  };

  for (const [name, control] of Object.entries(controls)) {
    control.addEventListener(name === 'search' ? 'input' : 'change', applyFilters);
  }
}

document.querySelector('[data-expand-all]')?.addEventListener('click', () => {
  for (const card of cards) if (!card.hidden) card.open = true;
});
document.querySelector('[data-collapse-all]')?.addEventListener('click', () => {
  for (const card of cards) card.open = false;
});

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const scratch = document.createElement('textarea');
    scratch.value = text;
    scratch.setAttribute('readonly', '');
    scratch.style.position = 'fixed';
    scratch.style.opacity = '0';
    document.body.append(scratch);
    scratch.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    scratch.remove();
    return copied;
  }
}

for (const button of document.querySelectorAll('[data-copy-fix]')) {
  button.addEventListener('click', async () => {
    const label = button.querySelector('[data-copy-label]');
    const copied = await copyText(button.dataset.copyFix);
    button.classList.toggle('copied', copied);
    label.textContent = copied ? 'Copied' : 'Copy failed';
    setTimeout(() => {
      button.classList.remove('copied');
      label.textContent = 'Copy fix instruction';
    }, 1600);
  });
}

// Marks the topmost section below the header as the current one in the navigation.
const navLinks = [...document.querySelectorAll('.jump-nav a')];
const sectionsInView = new Set();
const sectionObserver = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (isIntersecting) sectionsInView.add(target.id);
    else sectionsInView.delete(target.id);
  }
  const current = navLinks.find((link) => sectionsInView.has(link.hash.slice(1)));
  if (!current) return;
  for (const link of navLinks) {
    if (link === current) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }
}, { rootMargin: '-80px 0px -60% 0px' });
for (const link of navLinks) sectionObserver.observe(document.getElementById(link.hash.slice(1)));

// A closed <details> prints only its summary, so open every visible one for printing.
let openedForPrint = [];
window.addEventListener('beforeprint', () => {
  openedForPrint = [...document.querySelectorAll('details:not([open], [hidden])')];
  for (const details of openedForPrint) details.open = true;
});
window.addEventListener('afterprint', () => {
  for (const details of openedForPrint) details.open = false;
  openedForPrint = [];
});

// Findings use a prefixed element ID so that they cannot collide with section IDs.
// Links that contain only the finding ID, such as #AUTH-1, also work.
function openLinkedFinding() {
  let anchor;
  try {
    anchor = decodeURIComponent(window.location.hash.slice(1));
  } catch {
    return;
  }
  const linked = document.getElementById(anchor) ?? document.getElementById(`finding-${anchor}`);
  if (!linked?.hasAttribute('data-finding')) return;
  linked.open = true;
  linked.scrollIntoView({ block: 'start', behavior: 'instant' });
}
window.addEventListener('hashchange', openLinkedFinding);
openLinkedFinding();
