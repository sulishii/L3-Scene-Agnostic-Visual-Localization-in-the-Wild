const root = document.getElementById("scene-viewer");
if (root) {
  let observer;
  const start = async () => {
    observer?.disconnect();
    try {
      const { mountViewer } = await import("./scene-viewer.js");
      await mountViewer(root);
    } catch (error) {
      root.setAttribute("aria-busy", "false");
      root.querySelector("[data-overlay]").hidden = false;
      root.querySelector("[data-status]").textContent = error.message || "The 3D viewer could not load. Please reload the page.";
    }
  };
  if ("IntersectionObserver" in window) {
    observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) start();
    }, { rootMargin: "400px" });
    observer.observe(root);
  } else start();
}
