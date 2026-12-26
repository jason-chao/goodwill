// The dashboard's own script. Every page works without it: this adds the copy buttons, the chart's
// readout, arrow keys along rows of tabs, and pausing the realtime view.
(function () {
  "use strict";
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  // ---- Copy buttons. Hidden in the markup, since they can do nothing without this script. ----
  function reveal(root) {
    $$("[data-copy],[data-script]", root).forEach(function (b) { b.hidden = false; });
  }
  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-copy]");
    if (!b) return;
    var from = document.getElementById(b.getAttribute("data-copy"));
    if (!from) return;
    var done = function (word) {
      var was = b.getAttribute("data-was") || b.textContent;
      b.setAttribute("data-was", was);
      b.textContent = word;
      setTimeout(function () { b.textContent = was; }, 1500);
    };
    try {
      navigator.clipboard.writeText(from.textContent).then(function () { done("Copied"); }, function () { done("Not copied"); });
    } catch (_) { done("Not copied"); }
  });

  // ---- The chart: say what the bar under the pointer, or reached with the arrow keys, stands for. ----
  function chart(box) {
    var slots = $$(".slot", box), out = document.getElementById("readout");
    if (!out || slots.length === 0) return;
    var hint = out.textContent, active = -1;
    function show(i) {
      if (active >= 0 && slots[active]) slots[active].classList.remove("on");
      active = i;
      out.textContent = "";
      out.classList.toggle("on", i >= 0);
      if (i < 0) { out.textContent = hint; return; }
      var s = slots[i], b = document.createElement("b");
      s.classList.add("on");
      b.textContent = s.getAttribute("data-label");
      out.appendChild(b);
      var rest = [s.getAttribute("data-now"), s.getAttribute("data-prev")].filter(Boolean).join(" · ");
      out.appendChild(document.createTextNode(" · " + rest));
    }
    slots.forEach(function (s, i) {
      s.addEventListener("mouseenter", function () { show(i); });
      s.addEventListener("click", function () { show(i); });
    });
    box.addEventListener("mouseleave", function () { if (document.activeElement !== box) show(-1); });
    box.addEventListener("blur", function () { show(-1); });
    box.addEventListener("keydown", function (e) {
      var to = active;
      if (e.key === "ArrowRight") to = active < 0 ? 0 : Math.min(slots.length - 1, active + 1);
      else if (e.key === "ArrowLeft") to = active < 0 ? slots.length - 1 : Math.max(0, active - 1);
      else if (e.key === "Home") to = 0;
      else if (e.key === "End") to = slots.length - 1;
      else if (e.key === "Escape") to = -1;
      else return;
      e.preventDefault();
      show(to);
    });
  }

  // ---- Arrow keys move along a row of words; on a row of tabs they also choose the tab. ----
  document.addEventListener("keydown", function (e) {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    var p = e.target.parentNode;
    if (!p || !p.matches || !p.matches(".pivot,.rail")) return;
    var items = $$("a,button", p).filter(function (x) { return x.parentNode === p; }), i = items.indexOf(e.target);
    if (i < 0) return;
    var n = items[(i + (e.key === "ArrowRight" ? 1 : -1) + items.length) % items.length];
    e.preventDefault();
    n.focus();
    if (n.scrollIntoView) n.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (n.getAttribute("role") === "tab") n.click();
  });

  // A panel that has just been replaced: keep the keyboard where it was, and show which event's
  // properties are open.
  var tabbing = null;
  document.addEventListener("htmx:beforeRequest", function (e) {
    var el = e.detail && e.detail.elt;
    tabbing = el && el.getAttribute && el.getAttribute("role") === "tab" && document.activeElement === el ? el.closest(".panel") : null;
    if (el && el.classList && el.classList.contains("props")) {
      $$(".props[aria-current]").forEach(function (x) { x.removeAttribute("aria-current"); });
      el.setAttribute("aria-current", "true");
    }
    if (el && el.id === "rt-poll" && paused) e.preventDefault();
  });
  document.addEventListener("htmx:afterSwap", function (e) {
    var target = e.detail && e.detail.target;
    if (target) reveal(target);
    if (tabbing && target === tabbing) {
      var sel = target.querySelector('[role=tab][aria-selected="true"]');
      if (sel) sel.focus();
    }
    tabbing = null;
  });

  // ---- Realtime: stop and start the refreshing. ----
  var paused = false;
  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("#rt-pause");
    if (!b) return;
    paused = !paused;
    b.textContent = paused ? "Resume" : "Pause";
    b.setAttribute("aria-pressed", String(paused));
    var every = document.getElementById("rt-every");
    if (every) every.textContent = paused ? "Paused" : every.getAttribute("data-text");
  });

  // ---- Setup and settings: mark the section the rail was last used to reach. ----
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest(".rail a");
    if (!a) return;
    $$(".rail a").forEach(function (x) { x.classList.toggle("cur", x === a); });
  });

  function start() {
    reveal(document);
    $$(".chart").forEach(chart);
    // Bring the current site into view when the row of sites is wider than the screen.
    var cur = document.querySelector(".pivot.sites [aria-current]");
    if (cur) cur.parentNode.scrollLeft = Math.max(0, cur.offsetLeft - cur.parentNode.offsetLeft - 4);
    var hash = location.hash && document.querySelector('.rail a[href="' + location.hash.replace(/"/g, "") + '"]');
    if (hash) $$(".rail a").forEach(function (x) { x.classList.toggle("cur", x === hash); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
