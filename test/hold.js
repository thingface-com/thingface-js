
// Until the page is connected to the device, its controls stay locked: a gesture made before would be lost in silence. The
// library lets them go; if it does not come, the person is told.
((d, hold) => {
  if (!d?.querySelectorAll || hold in d) return;
  const all = "[tf-action],input[tf],select[tf],textarea[tf]";
  let focus, late, note;
  const lock = () => {
    for (const e of d.querySelectorAll(all)) {
      if (e === d.activeElement) focus = e;
      if (!("disabled" in e)) e.setAttribute("aria-disabled", "true");
      else if (!e.disabled) e.disabled = true;
      late ??= setTimeout(tell, 15000);
    }
  };
  const tell = () => {
    if (!d.querySelector(all)) return void (late = undefined);
    note = d.createElement("p");
    note.setAttribute("role", "alert");
    note.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:2147483647;margin:0;padding:12px;background:#222;color:#fff;font:16px sans-serif;text-align:center";
    note.textContent = /^pt/i.test(d.documentElement.lang || navigator.language)
      ? "Os controles est\u00e3o travados: esta p\u00e1gina ainda n\u00e3o se conectou ao dispositivo. Se demorar, recarregue a p\u00e1gina."
      : "The controls are locked: this page is not connected to the device yet. If it takes long, reload the page.";
    d.body.append(note);
  };
  const click = (e) => {
    if (e.target.closest?.("[tf-action]")) e.preventDefault();
  };
  const seen = new MutationObserver(lock);
  d[hold] = () => {
    seen.disconnect();
    d.removeEventListener("click", click, true);
    clearTimeout(late);
    note?.remove();
    return focus;
  };
  d.addEventListener("click", click, true);
  seen.observe(d, { childList: true, subtree: true, attributes: true, attributeFilter: ["tf", "tf-action", "disabled"] });
  lock();
})(globalThis.document, "__tfHold");
