// Some compiled Twenty page titles end in "| Twenty"; show this deployment's name instead.
(() => {
  const name = document.querySelector('meta[name="application-name"]')?.content;
  if (!name) return;
  const fix = () => {
    if (/\bTwenty\b/.test(document.title)) document.title = document.title.replace(/\bTwenty\b/g, name);
  };
  fix();
  new MutationObserver(fix).observe(document.head, { subtree: true, childList: true, characterData: true });
})();
